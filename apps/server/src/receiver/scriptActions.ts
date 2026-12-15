// oxlint-disable effecttsgo/node-builtin-import -- receiver local script/git/asset_guard subprocess runner
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  fetchLinearIssue,
  moveUnblockedDownstreamToTodo,
  setLinearIssueState,
} from "./linearClient.ts";
import type { ReceiverSecrets } from "./ruleStore.ts";
import type { NormalizedEvent, ReceiverScriptAction } from "./types.ts";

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

export const executeScriptAction = async (
  action: ReceiverScriptAction,
  event: NormalizedEvent,
  secrets: ReceiverSecrets,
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

    case "dingtalk_notify": {
      const webhookUrl = secrets.dingtalk_webhook_url;
      if (!webhookUrl) {
        return { ok: false, summary: "missing DINGTALK_WEBHOOK_URL" };
      }
      const issue = event.issue;
      if (!issue) return { ok: false, summary: "missing issue payload" };

      if (linearAuth) {
        try {
          const full = await fetchLinearIssue(linearAuth, issue.id);
          const alreadyNotified = full?.comments.some((c) => c.body.includes("已发过钉钉提醒"));
          if (alreadyNotified) {
            return { ok: true, summary: "deduped_already_notified" };
          }
        } catch {
          // Proceed with notification if comment lookup fails.
        }
      }

      const isManualAcceptance =
        issue.labels.includes("!review") &&
        issue.labels.includes("!finished") &&
        !issue.labels.includes("!accepted");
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
