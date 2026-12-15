// oxlint-disable effecttsgo/node-builtin-import -- receiver local script/git/asset_guard subprocess runner
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  commentOnLinearIssue,
  fetchLinearIssue,
  isParentReadyForAcceptance,
  moveUnblockedDownstreamToTodo,
  setLinearIssueState,
  updateLinearIssueStateAndLabels,
} from "./linearClient.ts";
import { resolveRepoForText } from "./matcher.ts";
import type { ReceiverSecrets } from "./ruleStore.ts";
import type { NormalizedEvent, ReceiverReposConfig, ReceiverScriptAction } from "./types.ts";

export interface ScriptActionResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly fallbackCloud?: boolean;
}

const SHA_RE = /^[a-f0-9]{40}$/;

const extractPushRange = (
  event: NormalizedEvent,
): { readonly before: string; readonly after: string } | null => {
  const directBefore = event.gitlab?.before ?? "";
  const directAfter = event.gitlab?.after ?? "";
  if (SHA_RE.test(directBefore) && SHA_RE.test(directAfter)) {
    return { before: directBefore, after: directAfter };
  }
  let payload: unknown = event.rawPayload;
  for (let i = 0; i < 4; i++) {
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch {
        break;
      }
    } else if (payload && typeof payload === "object") {
      const rec = payload as Record<string, unknown>;
      if ("before" in rec || "after" in rec) {
        const before = String(rec.before ?? "").trim();
        const after = String(rec.after ?? "").trim();
        if (SHA_RE.test(before) && SHA_RE.test(after)) {
          return { before, after };
        }
        break;
      }
      const nextKey = ["event", "body", "webhook_data", "data", "payload"].find((k) => k in rec);
      if (!nextKey) break;
      payload = rec[nextKey];
    } else {
      break;
    }
  }
  return null;
};

export const runAssetGuardSync = (event: NormalizedEvent): ScriptActionResult => {
  const repoPath = "/Users/wjai/repos/unity-game-template";
  const guardScript = NodePath.join(repoPath, "ops/devin/asset_guard.py");
  if (!NodeFS.existsSync(guardScript)) {
    return { ok: false, fallbackCloud: true, summary: "asset_guard.py not found locally" };
  }
  const range = extractPushRange(event);
  if (!range || range.before === range.after || range.before === "0".repeat(40)) {
    return { ok: false, fallbackCloud: true, summary: "invalid_push_range" };
  }
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-asset-guard-"));
  try {
    const hasAfter = NodeChildProcess.spawnSync(
      "git",
      ["-C", repoPath, "cat-file", "-e", `${range.after}^{commit}`],
      { timeout: 2000 },
    );
    if (hasAfter.status !== 0) {
      NodeChildProcess.spawnSync("git", ["-C", repoPath, "fetch", "origin", "master"], {
        timeout: 5000,
      });
    }
    const outPath = NodePath.join(tmpDir, "receipt.json");
    const proc = NodeChildProcess.spawnSync(
      "/opt/homebrew/bin/python3",
      [
        "-I",
        guardScript,
        "--repo",
        repoPath,
        "--project-id",
        "310",
        "--before",
        range.before,
        "--after",
        range.after,
        "--output",
        outPath,
      ],
      { timeout: 6000, encoding: "utf8" },
    );
    if (proc.status === 0 && NodeFS.existsSync(outPath)) {
      const receipt = JSON.parse(NodeFS.readFileSync(outPath, "utf8")) as { status?: string };
      if (receipt.status === "clean") {
        return {
          ok: true,
          summary: `clean (${range.before.slice(0, 8)}..${range.after.slice(0, 8)})`,
        };
      }
    }
    return {
      ok: false,
      fallbackCloud: true,
      summary: `findings_or_error (rc=${proc.status ?? -1})`,
    };
  } catch (err) {
    return {
      ok: false,
      fallbackCloud: true,
      summary: `scan_error:${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  }
};

const sendDingTalkMarkdown = async (
  webhookUrl: string,
  title: string,
  text: string,
): Promise<boolean> => {
  // oxlint-disable-next-line effecttsgo/global-fetch -- standalone DingTalk webhook client
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "markdown",
      markdown: { title, text },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  return res.ok;
};

const readDingTalkDedupe = (dedupeFile?: string): Record<string, string> => {
  if (!dedupeFile || !NodeFS.existsSync(dedupeFile)) return {};
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(dedupeFile, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
};

const recordDingTalkDedupe = (
  dedupeFile: string | undefined,
  key: string,
  timestampIso: string,
): void => {
  if (!dedupeFile) return;
  try {
    const current = readDingTalkDedupe(dedupeFile);
    current[key] = timestampIso;
    NodeFS.mkdirSync(NodePath.dirname(dedupeFile), { recursive: true });
    const tmp = `${dedupeFile}.tmp`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tmp, dedupeFile);
  } catch {
    // Non-fatal: in-memory idempotency still guards short-term retries.
  }
};

export interface GitLabMrRef {
  readonly projectPath: string;
  readonly iid: number;
}

const GITLAB_MR_URL_RE =
  /http:\/\/192\.168\.0\.11\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\/-)?\/merge_requests\/(\d+)/g;
const REVIEW_APPROVE_RE =
  /预审通过|评审结论[：:]\s*\*?\*?Approve|Review\s*@[\w.-]+\s*[：:—–-]\s*\*?\*?Approve|结论[：:]\s*\*?\*?Approve/i;
const REVIEW_REJECT_RE =
  /评审结论[：:]\s*\*?\*?(?:Request\s*Changes|退回|需返工|不通过)|Review\s*@[\w.-]+\s*[：:—–-]\s*\*?\*?Request\s*Changes|结论[：:]\s*\*?\*?(?:Request\s*Changes|退回|需返工)/i;

export const extractGitLabMrRefs = (text: string): ReadonlyArray<GitLabMrRef> => {
  const seen = new Set<string>();
  const refs: Array<GitLabMrRef> = [];
  for (const match of text.matchAll(GITLAB_MR_URL_RE)) {
    const projectPath = match[1];
    const iid = Number(match[2]);
    if (!projectPath || !Number.isFinite(iid)) continue;
    const key = `${projectPath}#${iid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ projectPath, iid });
  }
  return refs;
};

export const hasLatestReviewApproval = (
  comments: ReadonlyArray<{ readonly body: string; readonly createdAt: string }>,
): boolean => {
  const ordered = [...comments].toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  let approved = false;
  for (const comment of ordered) {
    if (REVIEW_REJECT_RE.test(comment.body)) {
      approved = false;
    } else if (REVIEW_APPROVE_RE.test(comment.body)) {
      approved = true;
    }
  }
  return approved;
};

const gitlabApiFetch = async <T>(
  gitlabBase: string,
  token: string,
  path: string,
  init?: { readonly method?: string; readonly body?: Record<string, unknown> },
): Promise<{ readonly ok: boolean; readonly status: number; readonly data?: T }> => {
  const url = `${gitlabBase.replace(/\/+$/u, "")}/api/v4${path}`;
  // oxlint-disable-next-line effecttsgo/global-fetch -- standalone internal GitLab REST client
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    headers: {
      "PRIVATE-TOKEN": token,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  let data: T | undefined = undefined;
  try {
    data = (await res.json()) as T;
  } catch {
    // Non-JSON response body.
  }
  return { ok: res.ok, status: res.status, ...(data !== undefined ? { data } : {}) };
};

export const runReviewAutoMerge = async (
  event: NormalizedEvent,
  secrets: ReceiverSecrets,
  gitlabBase = "http://192.168.0.11",
): Promise<ScriptActionResult> => {
  const linearAuth = event.linearAuth ?? secrets.linear_api_key;
  const issueRef = event.issue?.id ?? event.issue?.identifier ?? event.gitlab?.issueKey;
  if (!issueRef) {
    return { ok: true, summary: "skipped:no_issue_key" };
  }
  if (!linearAuth) {
    return { ok: false, summary: "missing linear auth" };
  }

  const info = await fetchLinearIssue(linearAuth, issueRef);
  if (!info || info.archived) {
    return { ok: true, summary: "skipped:issue_not_found_or_archived" };
  }
  const { issue, comments } = info;
  if (["completed", "canceled"].includes(issue.stateType)) {
    return { ok: true, summary: `skipped:terminal_state:${issue.stateName}` };
  }
  if (issue.stateName === "Blocked" || issue.labels.includes("!git-permission-denied")) {
    return { ok: true, summary: "skipped:blocked_or_permission_denied" };
  }
  if (!issue.labels.includes("!review")) {
    return { ok: true, summary: "skipped:not_in_review" };
  }
  if (!hasLatestReviewApproval(comments)) {
    return { ok: true, summary: "waiting:no_approve_comment" };
  }
  if (!issue.labels.includes("!milestone-auto") && !issue.labels.includes("!accepted")) {
    return { ok: true, summary: "waiting:manual_accepted" };
  }

  const textBlob = [issue.description, ...comments.map((c) => c.body)].join("\n");
  const mrRefs = [...extractGitLabMrRefs(textBlob)];
  if (
    event.gitlab?.projectPath &&
    event.gitlab.mrIid !== undefined &&
    !mrRefs.some(
      (r) => r.projectPath === event.gitlab?.projectPath && r.iid === event.gitlab?.mrIid,
    )
  ) {
    mrRefs.push({ projectPath: event.gitlab.projectPath, iid: event.gitlab.mrIid });
  }

  if (mrRefs.length === 0) {
    await updateLinearIssueStateAndLabels(linearAuth, issue.id, {
      stateName: "Done",
      removeLabels: ["!review", "!finished", "!running"],
    });
    return { ok: true, summary: "closed_without_mr" };
  }

  const gitlabToken = secrets.gitlab_token;
  if (!gitlabToken) {
    return { ok: false, summary: "missing_gitlab_token" };
  }

  const mergedLabels: Array<string> = [];
  for (const mrRef of mrRefs) {
    const encodedProject = encodeURIComponent(mrRef.projectPath);
    const mrRes = await gitlabApiFetch<{
      readonly iid: number;
      readonly state: string;
      readonly title: string;
      readonly sha?: string;
      readonly web_url?: string;
    }>(gitlabBase, gitlabToken, `/projects/${encodedProject}/merge_requests/${mrRef.iid}`);
    if (!mrRes.ok || !mrRes.data) {
      return {
        ok: false,
        summary: `gitlab_mr_fetch_failed:${mrRef.projectPath}!${mrRef.iid}:HTTP_${mrRes.status}`,
      };
    }
    const mr = mrRes.data;
    if (mr.state === "merged") {
      mergedLabels.push(`${mrRef.projectPath}!${mrRef.iid}`);
      continue;
    }
    if (mr.state !== "opened") {
      return {
        ok: true,
        summary: `skipped:mr_state_${mr.state}:${mrRef.projectPath}!${mrRef.iid}`,
      };
    }

    if (mr.sha) {
      const pipeRes = await gitlabApiFetch<
        ReadonlyArray<{ readonly id: number; readonly status: string; readonly web_url?: string }>
      >(
        gitlabBase,
        gitlabToken,
        `/projects/${encodedProject}/pipelines?sha=${encodeURIComponent(mr.sha)}&per_page=5`,
      );
      const latest = pipeRes.ok && Array.isArray(pipeRes.data) ? pipeRes.data[0] : undefined;
      if (latest) {
        if (
          ["running", "pending", "created", "waiting_for_resource", "preparing"].includes(
            latest.status,
          )
        ) {
          return {
            ok: true,
            summary: `waiting:ci_${latest.status}:${mrRef.projectPath}!${mrRef.iid}`,
          };
        }
        if (["failed", "canceled"].includes(latest.status)) {
          await updateLinearIssueStateAndLabels(linearAuth, issue.id, {
            addLabels: ["!implement"],
            removeLabels: ["!review", "!finished", "!running"],
          });
          await commentOnLinearIssue(
            linearAuth,
            issue.id,
            `【自动合单拦截】MR ${mr.web_url ?? `!${mrRef.iid}`} 对应最新提交 \`${mr.sha.slice(0, 8)}\` 的 CI 状态为 \`${latest.status}\`${latest.web_url ? `（${latest.web_url}）` : ""}，已自动退回 \`!implement\` 修复。`,
          );
          return {
            ok: true,
            summary: `returned_to_implement:ci_${latest.status}:${mrRef.projectPath}!${mrRef.iid}`,
          };
        }
      }
    }

    if (/^(?:WIP|Draft):\s*/i.test(mr.title)) {
      const cleanTitle = mr.title.replace(/^(?:WIP|Draft):\s*/i, "").trim();
      await gitlabApiFetch(
        gitlabBase,
        gitlabToken,
        `/projects/${encodedProject}/merge_requests/${mrRef.iid}`,
        {
          method: "PUT",
          body: { title: cleanTitle },
        },
      );
    }

    const mergeRes = await gitlabApiFetch<{ readonly state?: string }>(
      gitlabBase,
      gitlabToken,
      `/projects/${encodedProject}/merge_requests/${mrRef.iid}/merge`,
      {
        method: "PUT",
        body: {
          ...(mr.sha ? { sha: mr.sha } : {}),
          should_remove_source_branch: false,
        },
      },
    );
    if (!mergeRes.ok) {
      if (mergeRes.status === 401 || mergeRes.status === 403) {
        return {
          ok: false,
          summary: `gitlab_merge_forbidden:${mrRef.projectPath}!${mrRef.iid}:HTTP_${mergeRes.status}`,
        };
      }
      return {
        ok: true,
        summary: `waiting:mr_not_mergeable:${mrRef.projectPath}!${mrRef.iid}:HTTP_${mergeRes.status}`,
      };
    }
    mergedLabels.push(`${mrRef.projectPath}!${mrRef.iid}`);
  }

  await updateLinearIssueStateAndLabels(linearAuth, issue.id, {
    stateName: "Done",
    removeLabels: ["!review", "!finished", "!running"],
  });
  return { ok: true, summary: `merged_and_closed:${mergedLabels.join(",")}` };
};

export const buildReviewPrefetchContext = async (params: {
  readonly linearAuth: string;
  readonly issueRef: string;
  readonly gitlabToken?: string;
  readonly gitlabBase?: string;
}): Promise<string | null> => {
  try {
    const info = await fetchLinearIssue(params.linearAuth, params.issueRef);
    if (!info || info.archived) return null;
    const { issue, comments, children } = info;
    const lines: Array<string> = [
      "## 预取评审上下文（T3 Code 0 模型自动收集，避免重复调 API 查基础信息）",
      `- 工单：${issue.identifier}｜状态：\`${issue.stateName}\`｜标签：${issue.labels.join(", ") || "无"}${issue.parentIdentifier ? `｜父单：${issue.parentIdentifier}` : ""}`,
    ];
    if (issue.description.trim()) {
      lines.push(`- 工单正文摘要：\n${issue.description.trim().slice(0, 1000)}`);
    }
    if (children && children.length > 0) {
      lines.push(
        `- 子单状态（${children.length}）：\n${children.map((c) => `  - ${c.identifier} [${c.stateName}] ${c.title}`).join("\n")}`,
      );
    }
    const recentComments = [...comments]
      .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-3);
    if (recentComments.length > 0) {
      lines.push(
        `- 最近评论（${recentComments.length}）：\n${recentComments
          .map((c) => `  - [${c.createdAt}] ${c.body.trim().slice(0, 450).replaceAll("\n", " ")}`)
          .join("\n")}`,
      );
    }

    const textBlob = [issue.description, ...comments.map((c) => c.body)].join("\n");
    const mrRefs = extractGitLabMrRefs(textBlob).slice(-2);
    if (mrRefs.length > 0 && params.gitlabToken) {
      const glBase = params.gitlabBase ?? "http://192.168.0.11";
      const mrSummaries: Array<string> = [];
      for (const mrRef of mrRefs) {
        const enc = encodeURIComponent(mrRef.projectPath);
        const mrRes = await gitlabApiFetch<{
          readonly iid: number;
          readonly state: string;
          readonly title: string;
          readonly source_branch?: string;
          readonly target_branch?: string;
          readonly sha?: string;
          readonly merge_status?: string;
          readonly work_in_progress?: boolean;
          readonly web_url?: string;
        }>(glBase, params.gitlabToken, `/projects/${enc}/merge_requests/${mrRef.iid}`);
        if (!mrRes.ok || !mrRes.data) continue;
        const mr = mrRes.data;
        let pipeText = "unknown";
        if (mr.sha) {
          const pipeRes = await gitlabApiFetch<
            ReadonlyArray<{ readonly id: number; readonly status: string }>
          >(
            glBase,
            params.gitlabToken,
            `/projects/${enc}/pipelines?sha=${encodeURIComponent(mr.sha)}&per_page=3`,
          );
          const latest = pipeRes.ok && Array.isArray(pipeRes.data) ? pipeRes.data[0] : undefined;
          if (latest) pipeText = `#${latest.id} (${latest.status})`;
        }
        const changesRes = await gitlabApiFetch<{
          readonly changes?: ReadonlyArray<{ readonly new_path?: string }>;
        }>(glBase, params.gitlabToken, `/projects/${enc}/merge_requests/${mrRef.iid}/changes`);
        const files = (changesRes.ok ? (changesRes.data?.changes ?? []) : [])
          .map((c) => c.new_path)
          .filter((p): p is string => Boolean(p));
        mrSummaries.push(
          `  - ${mr.web_url ?? `${mrRef.projectPath}!${mr.iid}`} | state=${mr.state} | ${mr.source_branch ?? "?"} -> ${mr.target_branch ?? "?"} | HEAD=${(mr.sha ?? "").slice(0, 8)} | CI=${pipeText} | files(${files.length}): ${files.slice(0, 15).join(", ")}${files.length > 15 ? " ..." : ""}`,
        );
      }
      if (mrSummaries.length > 0) {
        lines.push(`- 关联 GitLab MR 实况：\n${mrSummaries.join("\n")}`);
      }
    }
    return lines.join("\n");
  } catch {
    return null;
  }
};

export const isTimedOutDeliveryAlreadyCompleted = (
  ruleId: string,
  startedAtIso: string,
  latest: {
    readonly stateName: string;
    readonly stateType: string;
    readonly labels: ReadonlyArray<string>;
    readonly comments: ReadonlyArray<{ readonly body: string; readonly createdAt: string }>;
  },
): boolean => {
  if (latest.stateType === "completed" || latest.stateType === "canceled") {
    return true;
  }
  if (latest.stateName === "Blocked") {
    return true;
  }
  if (ruleId === "local-review") {
    if (!latest.labels.includes("!review")) {
      return true;
    }
    const newComments = latest.comments.filter((c) => c.createdAt >= startedAtIso);
    return newComments.length > 0 && hasLatestReviewApproval(latest.comments);
  }
  if (ruleId === "delegate-plan") {
    return !latest.labels.includes("!plan");
  }
  if (ruleId === "delegate-implement" || ruleId === "delegate-implement-art") {
    return !latest.labels.includes("!implement");
  }
  if (ruleId === "delegate-triage") {
    return !latest.labels.includes("!triage");
  }
  return false;
};

export const parentIntegrationBranchName = (parentIdentifier: string): string =>
  `integration/${parentIdentifier.trim().toLowerCase()}`;

export const ensureGitLabIntegrationBranch = async (
  gitlabBase: string,
  gitlabToken: string,
  projectPath: string,
  branchName: string,
  defaultBranch = "master",
): Promise<{ readonly ok: boolean; readonly created: boolean }> => {
  const encodedProject = encodeURIComponent(projectPath);
  const encodedBranch = encodeURIComponent(branchName);
  const existing = await gitlabApiFetch<{ readonly name?: string }>(
    gitlabBase,
    gitlabToken,
    `/projects/${encodedProject}/repository/branches/${encodedBranch}`,
  );
  if (existing.ok) {
    return { ok: true, created: false };
  }
  const created = await gitlabApiFetch<{ readonly name?: string }>(
    gitlabBase,
    gitlabToken,
    `/projects/${encodedProject}/repository/branches`,
    {
      method: "POST",
      body: { branch: branchName, ref: defaultBranch },
    },
  );
  return { ok: created.ok, created: created.ok };
};

export const ensureGitLabParentIntegrationMr = async (
  gitlabBase: string,
  gitlabToken: string,
  projectPath: string,
  params: {
    readonly parentIdentifier: string;
    readonly parentTitle: string;
    readonly parentUrl?: string;
    readonly branchName: string;
    readonly defaultBranch: string;
  },
): Promise<{
  readonly status: "created" | "existing" | "no_integration_branch" | "no_commits_ahead" | "error";
  readonly mrUrl?: string;
  readonly mrIid?: number;
}> => {
  const encodedProject = encodeURIComponent(projectPath);
  const encodedBranch = encodeURIComponent(params.branchName);
  const branchRes = await gitlabApiFetch<{ readonly name?: string }>(
    gitlabBase,
    gitlabToken,
    `/projects/${encodedProject}/repository/branches/${encodedBranch}`,
  );
  if (!branchRes.ok) {
    return { status: "no_integration_branch" };
  }

  const listRes = await gitlabApiFetch<
    ReadonlyArray<{ readonly iid: number; readonly web_url?: string }>
  >(
    gitlabBase,
    gitlabToken,
    `/projects/${encodedProject}/merge_requests?state=opened&source_branch=${encodedBranch}&target_branch=${encodeURIComponent(params.defaultBranch)}`,
  );
  if (listRes.ok && Array.isArray(listRes.data) && listRes.data.length > 0) {
    const existing = listRes.data[0]!;
    return {
      status: "existing",
      ...(existing.web_url ? { mrUrl: existing.web_url } : {}),
      mrIid: existing.iid,
    };
  }

  const cmpRes = await gitlabApiFetch<{ readonly commits?: ReadonlyArray<unknown> }>(
    gitlabBase,
    gitlabToken,
    `/projects/${encodedProject}/repository/compare?from=${encodeURIComponent(params.defaultBranch)}&to=${encodedBranch}`,
  );
  if (cmpRes.ok && (!cmpRes.data?.commits || cmpRes.data.commits.length === 0)) {
    return { status: "no_commits_ahead" };
  }

  const createRes = await gitlabApiFetch<{ readonly iid: number; readonly web_url?: string }>(
    gitlabBase,
    gitlabToken,
    `/projects/${encodedProject}/merge_requests`,
    {
      method: "POST",
      body: {
        source_branch: params.branchName,
        target_branch: params.defaultBranch,
        title: `${params.parentIdentifier} ${params.parentTitle}`.trim(),
        description: [
          "父单集成分支总 MR（由 T3 Code 自动创建）。",
          ...(params.parentUrl ? [`- Linear: ${params.parentUrl}`] : []),
          `- 集成分支: \`${params.branchName}\` → \`${params.defaultBranch}\``,
        ].join("\n"),
        remove_source_branch: true,
      },
    },
  );
  if (!createRes.ok || !createRes.data) {
    return { status: "error" };
  }
  return {
    status: "created",
    ...(createRes.data.web_url ? { mrUrl: createRes.data.web_url } : {}),
    mrIid: createRes.data.iid,
  };
};

export const executeScriptAction = async (
  action: ReceiverScriptAction,
  event: NormalizedEvent,
  secrets: ReceiverSecrets,
  options?: {
    readonly dedupeFile?: string;
    readonly nowIso?: string;
    readonly reposConfig?: ReceiverReposConfig;
  },
): Promise<ScriptActionResult> => {
  const linearAuth = event.linearAuth ?? secrets.linear_api_key;
  const issueRef = event.issue?.id ?? event.issue?.identifier;

  const scriptName = action.script ?? (action as { readonly kind?: string }).kind;

  switch (scriptName) {
    case "asset_guard":
      return runAssetGuardSync(event);

    case "linear_set_in_progress": {
      if (!linearAuth || !issueRef) {
        return { ok: false, summary: "missing linear auth or issue ref" };
      }
      const res = await setLinearIssueState(linearAuth, issueRef, "In Progress");
      return { ok: true, summary: res.detail };
    }

    case "linear_downstream_todo": {
      if (!linearAuth || !issueRef) {
        return { ok: false, summary: "missing linear auth or issue ref" };
      }
      const moved = await moveUnblockedDownstreamToTodo(linearAuth, issueRef);
      return {
        ok: true,
        summary: moved.length > 0 ? `moved_to_todo:${moved.join(",")}` : "no_unblocked_downstream",
      };
    }

    case "linear_parent_enter_review": {
      if (!linearAuth || !issueRef) {
        return { ok: false, summary: "missing linear auth or issue ref" };
      }
      const check = await isParentReadyForAcceptance(linearAuth, issueRef);
      if (!check.ready || !check.parentId || !check.parentIdentifier) {
        return { ok: true, summary: `skipped:${check.reason}` };
      }
      if (check.parentStateName === "Blocked") {
        return { ok: true, summary: `skipped:parent_blocked:${check.parentIdentifier}` };
      }
      if (check.parentLabels?.includes("!review")) {
        return { ok: true, summary: `skipped:parent_already_in_review:${check.parentIdentifier}` };
      }

      let mrSummary = "";
      if (options?.reposConfig && secrets.gitlab_token) {
        const parentText = `${check.parentTitle ?? ""}\n${check.parentDescription ?? ""}`;
        const repo = resolveRepoForText(parentText, options.reposConfig);
        if (repo) {
          const branchName = parentIntegrationBranchName(check.parentIdentifier);
          const defaultBranch = repo.default_branch ?? "master";
          const mrRes = await ensureGitLabParentIntegrationMr(
            options.reposConfig.gitlab_base,
            secrets.gitlab_token,
            repo.gitlab_path,
            {
              parentIdentifier: check.parentIdentifier,
              parentTitle: check.parentTitle ?? check.parentIdentifier,
              ...(check.parentUrl ? { parentUrl: check.parentUrl } : {}),
              branchName,
              defaultBranch,
            },
          );
          if (mrRes.status === "created" && mrRes.mrUrl) {
            await commentOnLinearIssue(
              linearAuth,
              check.parentId,
              `【父单集成总 MR】${mrRes.mrUrl}\n全部子单已终态，已自动创建集成分支总 MR（\`${branchName}\` → \`${defaultBranch}\`）并切入 \`!review\` 整体验收。`,
            );
            mrSummary = `:mr_created!${mrRes.mrIid ?? ""}`;
          } else if (mrRes.status === "existing" && mrRes.mrIid !== undefined) {
            mrSummary = `:mr_existing!${mrRes.mrIid}`;
          }
        }
      }

      const shouldMoveInProgress =
        check.parentStateName === "Todo" || check.parentStateName === "Backlog";
      const ok = await updateLinearIssueStateAndLabels(linearAuth, check.parentId, {
        ...(shouldMoveInProgress ? { stateName: "In Progress" } : {}),
        addLabels: ["!review"],
        removeLabels: ["!plan", "!implement", "!triage", "!running", "!finished"],
      });
      return {
        ok,
        summary: ok
          ? `parent_entered_review:${check.parentIdentifier}${mrSummary}`
          : `parent_update_failed:${check.parentIdentifier}`,
      };
    }

    case "review_auto_merge":
      return runReviewAutoMerge(event, secrets);

    case "dingtalk_notify": {
      const webhookUrl = secrets.dingtalk_webhook_url;
      if (!webhookUrl) {
        return { ok: false, summary: "missing DINGTALK_WEBHOOK_URL" };
      }
      const issue = event.issue;
      if (!issue) return { ok: false, summary: "missing issue payload" };

      const isManualAcceptance =
        issue.labels.includes("!review") &&
        !issue.labels.includes("!accepted") &&
        !issue.labels.includes("!milestone-auto");
      const dedupeKey = `${issue.identifier}:${issue.stateName}:${isManualAcceptance ? "accept" : "blocked"}`;
      const seen = readDingTalkDedupe(options?.dedupeFile);
      if (dedupeKey in seen) {
        return { ok: true, summary: "deduped_persistent" };
      }

      if (linearAuth) {
        try {
          const full = await fetchLinearIssue(linearAuth, issue.id);
          if (!isManualAcceptance && full && full.issue.stateName !== "Blocked") {
            return { ok: true, summary: `skipped:state_now_${full.issue.stateName}` };
          }
          if (isManualAcceptance && full && !hasLatestReviewApproval(full.comments)) {
            return { ok: true, summary: "skipped:review_not_approved_yet" };
          }
          const alreadyNotified = full?.comments.some((c) => c.body.includes("已发过钉钉提醒"));
          if (alreadyNotified) {
            recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
            return { ok: true, summary: "deduped_already_notified" };
          }
        } catch {
          // Proceed with notification if comment lookup fails.
        }
      }

      const title = isManualAcceptance
        ? `需要你验收：${issue.identifier}`
        : `需要你处理：${issue.identifier}`;
      const bodyLines = [
        `**${issue.identifier}** ${issue.title}`,
        `状态：\`${issue.stateName}\` ｜ 标签：${issue.labels.join(", ") || "无"}`,
        isManualAcceptance
          ? `请前往 Linear 复核并添加 \`!accepted\`：${issue.url}`
          : `工单处于阻塞/异常，请查看处理：${issue.url}`,
      ];
      const sent = await sendDingTalkMarkdown(webhookUrl, title, bodyLines.join("\n\n"));
      if (sent) {
        recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
      }
      return { ok: sent, summary: sent ? "dingtalk_sent" : "dingtalk_http_error" };
    }

    case "custom": {
      if (!action.command || action.command.length === 0) {
        return { ok: false, summary: "empty custom command" };
      }
      const [bin, ...args] = action.command;
      const proc = NodeChildProcess.spawnSync(bin!, args, {
        input: JSON.stringify(event),
        encoding: "utf8",
        timeout: (action.timeout_s ?? 60) * 1000,
      });
      return {
        ok: proc.status === 0,
        summary: (proc.stdout || proc.stderr || `rc=${proc.status ?? -1}`).trim().slice(0, 300),
      };
    }

    default:
      return {
        ok: false,
        summary: `unknown script action: ${String(scriptName ?? "")}`,
      };
  }
};

export const forwardToRemoteTarget = async (params: {
  readonly url: string;
  readonly ruleId: string;
  readonly issueKey?: string;
  readonly source: string;
  readonly eventType: string;
  readonly receiverToken?: string;
  readonly timeoutSeconds?: number;
}): Promise<{ readonly ok: boolean; readonly status: number; readonly body: string }> => {
  const targetBase = params.url.replace(/\/+$/u, "");
  const endpoint = `${targetBase}/v1/automations/${encodeURIComponent(params.ruleId)}/run`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(params.receiverToken ? { Authorization: `Bearer ${params.receiverToken}` } : {}),
  };
  // oxlint-disable-next-line effecttsgo/global-fetch -- LAN worker forwarding HTTP boundary
  const resp = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...(params.issueKey !== undefined ? { issueKey: params.issueKey } : {}),
      source: params.source,
      eventType: params.eventType,
    }),
    signal: AbortSignal.timeout((params.timeoutSeconds ?? 15) * 1000),
  });
  const text = await resp.text();
  return { ok: resp.ok, status: resp.status, body: text.slice(0, 300) };
};
