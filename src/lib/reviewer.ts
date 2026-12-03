import { AnthropicError, Claude, type ModelComment, type Severity } from "./claude";
import { config, type HistoryEntry, type Settings } from "./config";
import { annotatePatch, prepareDiff, type PreparedDiff } from "./diff";
import { GitHub, GitHubError, type GhFile, type GhPull, type GhThread, type ReviewComment } from "./github";
import { AGENT_MARKER, isAgentComment, isDuplicate, skipReason, type PriorComment } from "./rules";
import { secrets } from "./secrets";

const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "🔴 치명",
  major: "🟠 중요",
  minor: "🟡 개선",
  nit: "⚪ 사소",
};

export type LogFn = (msg: string) => void;

/** Automatic retries per (PR, head SHA). Manual review by URL ignores this. */
const MAX_ATTEMPTS = 3;
/** Open agent threads shown to the model (newest first). */
const MAX_PRIOR_IN_PROMPT = 40;
/** Resolved agent threads shown as "do not raise again" context. */
const MAX_CLOSED_IN_PROMPT = 20;
/** Threads with new human replies fact-checked in one Claude call. */
const MAX_REPLY_THREADS = 20;
/** Files up to this size go to the reply check whole; bigger ones as windows around the commented lines. */
const MAX_FILE_CHARS = 40_000;

/** Errors that say nothing about the PR: the same commit can succeed later, and every other PR would fail the same way. */
function isEnvironmentError(e: unknown): boolean {
  // Tauri's http plugin rejects with a plain string on transport errors (offline, DNS, TLS, timeout).
  if (typeof e === "string") return true;
  if (e instanceof AnthropicError) {
    // 401 key, 403 permission, 404 model gone, 429 rate limit, 5xx/529 outage, 400 out of credit.
    return [401, 403, 404, 429].includes(e.status) || e.status >= 500 || /credit balance/i.test(e.message);
  }
  if (e instanceof GitHubError) {
    // A 403 without "rate limit" (e.g. no write permission) stays counted: it repeats on every poll.
    return e.status === 401 || e.status === 429 || e.status >= 500 || (e.status === 403 && /rate limit/i.test(e.message));
  }
  return false;
}

export async function clients(): Promise<{ gh: GitHub; claude: Claude }> {
  const [token, key] = await Promise.all([secrets.get("github_token"), secrets.get("anthropic_api_key")]);
  if (!token) throw new Error("GitHub 토큰이 설정되지 않았습니다 (설정 탭).");
  if (!key) throw new Error("Claude API 키가 설정되지 않았습니다 (설정 탭).");
  return { gh: new GitHub(token), claude: new Claude(key) };
}

const prKey = (repo: string, n: number) => `${repo}#${n}`;
const short = (sha: string) => sha.slice(0, 7);

function matchesBase(baseBranches: string, base: string): boolean {
  const list = baseBranches
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length === 0 || list.includes(base);
}

function systemPrompt(s: Settings): string {
  return `당신은 시니어 소프트웨어 엔지니어로서 GitHub Pull Request를 리뷰합니다.

규칙:
- 반드시 submit_review 도구로 결과를 제출합니다.
- 모든 내용은 한국어로 작성합니다.
- 라인 코멘트는 diff에서 왼쪽에 번호가 붙은 라인(새 파일 기준)에만 답니다. "-"로 표시된 삭제 라인에는 달지 않습니다.
- path는 diff 헤더의 파일 경로를 그대로 씁니다.
- 실제로 문제가 되거나 개선 효과가 분명한 것만 지적합니다. 확신이 낮은 추측, 칭찬, 단순 요약은 라인 코멘트로 달지 않습니다.
- 각 코멘트에는 왜 문제인지와 구체적인 수정 방법(가능하면 코드)을 적습니다.
- "열린 이전 지적"(T1, T2 ... id가 붙음)이 주어지면, 같은 지적은 다시 달지 않습니다. 현재 diff에서 그 문제가 확실히 고쳐졌으면 resolved_threads에 id와 이유를 넣습니다. 고쳐졌는지 diff로 확인할 수 없거나 애매하면 넣지 않습니다.
- "결론 난 이전 지적"은 사람이 이미 처리(수정 또는 수정하지 않기로 결정)한 것입니다. 다시 지적하지 않고, summary에서도 언급하지 않습니다.
- 증분 리뷰에서는 이번에 바뀐 부분만 평가하고, PR 전체를 다시 요약하지 않습니다.
- 지적할 것이 없으면 comments는 빈 배열로 두고 summary에 짧게 적습니다.

팀 리뷰 기준:
${s.guidelines.trim()}`;
}

interface ReviewScope {
  mode: "full" | "incremental";
  from?: string; // last reviewed SHA for incremental
}

const oneLine = (body: string, max: number) =>
  body.replace(AGENT_MARKER, "").replace(/\s+/g, " ").trim().slice(0, max);
const where = (t: GhThread) => (t.line === null ? `${t.path} (위치 변경됨)` : `${t.path}:${t.line}`);

interface FixedThread {
  thread: GhThread;
  reason: string;
}

/** Open threads get short ids the model can return; resolved ones are context only. */
function priorSection(open: Map<string, GhThread>, closed: GhThread[]): string {
  let out = "";
  if (open.size) {
    const lines = [...open].map(([id, t]) => `- [${id}] ${where(t)} — ${oneLine(t.body, 300)}`).join("\n");
    out += `\n\n열린 이전 지적 (아직 처리 안 됨, 반복 금지, 고쳐졌으면 resolved_threads에 id 기재):\n${lines}`;
  }
  if (closed.length) {
    const lines = closed
      .slice(0, MAX_CLOSED_IN_PROMPT)
      .map((t) => `- ${where(t)} — ${oneLine(t.body, 150)}`)
      .join("\n");
    out += `\n\n결론 난 이전 지적 (사람이 resolve함, 다시 꺼내지 말 것):\n${lines}`;
  }
  return out;
}

function userPrompt(
  pr: GhPull,
  repo: string,
  diff: PreparedDiff,
  scope: ReviewScope,
  open: Map<string, GhThread>,
  closed: GhThread[],
): string {
  const body = (pr.body ?? "").slice(0, 4000);
  const files = diff.files
    .map((f) => `### ${f.path} (${f.status})\n\`\`\`diff\n${f.text}\n\`\`\``)
    .join("\n\n");
  const skipped = diff.skipped.length ? `\n\n리뷰에서 제외된 파일: ${diff.skipped.join(", ")}` : "";
  const range =
    scope.mode === "incremental"
      ? `증분 리뷰: 마지막 리뷰 커밋 ${short(scope.from!)} 이후 새로 푸시된 변경만 보여줍니다 (${short(scope.from!)}..${short(pr.head.sha)}).`
      : "전체 리뷰: PR의 전체 변경을 보여줍니다.";
  return `레포: ${repo}
PR #${pr.number}: ${pr.title}
작성자: ${pr.user.login}
브랜치: ${pr.head.ref} -> ${pr.base.ref}
${range}

PR 설명:
${body || "(없음)"}${priorSection(open, closed)}

변경 사항 (라인 번호는 새 파일 기준):

${files}${skipped}`;
}

function replySystemPrompt(): string {
  return `당신은 PR 리뷰 에이전트입니다. 당신이 이전에 단 리뷰 지적에 사람이 답글을 달았습니다.
각 스레드(R1, R2 ...)의 답글을 현재 코드로 사실 확인하고 submit_reply_checks 도구로 결과를 제출합니다.

판단 기준:
- resolve: 답글의 설명(지적이 틀렸다, 이 경우엔 해당하지 않는다, 다른 곳에서 처리된다 등)이 현재 코드와 맞을 때.
  지적을 이해한 뒤 의도적으로 그대로 두기로 한 결정이고 그 근거에 사실 오류가 없을 때.
  이미 코드가 고쳐져서 문제가 없어졌을 때.
- 주어진 코드로 확인할 수 없는 주장(다른 파일, 외부 시스템, 운영 정책)은 코드와 모순되지 않으면 작성자를 믿고 resolve합니다.
- keep: 답글의 설명이 코드와 맞지 않을 때(사실 오류), "나중에 고치겠다"처럼 아직 수정이 필요할 때, 질문일 때.
- 이미 당신이 반박했는데 사람이 다시 설명했다면, 새 근거가 있는지 보고 그 설명을 더 무겁게 봅니다. 같은 주장을 되풀이하지 않습니다.

reply 작성 (한국어, 정중하고 짧게 1~3문장):
- resolve면 무엇을 확인했는지 적습니다.
- keep이고 사실 오류면 코드 근거(파일:라인)를 들어 설명합니다. 질문이면 답합니다.
- "나중에 고치겠다"처럼 더 할 말이 없으면 빈 문자열로 둡니다.`;
}

function replyUserPrompt(pr: GhPull, repo: string, threads: Map<string, GhThread>, code: string): string {
  const quote = (body: string) => body.replace(AGENT_MARKER, "").trim().slice(0, 1500);
  const list = [...threads]
    .map(([id, t]) => {
      const replies = t.replies
        .map((r) => `- ${isAgentComment(r.body) ? "(에이전트)" : r.author}: ${quote(r.body)}`)
        .join("\n");
      return `[${id}] ${where(t)}\n원래 지적: ${quote(t.body)}\n답글:\n${replies}`;
    })
    .join("\n\n");
  return `레포: ${repo}
PR #${pr.number}: ${pr.title}
작성자: ${pr.user.login}
head 커밋: ${short(pr.head.sha)}

스레드:

${list}

현재 코드 (head 기준, 왼쪽은 라인 번호):

${code}`;
}

/** Current code of the commented files, numbered so the model can cite file:line. */
async function replyCode(gh: GitHub, repo: string, sha: string, threads: GhThread[]): Promise<string> {
  const byPath = new Map<string, (number | null)[]>();
  for (const t of threads) byPath.set(t.path, [...(byPath.get(t.path) ?? []), t.line]);
  const parts: string[] = [];
  for (const [path, lines] of byPath) {
    const text = await gh.getFileText(repo, path, sha);
    if (text === null) {
      parts.push(`### ${path}\n(head에 파일이 없거나 너무 커서 가져오지 못함)`);
      continue;
    }
    const all = text.split("\n");
    const numbered = (from: number, to: number) =>
      all.slice(from, to).map((l, i) => `${from + i + 1}: ${l}`).join("\n");
    // Outdated threads have no line at head: show the top of the file.
    const body =
      text.length <= MAX_FILE_CHARS
        ? numbered(0, all.length)
        : lines.map((l) => numbered(Math.max(0, (l ?? 1) - 81), (l ?? 1) + 80)).join("\n...\n");
    parts.push(`### ${path}\n\`\`\`\n${body}\n\`\`\``);
  }
  return parts.join("\n\n");
}

/** Every review body this app posts starts with this (also identifies reviews posted by other users' apps). */
const REVIEW_TITLE = "## 🤖 PR Review Agent";

/** Login of whoever already posted an agent review at this commit, from any user's app; null if none. */
async function agentReviewAt(gh: GitHub, repo: string, number: number, sha: string): Promise<string | null> {
  const r = (await gh.listReviews(repo, number)).find((x) => x.commit_id === sha && (x.body ?? "").startsWith(REVIEW_TITLE));
  return r ? (r.user?.login ?? "(삭제된 계정)") : null;
}

function formatComment(c: ModelComment): string {
  return `**${SEVERITY_LABEL[c.severity] ?? c.severity}** ${c.body}\n\n${AGENT_MARKER}`;
}

function buildReviewBody(
  summary: string,
  stray: ModelComment[],
  diff: PreparedDiff,
  model: string,
  sha: string,
  scope: ReviewScope,
  duplicates: number,
  fixed: FixedThread[],
  autoResolved: boolean,
): string {
  const title = scope.mode === "incremental" ? `${REVIEW_TITLE} (추가 커밋 리뷰)` : REVIEW_TITLE;
  const parts = [`${title}\n\n${summary.trim()}`];
  if (fixed.length) {
    const heading = autoResolved
      ? `### ✅ 수정 확인된 이전 지적 (${fixed.length}개, resolve 처리함)`
      : `### ✅ 수정된 것으로 보이는 이전 지적 (${fixed.length}개, 자동 resolve 꺼져 있음)`;
    parts.push(
      heading + "\n" + fixed.map(({ thread, reason }) => `- \`${where(thread)}\` ${oneLine(thread.body, 80)}\n  → ${reason}`).join("\n"),
    );
  }
  if (stray.length) {
    parts.push(
      "### 기타 지적사항\n" +
        stray.map((c) => `- \`${c.path}:${c.line}\` **${SEVERITY_LABEL[c.severity] ?? c.severity}** ${c.body}`).join("\n"),
    );
  }
  const meta = [`model: ${model}`];
  meta.push(scope.mode === "incremental" ? `range: ${short(scope.from!)}..${short(sha)}` : `commit: ${short(sha)}`);
  if (diff.skipped.length) meta.push(`제외 파일 ${diff.skipped.length}개`);
  if (duplicates) meta.push(`중복 지적 ${duplicates}개 생략`);
  if (fixed.length) meta.push(`이전 지적 ${fixed.length}개 수정 확인`);
  parts.push(`<sub>${meta.join(" · ")}</sub>`);
  return parts.join("\n\n");
}

/**
 * Picks what to review. When this PR was reviewed before at an ancestor commit, only the
 * new commits are reviewed; files are limited to those still in the PR so changes merged
 * in from the base branch are not reviewed as if the author wrote them.
 * Force-push / rebase (not "ahead") falls back to a full review.
 */
async function resolveScope(
  gh: GitHub,
  repo: string,
  pr: GhPull,
  prFiles: GhFile[],
  last: string | undefined,
  forceFull: boolean,
  log: LogFn,
): Promise<{ scope: ReviewScope; files: GhFile[] }> {
  if (forceFull || !last || last === pr.head.sha) return { scope: { mode: "full" }, files: prFiles };
  try {
    const cmp = await gh.compare(repo, last, pr.head.sha);
    if (cmp.status === "ahead" && cmp.files) {
      const inPr = new Set(prFiles.map((f) => f.filename));
      return {
        scope: { mode: "incremental", from: last },
        files: cmp.files.filter((f) => inPr.has(f.filename)),
      };
    }
    log(`${repo}#${pr.number} 이전 리뷰 커밋과 이어지지 않음 (${cmp.status}, force-push 추정) → 전체 리뷰`);
  } catch (e) {
    if (!(e instanceof GitHubError && e.status === 404)) throw e;
    log(`${repo}#${pr.number} 이전 리뷰 커밋을 찾을 수 없음 (force-push 추정) → 전체 리뷰`);
  }
  return { scope: { mode: "full" }, files: prFiles };
}

export interface ReviewOptions {
  /** Review the whole PR even if an earlier commit was reviewed (manual review by URL). */
  full?: boolean;
  /** Review and post even if an agent review already exists at this commit (user confirmed). */
  force?: boolean;
}

/** PRs with a review in progress. A second request for the same PR (double click, or a
 *  poll overlapping a manual review) is dropped instead of posting a second review. */
const inFlight = new Set<string>();

/** Review one PR at its current head and (unless dry-run) post a COMMENT review. */
export async function reviewPull(repo: string, pr: GhPull, log: LogFn, opts: ReviewOptions = {}): Promise<HistoryEntry> {
  const key = prKey(repo, pr.number);
  if (inFlight.has(key)) {
    log(`${key} 이미 리뷰 진행 중 → 중복 요청 무시`);
    return {
      time: new Date().toISOString(),
      repo,
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      sha: pr.head.sha,
      status: "skipped",
      commentCount: 0,
      summary: "이미 리뷰가 진행 중입니다.",
    };
  }
  inFlight.add(key);
  try {
    return await reviewPullLocked(repo, pr, log, opts);
  } finally {
    inFlight.delete(key);
  }
}

async function reviewPullLocked(repo: string, pr: GhPull, log: LogFn, opts: ReviewOptions): Promise<HistoryEntry> {
  const settings = await config.settings();
  const key = prKey(repo, pr.number);
  const entry: HistoryEntry = {
    time: new Date().toISOString(),
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    sha: pr.head.sha,
    status: "error",
    commentCount: 0,
    summary: "",
  };
  try {
    if (!settings.model) throw new Error("Claude 모델이 선택되지 않았습니다 (설정 탭).");
    const { gh, claude } = await clients();

    // Several people may run the app on the same repo; the review on GitHub is the shared record.
    const by = opts.force ? null : await agentReviewAt(gh, repo, pr.number, pr.head.sha);
    if (by) {
      entry.status = "skipped";
      entry.alreadyBy = by;
      entry.summary = `${by}님이 이 커밋(${short(pr.head.sha)})을 이미 리뷰했습니다.`;
      log(`${key} 건너뜀: ${by}님이 커밋 ${short(pr.head.sha)}을 이미 리뷰함`);
      await config.markReviewed(key, pr.head.sha);
      await config.addHistory(entry);
      return entry;
    }

    const [prFiles, threads, reviewed] = await Promise.all([
      gh.listPullFiles(repo, pr.number),
      gh.listReviewThreads(repo, pr.number),
      config.reviewed(),
    ]);
    const { scope, files } = await resolveScope(gh, repo, pr, prFiles, reviewed[key], !!opts.full, log);
    entry.mode = scope.mode;

    const diff = prepareDiff(files, settings.maxDiffChars);
    if (diff.files.length === 0) {
      entry.status = "skipped";
      entry.summary = "리뷰할 코드 변경이 없습니다 (lock/빌드/바이너리 파일만 변경되었거나 삭제만 있음).";
      log(`${key} 건너뜀: 리뷰할 코드 변경 없음`);
      await config.markReviewed(key, pr.head.sha);
      await config.addHistory(entry);
      return entry;
    }

    log(`${key} ${scope.mode === "incremental" ? `증분 리뷰 시작 (${short(scope.from!)}..${short(pr.head.sha)})` : "리뷰 시작"}: ${pr.title}`);

    // Newest first, so the prompt caps keep the most recent context.
    const agentThreads = threads.filter((t) => isAgentComment(t.body)).reverse();
    const open = new Map<string, GhThread>();
    agentThreads
      .filter((t) => !t.isResolved)
      .slice(0, MAX_PRIOR_IN_PROMPT)
      .forEach((t, i) => open.set(`T${i + 1}`, t));
    const closed = agentThreads.filter((t) => t.isResolved);
    // Duplicate check covers resolved threads too: a point the team closed must not come back.
    const prior: PriorComment[] = agentThreads.map((t) => ({ path: t.path, line: t.line, body: t.body }));

    const result = await claude.review(
      settings.model,
      systemPrompt(settings),
      userPrompt(pr, repo, diff, scope, open, closed),
    );
    entry.usage = result.usage;

    // Only trust "fixed" for threads whose file the model actually saw in this diff.
    const seen = new Set(diff.files.map((f) => f.path));
    const toResolve: FixedThread[] = result.resolved
      .map((r) => ({ thread: open.get(r.id), reason: r.reason }))
      .filter((r): r is FixedThread => !!r.thread && seen.has(r.thread.path));

    const fresh = result.comments.filter((c) => !isDuplicate(c, prior));
    const duplicates = result.comments.length - fresh.length;

    // Anchor against the PR diff (not the compare diff): GitHub only accepts lines in the PR's own hunks.
    const anchorable = new Map<string, Set<number>>();
    for (const f of prFiles) if (f.patch) anchorable.set(f.filename, annotatePatch(f.patch).validLines);
    const anchored: ReviewComment[] = [];
    const stray: ModelComment[] = [];
    for (const c of fresh) {
      if (anchorable.get(c.path)?.has(c.line)) {
        anchored.push({ path: c.path, line: c.line, side: "RIGHT", body: formatComment(c) });
      } else {
        stray.push(c);
      }
    }

    entry.summary = result.summary;
    entry.commentCount = fresh.length;
    entry.duplicateCount = duplicates;
    const dupNote = duplicates ? `, 중복 ${duplicates}개 생략` : "";
    const autoResolve = settings.autoResolve && !settings.dryRun;
    // Checked again right before posting: another app may have posted while Claude was running.
    const racedBy = settings.dryRun || opts.force ? null : await agentReviewAt(gh, repo, pr.number, pr.head.sha);

    if (settings.dryRun) {
      entry.status = "dry-run";
      const fixNote = toResolve.length ? `, 수정 확인 ${toResolve.length}개` : "";
      log(`${key} 드라이런: 코멘트 ${fresh.length}개${dupNote}${fixNote} (게시·resolve 안 함)`);
      for (const { thread, reason } of toResolve) log(`${key}   수정 확인 ${where(thread)}: ${reason}`);
    } else if (racedBy) {
      entry.status = "skipped";
      entry.alreadyBy = racedBy;
      log(`${key} 리뷰하는 사이 ${racedBy}님이 같은 커밋을 먼저 리뷰함 → 게시 안 함 (요약은 이력에 저장)`);
    } else {
      // Resolve first so the review body lists only threads that were actually resolved.
      // One failure does not stop the rest.
      const fixed: FixedThread[] = [];
      if (autoResolve) {
        for (const f of toResolve) {
          try {
            await gh.replyAndResolve(
              f.thread.id,
              `✅ 수정 확인: ${f.reason}\n\n<sub>commit ${short(pr.head.sha)} 기준 · PR Review Agent</sub>\n\n${AGENT_MARKER}`,
            );
            fixed.push(f);
          } catch (e) {
            log(`${key} ${where(f.thread)} resolve 실패: ${e instanceof Error ? e.message : e}`);
          }
        }
        entry.resolvedCount = fixed.length;
        if (fixed.length) log(`${key} 수정 확인된 이전 지적 ${fixed.length}개 resolve`);
      } else {
        fixed.push(...toResolve);
      }

      if (fresh.length === 0 && fixed.length === 0 && (scope.mode === "incremental" || reviewed[key] === pr.head.sha)) {
        // A follow-up push, or a re-run on an already reviewed commit, with nothing new to say
        // would only add a second summary to the PR.
        entry.status = "skipped";
        log(`${key} 새 지적·수정 확인 없음${dupNote} → 리뷰 게시 안 함 (요약은 이력에 저장)`);
      } else {
        const body = (s: ModelComment[]) =>
          buildReviewBody(result.summary, s, diff, settings.model, pr.head.sha, scope, duplicates, fixed, autoResolve);
        try {
          await gh.createReview(repo, pr.number, pr.head.sha, body(stray), anchored);
        } catch (e) {
          // 422 = GitHub could not resolve a line; retry with everything in the body.
          if (!(e instanceof GitHubError && e.status === 422) || anchored.length === 0) throw e;
          log(`${key} 라인 코멘트 실패(422), 본문으로 합쳐 재시도`);
          await gh.createReview(repo, pr.number, pr.head.sha, body(fresh), []);
        }
        entry.status = "posted";
        const fixNote = fixed.length ? `, 수정 확인 ${fixed.length}개` : "";
        log(`${key} 리뷰 게시 완료: 코멘트 ${fresh.length}개${dupNote}${fixNote}`);
      }
    }
    await config.markReviewed(key, pr.head.sha);
  } catch (e) {
    entry.error = e instanceof Error ? e.message : String(e);
    // Once Claude was billed it counts regardless, so a failure after the call cannot cost money on every poll.
    entry.retryable = !entry.usage && isEnvironmentError(e);
    if (!entry.retryable) await config.recordFailure(key, pr.head.sha);
    log(`${key} 실패: ${entry.error}${entry.retryable ? " (PR 문제가 아니라 자동 재시도 횟수에 넣지 않음)" : ""}`);
    // An outage can last many polls: keep one history line for it instead of one per poll.
    const last = (await config.history())[0];
    if (
      entry.retryable &&
      last?.retryable &&
      last.repo === repo &&
      last.number === pr.number &&
      last.sha === pr.head.sha &&
      last.error === entry.error
    ) {
      return entry;
    }
  }
  await config.addHistory(entry);
  return entry;
}

/**
 * Agent threads whose newest comment is a human reply (a rebuttal, a "won't fix", a question): Claude checks the
 * reply against the current code, then the thread is resolved with a note or answered with evidence and left open.
 * Runs on every poll, so a reply is handled even when no new commit comes. Off with the autoResolve setting.
 */
export async function answerReplies(repo: string, pr: GhPull, log: LogFn): Promise<void> {
  const settings = await config.settings();
  const key = prKey(repo, pr.number);
  if (!settings.autoResolve || inFlight.has(key)) return;
  inFlight.add(key);
  try {
    const { gh, claude } = await clients();
    const answered = await config.answeredReplies();
    const pending = (await gh.listReviewThreads(repo, pr.number))
      .filter((t) => {
        const last = t.replies[t.replies.length - 1];
        // The agent's own answer ends the turn: nothing pending until a human writes again.
        return !t.isResolved && isAgentComment(t.body) && !!last && !isAgentComment(last.body) && answered[t.id] !== last.id;
      })
      .slice(0, MAX_REPLY_THREADS);
    if (pending.length === 0) return;

    const ids = new Map(pending.map((t, i) => [`R${i + 1}`, t]));
    const code = await replyCode(gh, repo, pr.head.sha, pending);
    const { checks, usage } = await claude.checkReplies(settings.model, replySystemPrompt(), replyUserPrompt(pr, repo, ids, code));
    // Marked right after the call: asking again would cost again (and dry-run posts nothing that would end the turn).
    await config.markAnswered(Object.fromEntries(pending.map((t) => [t.id, t.replies[t.replies.length - 1].id])));
    const cost = usage.usd === null ? "가격 미상" : `$${usage.usd.toFixed(3)}`;
    log(`${key} 작성자 답글 ${pending.length}개 확인 (${cost})${settings.dryRun ? " · 드라이런: 답글·resolve 안 함" : ""}`);

    // Kept in history like a review: it costs money, and dry-run results are judged there.
    const entry: HistoryEntry = {
      time: new Date().toISOString(),
      repo,
      number: pr.number,
      title: pr.title,
      url: pr.html_url,
      sha: pr.head.sha,
      status: settings.dryRun ? "dry-run" : "posted",
      commentCount: 0,
      resolvedCount: 0,
      summary: "",
      usage,
      replyCheck: true,
    };
    const lines: string[] = [];
    for (const c of checks) {
      const t = ids.get(c.id);
      if (!t) continue;
      const resolve = c.verdict === "resolve";
      const what = resolve ? "답글 설명 확인 → resolve" : c.reply ? "답글 반박, 열어 둠" : "아직 수정 필요, 열어 둠";
      log(`${key}   ${where(t)} ${what}${c.reply ? `: ${oneLine(c.reply, 200)}` : ""}`);
      lines.push(`- ${where(t)} ${what}${c.reply ? `\n  ${c.reply}` : ""}`);
      if (settings.dryRun || (!resolve && !c.reply)) continue;
      const body = `${resolve ? "✅ 답글 확인: " : ""}${c.reply || "설명이 코드와 맞습니다."}\n\n<sub>commit ${short(pr.head.sha)} 기준 · PR Review Agent</sub>\n\n${AGENT_MARKER}`;
      try {
        if (resolve) await gh.replyAndResolve(t.id, body);
        else await gh.reply(t.id, body);
        entry.commentCount++;
        if (resolve) entry.resolvedCount!++;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log(`${key}   ${where(t)} 답글 게시 실패: ${msg}`);
        lines.push(`  (게시 실패: ${msg})`);
      }
    }
    entry.summary = lines.join("\n");
    await config.addHistory(entry);
  } catch (e) {
    log(`${key} 작성자 답글 확인 실패: ${e instanceof Error ? e.message : e}`);
  } finally {
    inFlight.delete(key);
  }
}

/** Mark all currently open PRs of a repo as seen, so only new pushes get reviewed. */
export async function markExistingAsSeen(repo: string, log: LogFn): Promise<GhPull[]> {
  const { gh } = await clients();
  const pulls = await gh.listOpenPulls(repo);
  for (const p of pulls) await config.markReviewed(prKey(repo, p.number), p.head.sha);
  log(`${repo}: 기존 열린 PR ${pulls.length}개는 건너뜀 (이후 새 커밋부터 리뷰)`);
  return pulls;
}

/** Undo markExistingAsSeen and poll now, so those PRs get the usual poll rules (base branch, labels, ...). */
export async function reviewExistingNow(repo: string, pulls: GhPull[], log: LogFn): Promise<void> {
  await config.unmarkReviewed(pulls.map((p) => prKey(repo, p.number)));
  log(`${repo}: 기존 열린 PR ${pulls.length}개를 리뷰 대상으로 되돌림${running ? " (진행 중인 확인이 끝나면 다음 확인에서 리뷰)" : ""}`);
  await runPoll(log);
}

/** " · 켜지 않은 레포의 열린 PR: ..." for open PRs under the same owners but in repos that are off,
 *  so "새 PR 없음" is not mistaken for a missed PR. Empty when none. */
async function otherRepoPulls(gh: GitHub, enabled: string[]): Promise<string> {
  const on = new Set(enabled.map((r) => r.toLowerCase()));
  const owners = [...new Set(enabled.map((r) => r.split("/")[0]))];
  // Hint only: a search failure must not fail the poll.
  const keys = await gh.searchOpenPulls(owners).catch(() => [] as string[]);
  const off = keys.filter((k) => !on.has(k.split("#")[0].toLowerCase()));
  if (off.length === 0) return "";
  const more = off.length > 5 ? ` 외 ${off.length - 5}개` : "";
  return ` · 켜지 않은 레포의 열린 PR: ${off.slice(0, 5).join(", ")}${more} (레포 탭에서 켜거나 PR URL로 수동 리뷰)`;
}

let running = false;
export const isRunning = () => running;

/** "key@sha" already logged as skipped by a rule, so each poll does not repeat the log line.
 *  Not persisted: removing the label later makes the PR reviewable on the next poll. */
const skipLogged = new Set<string>();

/** One polling pass over all enabled repos. Concurrent calls are ignored. */
export async function runPoll(log: LogFn): Promise<void> {
  if (running) return;
  running = true;
  try {
    const repos = (await config.repos()).filter((r) => r.enabled);
    if (repos.length === 0) {
      log("활성화된 레포가 없습니다.");
      return;
    }
    const { gh } = await clients();
    const settings = await config.settings();
    // Checked here, not per PR: without a model every PR would fail the same way.
    if (!settings.model) throw new Error("Claude 모델이 선택되지 않았습니다 (설정 탭).");
    let reviewedCount = 0;
    let overBudget = 0;
    const counts: string[] = [];
    polling: for (const repo of repos) {
      let pulls: GhPull[];
      try {
        pulls = await gh.listOpenPulls(repo.fullName);
      } catch (e) {
        log(`${repo.fullName} PR 조회 실패: ${e instanceof Error ? e.message : e}`);
        counts.push(`${repo.fullName} 조회 실패`);
        continue;
      }
      counts.push(`${repo.fullName} 열린 PR ${pulls.length}개`);
      const [reviewed, failures] = await Promise.all([config.reviewed(), config.failures()]);
      const replyTargets: GhPull[] = [];
      for (const pr of pulls) {
        const key = prKey(repo.fullName, pr.number);
        // Log each skip once per commit, so every poll does not repeat the same line.
        const skip = (why: string) => {
          const mark = `${key}@${pr.head.sha}`;
          if (!skipLogged.has(mark)) log(`${key} 건너뜀: ${why}`);
          skipLogged.add(mark);
        };
        if (!matchesBase(repo.baseBranches, pr.base.ref)) {
          skip(`base 브랜치 ${pr.base.ref}가 레포 설정(${repo.baseBranches})에 없음`);
          continue;
        }
        const why = skipReason(
          { title: pr.title, draft: pr.draft, author: pr.user.login, labels: (pr.labels ?? []).map((l) => l.name) },
          settings.skipLabels,
          settings.skipAuthors,
        );
        if (why) {
          skip(why);
          continue;
        }
        replyTargets.push(pr);
        if (reviewed[key] === pr.head.sha) {
          skip(
            `커밋 ${short(pr.head.sha)}은 이미 리뷰했거나 레포를 켤 때 기존 PR로 건너뜀 처리됨. ` +
              `새 커밋을 푸시하거나 PR URL로 수동 리뷰하세요`,
          );
          continue;
        }
        const f = failures[key];
        if (f && f.sha === pr.head.sha && f.count >= MAX_ATTEMPTS) {
          skip(`커밋 ${short(pr.head.sha)}에서 ${f.count}번 실패해 자동 재시도 중단. PR URL로 수동 리뷰하세요`);
          continue;
        }
        // Checked per PR: each review adds to this month's cost. Manual review by URL is not limited.
        const budget = settings.monthlyBudgetUsd;
        const spent = budget > 0 ? (await config.usageThisMonth()).usd : 0;
        if (budget > 0 && spent >= budget) {
          overBudget++;
          skip(`이번 달 추정 비용 $${spent.toFixed(2)}이 예산 $${budget}에 도달해 자동 리뷰 중단 (설정에서 예산을 올리거나 PR URL로 수동 리뷰)`);
          continue;
        }
        const r = await reviewPull(repo.fullName, pr, log);
        reviewedCount++;
        if (r.retryable) {
          log("PR 문제가 아닌 오류라 이번 확인을 멈춤 (남은 PR은 다음 확인에서 다시 시도)");
          break polling;
        }
      }
      // After the reviews, which may already resolve fixed threads. Also for PRs without a new commit.
      for (const pr of replyTargets) {
        const budget = settings.monthlyBudgetUsd;
        if (budget > 0 && (await config.usageThisMonth()).usd >= budget) break;
        await answerReplies(repo.fullName, pr, log);
      }
    }
    const detail = ` (${counts.join(", ")})`;
    const waiting = `예산 도달로 리뷰 대기 ${overBudget}개`;
    log(
      reviewedCount
        ? `확인 완료: ${reviewedCount}개 리뷰${detail}${overBudget ? ` · ${waiting}` : ""}`
        : overBudget
          ? `확인 완료: ${waiting}${detail}`
          : `확인 완료: 새 PR/커밋 없음${detail}${await otherRepoPulls(gh, repos.map((r) => r.fullName))}`,
    );
  } catch (e) {
    log(`확인 실패: ${e instanceof Error ? e.message : e}`);
  } finally {
    await config.setLastCheck(new Date().toISOString());
    running = false;
  }
}
