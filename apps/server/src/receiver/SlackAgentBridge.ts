// oxlint-disable effecttsgo/node-builtin-import -- receiver slack socket bridge fs/keychain boundary
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CommandId, MessageId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Undici from "undici";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { resolveRepoForText } from "./matcher.ts";
import {
  loadReposConfigFromDisk,
  loadSecretsFromDisk,
  type ReceiverSecrets,
  type RuleStorePaths,
} from "./ruleStore.ts";
import type { ReceiverReposConfig } from "./types.ts";

class SlackBridgeError extends Schema.TaggedError<SlackBridgeError>()("SlackBridgeError", {
  cause: Schema.Defect(),
}) {}

const DEFAULT_ALLOWED_SLACK_USERS = "U0C5DMDTQG5";
const DEFAULT_SLACK_AGENT_MODEL = "swe-2-1-medium";
const DEFAULT_SLACK_PROXY_URL = "http://127.0.0.1:7890";
const SLACK_AGENT_TIMEOUT_MS = 15 * 60 * 1000;
const SLACK_SOCKET_HELLO_TIMEOUT_MS = 15_000;
const SLACK_SOCKET_IDLE_ROTATE_MS = 3 * 60 * 1000;
const SLACK_SOCKET_CHECK_INTERVAL_MS = 15_000;
const MAX_SLACK_REPLY_CHARS = 3500;
const MAX_SEEN_EVENT_IDS = 500;

export interface SlackEventPayload {
  readonly type?: string;
  readonly subtype?: string;
  readonly bot_id?: string;
  readonly user?: string;
  readonly text?: string;
  readonly channel?: string;
  readonly channel_type?: string;
  readonly ts?: string;
  readonly thread_ts?: string;
}

export interface SlackThreadBinding {
  readonly projectId?: string;
  readonly threadId: string;
  readonly updatedAt?: string;
}

export const stripSlackBotMention = (text: string): string =>
  text
    .replace(/^\s*<@[A-Z0-9]+>\s*/u, "")
    .replace(/\s*<@[A-Z0-9]+>\s*/gu, " ")
    .trim();

export const isSlackWatchdogCommand = (prompt: string): boolean => {
  const normalized = prompt.trim().replace(/[。！!？?]+$/u, "");
  return /^(\/?watchdog|巡检|立即巡检|手动巡检|自检|立即自检)$/iu.test(normalized);
};

export const parseSlackSelfUpdateCommand = (prompt: string): { readonly force: boolean } | null => {
  const normalized = prompt.trim().replace(/[。！!？?]+$/u, "");
  if (/^(\/?self-update|更新服务|自更新|拉取重启|重启更新)$/iu.test(normalized)) {
    return { force: false };
  }
  if (/^(\/?self-update\s+--force|强制更新服务|强制自更新|强制重启更新)$/iu.test(normalized)) {
    return { force: true };
  }
  return null;
};

export const parseAllowedSlackUsers = (raw?: string): ReadonlySet<string> => {
  const source = raw?.trim() || DEFAULT_ALLOWED_SLACK_USERS;
  const ids = source
    .split(/[\s,]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return new Set(ids);
};

export const isAllowedSlackAgentEvent = (
  event: SlackEventPayload | undefined,
  allowedUsers: ReadonlySet<string>,
): boolean => {
  if (!event) return false;
  if (event.bot_id || event.subtype === "bot_message") return false;
  const isMention = event.type === "app_mention";
  const isDirectMessage = event.type === "message" && event.channel_type === "im" && !event.subtype;
  if (!isMention && !isDirectMessage) return false;
  if (!event.user || !allowedUsers.has(event.user)) return false;
  if (!event.channel || !event.ts) return false;
  return stripSlackBotMention(event.text ?? "").length > 0;
};

export const formatSlackAgentReply = (params: {
  readonly replyText: string;
  readonly threadUrl: string | null;
  readonly timedOut?: boolean;
  readonly failed?: boolean;
}): string => {
  let body = params.replyText
    .replace(/\*\*([^*\n]+)\*\*/gu, "*$1*")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gu, "<$2|$1>")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  if (!body) {
    body = params.timedOut
      ? "本机 SWE 2.1 执行超时，请点击下方链接查看会话详情。"
      : params.failed
        ? "本机 SWE 2.1 执行失败，请点击下方链接查看会话日志。"
        : "已完成处理（无文本输出）。";
  }
  if (body.length > MAX_SLACK_REPLY_CHARS) {
    body = `${body.slice(0, MAX_SLACK_REPLY_CHARS)}\n…（已截断，完整内容请看 T3 Code 会话）`;
  }
  if (params.threadUrl) {
    return `${body}\n\n<${params.threadUrl}|在 T3 Code 查看完整会话>`;
  }
  return body;
};

const readKeychainGeneric = (service: string, account = "default"): string | null => {
  if (!NodeFS.existsSync("/usr/bin/security")) return null;
  const proc = NodeChildProcess.spawnSync(
    "/usr/bin/security",
    ["find-generic-password", "-s", service, "-a", account, "-w"],
    { encoding: "utf8", timeout: 2000 },
  );
  return proc.status === 0 && proc.stdout.trim() ? proc.stdout.trim() : null;
};

export interface SlackBridgeConfig {
  readonly appToken: string;
  readonly botToken: string;
  readonly proxyUrl: string;
  readonly allowedUsers: ReadonlySet<string>;
  readonly model: string;
  readonly workspaceCwd: string;
}

export const resolveSlackBridgeConfig = (
  secrets: ReceiverSecrets,
  storePaths: RuleStorePaths,
): SlackBridgeConfig | null => {
  const appToken =
    secrets.slack_app_token?.trim() || readKeychainGeneric("t3code-slack-app-token") || "";
  const botToken =
    secrets.slack_bot_token?.trim() || readKeychainGeneric("t3code-slack-bot-token") || "";
  if (!appToken || !botToken) return null;
  return {
    appToken,
    botToken,
    proxyUrl: secrets.dotmail_proxy_url?.trim() || DEFAULT_SLACK_PROXY_URL,
    allowedUsers: parseAllowedSlackUsers(secrets.slack_allowed_users),
    model: secrets.slack_agent_model?.trim() || DEFAULT_SLACK_AGENT_MODEL,
    workspaceCwd: secrets.slack_agent_cwd?.trim() || storePaths.defaultWorkspaceDir,
  };
};

export const readSlackThreadMap = (filePath: string): Record<string, SlackThreadBinding> => {
  if (!NodeFS.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, SlackThreadBinding>)
      : {};
  } catch {
    return {};
  }
};

export const writeSlackThreadBinding = (
  filePath: string,
  key: string,
  binding: SlackThreadBinding,
): void => {
  try {
    const current = readSlackThreadMap(filePath);
    current[key] = {
      ...binding,
      updatedAt: binding.updatedAt ?? DateTime.formatIso(DateTime.nowUnsafe()),
    };
    NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    NodeFS.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    NodeFS.renameSync(tmp, filePath);
  } catch {
    // Non-fatal persistence error; in-memory thread still works.
  }
};

export const resolveDefaultSlackChannelId = (
  secrets: ReceiverSecrets,
  slackThreadsFile?: string,
): string | null => {
  const configured =
    secrets.slack_channel_id?.trim() || readKeychainGeneric("t3code-slack-channel-id") || "";
  if (configured) return configured;
  if (!slackThreadsFile) return null;
  const entries = Object.entries(readSlackThreadMap(slackThreadsFile)).filter(([key]) =>
    /^[CG][A-Z0-9]+:/u.test(key),
  );
  if (entries.length === 0) return null;
  entries.sort((a, b) => (a[1].updatedAt ?? "").localeCompare(b[1].updatedAt ?? ""));
  const latestKey = entries.at(-1)?.[0] ?? "";
  const channelId = latestKey.split(":")[0]?.trim();
  return channelId || null;
};

const KNOWN_LOCAL_REPO_FALLBACKS: ReadonlyArray<{
  readonly patterns: ReadonlyArray<RegExp>;
  readonly label: string;
  readonly candidates: ReadonlyArray<string>;
}> = [
  {
    patterns: [/\bt3code\b/iu, /t3\s*code/iu],
    label: "WJSource/t3code",
    candidates: ["/Volumes/wjdata/Devin/Workers/worker-1/repos/t3code", "/Users/wjai/work/t3code"],
  },
];

export const resolveSlackWorkspaceCwd = (params: {
  readonly prompt: string;
  readonly reposConfig: ReceiverReposConfig;
  readonly defaultCwd: string;
  readonly pathExists?: (path: string) => boolean;
}): { readonly cwd: string; readonly matchedRepo: string | null } => {
  const exists = params.pathExists ?? ((p: string) => NodeFS.existsSync(p));
  const aliasMatch = resolveRepoForText(params.prompt, params.reposConfig);
  if (aliasMatch && exists(aliasMatch.local_path)) {
    return { cwd: aliasMatch.local_path, matchedRepo: aliasMatch.gitlab_path };
  }
  for (const fallback of KNOWN_LOCAL_REPO_FALLBACKS) {
    if (fallback.patterns.some((re) => re.test(params.prompt))) {
      const found = fallback.candidates.find((candidate) => exists(candidate));
      if (found) {
        return { cwd: found, matchedRepo: fallback.label };
      }
    }
  }
  return { cwd: params.defaultCwd, matchedRepo: null };
};

export const buildSlackAgentPrompt = (params: {
  readonly prompt: string;
  readonly isFollowUp: boolean;
  readonly matchedRepo?: string | null;
}): string => {
  if (params.isFollowUp) return params.prompt;
  const repoLine = params.matchedRepo ? `已自动定位工作区仓库：${params.matchedRepo}。\n` : "";
  return [
    "【Slack 本机 SWE 2.1 对话约束】",
    `${repoLine}默认只读模式：先查代码、查日志、分析原因或给出方案，不要修改文件、切换分支、提交代码或创建 MR；只有当用户明确要求「修改/修复/实现/提交/提 MR」时，才执行代码改动。回答请简洁直接，便于在 Slack 线程阅读。`,
    "",
    "用户消息：",
    params.prompt,
  ].join("\n");
};

const slackApiPost = async (
  endpoint: string,
  token: string,
  body: Record<string, unknown>,
  dispatcher: Undici.ProxyAgent | undefined,
): Promise<{ readonly ok: boolean; readonly data: Record<string, unknown> }> => {
  const res = await Undici.fetch(`https://slack.com/api/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    ...(dispatcher ? { dispatcher } : {}),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { ok: res.ok && data.ok === true, data };
};

export interface SlackAgentBridgeDeps {
  readonly storePaths: RuleStorePaths;
  readonly scope: Scope.Scope;
  readonly launches: typeof ThreadLaunch.ThreadLaunchService.Service;
  readonly threads: ThreadManagement.ThreadManagementServiceShape;
  readonly orchestrator: Orchestrator.OrchestratorV2Shape;
  readonly resolveOrBootstrapProject: (
    workspaceRoot: string,
    title: string,
  ) => Effect.Effect<ProjectId, Error>;
  readonly getThreadUrl: (threadId: string) => string | null;
  readonly runWatchdogNow?: () => Effect.Effect<
    { readonly ok: boolean; readonly title: string; readonly text: string },
    Error
  >;
  readonly runSelfUpdate?: (options: { readonly force: boolean }) => Effect.Effect<
    {
      readonly ok: boolean;
      readonly title: string;
      readonly text: string;
      readonly scheduleRestart?: () => void;
    },
    Error
  >;
}

const trySlack = <A>(thunk: () => Promise<A>): Effect.Effect<A, SlackBridgeError> =>
  Effect.tryPromise({
    try: thunk,
    catch: (cause) => new SlackBridgeError({ cause }),
  });

export const runSlackAgentBridgeLoop = (deps: SlackAgentBridgeDeps): Effect.Effect<void> => {
  const threadMapFile = NodePath.join(deps.storePaths.automationsDir, "slack-threads.json");
  const seenEventIds = new Set<string>();
  let loggedConnected = false;

  const handleSlackEvent = Effect.fn("SlackAgentBridge.handleSlackEvent")(
    function* (config: SlackBridgeConfig, event: SlackEventPayload) {
      const dispatcher = config.proxyUrl ? new Undici.ProxyAgent(config.proxyUrl) : undefined;
      const channel = event.channel!;
      const replyThreadTs = event.thread_ts ?? event.ts!;
      const prompt = stripSlackBotMention(event.text ?? "");
      const threadKey = `${channel}:${replyThreadTs}`;

      yield* trySlack(() =>
        slackApiPost(
          "reactions.add",
          config.botToken,
          { channel, timestamp: event.ts!, name: "eyes" },
          dispatcher,
        ),
      ).pipe(Effect.ignore);

      if (isSlackWatchdogCommand(prompt) && deps.runWatchdogNow) {
        const res = yield* deps.runWatchdogNow().pipe(
          Effect.catch((err) =>
            Effect.succeed({
              ok: false,
              title: "Linear 巡检失败",
              text: err instanceof Error ? err.message : String(err),
            }),
          ),
        );
        yield* trySlack(() =>
          slackApiPost(
            "chat.postMessage",
            config.botToken,
            {
              channel,
              thread_ts: replyThreadTs,
              text: `*${res.title}*\n${res.text}`,
            },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        yield* trySlack(() =>
          slackApiPost(
            "reactions.remove",
            config.botToken,
            { channel, timestamp: event.ts!, name: "eyes" },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        yield* trySlack(() =>
          slackApiPost(
            "reactions.add",
            config.botToken,
            {
              channel,
              timestamp: event.ts!,
              name: res.ok ? "white_check_mark" : "x",
            },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        if (dispatcher) {
          yield* trySlack(() => dispatcher.close()).pipe(Effect.ignore);
        }
        return;
      }

      const selfUpdateCmd = parseSlackSelfUpdateCommand(prompt);
      if (selfUpdateCmd && deps.runSelfUpdate) {
        const res = yield* deps.runSelfUpdate(selfUpdateCmd).pipe(
          Effect.catch((err) =>
            Effect.succeed({
              ok: false,
              title: "自更新失败",
              text: err instanceof Error ? err.message : String(err),
              scheduleRestart: undefined,
            }),
          ),
        );
        yield* trySlack(() =>
          slackApiPost(
            "chat.postMessage",
            config.botToken,
            {
              channel,
              thread_ts: replyThreadTs,
              text: `*${res.title}*\n${res.text}`,
            },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        yield* trySlack(() =>
          slackApiPost(
            "reactions.remove",
            config.botToken,
            { channel, timestamp: event.ts!, name: "eyes" },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        yield* trySlack(() =>
          slackApiPost(
            "reactions.add",
            config.botToken,
            {
              channel,
              timestamp: event.ts!,
              name: res.ok ? "white_check_mark" : "x",
            },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        if (dispatcher) {
          yield* trySlack(() => dispatcher.close()).pipe(Effect.ignore);
        }
        res.scheduleRestart?.();
        return;
      }

      const existing = readSlackThreadMap(threadMapFile)[threadKey];
      const runUuid = NodeCrypto.randomUUID();
      const commandId = CommandId.make(`slack:cmd:${runUuid}`);
      const messageId = MessageId.make(`slack:msg:${runUuid}`);

      let projectId: ProjectId;
      let threadId: ThreadId;
      let runId: ReturnType<typeof Object> | null = null;

      if (existing) {
        threadId = ThreadId.make(existing.threadId);
        yield* deps.orchestrator.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId,
          text: buildSlackAgentPrompt({ prompt, isFollowUp: true }),
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        });
        const projection = yield* deps.orchestrator.getThreadProjection(threadId);
        projectId = existing.projectId
          ? ProjectId.make(existing.projectId)
          : projection.thread.projectId;
        if (!existing.projectId) {
          writeSlackThreadBinding(threadMapFile, threadKey, { projectId, threadId });
        }
        const run = projection.runs.find((r) => r.userMessageId === messageId);
        runId = run?.id ?? projection.runs.at(-1)?.id ?? null;
      } else {
        const reposConfig = loadReposConfigFromDisk(deps.storePaths);
        const resolvedWorkspace = resolveSlackWorkspaceCwd({
          prompt,
          reposConfig,
          defaultCwd: config.workspaceCwd,
        });
        projectId = yield* deps.resolveOrBootstrapProject(
          resolvedWorkspace.cwd,
          resolvedWorkspace.matchedRepo
            ? `Slack Agent (${resolvedWorkspace.matchedRepo})`
            : "Slack SWE 2.1 Agent",
        );
        threadId = ThreadId.make(`slack:${runUuid.slice(0, 12)}`);
        const title = `[Slack] ${prompt.replace(/\s+/gu, " ").slice(0, 56)}`;
        const launched = yield* deps.launches.launch({
          commandId,
          threadId,
          projectId,
          title,
          titleRenamed: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("devin-acp"),
            model: config.model,
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId,
            text: buildSlackAgentPrompt({
              prompt,
              isFollowUp: false,
              matchedRepo: resolvedWorkspace.matchedRepo,
            }),
            attachments: [],
          },
          createdBy: "user",
          creationSource: "server",
        });
        threadId = launched.threadId;
        writeSlackThreadBinding(threadMapFile, threadKey, {
          projectId,
          threadId,
        });
        const run = launched.projection.runs.find((r) => r.userMessageId === messageId);
        runId = run?.id ?? launched.projection.runs.at(-1)?.id ?? null;
      }

      const threadUrl = deps.getThreadUrl(threadId);
      if (!runId) {
        yield* trySlack(() =>
          slackApiPost(
            "chat.postMessage",
            config.botToken,
            {
              channel,
              thread_ts: replyThreadTs,
              text: formatSlackAgentReply({
                replyText: "已创建本机 SWE 2.1 会话，但未拿到运行 ID，请在 T3 Code 查看。",
                threadUrl,
                failed: true,
              }),
            },
            dispatcher,
          ),
        ).pipe(Effect.ignore);
        return;
      }

      const waited = yield* deps.threads.waitForThread({
        projectId,
        threadId,
        runId: runId as never,
        timeoutMs: SLACK_AGENT_TIMEOUT_MS,
      });

      const finalProjection = yield* deps.orchestrator.getThreadProjection(threadId);
      const targetRunId = waited.resultRun?.id ?? waited.run?.id ?? runId;
      const assistantMessages = finalProjection.messages.filter(
        (m) => m.role === "assistant" && m.runId === targetRunId && m.text.trim().length > 0,
      );
      const fallbackAssistant = finalProjection.messages
        .filter((m) => m.role === "assistant" && m.text.trim().length > 0)
        .at(-1);
      const replyText =
        assistantMessages.map((m) => m.text.trim()).join("\n\n") || fallbackAssistant?.text || "";

      const failed = !waited.timedOut && waited.run?.status !== "completed";
      const slackText = formatSlackAgentReply({
        replyText,
        threadUrl,
        timedOut: waited.timedOut,
        failed,
      });

      yield* trySlack(() =>
        slackApiPost(
          "chat.postMessage",
          config.botToken,
          {
            channel,
            thread_ts: replyThreadTs,
            text: slackText,
          },
          dispatcher,
        ),
      ).pipe(Effect.ignore);

      yield* trySlack(() =>
        slackApiPost(
          "reactions.remove",
          config.botToken,
          { channel, timestamp: event.ts!, name: "eyes" },
          dispatcher,
        ),
      ).pipe(Effect.ignore);

      yield* trySlack(() =>
        slackApiPost(
          "reactions.add",
          config.botToken,
          {
            channel,
            timestamp: event.ts!,
            name: waited.timedOut || failed ? "x" : "white_check_mark",
          },
          dispatcher,
        ),
      ).pipe(Effect.ignore);

      if (dispatcher) {
        yield* trySlack(() => dispatcher.close()).pipe(Effect.ignore);
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("SlackAgentBridge failed handling Slack event", { cause }),
    ),
  );

  const connectOnce = Effect.fn("SlackAgentBridge.connectOnce")(
    function* (config: SlackBridgeConfig) {
      const dispatcher = config.proxyUrl ? new Undici.ProxyAgent(config.proxyUrl) : undefined;
      const opened = yield* trySlack(() =>
        slackApiPost("apps.connections.open", config.appToken, {}, dispatcher),
      );
      const wsUrl = typeof opened.data.url === "string" ? opened.data.url : "";
      if (!opened.ok || !wsUrl) {
        yield* Effect.logWarning("SlackAgentBridge apps.connections.open failed", {
          error: opened.data.error ?? "unknown",
        });
        if (dispatcher) {
          yield* trySlack(() => dispatcher.close()).pipe(Effect.ignore);
        }
        return;
      }

      if (!loggedConnected) {
        loggedConnected = true;
        yield* Effect.logInfo("SlackAgentBridge connected to Slack Socket Mode", {
          model: config.model,
          allowedUsers: Array.from(config.allowedUsers),
        });
      } else {
        yield* Effect.logDebug("SlackAgentBridge rotated Slack Socket Mode connection");
      }

      const queue: Array<SlackEventPayload> = [];
      let notifyQueue: (() => void) | null = null;
      let closed = false;
      let sawHello = false;
      const openedAt = yield* Clock.currentTimeMillis;
      let lastActivityAt = openedAt;

      const ws = new Undici.WebSocket(wsUrl, dispatcher ? { dispatcher } : undefined);

      ws.addEventListener("message", (msgEvent) => {
        try {
          // oxlint-disable-next-line effecttsgo/global-date -- websocket event handler activity timestamp
          lastActivityAt = Date.now();
          const raw = typeof msgEvent.data === "string" ? msgEvent.data : String(msgEvent.data);
          const frame = JSON.parse(raw) as {
            readonly envelope_id?: string;
            readonly type?: string;
            readonly payload?: {
              readonly event_id?: string;
              readonly event?: SlackEventPayload;
            };
          };
          if (frame.type === "hello") {
            sawHello = true;
            return;
          }
          if (frame.envelope_id && ws.readyState === Undici.WebSocket.OPEN) {
            ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
          }
          if (frame.type === "disconnect") {
            ws.close();
            return;
          }
          if (frame.type === "events_api") {
            const eventId = frame.payload?.event_id;
            if (eventId) {
              if (seenEventIds.has(eventId)) return;
              seenEventIds.add(eventId);
              if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
                const first = seenEventIds.values().next().value;
                if (first) seenEventIds.delete(first);
              }
            }
            const ev = frame.payload?.event;
            if (isAllowedSlackAgentEvent(ev, config.allowedUsers) && ev) {
              queue.push(ev);
              notifyQueue?.();
              notifyQueue = null;
            }
          }
        } catch {
          // Ignore malformed Slack socket frames.
        }
      });

      const onCloseOrError = () => {
        closed = true;
        notifyQueue?.();
        notifyQueue = null;
      };
      ws.addEventListener("close", onCloseOrError);
      ws.addEventListener("error", onCloseOrError);

      // Local proxies (e.g. 127.0.0.1:7890) can silently drop idle WebSocket tunnels
      // without closing the loopback TCP socket. Rotate idle connections proactively
      // and abort if Slack never sends its initial `hello` frame.
      while (!closed) {
        while (queue.length > 0) {
          const next = queue.shift()!;
          yield* handleSlackEvent(config, next).pipe(Effect.forkIn(deps.scope));
        }
        const now = yield* Clock.currentTimeMillis;
        const missingHello = !sawHello && now - openedAt >= SLACK_SOCKET_HELLO_TIMEOUT_MS;
        const idleTooLong = now - lastActivityAt >= SLACK_SOCKET_IDLE_ROTATE_MS;
        const notOpen =
          ws.readyState === Undici.WebSocket.CLOSING || ws.readyState === Undici.WebSocket.CLOSED;
        if (missingHello || idleTooLong || notOpen) {
          closed = true;
          yield* Effect.try({
            try: () => ws.close(),
            catch: (cause) => new SlackBridgeError({ cause }),
          }).pipe(Effect.ignore);
          break;
        }
        yield* Effect.callback<void>((resume) => {
          if (closed || queue.length > 0) {
            resume(Effect.void);
            return;
          }
          notifyQueue = () => resume(Effect.void);
        }).pipe(Effect.timeoutOption(Duration.millis(SLACK_SOCKET_CHECK_INTERVAL_MS)));
        notifyQueue = null;
      }

      if (dispatcher) {
        yield* trySlack(() => dispatcher.close()).pipe(Effect.ignore);
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("SlackAgentBridge socket connection ended with error", { cause }),
    ),
  );

  return Effect.gen(function* () {
    let loggedDisabled = false;
    while (true) {
      const secrets = loadSecretsFromDisk(deps.storePaths);
      const config = resolveSlackBridgeConfig(secrets, deps.storePaths);
      if (!config) {
        if (!loggedDisabled) {
          loggedDisabled = true;
          yield* Effect.logInfo(
            "SlackAgentBridge inactive (set Keychain t3code-slack-app-token + t3code-slack-bot-token to enable)",
          );
        }
        yield* Effect.sleep(Duration.seconds(60));
        continue;
      }
      loggedDisabled = false;
      yield* connectOnce(config);
      yield* Effect.sleep(Duration.seconds(1));
    }
  });
};
