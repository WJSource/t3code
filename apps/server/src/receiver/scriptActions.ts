// oxlint-disable effecttsgo/node-builtin-import -- receiver local script/git/asset_guard subprocess runner
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Undici from "undici";
import {
  commentOnLinearIssue,
  createLinearIssue,
  fetchLinearIssue,
  findExistingMilestoneIssue,
  findProjectMilestoneId,
  isParentReadyForAcceptance,
  listRecentActiveLinearIssues,
  moveUnblockedDownstreamToTodo,
  setLinearIssueState,
  updateLinearIssueLabels,
  updateLinearIssueStateAndLabels,
} from "./linearClient.ts";
import { resolveRepoForText } from "./matcher.ts";
import type { ReceiverSecrets, WatchdogConfig } from "./ruleStore.ts";
import { resolveDefaultSlackChannelId, writeSlackThreadBinding } from "./SlackAgentBridge.ts";
import type {
  NormalizedEvent,
  NormalizedIssue,
  ReceiverReposConfig,
  ReceiverScriptAction,
} from "./types.ts";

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

export const T3_RUN_STATUS_MARKER = "<!-- t3code:run-status -->";

const formatDurationShort = (seconds: number): string => {
  const safe = Math.max(0, Math.round(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const remSec = safe % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hours}h${remMin}m` : `${hours}h`;
};

const formatLocalClock = (iso: string): string => {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  // oxlint-disable-next-line effecttsgo/global-date -- local wall-clock display formatting for status comment
  const d = new Date(parsed);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
};

export const buildLinearRunStatusComment = (params: {
  readonly status: "running" | "completed" | "failed";
  readonly ruleId: string;
  readonly runnerLabel: string;
  readonly model?: string | null;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationSeconds?: number;
  readonly summary?: string;
  readonly threadUrl?: string | null;
}): string => {
  const badge =
    params.status === "running"
      ? "🔄 **T3 Code 执行中**"
      : params.status === "completed"
        ? "✅ **T3 Code 已完成**"
        : "❌ **T3 Code 执行失败**";
  const headerParts = [badge, `规则：\`${params.ruleId}\``, `执行机：\`${params.runnerLabel}\``];
  if (params.model) {
    headerParts.push(`模型：\`${params.model}\``);
  }

  const detailParts: string[] = [`开始：\`${formatLocalClock(params.startedAt)}\``];
  if (params.status !== "running" && params.finishedAt) {
    detailParts.push(`结束：\`${formatLocalClock(params.finishedAt)}\``);
  }
  if (params.status !== "running" && params.durationSeconds !== undefined) {
    detailParts.push(`耗时：\`${formatDurationShort(params.durationSeconds)}\``);
  }
  if (params.threadUrl) {
    detailParts.push(`[查看会话日志](${params.threadUrl})`);
  }

  const lines = [T3_RUN_STATUS_MARKER, headerParts.join("｜"), detailParts.join("｜")];
  if (params.status === "failed" && params.summary) {
    lines.push(`原因：${params.summary.slice(0, 240)}`);
  }
  return lines.join("\n");
};

export const buildT3ThreadUrl = (params: {
  readonly baseUrl?: string;
  readonly environmentId?: string;
  readonly threadId?: string;
}): string | null => {
  const baseUrl = params.baseUrl?.trim().replace(/\/+$/u, "");
  const environmentId = params.environmentId?.trim();
  const threadId = params.threadId?.trim();
  if (!baseUrl || !environmentId || !threadId) return null;
  return `${baseUrl}/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
};

export const buildDingTalkNotifyMessage = (params: {
  readonly issue: Pick<NormalizedIssue, "identifier" | "title" | "stateName" | "labels" | "url">;
  readonly isManualAcceptance: boolean;
  readonly threadUrl?: string | null;
  readonly assistantReady?: boolean;
  readonly failureRule?: string | null;
}): { readonly title: string; readonly text: string } => {
  const { issue, isManualAcceptance, threadUrl, assistantReady, failureRule } = params;
  const title = failureRule
    ? `本地执行失败：${issue.identifier}`
    : isManualAcceptance
      ? `需要你验收：${issue.identifier}`
      : `需要你处理：${issue.identifier}`;
  const bodyLines = [
    `**${issue.identifier}** ${issue.title}`,
    `状态：\`${issue.stateName}\` ｜ 标签：${issue.labels.join(", ") || "无"}`,
  ];
  if (failureRule) {
    bodyLines.push(
      `失败规则：\`${failureRule}\`（云端自动回退已关闭，可直接在线程回复指示续跑或 \`@Devin\` 接手）`,
    );
  }
  if (threadUrl) {
    const agentLabel = failureRule
      ? "直达失败会话日志"
      : isManualAcceptance
        ? "直达验收/处理 Agent"
        : assistantReady
          ? "直达处理 Agent（已整理方案等你拍板）"
          : "直达处理 Agent";
    bodyLines.push(`**${agentLabel}**：[点击进入对话](${threadUrl})`);
  }
  bodyLines.push(
    isManualAcceptance
      ? `Linear 工单（复核后加 \`!accepted\`）：[${issue.identifier}](${issue.url})`
      : `Linear 工单：[${issue.identifier}](${issue.url})`,
  );
  return { title, text: bodyLines.join("\n\n") };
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

const DOT_NOTIFY_HUMAN_PREFIX_RE = /^\[dot:notify-human\]\s*/i;
const DOT_CREATED_MARKER_RE = /\bcreated-by\s*:\s*dot\b/i;
const DOTMAIL_COOLDOWN_MS = 10 * 60 * 1000;
const DOTMAIL_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\blin_api_[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /([?&]access_token=)[A-Za-z0-9._~%-]+/gi,
];

export const sanitizeTextForDotmail = (text: string, maxLen = 1500): string => {
  let clean = text.trim();
  for (const re of DOTMAIL_SECRET_PATTERNS) {
    clean = clean.replace(re, (match, prefix?: string) =>
      (typeof prefix === "string" && prefix.startsWith("?")) ||
      (typeof prefix === "string" && prefix.startsWith("&"))
        ? `${prefix}[REDACTED]`
        : "[REDACTED]",
    );
  }
  if (clean.length > maxLen) {
    return `${clean.slice(0, maxLen)}\n...(truncated)`;
  }
  return clean;
};

const PARENT_COORDINATION_LABELS = new Set(["!gameplay", "!game-system"]);
const LOCAL_TECHNICAL_DELIVERY_LABELS = new Set([
  "!implement",
  "!review",
  "!triage",
  "!bug-fix",
  "!game-asset",
  "!game-ui",
  "!game-config",
  "!localization",
  "!ci-cd",
]);

export const shouldSkipDotmailEvent = (params: {
  readonly issue: Pick<NormalizedIssue, "identifier" | "stateName" | "description"> & {
    readonly labels?: ReadonlyArray<string>;
    readonly parentId?: string;
    readonly parentIdentifier?: string;
  };
  readonly dedupeMap: Readonly<Record<string, string>>;
  readonly nowMs: number;
  readonly cooldownMs?: number;
}): { readonly skip: boolean; readonly reason?: string; readonly dedupeKey: string } => {
  const stateLower = params.issue.stateName.trim().toLowerCase();
  const dedupeKey = `${params.issue.identifier}:${params.issue.stateName}`;
  if (DOT_CREATED_MARKER_RE.test(params.issue.description) && stateLower === "backlog") {
    return { skip: true, reason: "skipped:dot_created_backlog", dedupeKey };
  }
  const labels = params.issue.labels;
  if (labels) {
    const isParentOrMilestone =
      labels.some((l) => PARENT_COORDINATION_LABELS.has(l)) ||
      isMilestoneParentIssue({
        labels,
        ...(params.issue.parentId !== undefined ? { parentId: params.issue.parentId } : {}),
        ...(params.issue.parentIdentifier !== undefined
          ? { parentIdentifier: params.issue.parentIdentifier }
          : {}),
      });
    if (stateLower === "blocked") {
      if (labels.includes("!git-permission-denied")) {
        return { skip: true, reason: "skipped:git_permission_local_recheck", dedupeKey };
      }
      const isChildTechnical =
        !isParentOrMilestone &&
        (Boolean(params.issue.parentId) ||
          Boolean(params.issue.parentIdentifier) ||
          labels.some((l) => LOCAL_TECHNICAL_DELIVERY_LABELS.has(l)));
      if (isChildTechnical) {
        return { skip: true, reason: "skipped:child_blocked_local_assist", dedupeKey };
      }
    }
    if ((stateLower === "in review" || stateLower === "done") && !isParentOrMilestone) {
      return { skip: true, reason: "skipped:routine_child_state_local", dedupeKey };
    }
  }
  const cooldownMs = params.cooldownMs ?? DOTMAIL_COOLDOWN_MS;
  const lastIso = params.dedupeMap[dedupeKey];
  if (lastIso) {
    const lastMs = Date.parse(lastIso);
    if (Number.isFinite(lastMs) && params.nowMs - lastMs < cooldownMs) {
      return { skip: true, reason: "deduped_cooldown", dedupeKey };
    }
  }
  return { skip: false, dedupeKey };
};

export const buildDotmailMessage = (params: {
  readonly issue: Pick<
    NormalizedIssue,
    | "identifier"
    | "title"
    | "description"
    | "stateName"
    | "teamKey"
    | "projectName"
    | "labels"
    | "url"
  >;
  readonly comments?: ReadonlyArray<{ readonly body: string; readonly createdAt?: string }>;
}): { readonly subject: string; readonly body: string } => {
  const { issue } = params;
  const titleOneLine = issue.title.replace(/\s+/g, " ").trim();
  const subject = `[Linear-Event] ${issue.identifier} -> ${issue.stateName} | ${titleOneLine.slice(0, 80)}`;
  const lines: Array<string> = [
    `Issue: ${issue.identifier} - ${titleOneLine}`,
    `State: ${issue.stateName}`,
    `Team / Project: ${issue.teamKey || "unknown"}${issue.projectName ? ` / ${issue.projectName}` : ""}`,
    `Labels: ${issue.labels.join(", ") || "none"}`,
    `URL: ${issue.url}`,
    "",
    "--- Description ---",
    sanitizeTextForDotmail(issue.description || "(empty)", 1500),
  ];
  const recentComments = (params.comments ?? []).slice(-3);
  if (recentComments.length > 0) {
    lines.push("", "--- Latest Comments ---");
    for (const comment of recentComments) {
      const stamp = comment.createdAt ? `[${comment.createdAt}] ` : "";
      lines.push(`${stamp}${sanitizeTextForDotmail(comment.body, 400)}`);
      lines.push("");
    }
  }
  lines.push(
    "--- Action Rules ---",
    "1. Pure Linear coordination (labels/comments/cross-issue summary): handle directly via Linear plugin.",
    "2. Bug-fix within frozen design/contract (no scope/design change): DO NOT wait for human approval or post `[dot:notify-human]`. Check duplicates first, then create the `!bug-fix` issue directly in `Todo` under the parent issue (`parentId`, inheriting `projectId`, `projectMilestoneId`, `!milestone-auto`) with labels `!bug-fix`, `!implement` and `created-by: dot` in description; move the blocked parent back to `In Progress` without `!review` so it auto-re-enters `!accept` when fixed.",
    "3. New scope, design change, or non-bug-fix work: check duplicates first, then create a linked issue in Backlog (never Todo) with repo alias, delivery label, acceptance criteria, source issue key, and `created-by: dot` in description.",
    "4. Needs human decision, acceptance, or Backlog approval (for item 3 only): reply to me AND post a short Linear comment on this issue starting with `[dot:notify-human]` (triggers Slack #研发总控台 alert).",
  );
  return { subject, body: lines.join("\n") };
};

export const extractDotNotifyHumanMessage = (commentBody: string): string | null => {
  const trimmed = commentBody.trim();
  if (!DOT_NOTIFY_HUMAN_PREFIX_RE.test(trimmed)) return null;
  const stripped = trimmed.replace(DOT_NOTIFY_HUMAN_PREFIX_RE, "").trim();
  return stripped.length > 0 ? stripped : "Dot 请求人工处理";
};

export const buildDotDingTalkBridgeMessage = (params: {
  readonly issue: Pick<NormalizedIssue, "identifier" | "title" | "stateName" | "url">;
  readonly summary: string;
  readonly commentUrl?: string | undefined;
}): { readonly title: string; readonly text: string } => {
  const { issue, summary, commentUrl } = params;
  const title = `Dot 提醒你处理：${issue.identifier}`;
  const cleanSummary = sanitizeTextForDotmail(summary, 500);
  const lines = [
    `**${issue.identifier}** ${issue.title}`,
    ...(issue.stateName ? [`状态：\`${issue.stateName}\``] : []),
    cleanSummary,
    `Linear 工单：[${issue.identifier}](${commentUrl || issue.url})`,
  ];
  return { title, text: lines.join("\n\n") };
};

const resolveDotmailSmtpPassword = (secrets: ReceiverSecrets, smtpUser: string): string | null => {
  if (secrets.dotmail_smtp_pass?.trim()) {
    return secrets.dotmail_smtp_pass.trim();
  }
  if (NodeFS.existsSync("/usr/bin/security")) {
    const proc = NodeChildProcess.spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "t3code-dotmail-smtp", "-a", smtpUser, "-w"],
      { encoding: "utf8", timeout: 2000 },
    );
    if (proc.status === 0 && proc.stdout.trim()) {
      return proc.stdout.trim();
    }
  }
  return null;
};

const DOTMAIL_SMTP_PYTHON = `
import json, os, smtplib, ssl, sys
from email.message import EmailMessage

payload = json.load(sys.stdin)
pwd = os.environ.get("DOTMAIL_SMTP_PASS", "")
if not pwd:
    sys.stderr.write("missing DOTMAIL_SMTP_PASS\\n")
    sys.exit(2)

msg = EmailMessage()
msg["From"] = payload["user"]
msg["To"] = payload["to"]
msg["Subject"] = payload["subject"]
msg.set_content(payload["body"])

host = payload["host"]
port = int(payload["port"])
ctx = ssl.create_default_context()
if port == 465:
    with smtplib.SMTP_SSL(host, port, timeout=12, context=ctx) as s:
        s.login(payload["user"], pwd)
        s.send_message(msg)
else:
    with smtplib.SMTP(host, port, timeout=12) as s:
        s.starttls(context=ctx)
        s.login(payload["user"], pwd)
        s.send_message(msg)
`;

const DOTMAIL_WEBHOOK_PYTHON = `
import json, os, sys, urllib.request

payload = json.load(sys.stdin)
token = os.environ.get("DOTMAIL_WEBHOOK_TOKEN", "")
body = json.dumps({
    "token": token,
    "to": payload["to"],
    "subject": payload["subject"],
    "body": payload["body"],
}).encode("utf-8")

proxy = payload.get("proxy") or ""
handlers = [urllib.request.ProxyHandler({"https": proxy, "http": proxy})] if proxy else []
opener = urllib.request.build_opener(*handlers)
req = urllib.request.Request(
    payload["url"],
    data=body,
    headers={"Content-Type": "application/json"},
    method="POST",
)
with opener.open(req, timeout=15) as resp:
    text = resp.read().decode("utf-8", "replace").strip()
    if resp.status >= 400 or text.lower() == "unauthorized":
        sys.stderr.write(f"http={resp.status} body={text[:120]}\\n")
        sys.exit(1)
`;

const execPythonAsync = (
  script: string,
  stdinJson: string,
  extraEnv: Readonly<Record<string, string>>,
  timeoutMs = 18_000,
): Promise<{ readonly ok: boolean; readonly error?: string }> =>
  new Promise((resolve) => {
    const pythonBin = NodeFS.existsSync("/opt/homebrew/bin/python3")
      ? "/opt/homebrew/bin/python3"
      : "/usr/bin/python3";
    const child = NodeChildProcess.execFile(
      pythonBin,
      ["-I", "-c", script],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ...extraEnv,
        },
        timeout: timeoutMs,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true });
          return;
        }
        const errText = (stderr || stdout || err.message).trim().slice(0, 240);
        resolve({ ok: false, error: errText });
      },
    );
    child.stdin?.end(stdinJson);
  });

const sendDotmailSmtp = (params: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
}): Promise<{ readonly ok: boolean; readonly error?: string }> =>
  execPythonAsync(
    DOTMAIL_SMTP_PYTHON,
    JSON.stringify({
      host: params.host,
      port: params.port,
      user: params.user,
      to: params.to,
      subject: params.subject,
      body: params.body,
    }),
    { DOTMAIL_SMTP_PASS: params.pass },
    15_000,
  );

const resolveKeychainGeneric = (service: string, account: string): string | null => {
  if (!NodeFS.existsSync("/usr/bin/security")) return null;
  const proc = NodeChildProcess.spawnSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", service, "-a", account, "-w"],
    { encoding: "utf8", timeout: 2000 },
  );
  return proc.status === 0 && proc.stdout.trim() ? proc.stdout.trim() : null;
};

const SLACK_WEBHOOK_PYTHON = `
import json, sys, urllib.request

payload = json.load(sys.stdin)
body = json.dumps({"text": payload["text"]}).encode("utf-8")

proxy = payload.get("proxy") or ""
handlers = [urllib.request.ProxyHandler({"https": proxy, "http": proxy})] if proxy else []
opener = urllib.request.build_opener(*handlers)
req = urllib.request.Request(
    payload["url"],
    data=body,
    headers={"Content-Type": "application/json"},
    method="POST",
)
with opener.open(req, timeout=15) as resp:
    text = resp.read().decode("utf-8", "replace").strip()
    if resp.status >= 400:
        sys.stderr.write(f"http={resp.status} body={text[:120]}\\n")
        sys.exit(1)
`;

export const markdownToSlackMrkdwn = (title: string, markdown: string): string => {
  const converted = markdown
    .replace(/\*\*([^*\n]+)\*\*/gu, "*$1*")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gu, "<$2|$1>")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return `*${title.trim()}*\n${converted}`;
};

const resolveSlackWebhookUrl = (secrets: ReceiverSecrets): string | null =>
  secrets.slack_webhook_url?.trim() ||
  resolveKeychainGeneric("t3code-slack-webhook-url", "default") ||
  null;

const resolveSlackBotToken = (secrets: ReceiverSecrets): string | null =>
  secrets.slack_bot_token?.trim() ||
  resolveKeychainGeneric("t3code-slack-bot-token", "default") ||
  null;

const sendSlackBotMessage = async (params: {
  readonly token: string;
  readonly channel: string;
  readonly proxy?: string;
  readonly title: string;
  readonly text: string;
}): Promise<{ readonly ok: boolean; readonly channel?: string; readonly ts?: string }> => {
  const dispatcher = params.proxy ? new Undici.ProxyAgent(params.proxy) : undefined;
  try {
    const res = await Undici.fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${params.token}`,
      },
      body: JSON.stringify({
        channel: params.channel,
        text: markdownToSlackMrkdwn(params.title, params.text),
      }),
      ...(dispatcher ? { dispatcher } : {}),
    });
    const data = (await res.json()) as {
      readonly ok?: boolean;
      readonly channel?: string;
      readonly ts?: string;
    };
    if (res.ok && data.ok === true) {
      return {
        ok: true,
        ...(typeof data.channel === "string" ? { channel: data.channel } : {}),
        ...(typeof data.ts === "string" ? { ts: data.ts } : {}),
      };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  } finally {
    if (dispatcher) {
      await dispatcher.close().catch(() => undefined);
    }
  }
};

const sendSlackNotification = async (params: {
  readonly secrets: ReceiverSecrets;
  readonly title: string;
  readonly text: string;
  readonly slackThreadsFile?: string;
  readonly bindThreadId?: string | null;
  readonly nowIso?: string;
}): Promise<{ readonly attempted: boolean; readonly ok: boolean; readonly bound: boolean }> => {
  const proxyUrl = params.secrets.dotmail_proxy_url?.trim() || "http://127.0.0.1:7890";
  const botToken = resolveSlackBotToken(params.secrets);
  const channelId = botToken
    ? resolveDefaultSlackChannelId(params.secrets, params.slackThreadsFile)
    : null;
  if (botToken && channelId) {
    const bodyText = params.bindThreadId
      ? `${params.text}\n\n_可直接在本消息线程回复 \`@T3 Code Notifier <指示>\` 续跑该会话_`
      : params.text;
    const posted = await sendSlackBotMessage({
      token: botToken,
      channel: channelId,
      proxy: proxyUrl,
      title: params.title,
      text: bodyText,
    });
    if (posted.ok) {
      let bound = false;
      if (params.bindThreadId && params.slackThreadsFile && posted.ts) {
        writeSlackThreadBinding(
          params.slackThreadsFile,
          `${posted.channel ?? channelId}:${posted.ts}`,
          {
            threadId: params.bindThreadId,
            ...(params.nowIso ? { updatedAt: params.nowIso } : {}),
          },
        );
        bound = true;
      }
      return { attempted: true, ok: true, bound };
    }
  }
  const slackWebhookUrl = resolveSlackWebhookUrl(params.secrets);
  if (slackWebhookUrl) {
    const sent = await sendSlackWebhook({
      url: slackWebhookUrl,
      proxy: proxyUrl,
      title: params.title,
      text: params.text,
    });
    return { attempted: true, ok: sent, bound: false };
  }
  return { attempted: Boolean(botToken && channelId), ok: false, bound: false };
};

const sendSlackWebhook = async (params: {
  readonly url: string;
  readonly proxy?: string;
  readonly title: string;
  readonly text: string;
}): Promise<boolean> => {
  const res = await execPythonAsync(
    SLACK_WEBHOOK_PYTHON,
    JSON.stringify({
      url: params.url,
      proxy: params.proxy ?? "",
      text: markdownToSlackMrkdwn(params.title, params.text),
    }),
    {},
    18_000,
  );
  return res.ok;
};

const sendDotmailWebhook = (params: {
  readonly url: string;
  readonly token: string;
  readonly proxy?: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
}): Promise<{ readonly ok: boolean; readonly error?: string }> =>
  execPythonAsync(
    DOTMAIL_WEBHOOK_PYTHON,
    JSON.stringify({
      url: params.url,
      proxy: params.proxy ?? "",
      to: params.to,
      subject: params.subject,
      body: params.body,
    }),
    { DOTMAIL_WEBHOOK_TOKEN: params.token },
    18_000,
  );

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

export const isMilestoneParentIssue = (issue: {
  readonly labels: ReadonlyArray<string>;
  readonly parentId?: string;
  readonly parentIdentifier?: string;
}): boolean => issue.labels.includes("!gameplay") && !issue.parentId && !issue.parentIdentifier;

export const requiresManualAcceptance = (issue: {
  readonly labels: ReadonlyArray<string>;
  readonly parentId?: string;
  readonly parentIdentifier?: string;
}): boolean => {
  if (issue.labels.includes("!accepted")) return false;
  if (isMilestoneParentIssue(issue)) return true;
  return !issue.labels.includes("!milestone-auto");
};

export type MilestoneTag = "M1" | "M2" | "M3";

export const nextMilestoneTag = (current: MilestoneTag): MilestoneTag | null => {
  if (current === "M1") return "M2";
  if (current === "M2") return "M3";
  return null;
};

export const detectMilestoneFromIssue = (issue: {
  readonly title: string;
  readonly description: string;
}): { readonly milestone: MilestoneTag; readonly gitlabPath?: string } | null => {
  const sourceMatch =
    /来源[：:]\s*`?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):(M[123])`?/iu.exec(issue.description) ??
    /Milestone-Key[：:]\s*`?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):(M[123])`?/iu.exec(
      issue.description,
    );
  if (sourceMatch && sourceMatch[1] && sourceMatch[2]) {
    return {
      gitlabPath: sourceMatch[1],
      milestone: sourceMatch[2].toUpperCase() as MilestoneTag,
    };
  }
  const bootstrapMatch = /bootstrap-(m[123]):([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/iu.exec(
    issue.description,
  );
  if (bootstrapMatch && bootstrapMatch[1] && bootstrapMatch[2]) {
    return {
      gitlabPath: bootstrapMatch[2],
      milestone: bootstrapMatch[1].toUpperCase() as MilestoneTag,
    };
  }
  const titleMatch = /\b(M[123])\b/u.exec(issue.title);
  if (titleMatch && titleMatch[1]) {
    return { milestone: titleMatch[1] as MilestoneTag };
  }
  return null;
};

export const extractCharterMilestoneSection = (
  charterText: string,
  milestone: MilestoneTag,
): string | null => {
  const lines = charterText.split(/\r?\n/u);
  const headingRe = new RegExp(`^###\\s+[^\\n]*\\b${milestone}\\b`, "u");
  const startIdx = lines.findIndex((line) => headingRe.test(line));
  if (startIdx < 0) return null;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^##(?:#)?\s+/u.test(lines[i]!)) {
      endIdx = i;
      break;
    }
  }
  const section = lines.slice(startIdx, endIdx).join("\n").trim();
  return section.length > 0 ? section : null;
};

const MILESTONE_DEFAULT_TITLES: Readonly<Record<MilestoneTag, string>> = {
  M1: "M1 核心玩法灰盒交付",
  M2: "M2 玩法循环半成品交付",
  M3: "M3 买量测试前完整商业版 RC 交付",
};

export const buildNextMilestoneIssueSpec = (params: {
  readonly projectName: string;
  readonly gitlabBase: string;
  readonly gitlabPath: string;
  readonly previousIdentifier: string;
  readonly previousUrl: string;
  readonly previousMilestone: MilestoneTag;
  readonly nextMilestone: MilestoneTag;
  readonly charterSection?: string | null;
}): {
  readonly title: string;
  readonly description: string;
  readonly marker: string;
  readonly stateName: "Todo";
  readonly labelNames: ReadonlyArray<string>;
} => {
  const marker = `${params.gitlabPath}:${params.nextMilestone}`;
  const cleanBase = params.gitlabBase.replace(/\/+$/u, "");
  const repoUrl = `${cleanBase}/${params.gitlabPath}`;
  const charterUrl = `${repoUrl}/blob/master/spec/project-charter.md`;
  const title = `[${params.projectName}] ${MILESTONE_DEFAULT_TITLES[params.nextMilestone]}`;
  const sectionBlock = params.charterSection
    ? params.charterSection.slice(0, 3500)
    : `请参照立项冻结包 \`spec/project-charter.md\` 中 ${params.nextMilestone} 章节的范围与验收门禁执行。`;
  const description = [
    "### 目标仓库",
    "",
    `\`${params.gitlabPath}\`（${repoUrl}）`,
    "",
    "### 立项冻结包与前置",
    "",
    `- [spec/project-charter.md](${charterUrl})`,
    `- 前置：${params.previousMilestone}（[${params.previousIdentifier}](${params.previousUrl})）已验收通过（\`!accepted\`）并收口，自动推进至 ${params.nextMilestone}。`,
    "",
    `### ${params.nextMilestone} 范围与验收门禁`,
    "",
    sectionBlock,
    "",
    "### 合入方式",
    "",
    `- 按立项约定，${params.nextMilestone} 不自动继承 \`!milestone-auto\`（如需开启子单自动合入，由制作人明确补充标签）。`,
    "",
    `来源：\`${marker}\``,
  ].join("\n");
  return {
    title,
    description,
    marker,
    stateName: "Todo",
    labelNames: ["!gameplay", "!plan"],
  };
};

export const runMilestoneAdvance = async (
  event: NormalizedEvent,
  secrets: ReceiverSecrets,
  options?: {
    readonly reposConfig?: ReceiverReposConfig;
    readonly gitlabBase?: string;
  },
): Promise<ScriptActionResult> => {
  const linearAuth = event.linearAuth ?? secrets.linear_api_key;
  const issueRef = event.issue?.id ?? event.issue?.identifier;
  if (!linearAuth || !issueRef) {
    return { ok: false, summary: "missing linear auth or issue ref" };
  }
  const info = await fetchLinearIssue(linearAuth, issueRef);
  if (!info || info.archived) {
    return { ok: true, summary: "skipped:issue_not_found_or_archived" };
  }
  const { issue } = info;
  if (!isMilestoneParentIssue(issue)) {
    return { ok: true, summary: "skipped:not_milestone_parent" };
  }
  if (issue.stateType !== "completed") {
    return { ok: true, summary: `skipped:not_completed:${issue.stateName}` };
  }
  if (!issue.labels.includes("!accepted")) {
    return { ok: true, summary: "skipped:missing_accepted_label" };
  }
  const detected = detectMilestoneFromIssue(issue);
  if (!detected) {
    return { ok: true, summary: "skipped:milestone_not_detected" };
  }
  const nextMilestone = nextMilestoneTag(detected.milestone);
  if (!nextMilestone) {
    return { ok: true, summary: `skipped:final_milestone:${detected.milestone}` };
  }

  const repo = options?.reposConfig
    ? resolveRepoForText(`${issue.title}\n${issue.description}`, options.reposConfig)
    : null;
  const gitlabPath = detected.gitlabPath ?? repo?.gitlab_path;
  if (!gitlabPath || !issue.teamId) {
    return { ok: true, summary: "skipped:missing_repo_or_team" };
  }

  const marker = `${gitlabPath}:${nextMilestone}`;
  const existing = await findExistingMilestoneIssue(linearAuth, {
    teamId: issue.teamId,
    ...(issue.projectId ? { projectId: issue.projectId } : {}),
    marker,
  });
  if (existing) {
    return { ok: true, summary: `skipped:already_exists:${existing.identifier}` };
  }

  const gitlabBase =
    options?.reposConfig?.gitlab_base ?? options?.gitlabBase ?? "http://192.168.0.11";
  let charterText: string | null = null;
  if (repo?.local_path) {
    const localCharter = NodePath.join(repo.local_path, "spec/project-charter.md");
    if (NodeFS.existsSync(localCharter)) {
      try {
        charterText = NodeFS.readFileSync(localCharter, "utf8");
      } catch {
        charterText = null;
      }
    }
  }
  if (!charterText && secrets.gitlab_token) {
    const encProj = encodeURIComponent(gitlabPath);
    const encFile = encodeURIComponent("spec/project-charter.md");
    const fileRes = await gitlabApiFetch<{ readonly content?: string }>(
      gitlabBase,
      secrets.gitlab_token,
      `/projects/${encProj}/repository/files/${encFile}?ref=${encodeURIComponent(repo?.default_branch ?? "master")}`,
    );
    if (fileRes.ok && fileRes.data?.content) {
      charterText = Buffer.from(fileRes.data.content, "base64").toString("utf8");
    }
  }

  const bracketName = /^\[([^\]]+)\]/u.exec(issue.title)?.[1]?.trim();
  const projectName = issue.projectName ?? bracketName ?? gitlabPath.split("/").pop() ?? gitlabPath;
  const spec = buildNextMilestoneIssueSpec({
    projectName,
    gitlabBase,
    gitlabPath,
    previousIdentifier: issue.identifier,
    previousUrl: issue.url,
    previousMilestone: detected.milestone,
    nextMilestone,
    charterSection: charterText ? extractCharterMilestoneSection(charterText, nextMilestone) : null,
  });

  const projectMilestoneId = issue.projectId
    ? await findProjectMilestoneId(linearAuth, issue.projectId, nextMilestone).catch(() => null)
    : null;

  const created = await createLinearIssue(linearAuth, {
    teamId: issue.teamId,
    ...(issue.projectId ? { projectId: issue.projectId } : {}),
    ...(projectMilestoneId ? { projectMilestoneId } : {}),
    title: spec.title,
    description: spec.description,
    stateName: spec.stateName,
    stateIds: info.stateIds,
    labelNames: spec.labelNames,
  });
  if (!created) {
    return { ok: false, summary: `milestone_create_failed:${nextMilestone}` };
  }
  await commentOnLinearIssue(
    linearAuth,
    issue.id,
    `【里程碑自动推进】${detected.milestone} 已验收通过（\`!accepted\`），已自动创建下一里程碑父单 [${created.identifier}](${created.url})（\`Todo\`，\`!gameplay\` + \`!plan\`，未继承 \`!milestone-auto\`）。`,
  );
  return {
    ok: true,
    summary: `milestone_advanced:${detected.milestone}->${nextMilestone}:${created.identifier}`,
  };
};

export interface MilestoneBuildSmokeResult {
  readonly ran: boolean;
  readonly ok: boolean;
  readonly blocked: boolean;
  readonly summary: string;
  readonly commentBody?: string;
}

export const runMilestoneParentBuildAndSmoke = (params: {
  readonly localRepoPath: string;
  readonly milestone: MilestoneTag;
  readonly parentIdentifier: string;
  readonly buildTimeoutMs?: number;
  readonly smokeTimeoutMs?: number;
  readonly pythonBin?: string;
}): MilestoneBuildSmokeResult => {
  const buildScript = NodePath.join(params.localRepoPath, "ops/client/milestone-build.py");
  if (!NodeFS.existsSync(buildScript)) {
    return { ran: false, ok: true, blocked: false, summary: "no_build_script" };
  }
  const py =
    params.pythonBin ??
    (NodeFS.existsSync("/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "python3");
  const buildProc = NodeChildProcess.spawnSync(
    py,
    [
      buildScript,
      "--milestone",
      params.milestone,
      "--skip-publish",
      "--apply",
      "--repo-root",
      params.localRepoPath,
    ],
    {
      cwd: params.localRepoPath,
      encoding: "utf8",
      timeout: params.buildTimeoutMs ?? 900_000,
    },
  );
  const buildOut = `${buildProc.stdout ?? ""}\n${buildProc.stderr ?? ""}`.trim();
  const apkMatches = [...buildOut.matchAll(/[^\s"'`]+\.apk\b/giu)].map((m) => m[0]);
  const uniqueApks = [...new Set(apkMatches)].slice(0, 3);

  if (buildProc.status !== 0) {
    const tail = buildOut.slice(-800) || `rc=${buildProc.status ?? -1}`;
    return {
      ran: true,
      ok: false,
      blocked: true,
      summary: `build_failed:rc=${buildProc.status ?? -1}`,
      commentBody: [
        `【里程碑出包失败】${params.parentIdentifier}（${params.milestone}）执行 \`ops/client/milestone-build.py\` 失败（rc=${buildProc.status ?? -1}），已转 \`Blocked\` 拦截人工验收。`,
        "```",
        tail,
        "```",
      ].join("\n"),
    };
  }

  let smokeLine = "未检测到 `ops/client/smoke-check.py`，跳过自动冒烟。";
  const smokeScript = NodePath.join(params.localRepoPath, "ops/client/smoke-check.py");
  if (NodeFS.existsSync(smokeScript)) {
    const smokeArgs = [
      smokeScript,
      "--platform",
      "android",
      "--milestone",
      params.milestone,
      "--apply",
      "--repo-root",
      params.localRepoPath,
      ...(uniqueApks[0] ? ["--apk", uniqueApks[0]] : []),
    ];
    const smokeProc = NodeChildProcess.spawnSync(py, smokeArgs, {
      cwd: params.localRepoPath,
      encoding: "utf8",
      timeout: params.smokeTimeoutMs ?? 300_000,
    });
    const smokeOut = `${smokeProc.stdout ?? ""}\n${smokeProc.stderr ?? ""}`.trim().slice(-500);
    smokeLine =
      smokeProc.status === 0
        ? `Android 冒烟通过（rc=0）${smokeOut ? `：\`${smokeOut.split(/\r?\n/u).slice(-1)[0] ?? ""}\`` : ""}`
        : `Android 冒烟未通过或无可用设备（rc=${smokeProc.status ?? -1}）：\`${(smokeOut.split(/\r?\n/u).slice(-1)[0] ?? "").slice(0, 200)}\``;
  }

  const commentLines = [
    `【里程碑试玩出包与冒烟回执】${params.parentIdentifier}（${params.milestone}）`,
    `- 构建脚本：\`milestone-build.py --milestone ${params.milestone} --skip-publish --apply\` 通过（rc=0）`,
    `- APK 产物：${uniqueApks.length > 0 ? uniqueApks.map((p) => `\`${p}\``).join("、") : "构建成功（请在构建输出目录核对 APK 路径）"}`,
    `- 冒烟校验：${smokeLine}`,
    "- 下一步：待预审 Approve 后将发送钉钉提醒，请制作人试玩确认并添加 `!accepted` 收口。",
  ];
  return {
    ran: true,
    ok: true,
    blocked: false,
    summary: `build_ok${uniqueApks.length > 0 ? `:apk=${uniqueApks[0]}` : ""}`,
    commentBody: commentLines.join("\n"),
  };
};

export const runReviewAutoMerge = async (
  event: NormalizedEvent,
  secrets: ReceiverSecrets,
  gitlabBase = "http://192.168.0.11",
  options?: {
    readonly reposConfig?: ReceiverReposConfig;
    readonly autoAdvanceMilestone?: boolean;
  },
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
  const isStructuredHandoffApproval = event.eventType === "handoff_review_approved";
  if (!issue.labels.includes("!review") && !issue.labels.includes("!review-gate")) {
    return { ok: true, summary: "skipped:not_in_review" };
  }
  if (!isStructuredHandoffApproval && !hasLatestReviewApproval(comments)) {
    return { ok: true, summary: "waiting:no_approve_comment" };
  }
  if (requiresManualAcceptance(issue)) {
    return {
      ok: true,
      summary: isMilestoneParentIssue(issue)
        ? "waiting:milestone_parent_manual_accepted"
        : "waiting:manual_accepted",
    };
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

  type GitlabMrMeta = {
    readonly iid: number;
    readonly state: string;
    readonly title: string;
    readonly sha?: string;
    readonly web_url?: string;
  };
  const fetchedByProject = new Map<
    string,
    Array<{ readonly mrRef: (typeof mrRefs)[number]; readonly mr: GitlabMrMeta }>
  >();
  for (const mrRef of mrRefs) {
    const encodedProject = encodeURIComponent(mrRef.projectPath);
    const mrRes = await gitlabApiFetch<GitlabMrMeta>(
      gitlabBase,
      gitlabToken,
      `/projects/${encodedProject}/merge_requests/${mrRef.iid}`,
    );
    if (!mrRes.ok || !mrRes.data) {
      return {
        ok: false,
        summary: `gitlab_mr_fetch_failed:${mrRef.projectPath}!${mrRef.iid}:HTTP_${mrRes.status}`,
      };
    }
    const list = fetchedByProject.get(mrRef.projectPath) ?? [];
    list.push({ mrRef, mr: mrRes.data });
    fetchedByProject.set(mrRef.projectPath, list);
  }

  const mergedLabels: Array<string> = [];
  for (const [projectPath, entries] of fetchedByProject.entries()) {
    const mergedEntry = entries.find((e) => e.mr.state === "merged");
    if (mergedEntry) {
      mergedLabels.push(`${projectPath}!${mergedEntry.mrRef.iid}`);
      continue;
    }
    const openedEntries = entries
      .filter((e) => e.mr.state === "opened")
      .sort((a, b) => b.mrRef.iid - a.mrRef.iid);
    const activeEntry = openedEntries[0];
    if (!activeEntry) {
      const latestEntry = [...entries].sort((a, b) => b.mrRef.iid - a.mrRef.iid)[0]!;
      return {
        ok: true,
        summary: `skipped:mr_state_${latestEntry.mr.state}:${projectPath}!${latestEntry.mrRef.iid}`,
      };
    }
    const { mrRef, mr } = activeEntry;
    const encodedProject = encodeURIComponent(mrRef.projectPath);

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
  let advanceSuffix = "";
  if (
    options?.autoAdvanceMilestone !== false &&
    isMilestoneParentIssue(issue) &&
    issue.labels.includes("!accepted")
  ) {
    try {
      const adv = await runMilestoneAdvance(event, secrets, {
        ...(options?.reposConfig ? { reposConfig: options.reposConfig } : {}),
        gitlabBase,
      });
      if (adv.summary.startsWith("milestone_advanced:")) {
        advanceSuffix = `|${adv.summary}`;
      }
    } catch {
      // Non-fatal: dedicated milestone-advance rule can still retry.
    }
  }
  return { ok: true, summary: `merged_and_closed:${mergedLabels.join(",")}${advanceSuffix}` };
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
          readonly changes?: ReadonlyArray<{ readonly new_path?: string; readonly diff?: string }>;
        }>(glBase, params.gitlabToken, `/projects/${enc}/merge_requests/${mrRef.iid}/changes`);
        const rawChanges = changesRes.ok ? (changesRes.data?.changes ?? []) : [];
        const files = rawChanges.map((c) => c.new_path).filter((p): p is string => Boolean(p));
        mrSummaries.push(
          `  - ${mr.web_url ?? `${mrRef.projectPath}!${mr.iid}`} | state=${mr.state} | ${mr.source_branch ?? "?"} -> ${mr.target_branch ?? "?"} | HEAD=${(mr.sha ?? "").slice(0, 8)} | CI=${pipeText} | files(${files.length}): ${files.slice(0, 15).join(", ")}${files.length > 15 ? " ..." : ""}`,
        );
        if (mrRef === mrRefs[mrRefs.length - 1] && rawChanges.length > 0) {
          const MAX_DIFF_CHARS = 28_000;
          const diffChunks: Array<string> = [];
          let totalChars = 0;
          for (const ch of rawChanges) {
            if (!ch.new_path || !ch.diff) continue;
            if (/\.(png|jpg|jpeg|webp|wav|ogg|mp3|fbx|psd|ttf|otf)$/iu.test(ch.new_path)) continue;
            const entry = `--- ${ch.new_path} ---\n${ch.diff.slice(0, 6000)}`;
            if (totalChars + entry.length > MAX_DIFF_CHARS) {
              diffChunks.push("... (diff 已达 28KB 截断上限，仅在必要时按需查看剩余文件)");
              break;
            }
            diffChunks.push(entry);
            totalChars += entry.length;
          }
          if (diffChunks.length > 0) {
            lines.push(
              `- 最新 MR !${mr.iid} 预取 Diff（请直接基于此 diff 评审，严禁重复调用 skill 工具或反复探索无关文件）：\n\`\`\`diff\n${diffChunks.join("\n")}\n\`\`\``,
            );
          }
        }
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

export const buildPlanPrefetchContext = async (params: {
  readonly linearAuth: string;
  readonly issueRef: string;
  readonly gitlabToken?: string;
  readonly gitlabBase?: string;
  readonly reposConfig?: ReceiverReposConfig;
}): Promise<string | null> => {
  try {
    const info = await fetchLinearIssue(params.linearAuth, params.issueRef);
    if (!info) return null;
    const { issue, children } = info;
    const lines: Array<string> = [
      "## 预取上下文（0-model 自动拉取，请直接基于以下实况规划，勿重复探索）",
      `- 工单：${issue.identifier} | 状态：${issue.stateName} | 标签：${issue.labels.join(", ") || "无"}`,
    ];
    if (children && children.length > 0) {
      lines.push(
        `- 已有子单（${children.length}）：\n${children.map((c) => `  - ${c.identifier} [${c.stateName}] ${c.title}`).join("\n")}`,
      );
    } else {
      lines.push("- 已有子单：无");
    }
    const repo = params.reposConfig
      ? resolveRepoForText(`${issue.title}\n${issue.description}`, params.reposConfig)
      : null;
    if (repo && params.gitlabToken) {
      const glBase = (
        params.gitlabBase ??
        params.reposConfig?.gitlab_base ??
        "http://192.168.0.11"
      ).replace(/\/+$/u, "");
      const enc = encodeURIComponent(repo.gitlab_path);
      const defaultBranch = repo.default_branch ?? "master";
      const branchRes = await gitlabApiFetch<{ readonly commit?: { readonly id?: string } }>(
        glBase,
        params.gitlabToken,
        `/projects/${enc}/repository/branches/${encodeURIComponent(defaultBranch)}`,
      );
      const headSha = branchRes.ok ? branchRes.data?.commit?.id : undefined;
      lines.push(
        `- 目标仓库：${repo.gitlab_path} | 默认分支：${defaultBranch}${headSha ? ` @ ${headSha.slice(0, 12)}` : ""}`,
      );
      const charterRes = await gitlabApiFetch<{ readonly content?: string }>(
        glBase,
        params.gitlabToken,
        `/projects/${enc}/repository/files/${encodeURIComponent("spec/project-charter.md")}?ref=${encodeURIComponent(defaultBranch)}`,
      );
      if (charterRes.ok && charterRes.data?.content) {
        const charterText = Buffer.from(charterRes.data.content, "base64").toString("utf8");
        const detected = detectMilestoneFromIssue(issue)?.milestone ?? null;
        const section = detected ? extractCharterMilestoneSection(charterText, detected) : null;
        if (section) {
          lines.push(`- 立项冻结包 ${detected} 章节摘要：\n${section.slice(0, 2200)}`);
        }
      }
    }
    return lines.join("\n");
  } catch {
    return null;
  }
};

export const countRecentRuleTimeouts = (
  comments: ReadonlyArray<{ readonly body: string; readonly createdAt: string }>,
  ruleIds: ReadonlyArray<string>,
  nowMs: number,
  windowMs = 6 * 60 * 60 * 1000,
): number => {
  const cutoff = nowMs - windowMs;
  let count = 0;
  for (const c of comments) {
    const ts = Date.parse(c.createdAt);
    if (Number.isFinite(ts) && ts < cutoff) continue;
    if (!/Timed out after \d+s/u.test(c.body)) continue;
    if (ruleIds.some((id) => c.body.includes(`\`${id}\``))) {
      count += 1;
    }
  }
  return count;
};

export const hasPersistentHumanDecisionAssist = (
  dedupeFile: string | undefined,
  issueKey: string,
): boolean => {
  const seen = readDingTalkDedupe(dedupeFile);
  return `${issueKey}:Blocked:blocked` in seen || `${issueKey}:Blocked:assist` in seen;
};

export const markPersistentHumanDecisionAssist = (
  dedupeFile: string | undefined,
  issueKey: string,
  timestampIso: string,
): void => {
  recordDingTalkDedupe(dedupeFile, `${issueKey}:Blocked:assist`, timestampIso);
};

/**
 * Live handoff check used by `handoffWatcher` while the agent thread is still running.
 * Only treats the run as handed off once the stage label has actually transitioned away
 * (or the issue reached a terminal/Blocked state) — never stops an agent merely because
 * it posted an MR/plan/review comment before swapping labels.
 */
export const isHandoffStageCompleted = (
  ruleId: string,
  latest: {
    readonly stateName: string;
    readonly stateType: string;
    readonly labels: ReadonlyArray<string>;
  },
): boolean => {
  if (ruleId === "human-decision-assist") {
    return latest.stateName !== "Blocked";
  }
  if (latest.stateType === "completed" || latest.stateType === "canceled") {
    return true;
  }
  if (latest.stateName === "Blocked") {
    return true;
  }
  if (ruleId === "local-review") {
    return !latest.labels.includes("!review");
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
  if (ruleId === "delegate-accept" || ruleId === "parent-acceptance") {
    return !latest.labels.includes("!accept");
  }
  return false;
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
  if (ruleId === "human-decision-assist") {
    return latest.stateName !== "Blocked";
  }
  if (latest.stateType === "completed" || latest.stateType === "canceled") {
    return true;
  }
  if (latest.stateName === "Blocked") {
    return true;
  }
  const newComments = latest.comments.filter((c) => c.createdAt >= startedAtIso);
  if (ruleId === "local-review") {
    if (!latest.labels.includes("!review")) {
      return true;
    }
    return newComments.length > 0 && hasLatestReviewApproval(latest.comments);
  }
  if (ruleId === "delegate-plan") {
    if (!latest.labels.includes("!plan")) {
      return true;
    }
    return newComments.some(
      (c) =>
        !/Timed out after \d+s|执行失败|规划失败/u.test(c.body) &&
        /(?:##\s*[^\n]*规划|##\s*拆分结论|拆分结论\s*[:：]|交付方式\s*[:：])/u.test(c.body),
    );
  }
  if (ruleId === "delegate-implement" || ruleId === "delegate-implement-art") {
    if (!latest.labels.includes("!implement")) {
      return true;
    }
    return newComments.some(
      (c) =>
        !/Timed out after \d+s|执行失败|实现失败/u.test(c.body) &&
        /\/merge_requests\/\d+/u.test(c.body),
    );
  }
  if (ruleId === "delegate-triage") {
    return !latest.labels.includes("!triage");
  }
  if (ruleId === "delegate-accept" || ruleId === "parent-acceptance") {
    return !latest.labels.includes("!accept");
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

export const WATCHDOG_HEARTBEAT_HOURS = [9, 14, 19, 23] as const;
export const WATCHDOG_INTERVAL_MS = 15 * 60 * 1000;
const WATCHDOG_GHOST_RUNNING_MS = 30 * 60 * 1000;
const WATCHDOG_STALE_TODO_MS = 30 * 60 * 1000;
const WATCHDOG_STALLED_PROGRESS_MS = 2 * 60 * 60 * 1000;
const WATCHDOG_BLOCKED_WAITING_MS = 30 * 60 * 1000;
const WATCHDOG_AUTO_HEAL_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const WATCHDOG_ANOMALY_COOLDOWN_MS = 4 * 60 * 60 * 1000;

const LOCAL_DISPATCH_STAGE_LABELS = new Set(["!plan", "!implement", "!triage", "!review"]);

export interface WatchdogState {
  lastWatchdogAtMs?: number;
  heartbeatSlots: Record<string, string>;
  anomalyNotifiedAt: Record<string, number>;
  autoHealAt: Record<string, number>;
}

export interface WatchdogHealthReport {
  readonly counts: {
    readonly runningLocal: number;
    readonly todo: number;
    readonly inProgress: number;
    readonly inReview: number;
    readonly blocked: number;
    readonly totalActive: number;
  };
  readonly ghostRunning: ReadonlyArray<NormalizedIssue>;
  readonly staleTodo: ReadonlyArray<NormalizedIssue>;
  readonly stalledProgress: ReadonlyArray<NormalizedIssue>;
  readonly blockedWaiting: ReadonlyArray<NormalizedIssue>;
}

export interface WatchdogRunResult extends ScriptActionResult {
  readonly sentSlack: boolean;
  readonly healed: ReadonlyArray<string>;
  readonly reconcileIssueKeys: ReadonlyArray<string>;
  readonly message?: { readonly title: string; readonly text: string };
}

const readWatchdogState = (stateFile: string | undefined): WatchdogState => {
  const empty: WatchdogState = {
    heartbeatSlots: {},
    anomalyNotifiedAt: {},
    autoHealAt: {},
  };
  if (!stateFile || !NodeFS.existsSync(stateFile)) return empty;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(stateFile, "utf8")) as Partial<WatchdogState>;
    return {
      ...(typeof parsed.lastWatchdogAtMs === "number"
        ? { lastWatchdogAtMs: parsed.lastWatchdogAtMs }
        : {}),
      heartbeatSlots:
        parsed.heartbeatSlots && typeof parsed.heartbeatSlots === "object"
          ? { ...parsed.heartbeatSlots }
          : {},
      anomalyNotifiedAt:
        parsed.anomalyNotifiedAt && typeof parsed.anomalyNotifiedAt === "object"
          ? { ...parsed.anomalyNotifiedAt }
          : {},
      autoHealAt:
        parsed.autoHealAt && typeof parsed.autoHealAt === "object" ? { ...parsed.autoHealAt } : {},
    };
  } catch {
    return empty;
  }
};

const writeWatchdogState = (
  stateFile: string | undefined,
  state: WatchdogState,
  nowMs: number,
): void => {
  if (!stateFile) return;
  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const prunedAnomalies: Record<string, number> = {};
    for (const [k, ts] of Object.entries(state.anomalyNotifiedAt)) {
      if (nowMs - ts < dayMs) prunedAnomalies[k] = ts;
    }
    const prunedHeals: Record<string, number> = {};
    for (const [k, ts] of Object.entries(state.autoHealAt)) {
      if (nowMs - ts < dayMs) prunedHeals[k] = ts;
    }
    const slotEntries = Object.entries(state.heartbeatSlots).slice(-40);
    const prunedState: WatchdogState = {
      ...(state.lastWatchdogAtMs !== undefined ? { lastWatchdogAtMs: state.lastWatchdogAtMs } : {}),
      heartbeatSlots: Object.fromEntries(slotEntries),
      anomalyNotifiedAt: prunedAnomalies,
      autoHealAt: prunedHeals,
    };
    NodeFS.mkdirSync(NodePath.dirname(stateFile), { recursive: true });
    const tmpPath = `${stateFile}.tmp.${process.pid}`;
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(prunedState, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tmpPath, stateFile);
  } catch {
    // Non-fatal state write error.
  }
};

export const resolveDueHeartbeatSlot = (
  nowMs: number,
  state: Pick<WatchdogState, "heartbeatSlots">,
  hours: ReadonlyArray<number> = WATCHDOG_HEARTBEAT_HOURS,
): { readonly slotKey: string; readonly label: string } | null => {
  // oxlint-disable-next-line effecttsgo/global-date -- local wall-clock hour resolution for daily heartbeat slots
  const date = new Date(nowMs);
  const hour = date.getHours();
  const minute = date.getMinutes();
  if (!hours.includes(hour) || minute > 20) return null;
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(hour).padStart(2, "0");
  const slotKey = `${yyyy}-${mm}-${dd}:${hh}`;
  if (state.heartbeatSlots[slotKey]) return null;
  return { slotKey, label: `${hh}:00` };
};

export const analyzeLinearHealth = (params: {
  readonly issues: ReadonlyArray<NormalizedIssue>;
  readonly runningIssueKeys: ReadonlySet<string>;
  readonly nowMs: number;
  readonly ghostRunningThresholdMs?: number;
  readonly staleTodoThresholdMs?: number;
  readonly stalledProgressThresholdMs?: number;
  readonly blockedThresholdMs?: number;
}): WatchdogHealthReport => {
  const ghostMs = params.ghostRunningThresholdMs ?? WATCHDOG_GHOST_RUNNING_MS;
  const staleTodoMs = params.staleTodoThresholdMs ?? WATCHDOG_STALE_TODO_MS;
  const stalledProgressMs = params.stalledProgressThresholdMs ?? WATCHDOG_STALLED_PROGRESS_MS;
  const blockedMs = params.blockedThresholdMs ?? WATCHDOG_BLOCKED_WAITING_MS;

  let todo = 0;
  let inProgress = 0;
  let inReview = 0;
  let blocked = 0;
  const ghostRunning: NormalizedIssue[] = [];
  const staleTodo: NormalizedIssue[] = [];
  const stalledProgress: NormalizedIssue[] = [];
  const blockedWaiting: NormalizedIssue[] = [];

  for (const issue of params.issues) {
    const stateLower = issue.stateName.trim().toLowerCase();
    if (stateLower === "todo") todo += 1;
    else if (stateLower === "in progress") inProgress += 1;
    else if (stateLower === "in review") inReview += 1;
    else if (stateLower === "blocked") blocked += 1;

    const updatedMs = issue.updatedAt ? Date.parse(issue.updatedAt) : Number.NaN;
    const ageMs = Number.isFinite(updatedMs) ? Math.max(0, params.nowMs - updatedMs) : 0;
    const isRunningLocally = params.runningIssueKeys.has(issue.identifier);
    const hasGitPermBlock = issue.labels.includes("!git-permission-denied");
    const isParent = issue.labels.some((l) => PARENT_COORDINATION_LABELS.has(l));

    const isGhost = issue.labels.includes("!running") && !isRunningLocally && ageMs >= ghostMs;
    if (isGhost) {
      ghostRunning.push(issue);
      continue;
    }

    if (
      stateLower === "todo" &&
      !isRunningLocally &&
      !hasGitPermBlock &&
      issue.labels.some((l) => LOCAL_DISPATCH_STAGE_LABELS.has(l)) &&
      ageMs >= staleTodoMs
    ) {
      staleTodo.push(issue);
      continue;
    }

    if (
      (stateLower === "in progress" || stateLower === "in review") &&
      !isRunningLocally &&
      !(stateLower === "in progress" && isParent) &&
      ageMs >= stalledProgressMs
    ) {
      stalledProgress.push(issue);
      continue;
    }

    if (stateLower === "blocked" && !hasGitPermBlock && ageMs >= blockedMs) {
      blockedWaiting.push(issue);
    }
  }

  return {
    counts: {
      runningLocal: params.runningIssueKeys.size,
      todo,
      inProgress,
      inReview,
      blocked,
      totalActive: params.issues.length,
    },
    ghostRunning,
    staleTodo,
    stalledProgress,
    blockedWaiting,
  };
};

export const buildWatchdogSlackMessage = (params: {
  readonly mode: "heartbeat" | "watchdog";
  readonly slotLabel?: string;
  readonly report: WatchdogHealthReport;
  readonly healed: ReadonlyArray<string>;
  readonly anomalies: ReadonlyArray<string>;
}): { readonly title: string; readonly text: string } => {
  const { counts } = params.report;
  const statsLine = `运行中 ${counts.runningLocal}｜Todo ${counts.todo}｜In Progress ${counts.inProgress}｜In Review ${counts.inReview}｜Blocked ${counts.blocked}`;
  const hasFindings = params.healed.length > 0 || params.anomalies.length > 0;

  if (params.mode === "heartbeat" && !hasFindings) {
    const label = params.slotLabel ? `（${params.slotLabel}）` : "";
    return {
      title: `Linear 巡检正常${label}`,
      text: `${statsLine}\n无卡单、无幽灵锁，自动化正常推进中。`,
    };
  }

  const title =
    params.mode === "heartbeat"
      ? `Linear 定时巡检发现待关注项${params.slotLabel ? `（${params.slotLabel}）` : ""}`
      : "Linear 巡检自愈与异常提醒";

  const lines: string[] = [statsLine];
  if (params.healed.length > 0) {
    lines.push(`• 已自动修复：${params.healed.join("；")}`);
  }
  for (const item of params.anomalies.slice(0, 8)) {
    lines.push(`• ${item}`);
  }
  if (params.anomalies.length > 8) {
    lines.push(`• 其余 ${params.anomalies.length - 8} 项请前往 Linear 查看`);
  }
  return { title, text: lines.join("\n") };
};

export const runLinearHealthWatchdog = async (params: {
  readonly secrets: ReceiverSecrets;
  readonly runningIssueKeys: ReadonlySet<string>;
  readonly mode: "heartbeat" | "watchdog";
  readonly slotKey?: string;
  readonly slotLabel?: string;
  readonly stateFile?: string;
  readonly slackThreadsFile?: string;
  readonly config?: Partial<WatchdogConfig>;
  readonly nowMs?: number;
  readonly issuesOverride?: ReadonlyArray<NormalizedIssue>;
  readonly removeRunningLabel?: (issueId: string) => Promise<void>;
  readonly skipSlackNotify?: boolean;
  readonly sendSlackOverride?: (msg: {
    readonly title: string;
    readonly text: string;
  }) => Promise<boolean>;
}): Promise<WatchdogRunResult> => {
  // oxlint-disable-next-line effecttsgo/global-date -- standalone script timestamp fallback
  const nowMs = params.nowMs ?? Date.now();
  // oxlint-disable-next-line effecttsgo/global-date -- standalone script ISO timestamp formatting
  const nowIso = new Date(nowMs).toISOString();
  const linearAuth = params.secrets.linear_api_key;
  if (!linearAuth && !params.issuesOverride) {
    return {
      ok: false,
      sentSlack: false,
      healed: [],
      reconcileIssueKeys: [],
      summary: "missing_linear_api_key",
    };
  }

  const autoHealCooldownMs =
    params.config?.auto_heal_cooldown_minutes !== undefined
      ? params.config.auto_heal_cooldown_minutes * 60 * 1000
      : WATCHDOG_AUTO_HEAL_COOLDOWN_MS;
  const anomalyCooldownMs =
    params.config?.anomaly_cooldown_minutes !== undefined
      ? params.config.anomaly_cooldown_minutes * 60 * 1000
      : WATCHDOG_ANOMALY_COOLDOWN_MS;

  const state = readWatchdogState(params.stateFile);
  const issues = params.issuesOverride ?? (await listRecentActiveLinearIssues(linearAuth!));
  const report = analyzeLinearHealth({
    issues,
    runningIssueKeys: params.runningIssueKeys,
    nowMs,
    ...(params.config?.ghost_running_minutes !== undefined
      ? { ghostRunningThresholdMs: params.config.ghost_running_minutes * 60 * 1000 }
      : {}),
    ...(params.config?.stale_todo_minutes !== undefined
      ? { staleTodoThresholdMs: params.config.stale_todo_minutes * 60 * 1000 }
      : {}),
    ...(params.config?.stalled_progress_minutes !== undefined
      ? { stalledProgressThresholdMs: params.config.stalled_progress_minutes * 60 * 1000 }
      : {}),
    ...(params.config?.blocked_waiting_minutes !== undefined
      ? { blockedThresholdMs: params.config.blocked_waiting_minutes * 60 * 1000 }
      : {}),
  });

  const healed: string[] = [];
  const reconcileIssueKeys: string[] = [];
  const unhealedAnomalies: Array<{ readonly key: string; readonly line: string }> = [];

  for (const issue of report.ghostRunning) {
    const lastHeal = state.autoHealAt[issue.identifier] ?? 0;
    if (nowMs - lastHeal >= autoHealCooldownMs) {
      try {
        if (params.removeRunningLabel) {
          await params.removeRunningLabel(issue.id);
        } else {
          await updateLinearIssueLabels(linearAuth!, issue.id, { remove: ["!running"] });
        }
        state.autoHealAt[issue.identifier] = nowMs;
        healed.push(`清除幽灵 \`!running\` 锁 ${issue.identifier}`);
        reconcileIssueKeys.push(issue.identifier);
        continue;
      } catch {
        // Fall through to anomaly report.
      }
    }
    unhealedAnomalies.push({
      key: `ghost:${issue.identifier}`,
      line: `幽灵 \`!running\`：${issue.identifier}（${issue.stateName}）| ${issue.url}`,
    });
  }

  for (const issue of report.staleTodo) {
    const lastHeal = state.autoHealAt[issue.identifier] ?? 0;
    if (nowMs - lastHeal >= autoHealCooldownMs) {
      state.autoHealAt[issue.identifier] = nowMs;
      healed.push(`补触发 Todo 滞留单 ${issue.identifier}`);
      reconcileIssueKeys.push(issue.identifier);
      continue;
    }
    unhealedAnomalies.push({
      key: `todo:${issue.identifier}`,
      line: `Todo 滞留：${issue.identifier}（${issue.title}）| ${issue.url}`,
    });
  }

  for (const issue of report.stalledProgress) {
    unhealedAnomalies.push({
      key: `stalled:${issue.identifier}`,
      line: `${issue.stateName} 滞留超 2h：${issue.identifier}（${issue.title}）| ${issue.url}`,
    });
  }

  for (const issue of report.blockedWaiting) {
    unhealedAnomalies.push({
      key: `blocked:${issue.identifier}`,
      line: `Blocked 待拍板：${issue.identifier}（${issue.title}）| ${issue.url}`,
    });
  }

  const freshAnomalies =
    params.mode === "heartbeat"
      ? unhealedAnomalies
      : unhealedAnomalies.filter(
          (item) => nowMs - (state.anomalyNotifiedAt[item.key] ?? 0) >= anomalyCooldownMs,
        );

  const shouldNotify =
    params.mode === "heartbeat" || healed.length > 0 || freshAnomalies.length > 0;

  let sentSlack = false;
  let renderedMessage: { readonly title: string; readonly text: string } | undefined;
  if (shouldNotify || params.skipSlackNotify) {
    const built = buildWatchdogSlackMessage({
      mode: params.mode,
      ...(params.slotLabel ? { slotLabel: params.slotLabel } : {}),
      report,
      healed,
      anomalies: freshAnomalies.map((a) => a.line),
    });
    renderedMessage = built;
    if (shouldNotify && !params.skipSlackNotify) {
      const ok = params.sendSlackOverride
        ? await params.sendSlackOverride(built)
        : (
            await sendSlackNotification({
              secrets: params.secrets,
              title: built.title,
              text: built.text,
              ...(params.slackThreadsFile ? { slackThreadsFile: params.slackThreadsFile } : {}),
              nowIso,
            })
          ).ok;
      sentSlack = ok;
      if (ok) {
        for (const item of freshAnomalies) {
          state.anomalyNotifiedAt[item.key] = nowMs;
        }
        if (params.mode === "heartbeat" && params.slotKey) {
          state.heartbeatSlots[params.slotKey] = nowIso;
        }
      }
    }
  }

  state.lastWatchdogAtMs = nowMs;
  writeWatchdogState(params.stateFile, state, nowMs);

  return {
    ok: true,
    sentSlack,
    healed,
    reconcileIssueKeys,
    ...(renderedMessage ? { message: renderedMessage } : {}),
    summary: `${params.mode}:active=${report.counts.totalActive},healed=${healed.length},anomalies=${freshAnomalies.length},slack=${sentSlack ? "sent" : "silent"}`,
  };
};

export const shouldRunWatchdogTick = (
  nowMs: number,
  stateFile: string | undefined,
  config?: Partial<WatchdogConfig>,
):
  | { readonly mode: "heartbeat"; readonly slotKey: string; readonly slotLabel: string }
  | { readonly mode: "watchdog" }
  | null => {
  if (config?.enabled === false) return null;
  const state = readWatchdogState(stateFile);
  const dueSlot = resolveDueHeartbeatSlot(
    nowMs,
    state,
    config?.heartbeat_hours ?? WATCHDOG_HEARTBEAT_HOURS,
  );
  if (dueSlot) {
    return { mode: "heartbeat", slotKey: dueSlot.slotKey, slotLabel: dueSlot.label };
  }
  const intervalMs =
    config?.interval_minutes !== undefined
      ? config.interval_minutes * 60 * 1000
      : WATCHDOG_INTERVAL_MS;
  const lastAt = state.lastWatchdogAtMs ?? 0;
  if (nowMs - lastAt >= intervalMs) {
    return { mode: "watchdog" };
  }
  return null;
};

export interface SelfUpdateCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface SelfUpdateResult {
  readonly ok: boolean;
  readonly title: string;
  readonly text: string;
  readonly updated?: boolean;
  readonly scheduleRestart?: () => void;
}

export const resolveT3CodeRepoDir = (startPath?: string): string | null => {
  const explicit = (process.env.T3_RECEIVER_REPO_DIR ?? "").trim();
  if (explicit && NodeFS.existsSync(NodePath.join(explicit, ".git"))) {
    return explicit;
  }
  const seed = startPath ?? process.argv[1] ?? process.cwd();
  let dir =
    NodeFS.existsSync(seed) && NodeFS.statSync(seed).isDirectory() ? seed : NodePath.dirname(seed);
  for (let i = 0; i < 8; i++) {
    if (
      NodeFS.existsSync(NodePath.join(dir, ".git")) &&
      NodeFS.existsSync(NodePath.join(dir, "package.json")) &&
      NodeFS.existsSync(NodePath.join(dir, "apps", "server"))
    ) {
      return dir;
    }
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
};

const defaultExecAsync = (
  cmd: string,
  args: ReadonlyArray<string>,
  cwd: string,
  timeoutMs: number,
): Promise<SelfUpdateCommandResult> =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(
      cmd,
      [...args],
      { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? (err ? err.message : "")),
        });
      },
    );
  });

const defaultScheduleLaunchdRestart = (label: string): void => {
  const safeLabel = /^[A-Za-z0-9._-]+$/u.test(label) ? label : "com.wjsource.t3code-server";
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    ["-c", `sleep 2 && /bin/launchctl kickstart -k gui/$(id -u)/${safeLabel}`],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
};

export const runSafeSelfUpdate = async (params: {
  readonly runningCount: number;
  readonly force?: boolean;
  readonly repoDir?: string | null;
  readonly launchdLabel?: string;
  readonly execCmd?: (
    cmd: string,
    args: ReadonlyArray<string>,
    cwd: string,
    timeoutMs: number,
  ) => Promise<SelfUpdateCommandResult>;
  readonly scheduleRestart?: (label: string) => void;
}): Promise<SelfUpdateResult> => {
  const force = params.force === true;
  if (params.runningCount > 0 && !force) {
    return {
      ok: false,
      title: "已跳过自更新（当前有任务运行中）",
      text: `本机当前有 ${params.runningCount} 个任务正在执行，为避免中断工作已取消重启。等任务结束后再发「更新服务」，或发「强制更新服务」强行更新。`,
    };
  }
  const repoDir = params.repoDir === undefined ? resolveT3CodeRepoDir() : params.repoDir;
  if (!repoDir) {
    return {
      ok: false,
      title: "自更新失败（未定位到仓库目录）",
      text: "未能自动找到 t3code 仓库目录，请检查服务启动路径或配置 T3_RECEIVER_REPO_DIR。",
    };
  }
  const execCmd = params.execCmd ?? defaultExecAsync;
  const label =
    params.launchdLabel ??
    ((process.env.T3_RECEIVER_LAUNCHD_LABEL ?? "").trim() || "com.wjsource.t3code-server");

  const statusRes = await execCmd("git", ["status", "--porcelain"], repoDir, 15_000);
  if (!statusRes.ok) {
    return {
      ok: false,
      title: "自更新失败（读取 git 状态异常）",
      text: (statusRes.stderr || statusRes.stdout).trim().slice(-600) || "git status 失败",
    };
  }
  if (statusRes.stdout.trim().length > 0) {
    const dirtyLines = statusRes.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const onlyLockfile =
      dirtyLines.length > 0 &&
      dirtyLines.every((line) => /^[A-Z?]{1,2}\s+pnpm-lock\.yaml$/u.test(line));
    if (onlyLockfile) {
      await execCmd("git", ["checkout", "--", "pnpm-lock.yaml"], repoDir, 15_000);
    } else if (!force) {
      return {
        ok: false,
        title: "已中止自更新（仓库存在未提交改动）",
        text: `\`${repoDir}\` 有未提交文件，已中止拉取以防冲突：\n\`\`\`\n${statusRes.stdout.trim().slice(0, 400)}\n\`\`\``,
      };
    }
  }

  const branchRes = await execCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], repoDir, 10_000);
  const branch = (branchRes.ok && branchRes.stdout.trim()) || "feat/local-receiver";
  const beforeRes = await execCmd("git", ["rev-parse", "--short", "HEAD"], repoDir, 10_000);
  const beforeSha = beforeRes.ok ? beforeRes.stdout.trim() : "unknown";

  const pullRes = await execCmd("git", ["pull", "--ff-only", "origin", branch], repoDir, 60_000);
  if (!pullRes.ok) {
    return {
      ok: false,
      title: "自更新失败（git pull 失败，服务未重启）",
      text: (pullRes.stderr || pullRes.stdout).trim().slice(-800) || "git pull --ff-only 失败",
    };
  }

  const afterRes = await execCmd("git", ["rev-parse", "--short", "HEAD"], repoDir, 10_000);
  const afterSha = afterRes.ok ? afterRes.stdout.trim() : beforeSha;
  if (afterSha === beforeSha && !force) {
    return {
      ok: true,
      updated: false,
      title: "已是最新版本，无需重启",
      text: `分支：\`${branch}\` | 当前提交：\`${afterSha}\``,
    };
  }

  const vpBin = NodePath.join(repoDir, "node_modules", ".bin", "vp");
  const buildRes = await execCmd(vpBin, ["run", "--filter", "t3", "build"], repoDir, 180_000);
  if (!buildRes.ok) {
    return {
      ok: false,
      title: "编译失败，已取消重启（旧服务继续运行）",
      text: (buildRes.stderr || buildRes.stdout).trim().slice(-900) || "vp build 失败",
    };
  }

  const restartFn = params.scheduleRestart ?? defaultScheduleLaunchdRestart;
  return {
    ok: true,
    updated: true,
    title: "代码已更新并编译通过，2 秒后自动重启",
    text: `分支：\`${branch}\` | 提交：\`${beforeSha}\` -> \`${afterSha}\`\n服务：\`${label}\``,
    scheduleRestart: () => restartFn(label),
  };
};

export const executeScriptAction = async (
  action: ReceiverScriptAction,
  event: NormalizedEvent,
  secrets: ReceiverSecrets,
  options?: {
    readonly dedupeFile?: string;
    readonly dotmailDedupeFile?: string;
    readonly nowIso?: string;
    readonly reposConfig?: ReceiverReposConfig;
    readonly threadId?: string | null;
    readonly threadUrl?: string | null;
    readonly slackThreadsFile?: string;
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
      let buildBlocked = false;
      let buildSummary = "";
      const isTopMilestoneParent =
        !check.parentParentId && (check.parentLabels?.includes("!gameplay") ?? false);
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

          if (isTopMilestoneParent && repo.local_path) {
            const detected = detectMilestoneFromIssue({
              title: check.parentTitle ?? "",
              description: check.parentDescription ?? "",
            });
            const buildRes = runMilestoneParentBuildAndSmoke({
              localRepoPath: repo.local_path,
              milestone: detected?.milestone ?? "M1",
              parentIdentifier: check.parentIdentifier,
            });
            if (buildRes.ran && buildRes.commentBody) {
              await commentOnLinearIssue(linearAuth, check.parentId, buildRes.commentBody);
            }
            if (buildRes.blocked) {
              buildBlocked = true;
              buildSummary = `:${buildRes.summary}`;
            } else if (buildRes.ran) {
              buildSummary = `:${buildRes.summary}`;
            }
          }
        }
      }

      if (buildBlocked) {
        const ok = await updateLinearIssueStateAndLabels(linearAuth, check.parentId, {
          stateName: "Blocked",
          removeLabels: ["!plan", "!implement", "!review", "!triage", "!running", "!finished"],
        });
        return {
          ok,
          summary: ok
            ? `parent_build_blocked:${check.parentIdentifier}${mrSummary}${buildSummary}`
            : `parent_block_update_failed:${check.parentIdentifier}`,
        };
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
          ? `parent_entered_review:${check.parentIdentifier}${mrSummary}${buildSummary}`
          : `parent_update_failed:${check.parentIdentifier}`,
      };
    }

    case "linear_milestone_advance":
      return runMilestoneAdvance(
        event,
        secrets,
        options?.reposConfig ? { reposConfig: options.reposConfig } : undefined,
      );

    case "review_auto_merge":
      return runReviewAutoMerge(
        event,
        secrets,
        options?.reposConfig?.gitlab_base ?? "http://192.168.0.11",
        options?.reposConfig ? { reposConfig: options.reposConfig } : undefined,
      );

    case "dingtalk_notify": {
      const hasSlack =
        Boolean(resolveSlackWebhookUrl(secrets)) ||
        Boolean(
          resolveSlackBotToken(secrets) &&
          resolveDefaultSlackChannelId(secrets, options?.slackThreadsFile),
        );
      const dingtalkWebhookUrl = secrets.dingtalk_webhook_url?.trim();
      if (!hasSlack && !dingtalkWebhookUrl) {
        return {
          ok: false,
          summary: "missing SLACK_BOT_TOKEN/SLACK_WEBHOOK_URL or DINGTALK_WEBHOOK_URL",
        };
      }
      const issue = event.issue;
      if (!issue) return { ok: false, summary: "missing issue payload" };

      let effectiveIssue = issue;
      let full: Awaited<ReturnType<typeof fetchLinearIssue>> = null;
      if (linearAuth) {
        try {
          full = await fetchLinearIssue(linearAuth, issue.id);
          if (full && !full.archived) {
            effectiveIssue = full.issue;
          }
        } catch {
          full = null;
        }
      }

      const failureRule = event.eventType.startsWith("failed_from:")
        ? event.eventType.slice("failed_from:".length)
        : null;
      const isManualAcceptance =
        !failureRule &&
        effectiveIssue.labels.includes("!review") &&
        requiresManualAcceptance(effectiveIssue);
      const dedupeKey = failureRule
        ? `${effectiveIssue.identifier}:${event.eventType}:failed`
        : `${effectiveIssue.identifier}:${effectiveIssue.stateName}:${isManualAcceptance ? "accept" : "blocked"}`;
      const seen = readDingTalkDedupe(options?.dedupeFile);
      if (dedupeKey in seen) {
        return { ok: true, summary: "deduped_persistent" };
      }

      if (full) {
        if (failureRule) {
          if (full.issue.stateName === "Done" || full.issue.stateName === "Canceled") {
            return { ok: true, summary: `skipped:state_now_${full.issue.stateName}` };
          }
        } else {
          if (!isManualAcceptance && full.issue.stateName !== "Blocked") {
            return { ok: true, summary: `skipped:state_now_${full.issue.stateName}` };
          }
          if (isManualAcceptance && !hasLatestReviewApproval(full.comments)) {
            return { ok: true, summary: "skipped:review_not_approved_yet" };
          }
          const alreadyNotified = full.comments.some(
            (c) => c.body.includes("已发过钉钉提醒") || c.body.includes("已发过 Slack 提醒"),
          );
          if (alreadyNotified) {
            recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
            return { ok: true, summary: "deduped_already_notified" };
          }
        }
      }

      const { title, text } = buildDingTalkNotifyMessage({
        issue: effectiveIssue,
        isManualAcceptance,
        threadUrl: options?.threadUrl ?? null,
        assistantReady: event.eventType === "chained_from:human-decision-assist",
        failureRule,
      });
      if (hasSlack) {
        const res = await sendSlackNotification({
          secrets,
          title,
          text,
          ...(options?.slackThreadsFile ? { slackThreadsFile: options.slackThreadsFile } : {}),
          ...(options?.threadId ? { bindThreadId: options.threadId } : {}),
          ...(options?.nowIso ? { nowIso: options.nowIso } : {}),
        });
        if (res.ok) {
          recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
        }
        return {
          ok: res.ok,
          summary: res.ok ? (res.bound ? "slack_sent_bound" : "slack_sent") : "slack_http_error",
        };
      }
      const sent = await sendDingTalkMarkdown(dingtalkWebhookUrl!, title, text);
      if (sent) {
        recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
      }
      return { ok: sent, summary: sent ? "dingtalk_sent" : "dingtalk_http_error" };
    }

    case "dotmail_forward": {
      const issue = event.issue;
      if (!issue) return { ok: false, summary: "missing issue payload" };

      let effectiveIssue = issue;
      let comments: ReadonlyArray<{ readonly body: string; readonly createdAt?: string }> = [];
      if (linearAuth) {
        try {
          const full = await fetchLinearIssue(linearAuth, issue.id);
          if (full && !full.archived) {
            effectiveIssue = full.issue;
            comments = full.comments;
          }
        } catch {
          // Fall back to webhook payload if Linear API is transiently unreachable.
        }
      }

      const nowIso = options?.nowIso ?? "";
      const parsedNowMs = nowIso ? Date.parse(nowIso) : Number.NaN;
      const dedupeFile = options?.dotmailDedupeFile;
      const dedupeMap = readDingTalkDedupe(dedupeFile);
      const check = shouldSkipDotmailEvent({
        issue: effectiveIssue,
        dedupeMap,
        nowMs: Number.isFinite(parsedNowMs) ? parsedNowMs : Number.POSITIVE_INFINITY,
      });
      if (check.skip) {
        return { ok: true, summary: check.reason ?? "skipped" };
      }

      const smtpHost = secrets.dotmail_smtp_host?.trim() || "smtp.gmail.com";
      const smtpPort = secrets.dotmail_smtp_port ?? 465;
      const smtpUser = secrets.dotmail_smtp_user?.trim() || "source2728@gmail.com";
      const dotmailTo = secrets.dotmail_to?.trim() || "source2728@dotmail.com";
      const { subject, body } = buildDotmailMessage({ issue: effectiveIssue, comments });

      const webhookUrl =
        secrets.dotmail_webhook_url?.trim() ||
        resolveKeychainGeneric("t3code-dotmail-webhook-url", smtpUser);
      if (webhookUrl) {
        const webhookToken =
          secrets.dotmail_webhook_token?.trim() ||
          resolveKeychainGeneric("t3code-dotmail-webhook-token", smtpUser) ||
          "";
        const proxyUrl = secrets.dotmail_proxy_url?.trim() || "http://127.0.0.1:7890";
        const sent = await sendDotmailWebhook({
          url: webhookUrl,
          token: webhookToken,
          proxy: proxyUrl,
          to: dotmailTo,
          subject,
          body,
        });
        if (sent.ok) {
          recordDingTalkDedupe(dedupeFile, check.dedupeKey, nowIso);
          return { ok: true, summary: `dotmail_sent_webhook:${check.dedupeKey}` };
        }
        return { ok: false, summary: `dotmail_webhook_error:${sent.error ?? "unknown"}` };
      }

      const smtpPass = resolveDotmailSmtpPassword(secrets, smtpUser);
      if (!smtpPass) {
        return {
          ok: false,
          summary: `missing_dotmail_smtp_pass (set Keychain service=t3code-dotmail-webhook-url or t3code-dotmail-smtp for ${smtpUser})`,
        };
      }

      const sent = await sendDotmailSmtp({
        host: smtpHost,
        port: smtpPort,
        user: smtpUser,
        pass: smtpPass,
        to: dotmailTo,
        subject,
        body,
      });
      if (sent.ok) {
        recordDingTalkDedupe(dedupeFile, check.dedupeKey, nowIso);
        return { ok: true, summary: `dotmail_sent:${check.dedupeKey}` };
      }
      return { ok: false, summary: `dotmail_smtp_error:${sent.error ?? "unknown"}` };
    }

    case "dot_dingtalk_bridge": {
      const comment = event.comment;
      if (!comment) return { ok: true, summary: "skipped:missing_comment" };
      const summary = extractDotNotifyHumanMessage(comment.body);
      if (!summary) {
        return { ok: true, summary: "skipped:not_dot_notify" };
      }

      const hasSlack =
        Boolean(resolveSlackWebhookUrl(secrets)) ||
        Boolean(
          resolveSlackBotToken(secrets) &&
          resolveDefaultSlackChannelId(secrets, options?.slackThreadsFile),
        );
      const dingtalkWebhookUrl = secrets.dingtalk_webhook_url?.trim();
      if (!hasSlack && !dingtalkWebhookUrl) {
        return {
          ok: false,
          summary: "missing SLACK_BOT_TOKEN/SLACK_WEBHOOK_URL or DINGTALK_WEBHOOK_URL",
        };
      }

      const dedupeKey = `dot-comment:${comment.id}`;
      const seen = readDingTalkDedupe(options?.dedupeFile);
      if (dedupeKey in seen) {
        return { ok: true, summary: "deduped_persistent" };
      }

      let effectiveIssue: Pick<NormalizedIssue, "identifier" | "title" | "stateName" | "url"> =
        event.issue ?? {
          identifier: comment.issueId ?? "UNKNOWN",
          title: "",
          stateName: "",
          url: comment.url ?? "",
        };
      const lookupRef = event.issue?.id ?? comment.issueId;
      if (
        linearAuth &&
        lookupRef &&
        (!effectiveIssue.title || effectiveIssue.identifier === lookupRef)
      ) {
        try {
          const full = await fetchLinearIssue(linearAuth, lookupRef);
          if (full && !full.archived) {
            effectiveIssue = full.issue;
          }
        } catch {
          // Best-effort enrichment; fall back to webhook payload.
        }
      }

      const { title, text } = buildDotDingTalkBridgeMessage({
        issue: effectiveIssue,
        summary,
        ...(comment.url !== undefined ? { commentUrl: comment.url } : {}),
      });
      if (hasSlack) {
        const res = await sendSlackNotification({
          secrets,
          title,
          text,
          ...(options?.slackThreadsFile ? { slackThreadsFile: options.slackThreadsFile } : {}),
          ...(options?.nowIso ? { nowIso: options.nowIso } : {}),
        });
        if (res.ok) {
          recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
        }
        return { ok: res.ok, summary: res.ok ? "dot_slack_sent" : "slack_http_error" };
      }
      const sent = await sendDingTalkMarkdown(dingtalkWebhookUrl!, title, text);
      if (sent) {
        recordDingTalkDedupe(options?.dedupeFile, dedupeKey, options?.nowIso ?? "recorded");
      }
      return { ok: sent, summary: sent ? "dot_dingtalk_sent" : "dingtalk_http_error" };
    }

    case "linear_health_watchdog": {
      const mode =
        event.eventType === "heartbeat" || event.rawPayload.mode === "heartbeat"
          ? "heartbeat"
          : "watchdog";
      const runningKeys = new Set<string>(
        Array.isArray(event.rawPayload.runningIssueKeys)
          ? event.rawPayload.runningIssueKeys.filter((k): k is string => typeof k === "string")
          : [],
      );
      return runLinearHealthWatchdog({
        secrets,
        runningIssueKeys: runningKeys,
        mode,
        ...(options?.slackThreadsFile ? { slackThreadsFile: options.slackThreadsFile } : {}),
        ...(options?.dedupeFile
          ? {
              stateFile: NodePath.join(NodePath.dirname(options.dedupeFile), "watchdog-state.json"),
            }
          : {}),
      });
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
