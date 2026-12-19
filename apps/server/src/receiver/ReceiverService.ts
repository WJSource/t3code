// oxlint-disable effecttsgo/node-builtin-import -- receiver git/fs/uuid boundary
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CommandId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { resolveHeadlessConnectionString } from "../startupAccess.ts";
import {
  commentOnLinearIssue,
  createLinearAgentSessionOnIssue,
  emitLinearAgentActivity,
  resolveLinearAgentAuthHeader,
  fetchLinearIssue,
  hasBlockedGitPermissionIssues,
  isParentReadyForAcceptance,
  listRecentActiveLinearIssues,
  setLinearIssueState,
  updateLinearIssueLabels,
  updateLinearIssueStateAndLabels,
  upsertLinearStatusComment,
} from "./linearClient.ts";
import type { HandoffStage } from "./handoffContract.ts";
import {
  HandoffStateMachineEngine,
  loadDelegateRoutingConfig,
  saveDelegateRoutingConfig,
  type DelegateRoutingConfig,
} from "./handoffEngine.ts";
import {
  matchRule,
  normalizeGitLabWebhook,
  normalizeLinearWebhook,
  resolveRepoForText,
  verifyLinearSignature,
} from "./matcher.ts";
import {
  acquireLease,
  appendRunRecord,
  buildSkillInjectionBlock,
  ensureRuleStoreDirs,
  hasActiveLease,
  hasActiveLeaseForIssue,
  loadReposConfigFromDisk,
  loadRulesFromDisk,
  loadSecretsFromDisk,
  loadWatchdogConfigFromDisk,
  readActiveLeases,
  readPromptFile,
  readRecentRuns,
  releaseLease,
  releaseLeasesForIssue,
  resolveActionSkills,
  resolveRuleStorePaths,
  shortenLease,
  updateRuleOnDisk,
} from "./ruleStore.ts";
import {
  buildLinearRunStatusComment,
  buildPlanPrefetchContext,
  buildReviewPrefetchContext,
  buildT3ThreadUrl,
  countRecentRuleTimeouts,
  ensureGitLabIntegrationBranch,
  executeScriptAction,
  forwardToRemoteTarget,
  hasLatestReviewApproval,
  hasPersistentHumanDecisionAssist,
  isHandoffStageCompleted,
  isTimedOutDeliveryAlreadyCompleted,
  markPersistentHumanDecisionAssist,
  parentIntegrationBranchName,
  runAssetGuardSync,
  runLinearHealthWatchdog,
  runSafeSelfUpdate,
  shouldRunWatchdogTick,
  T3_RUN_STATUS_MARKER,
} from "./scriptActions.ts";
import { resolveSlackBridgeConfig, runSlackAgentBridgeLoop } from "./SlackAgentBridge.ts";
import {
  isDisallowedProvider,
  type NormalizedEvent,
  type NormalizedIssue,
  type ReceiverRule,
  type ReceiverRulePatch,
  type ReceiverRunRecord,
  type ReceiverThreadAction,
} from "./types.ts";

const IDEM_TTL_MS = 10 * 60 * 1000;
const FALLBACK_TTL_MS = 15 * 60 * 1000;
const RECONCILE_INTERVAL = Duration.minutes(2);
const DEFAULT_MAX_CONCURRENCY = 2;
export const RESTART_LEASE_GRACE_MS = 5 * 60 * 1000;

const SESSION_STATUS_LABELS = new Set(["!running", "!finished"]);
const TERMINAL_LINEAR_STATES = new Set(["Blocked", "Done", "Canceled", "Duplicate"]);

export const shouldSkipForRunningLabel = (
  rule: ReceiverRule,
  issue: NormalizedIssue | undefined,
): boolean => {
  if (rule.action.type === "script" || !issue) return false;
  if (rule.id === "human-decision-assist") return false;
  return issue.labels.includes("!running");
};

export const shouldReleaseRemoteLeasesOnEvent = (event: NormalizedEvent): boolean => {
  if (event.source !== "linear" || !event.issue) return false;
  if (TERMINAL_LINEAR_STATES.has(event.issue.stateName)) return true;
  if (event.issue.labels.includes("!running")) return false;
  if (event.eventType === "label_added") {
    const added = event.issue.addedLabel;
    return added !== undefined && !SESSION_STATUS_LABELS.has(added);
  }
  return event.eventType === "label_removed";
};

export const isLinearRuleStillApplicable = (
  rule: ReceiverRule,
  issue: NormalizedIssue,
  archived: boolean,
): boolean => {
  if (archived) return false;
  if (shouldSkipForRunningLabel(rule, issue)) return false;
  const when = rule.trigger.when;
  const { added_label: _ignoredAddedLabel, ...restWhen } = when ?? {};
  const ruleForLiveCheck: ReceiverRule = {
    ...rule,
    trigger: {
      ...rule.trigger,
      events: ["reconcile"],
      ...(when !== undefined ? { when: restWhen } : {}),
    },
  };
  return matchRule(ruleForLiveCheck, {
    source: "linear",
    eventType: "reconcile",
    idempotencyKey: `live:${issue.identifier}`,
    issue,
    rawPayload: { liveCheck: true },
  });
};

export const resolveMaxConcurrency = (
  envValue: string | undefined = process.env.T3_RECEIVER_MAX_CONCURRENCY,
): number => {
  const trimmed = envValue?.trim() ?? "";
  if (trimmed === "0") return 0;
  const raw = Number(trimmed);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_CONCURRENCY;
};

export const resolveTodoWatermark = (
  maxConcurrency: number,
  envValue: string | undefined = process.env.T3_RECEIVER_TODO_WATERMARK,
): number => {
  const trimmed = envValue?.trim() ?? "";
  if (trimmed !== "") {
    const raw = Number(trimmed);
    if (Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
  }
  return maxConcurrency > 0 ? maxConcurrency + 2 : 8;
};

const isReconcilerDisabled = (): boolean => {
  const raw = (process.env.T3_RECEIVER_DISABLE_RECONCILER ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
};

const isWatchdogDisabled = (): boolean => {
  const raw = (process.env.T3_RECEIVER_WATCHDOG_DISABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
};

const resolveLocalRunnerLabel = (): string => {
  const custom = (process.env.T3_RECEIVER_NODE_NAME ?? "").trim();
  if (custom) return custom;
  const host = NodeOS.hostname().replace(/\.local$/u, "");
  return host ? `本机 (${host})` : "Mac mini 本机";
};

const JsonRecordSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

class ReceiverOperationError extends Schema.TaggedError<ReceiverOperationError>()(
  "ReceiverOperationError",
  { cause: Schema.Defect() },
) {}

export interface ReceiverDispatchResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export class ReceiverService extends Context.Service<
  ReceiverService,
  {
    readonly health: () => Effect.Effect<Record<string, unknown>>;
    readonly listAutomations: () => Effect.Effect<{
      readonly rules: ReadonlyArray<ReceiverRule>;
      readonly runs: ReadonlyArray<ReceiverRunRecord>;
      readonly providers: ReadonlyArray<{
        readonly instanceId: string;
        readonly label: string;
        readonly status: string;
      }>;
      readonly automationsDir: string;
    }>;
    readonly updateAutomation: (
      id: string,
      patch: ReceiverRulePatch,
    ) => Effect.Effect<ReceiverRule | null>;
    readonly triggerAutomation: (
      id: string,
      input: { readonly issueKey?: string },
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly handleLinearWebhook: (
      rawBody: string,
      headers: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly handleGitLabWebhook: (
      rawBody: string,
      headers: Readonly<Record<string, string | undefined>>,
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly handleLegacyJob: (
      rawBody: string,
      headers: Readonly<Record<string, string | undefined>>,
      isLoopback: boolean,
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly handleHandoffSubmit: (
      rawBody: string,
      headers: Readonly<Record<string, string | undefined>>,
      isLoopback: boolean,
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly handleConfirmSplit: (
      rawBody: string,
      headers: Readonly<Record<string, string | undefined>>,
      isLoopback: boolean,
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly getDelegatesConfig: () => Effect.Effect<DelegateRoutingConfig>;
    readonly updateDelegatesConfig: (
      rawBody: string,
      headers: Readonly<Record<string, string | undefined>>,
      isLoopback: boolean,
    ) => Effect.Effect<ReceiverDispatchResponse>;
    readonly reconcileLinearOnce: () => Effect.Effect<{
      readonly scanned: number;
      readonly dispatched: number;
    }>;
    readonly startBackgroundLoops: () => Effect.Effect<void>;
  }
>()("t3/receiver/ReceiverService") {}

const execFileAsync = (
  cmd: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<boolean> =>
  new Promise((resolve) => {
    NodeChildProcess.execFile(cmd, [...args], { timeout: timeoutMs }, (err) => {
      resolve(!err);
    });
  });

const ensureGitRepo = async (
  gitlabBase: string,
  gitlabPath: string,
  localPath: string,
): Promise<void> => {
  if (NodeFS.existsSync(NodePath.join(localPath, ".git"))) {
    await execFileAsync("git", ["-C", localPath, "fetch", "origin", "--prune"], 60_000);
    return;
  }
  NodeFS.mkdirSync(NodePath.dirname(localPath), { recursive: true });
  await execFileAsync("git", ["clone", `${gitlabBase}/${gitlabPath}.git`, localPath], 180_000);
};

const renderBranchName = (template: string | undefined, issueKey: string): string => {
  const lower = issueKey.toLowerCase();
  if (!template) return `codex/${lower}-local`;
  return template.replaceAll("{{issue_key_lower}}", lower).replaceAll("{{issue_key}}", issueKey);
};

const resolveUniqueBranchName = async (
  localPath: string,
  baseBranch: string,
  runId: string,
): Promise<string> => {
  const exists = await execFileAsync(
    "git",
    ["-C", localPath, "show-ref", "--verify", "--quiet", `refs/heads/${baseBranch}`],
    10_000,
  );
  if (exists) {
    return `${baseBranch}-${runId.slice(0, 6)}`;
  }
  return baseBranch;
};

const decodeJsonRecordEffect = Schema.decodeEffect(JsonRecordSchema);
const decodeJsonRecord = (raw: string) => decodeJsonRecordEffect(raw).pipe(Effect.option);

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const scope = yield* Effect.scope;

  const storePaths = resolveRuleStorePaths(config.baseDir);
  ensureRuleStoreDirs(storePaths);
  loadDelegateRoutingConfig(storePaths.automationsDir);
  const maxConcurrency = resolveMaxConcurrency();
  const todoWatermark = resolveTodoWatermark(maxConcurrency);
  const handoffEngine = new HandoffStateMachineEngine({
    automationsDir: storePaths.automationsDir,
    todoWatermark,
  });

  const reconcilerDisabled = isReconcilerDisabled();
  const semaphore = maxConcurrency > 0 ? yield* Semaphore.make(maxConcurrency) : null;
  const seenIdem = new Map<string, { readonly ts: number; readonly runId: string }>();
  const cloudFallbackUntil = new Map<string, number>();
  const failureBackoff = new Map<string, { readonly count: number; readonly until: number }>();
  const inFlightIssueRules = new Set<string>();
  const inFlightIssues = new Set<string>();
  const activeAgentSessions = new Map<string, string>();
  const selfCreatedAgentSessions = new Map<string, number>();
  const SELF_CREATED_SESSION_TTL_MS = 10 * 60 * 1000;
  const scheduleLastRun = new Map<string, number>();
  let runningCount = 0;

  const FAILURE_BACKOFF_MS = 30 * 60 * 1000;

  const recordRuleFailure = (ruleId: string, issueKey: string, now: number): number => {
    const key = `${ruleId}:${issueKey}`;
    const prev = failureBackoff.get(key);
    const count = (prev && prev.until > now ? prev.count : 0) + 1;
    failureBackoff.set(key, {
      count,
      until: count >= 2 ? now + FAILURE_BACKOFF_MS : now + 5 * 60 * 1000,
    });
    return count;
  };

  const clearRuleFailure = (ruleId: string, issueKey: string | undefined): void => {
    if (!issueKey) return;
    failureBackoff.delete(`${ruleId}:${issueKey}`);
  };

  const isInFailureBackoff = (ruleId: string, issueKey: string, now: number): boolean => {
    const entry = failureBackoff.get(`${ruleId}:${issueKey}`);
    if (!entry) return false;
    if (entry.until <= now) {
      failureBackoff.delete(`${ruleId}:${issueKey}`);
      return false;
    }
    return entry.count >= 2;
  };

  const clearReconcileIdemForIssue = (issueKey: string): void => {
    const needle = `:reconcile:${issueKey}:`;
    for (const key of seenIdem.keys()) {
      if (key.includes(needle)) seenIdem.delete(key);
    }
  };

  const checkOrRecordIdem = (key: string, runId: string, now: number): string | null => {
    for (const [k, v] of seenIdem) {
      if (now - v.ts > IDEM_TTL_MS) seenIdem.delete(k);
    }
    if (!key) return null;
    const existing = seenIdem.get(key);
    if (existing) return existing.runId;
    seenIdem.set(key, { ts: now, runId });
    return null;
  };

  const markCloudFallback = (ruleId: string, issueKey: string, now: number): void => {
    if (!ruleId || !issueKey) return;
    cloudFallbackUntil.set(`${ruleId}:${issueKey}`, now + FALLBACK_TTL_MS);
  };

  const consumeCloudFallback = (ruleId: string, issueKey: string, now: number): boolean => {
    for (const [k, ts] of cloudFallbackUntil) {
      if (ts <= now) cloudFallbackUntil.delete(k);
    }
    const key = `${ruleId}:${issueKey}`;
    if (cloudFallbackUntil.has(key)) {
      cloudFallbackUntil.delete(key);
      return true;
    }
    return false;
  };

  const resolveOrBootstrapProject = Effect.fn("ReceiverService.resolveOrBootstrapProject")(
    function* (workspaceRoot: string, title: string) {
      const existing = yield* projects
        .getByWorkspaceRoot(workspaceRoot)
        .pipe(Effect.catch(() => Effect.succeedNone));
      if (Option.isSome(existing)) {
        return existing.value.id;
      }
      const id = ProjectId.make(`proj-receiver-${NodeCrypto.randomUUID().slice(0, 8)}`);
      const boot = yield* projects.bootstrap({
        commandId: CommandId.make(`receiver:project:${NodeCrypto.randomUUID()}`),
        projectId: id,
        workspaceRoot,
        title,
      });
      return boot.project.id;
    },
  );

  const resolveThreadIdForEvent = (
    event: NormalizedEvent,
    overrideThreadId?: string,
  ): string | null => {
    const issueKey = event.issue?.identifier ?? event.gitlab?.issueKey;
    let threadId = overrideThreadId ?? event.sourceThreadId;
    if (!threadId && issueKey) {
      const recent = readRecentRuns(storePaths, 100);
      const assistRun = recent.find(
        (r) => r.issueKey === issueKey && r.ruleId === "human-decision-assist" && r.threadId,
      );
      const anyRun = assistRun ?? recent.find((r) => r.issueKey === issueKey && r.threadId);
      threadId = anyRun?.threadId;
    }
    return threadId ?? null;
  };

  const resolveThreadUrlForEvent = (
    event: NormalizedEvent,
    overrideThreadId?: string,
  ): string | null => {
    const threadId = resolveThreadIdForEvent(event, overrideThreadId);
    if (!threadId) return null;
    const baseUrl =
      process.env.T3_PUBLIC_URL?.trim() ||
      resolveHeadlessConnectionString(config.host, config.port, {
        privateNetworkOnly: config.privateNetworkOnly,
        platform,
      });
    return buildT3ThreadUrl({ baseUrl, environmentId, threadId });
  };

  const applyThreadFailureAction = Effect.fn("ReceiverService.applyThreadFailureAction")(function* (
    rule: ReceiverRule,
    action: ReceiverThreadAction,
    event: NormalizedEvent,
    reason: string,
    failedThreadId?: string,
  ) {
    const secrets = loadSecretsFromDisk(storePaths);
    const linearAuth = event.linearAuth ?? secrets.linear_api_key;
    const issueKey = event.issue?.identifier;
    const onFailure = action.on_failure;
    if (!onFailure || !linearAuth || !issueKey) return;

    const now = yield* Clock.currentTimeMillis;
    const failCount = recordRuleFailure(rule.id, issueKey, now);
    if (onFailure.fallback_cloud) {
      markCloudFallback(rule.id, issueKey, now);
    }
    if (onFailure.remove_label) {
      yield* Effect.tryPromise({
        try: () =>
          updateLinearIssueLabels(linearAuth, issueKey, { remove: [onFailure.remove_label!] }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
    }
    if (onFailure.swap_label) {
      const [fromLbl, toLbl] = onFailure.swap_label;
      yield* Effect.tryPromise({
        try: () =>
          updateLinearIssueLabels(linearAuth, issueKey, { remove: [fromLbl], add: [toLbl] }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
    }
    if (onFailure.add_label) {
      yield* Effect.tryPromise({
        try: () => updateLinearIssueLabels(linearAuth, issueKey, { add: [onFailure.add_label!] }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
    }
    if (failCount <= 2) {
      const commentBody = onFailure.comment
        ? onFailure.comment.replaceAll("{{reason}}", reason).replaceAll("{{rule}}", rule.id)
        : `【T3 Code 本地执行失败】规则 \`${rule.id}\`：${reason}`;
      yield* Effect.tryPromise({
        try: () => commentOnLinearIssue(linearAuth, issueKey, commentBody),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
    }
    if (/Timed out after \d+s/u.test(reason) && failCount >= 2 && event.issue) {
      yield* Effect.tryPromise({
        try: () =>
          updateLinearIssueStateAndLabels(linearAuth, event.issue!.id, {
            stateName: "Blocked",
            removeLabels: ["!running"],
          }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
      yield* Effect.tryPromise({
        try: () =>
          commentOnLinearIssue(
            linearAuth,
            issueKey,
            `【自动熔断】规则 \`${rule.id}\` 已连续超时 ${failCount} 次，为避免反复空跑已自动转为 \`Blocked\`，请拆分范围或人工拍板后再恢复。`,
          ),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
    }
    if (onFailure.notify_dingtalk || (onFailure.fallback_cloud && failCount <= 2)) {
      const notifyNow = yield* nowIso;
      yield* Effect.tryPromise({
        try: () =>
          executeScriptAction(
            { type: "script", script: "dingtalk_notify" },
            {
              ...event,
              eventType: `failed_from:${rule.id}`,
              ...(failedThreadId ? { sourceThreadId: failedThreadId } : {}),
            },
            secrets,
            {
              dedupeFile: NodePath.join(storePaths.automationsDir, "dingtalk-dedupe.json"),
              nowIso: notifyNow,
              reposConfig: loadReposConfigFromDisk(storePaths),
              threadId: resolveThreadIdForEvent(event, failedThreadId),
              threadUrl: resolveThreadUrlForEvent(event, failedThreadId),
              slackThreadsFile: NodePath.join(storePaths.automationsDir, "slack-threads.json"),
            },
          ),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
    }
  });

  const formatRemoteRunnerLabel = (ruleId: string, targetUrl: string): string => {
    const host = targetUrl
      .replace(/^https?:\/\//u, "")
      .replace(/\/.*$/u, "")
      .replace(/:\d+$/u, "");
    if (ruleId.includes("art")) {
      return host ? `美术机 (${host})` : "美术机";
    }
    return host ? `远端节点 (${host})` : "远端节点";
  };

  const syncLinearRunStatus = Effect.fn("ReceiverService.syncLinearRunStatus")(function* (params: {
    readonly event: NormalizedEvent;
    readonly ruleId: string;
    readonly status: "running" | "completed" | "failed";
    readonly runnerLabel: string;
    readonly model?: string | null;
    readonly startedAt: string;
    readonly finishedAt?: string;
    readonly summary?: string;
    readonly threadId?: string | null;
    readonly syncLabels?: boolean;
  }) {
    if (!params.event.issue) return;
    const secrets = loadSecretsFromDisk(storePaths);
    const linearAuth = params.event.linearAuth ?? secrets.linear_api_key;
    if (!linearAuth) return;

    const issueKeyUpper = params.event.issue.identifier.toUpperCase();
    const threadUrl = params.threadId
      ? resolveThreadUrlForEvent(params.event, params.threadId)
      : null;
    const hasAgentOAuth = Boolean(
      secrets.linear_agent_token?.trim() ||
      (secrets.linear_agent_client_id?.trim() && secrets.linear_agent_client_secret?.trim()),
    );
    let agentSessionId = params.event.agentSession?.id ?? activeAgentSessions.get(issueKeyUpper);
    let preResolvedAgentAuth: string | undefined;

    if (!agentSessionId && params.status === "running" && hasAgentOAuth) {
      preResolvedAgentAuth = yield* Effect.tryPromise({
        try: () =>
          resolveLinearAgentAuthHeader({
            ...(secrets.linear_agent_client_id ? { clientId: secrets.linear_agent_client_id } : {}),
            ...(secrets.linear_agent_client_secret
              ? { clientSecret: secrets.linear_agent_client_secret }
              : {}),
            ...(secrets.linear_agent_token ? { staticToken: secrets.linear_agent_token } : {}),
          }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.orElseSucceed(() => undefined));

      if (preResolvedAgentAuth) {
        const authForCreate = preResolvedAgentAuth;
        const createdSessionId = yield* Effect.tryPromise({
          try: () =>
            createLinearAgentSessionOnIssue(authForCreate, {
              issueId: params.event.issue!.id || params.event.issue!.identifier,
              externalLink: threadUrl,
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(
          Effect.tapError((err) =>
            Effect.logWarning("createLinearAgentSessionOnIssue failed", {
              issue: issueKeyUpper,
              ruleId: params.ruleId,
              error: String(err.cause),
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (createdSessionId) {
          const nowMs = yield* Clock.currentTimeMillis;
          for (const [id, ts] of selfCreatedAgentSessions) {
            if (nowMs - ts > SELF_CREATED_SESSION_TTL_MS) {
              selfCreatedAgentSessions.delete(id);
            }
          }
          selfCreatedAgentSessions.set(createdSessionId, nowMs);
          activeAgentSessions.set(issueKeyUpper, createdSessionId);
          agentSessionId = createdSessionId;
          yield* Effect.logInfo("proactively created Linear AgentSession", {
            issue: issueKeyUpper,
            ruleId: params.ruleId,
            agentSessionId: createdSessionId,
          });
        }
      }
    }

    if (agentSessionId) {
      const agentAuth =
        preResolvedAgentAuth ??
        (yield* Effect.tryPromise({
          try: () =>
            resolveLinearAgentAuthHeader({
              ...(secrets.linear_agent_client_id
                ? { clientId: secrets.linear_agent_client_id }
                : {}),
              ...(secrets.linear_agent_client_secret
                ? { clientSecret: secrets.linear_agent_client_secret }
                : {}),
              ...(secrets.linear_agent_token ? { staticToken: secrets.linear_agent_token } : {}),
              fallbackAuth: linearAuth,
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => linearAuth)));
      const activityType =
        params.status === "running"
          ? "action"
          : params.status === "completed"
            ? "response"
            : "error";
      const baseBody =
        params.status === "running"
          ? `本地执行中 (${params.runnerLabel}${params.model ? ` · ${params.model}` : ""})`
          : (params.summary ?? `本地执行状态：${params.status}`);
      const activityBody = threadUrl ? `${baseBody}\n\n[查看会话日志](${threadUrl})` : baseBody;
      if (agentAuth) {
        yield* Effect.tryPromise({
          try: () =>
            emitLinearAgentActivity(agentAuth, {
              agentSessionId,
              type: activityType,
              body: activityBody,
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(
          Effect.tapError((err) =>
            Effect.logWarning("emitLinearAgentActivity failed", {
              agentSessionId,
              error: String(err.cause),
            }),
          ),
          Effect.ignore,
        );
      }
      if (params.status !== "running") {
        activeAgentSessions.delete(issueKeyUpper);
      }
      return;
    }

    const startMs = Date.parse(params.startedAt);
    const endMs = params.finishedAt ? Date.parse(params.finishedAt) : Number.NaN;
    const durationSeconds =
      Number.isFinite(startMs) && Number.isFinite(endMs)
        ? Math.max(0, Math.round((endMs - startMs) / 1000))
        : undefined;
    const body = buildLinearRunStatusComment({
      status: params.status,
      ruleId: params.ruleId,
      runnerLabel: params.runnerLabel,
      ...(params.model ? { model: params.model } : {}),
      startedAt: params.startedAt,
      ...(params.finishedAt ? { finishedAt: params.finishedAt } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(params.summary ? { summary: params.summary } : {}),
      ...(threadUrl ? { threadUrl } : {}),
    });
    yield* Effect.tryPromise({
      try: () =>
        upsertLinearStatusComment(linearAuth, params.event.issue!.id, T3_RUN_STATUS_MARKER, body),
      catch: (cause) => new ReceiverOperationError({ cause }),
    }).pipe(Effect.ignore);
  });

  const runRule = Effect.fn("ReceiverService.runRule")(function* (
    rule: ReceiverRule,
    event: NormalizedEvent,
    runId: string,
  ): Effect.fn.Return<ReceiverRunRecord> {
    const startedAt = yield* nowIso;
    const issueKey = event.issue?.identifier ?? event.gitlab?.issueKey;
    const issueUrl = event.issue?.url;

    if (rule.action.type === "script") {
      const secrets = loadSecretsFromDisk(storePaths);
      const scriptAction = rule.action;
      const res = yield* Effect.tryPromise({
        try: () =>
          executeScriptAction(scriptAction, event, secrets, {
            dedupeFile: NodePath.join(storePaths.automationsDir, "dingtalk-dedupe.json"),
            dotmailDedupeFile: NodePath.join(storePaths.automationsDir, "dotmail-dedupe.json"),
            nowIso: startedAt,
            reposConfig: loadReposConfigFromDisk(storePaths),
            threadId: resolveThreadIdForEvent(event),
            threadUrl: resolveThreadUrlForEvent(event),
            slackThreadsFile: NodePath.join(storePaths.automationsDir, "slack-threads.json"),
          }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(
        Effect.catch((err) =>
          Effect.succeed({
            ok: false,
            fallbackCloud: true,
            summary: String(err.cause),
          }),
        ),
      );
      const record: ReceiverRunRecord = {
        runId,
        ruleId: rule.id,
        ruleName: rule.name,
        source: event.source,
        eventType: event.eventType,
        ...(issueKey !== undefined ? { issueKey } : {}),
        ...(issueUrl !== undefined ? { issueUrl } : {}),
        status: res.ok ? "completed" : res.fallbackCloud ? "fallback_cloud" : "failed",
        summary: res.summary,
        startedAt,
        finishedAt: yield* nowIso,
      };
      appendRunRecord(storePaths, record);
      return record;
    }

    if (rule.action.type === "remote_target") {
      const secrets = loadSecretsFromDisk(storePaths);
      const remoteAction = rule.action;
      const targetBase = remoteAction.url.replace(/\/+$/u, "");
      const linearAuthForCircuit = event.linearAuth ?? secrets.linear_api_key;
      if (linearAuthForCircuit && event.issue) {
        const latestInfo = yield* Effect.tryPromise({
          try: () => fetchLinearIssue(linearAuthForCircuit, event.issue!.id),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => null));
        if (
          latestInfo &&
          event.source === "linear" &&
          event.eventType !== "reconcile" &&
          event.eventType !== "manual" &&
          !event.eventType.startsWith("chained_from:") &&
          !isLinearRuleStillApplicable(rule, latestInfo.issue, latestInfo.archived)
        ) {
          const skippedRecord: ReceiverRunRecord = {
            runId,
            ruleId: rule.id,
            ruleName: rule.name,
            source: event.source,
            eventType: event.eventType,
            ...(issueKey !== undefined ? { issueKey } : {}),
            ...(issueUrl !== undefined ? { issueUrl } : {}),
            status: "skipped",
            summary: "skipped:stale_webhook_or_already_running",
            startedAt,
            finishedAt: yield* nowIso,
          };
          appendRunRecord(storePaths, skippedRecord);
          return skippedRecord;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const recentTimeouts = latestInfo
          ? countRecentRuleTimeouts(latestInfo.comments, [rule.id, remoteAction.rule_id], nowMs)
          : 0;
        if (recentTimeouts >= 2) {
          yield* Effect.tryPromise({
            try: () =>
              updateLinearIssueStateAndLabels(linearAuthForCircuit, event.issue!.id, {
                stateName: "Blocked",
                removeLabels: ["!running"],
              }),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.ignore);
          yield* Effect.tryPromise({
            try: () =>
              commentOnLinearIssue(
                linearAuthForCircuit,
                event.issue!.identifier,
                `【自动熔断】远端规则 \`${remoteAction.rule_id}\` 近 6 小时内已连续超时 ${recentTimeouts} 次，已拦截再次转发并自动转为 \`Blocked\`，请拆分范围后重试。`,
              ),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.ignore);
          const blockedRecord: ReceiverRunRecord = {
            runId,
            ruleId: rule.id,
            ruleName: rule.name,
            source: event.source,
            eventType: event.eventType,
            ...(issueKey !== undefined ? { issueKey } : {}),
            ...(issueUrl !== undefined ? { issueUrl } : {}),
            status: "skipped",
            summary: `circuit_breaker_blocked:timeouts=${recentTimeouts}`,
            startedAt,
            finishedAt: yield* nowIso,
          };
          appendRunRecord(storePaths, blockedRecord);
          return blockedRecord;
        }
      }
      const forwardRes = yield* Effect.tryPromise({
        try: () =>
          forwardToRemoteTarget({
            url: remoteAction.url,
            ruleId: remoteAction.rule_id,
            ...(issueKey !== undefined ? { issueKey } : {}),
            source: event.source,
            eventType: event.eventType,
            ...(secrets.receiver_token !== undefined
              ? { receiverToken: secrets.receiver_token }
              : {}),
            ...(remoteAction.timeout_s !== undefined
              ? { timeoutSeconds: remoteAction.timeout_s }
              : {}),
          }),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(
        Effect.catch((err) =>
          Effect.succeed({ ok: false, status: 0, body: String(err.cause).slice(0, 300) }),
        ),
      );
      if (forwardRes.ok && issueKey) {
        const leaseNow = yield* Clock.currentTimeMillis;
        const leaseTtlMs = (remoteAction.lease_ttl_s ?? 1800) * 1000;
        acquireLease(
          storePaths,
          {
            ruleId: rule.id,
            issueKey,
            runId,
            kind: "remote",
            expiresAtMs: leaseNow + leaseTtlMs,
          },
          leaseNow,
        );
        const linearAuth = event.linearAuth ?? secrets.linear_api_key;
        if (
          linearAuth &&
          remoteAction.auto_set_in_progress !== false &&
          event.issue?.stateName === "Todo"
        ) {
          yield* Effect.tryPromise({
            try: () => setLinearIssueState(linearAuth, event.issue!.id, "In Progress"),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.ignore);
        }
        yield* syncLinearRunStatus({
          event,
          ruleId: remoteAction.rule_id,
          status: "running",
          runnerLabel: formatRemoteRunnerLabel(remoteAction.rule_id, targetBase),
          startedAt,
        });
      }
      const record: ReceiverRunRecord = {
        runId,
        ruleId: rule.id,
        ruleName: rule.name,
        source: event.source,
        eventType: event.eventType,
        ...(issueKey !== undefined ? { issueKey } : {}),
        ...(issueUrl !== undefined ? { issueUrl } : {}),
        status: forwardRes.ok ? "completed" : "failed",
        summary: forwardRes.ok
          ? `forwarded -> ${targetBase} (${remoteAction.rule_id})`
          : `forward failed (HTTP ${forwardRes.status}): ${forwardRes.body}`,
        startedAt,
        finishedAt: yield* nowIso,
      };
      appendRunRecord(storePaths, record);
      return record;
    }

    const action = rule.action;
    if (isDisallowedProvider(action.provider)) {
      const record: ReceiverRunRecord = {
        runId,
        ruleId: rule.id,
        ruleName: rule.name,
        source: event.source,
        eventType: event.eventType,
        ...(issueKey !== undefined ? { issueKey } : {}),
        ...(issueUrl !== undefined ? { issueUrl } : {}),
        provider: action.provider,
        model: action.model,
        status: "skipped",
        summary: `disallowed provider: ${action.provider}`,
        startedAt,
        finishedAt: yield* nowIso,
      };
      appendRunRecord(storePaths, record);
      return record;
    }

    const effectivePrecheck =
      action.precheck ?? (rule.id === "local-review" ? "review_not_already_approved" : undefined);
    const shouldLiveCheckWebhook =
      event.source === "linear" &&
      event.issue !== undefined &&
      event.eventType !== "reconcile" &&
      event.eventType !== "manual" &&
      !event.eventType.startsWith("chained_from:");
    if (effectivePrecheck || shouldLiveCheckWebhook) {
      const secrets = loadSecretsFromDisk(storePaths);
      const linearAuth = event.linearAuth ?? secrets.linear_api_key;
      if (linearAuth) {
        let skipReason: string | null = null;
        let fetchedLiveIssue: Awaited<ReturnType<typeof fetchLinearIssue>> | undefined;
        if (shouldLiveCheckWebhook && event.issue) {
          fetchedLiveIssue = yield* Effect.tryPromise({
            try: () => fetchLinearIssue(linearAuth, event.issue!.id),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.orElseSucceed(() => null));
          if (
            fetchedLiveIssue &&
            !isLinearRuleStillApplicable(rule, fetchedLiveIssue.issue, fetchedLiveIssue.archived)
          ) {
            skipReason = "skipped:stale_webhook_or_already_running";
          }
        }
        if (skipReason === null && effectivePrecheck === "git_permission_denied") {
          const hasAny = yield* Effect.tryPromise({
            try: () => hasBlockedGitPermissionIssues(linearAuth),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.orElseSucceed(() => true));
          if (!hasAny) {
            skipReason = "precheck: no Blocked + !git-permission-denied issues";
          }
        } else if (skipReason === null && effectivePrecheck === "parent_all_children_terminal") {
          if (!issueKey) {
            skipReason = "precheck: missing issueKey";
          } else {
            const check = yield* Effect.tryPromise({
              try: () => isParentReadyForAcceptance(linearAuth, issueKey),
              catch: (cause) => new ReceiverOperationError({ cause }),
            }).pipe(Effect.orElseSucceed(() => ({ ready: true, reason: "precheck_fallback" })));
            if (!check.ready) {
              skipReason = `precheck: ${check.reason}`;
            }
          }
        } else if (
          skipReason === null &&
          effectivePrecheck === "review_not_already_approved" &&
          issueKey
        ) {
          const fetched =
            fetchedLiveIssue !== undefined
              ? fetchedLiveIssue
              : yield* Effect.tryPromise({
                  try: () => fetchLinearIssue(linearAuth, issueKey),
                  catch: (cause) => new ReceiverOperationError({ cause }),
                }).pipe(Effect.orElseSucceed(() => null));
          if (fetched && hasLatestReviewApproval(fetched.comments)) {
            skipReason = "precheck: already approved, waiting for CI or !accepted";
          }
        }
        if (skipReason !== null) {
          const record: ReceiverRunRecord = {
            runId,
            ruleId: rule.id,
            ruleName: rule.name,
            source: event.source,
            eventType: event.eventType,
            ...(issueKey !== undefined ? { issueKey } : {}),
            ...(issueUrl !== undefined ? { issueUrl } : {}),
            provider: action.provider,
            model: action.model,
            status: "skipped",
            summary: skipReason,
            startedAt,
            finishedAt: yield* nowIso,
          };
          appendRunRecord(storePaths, record);
          return record;
        }
      }
    }

    const reposConfig = loadReposConfigFromDisk(storePaths);
    const textBlob = `${event.issue?.title ?? ""}\n${event.issue?.description ?? ""}\n${event.gitlab?.projectPath ?? ""}`;
    const resolvedRepo = resolveRepoForText(textBlob, reposConfig);

    let workspaceRoot = reposConfig.default_workspace;
    let projectTitle = "t3-receiver-workspace";
    let workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy = { type: "root" };
    let parentIdentifierForBranch = event.issue?.parentIdentifier;
    let resolvedTargetBranch: string | undefined;

    if (!parentIdentifierForBranch && event.issue?.parentId) {
      const linearAuth = event.linearAuth ?? loadSecretsFromDisk(storePaths).linear_api_key;
      if (linearAuth) {
        const parentInfo = yield* Effect.tryPromise({
          try: () => fetchLinearIssue(linearAuth, event.issue!.parentId!),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => null));
        if (parentInfo && !parentInfo.archived) {
          parentIdentifierForBranch = parentInfo.issue.identifier;
        }
      }
    }

    if (resolvedRepo && action.workspace !== "workspace") {
      yield* Effect.tryPromise({
        try: () =>
          ensureGitRepo(reposConfig.gitlab_base, resolvedRepo.gitlab_path, resolvedRepo.local_path),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.ignore);
      workspaceRoot = resolvedRepo.local_path;
      projectTitle = resolvedRepo.gitlab_path;
      const defaultBranch = resolvedRepo.default_branch ?? "master";
      resolvedTargetBranch = defaultBranch;

      if (action.workspace === "worktree" && issueKey) {
        let baseRef = action.base_ref ?? `origin/${defaultBranch}`;
        if (parentIdentifierForBranch) {
          const integrationBranch = parentIntegrationBranchName(parentIdentifierForBranch);
          const gitlabToken = loadSecretsFromDisk(storePaths).gitlab_token;
          if (gitlabToken) {
            const ensured = yield* Effect.tryPromise({
              try: () =>
                ensureGitLabIntegrationBranch(
                  reposConfig.gitlab_base,
                  gitlabToken,
                  resolvedRepo.gitlab_path,
                  integrationBranch,
                  defaultBranch,
                ),
              catch: (cause) => new ReceiverOperationError({ cause }),
            }).pipe(Effect.orElseSucceed(() => ({ ok: false, created: false })));
            if (ensured.ok) {
              const fetched = yield* Effect.tryPromise({
                try: () =>
                  execFileAsync(
                    "git",
                    ["-C", workspaceRoot, "fetch", "origin", integrationBranch],
                    60_000,
                  ),
                catch: (cause) => new ReceiverOperationError({ cause }),
              }).pipe(Effect.orElseSucceed(() => false));
              if (fetched) {
                baseRef = `origin/${integrationBranch}`;
                resolvedTargetBranch = integrationBranch;
              }
            }
          }
        }
        const baseBranch = renderBranchName(action.branch_template, issueKey);
        const uniqueBranch = yield* Effect.tryPromise({
          try: () => resolveUniqueBranchName(workspaceRoot, baseBranch, runId),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => baseBranch));
        workspaceStrategy = {
          type: "worktree",
          baseRef,
          branch: uniqueBranch,
          startFromOrigin: true,
        };
      }
    }

    const fallbackPromptForRule =
      rule.id === "delegate-accept"
        ? [
            "你正在执行 Linear 父单（`!game-system` / `!gameplay`）的 `!accept` 系统级整体验收会话。",
            "请按以下顺序核验并收口：",
            "1. 检查该父单下所有子单是否已全部 `Done`（或合理 `Canceled`），是否存在已审批但漏合入集成分支 `integration/<issue_key_lower>` 的子单 MR。",
            "2. 在本地只读仓核对 `integration/<issue_key_lower>` 最新提交与必需 GitLab CI 是否全绿，核对系统级验收条件与契约是否满足。",
            "3. 若需要将集成分支合入上级分支（如祖父单集成分支或 `master`），按 `gitlab-merge-request` 规范确认/建立对应 MR 并检查 CI。",
            "4. 完成后务必调用 `autodev-handoff submit --issue <KEY> --stage !accept --outcome <accepted|changes_requested|need_triage|blocked>` 提交结构化结论。",
          ].join("\n")
        : `Execute automation rule ${rule.id} (${rule.name}).`;

    const promptBody = yield* Effect.try({
      try: () => readPromptFile(storePaths, action.prompt_file),
      catch: (cause) => new ReceiverOperationError({ cause }),
    }).pipe(Effect.orElseSucceed(() => fallbackPromptForRule));

    const resolvedSkills = resolveActionSkills(action, event.issue?.labels ?? []);
    const skillBlock = buildSkillInjectionBlock(
      resolvedSkills,
      action.provider,
      storePaths,
      workspaceRoot,
    );

    const ctxLines = [
      `规则 ID：${rule.id}`,
      `触发来源：${event.source}:${event.eventType}`,
      ...(issueKey ? [`工单标识：${issueKey}`] : []),
      ...(event.issue?.title ? [`工单标题：${event.issue.title}`] : []),
      ...(event.issue?.url ? [`工单链接：${event.issue.url}`] : []),
      ...(resolvedSkills.length > 0 ? [`指定 Skills：${resolvedSkills.join(", ")}`] : []),
      ...(resolvedRepo ? [`目标 GitLab 仓库：${resolvedRepo.gitlab_path}`] : []),
      ...(resolvedTargetBranch
        ? [
            parentIdentifierForBranch &&
            resolvedTargetBranch === parentIntegrationBranchName(parentIdentifierForBranch)
              ? `目标合并分支（MR target_branch）：${resolvedTargetBranch}（父单 ${parentIdentifierForBranch} 集成分支，子单 MR 必须提向此分支，严禁直接提向 ${resolvedRepo?.default_branch ?? "master"}）`
              : `目标合并分支（MR target_branch）：${resolvedTargetBranch}`,
          ]
        : []),
      ...(action.workspace === "readonly_repo"
        ? [`本地只读仓库路径：${workspaceRoot}（请只读检查，严禁重新 git clone 或修改工作区）`]
        : []),
      ...(event.agentSession?.promptBody
        ? [`用户在 Linear Agent 卡片中的指令/追问：${event.agentSession.promptBody}`]
        : []),
      "请严格按以上指令执行并输出简短结果摘要。",
    ];
    const handoffStageForRule = ((): {
      readonly stage: string;
      readonly outcomes: string;
    } | null => {
      if (!issueKey) return null;
      if (rule.id === "delegate-plan") {
        return {
          stage: "!plan",
          outcomes: "direct_implement | split_confirm | split_auto | need_triage | blocked",
        };
      }
      if (rule.id === "delegate-implement") {
        return {
          stage: "!implement",
          outcomes: "ready_for_review | direct_done | need_triage | blocked",
        };
      }
      if (rule.id === "local-review") {
        return {
          stage: "!review",
          outcomes: "approve | request_changes | need_triage | blocked",
        };
      }
      if (rule.id === "delegate-triage") {
        return {
          stage: "!triage",
          outcomes: "resolved_back_to_plan | resolved_back_to_implement | need_human | blocked",
        };
      }
      if (rule.id === "delegate-accept" || rule.id === "parent-acceptance") {
        return {
          stage: "!accept",
          outcomes: "accepted | changes_requested | need_triage | blocked",
        };
      }
      return null;
    })();
    const handoffProtocolBlock = handoffStageForRule
      ? [
          "【阶段收尾强制交接协议（最高优先级，覆盖旧 Prompt 中的自由文本/route-review/!running 指令）】",
          `本轮 ${handoffStageForRule.stage} 工作完成后，**必须**调用本机 CLI 提交结构化交接，由状态机自动完成发评、切阶段、路由 delegate、合 MR 与关单：`,
          `\`/Users/wjai/.local/bin/autodev-handoff submit --issue ${issueKey} --stage ${handoffStageForRule.stage} --outcome <${handoffStageForRule.outcomes}> --summary "<一句话结论>"\``,
          '（如有 MR，附 `--payload \'{"mrs":[{"url":"...","project_path":"...","mr_iid":1,"head_sha":"..."}]}\'`；如需拆单，附 `--payload \'{"subtasks":[...]}\'`）。',
          "严禁只发自由文本评论（如“交后续 route-review 处理”）而不调用 `autodev-handoff submit`，严禁手动修改 `!running` / `!finished` 或阶段标签。",
        ].join("\n")
      : null;
    let prefetchBlock: string | null = null;
    if (
      (rule.id === "local-review" ||
        rule.id === "delegate-accept" ||
        rule.id === "delegate-plan") &&
      event.issue
    ) {
      const secrets = loadSecretsFromDisk(storePaths);
      const linearAuth = event.linearAuth ?? secrets.linear_api_key;
      if (linearAuth) {
        prefetchBlock = yield* Effect.tryPromise({
          try: () =>
            rule.id === "local-review" || rule.id === "delegate-accept"
              ? buildReviewPrefetchContext({
                  linearAuth,
                  issueRef: event.issue!.id,
                  ...(secrets.gitlab_token ? { gitlabToken: secrets.gitlab_token } : {}),
                  gitlabBase: reposConfig.gitlab_base,
                })
              : buildPlanPrefetchContext({
                  linearAuth,
                  issueRef: event.issue!.id,
                  ...(secrets.gitlab_token ? { gitlabToken: secrets.gitlab_token } : {}),
                  gitlabBase: reposConfig.gitlab_base,
                  reposConfig,
                }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => null));
      }
    }

    const fullPrompt = [
      ...(skillBlock ? [skillBlock, "---"] : []),
      promptBody,
      ...(prefetchBlock ? ["---", prefetchBlock] : []),
      ...(handoffProtocolBlock ? ["---", handoffProtocolBlock] : []),
      "---",
      ctxLines.join("\n"),
    ].join("\n\n");

    const queuedRecord: ReceiverRunRecord = {
      runId,
      ruleId: rule.id,
      ruleName: rule.name,
      source: event.source,
      eventType: event.eventType,
      ...(issueKey !== undefined ? { issueKey } : {}),
      ...(issueUrl !== undefined ? { issueUrl } : {}),
      provider: action.provider,
      model: action.model,
      status: "queued",
      summary: "queued for T3 Code Thread execution",
      startedAt,
    };
    appendRunRecord(storePaths, queuedRecord);

    const inFlightKey = issueKey ? `${rule.id}:${issueKey}` : null;
    const dingtalkDedupeFile = NodePath.join(storePaths.automationsDir, "dingtalk-dedupe.json");
    if (
      rule.id === "human-decision-assist" &&
      issueKey &&
      hasPersistentHumanDecisionAssist(dingtalkDedupeFile, issueKey)
    ) {
      return {
        ...queuedRecord,
        status: "skipped",
        summary: "deduped_persistent_blocked_assist",
        finishedAt: startedAt,
      };
    }
    if (rule.id === "human-decision-assist" && issueKey) {
      markPersistentHumanDecisionAssist(dingtalkDedupeFile, issueKey, startedAt);
    }
    if (inFlightKey && issueKey) {
      inFlightIssueRules.add(inFlightKey);
      inFlightIssues.add(issueKey);
      const leaseNow = yield* Clock.currentTimeMillis;
      const leaseTtlMs = ((action.timeout_s ?? 600) + 120) * 1000;
      acquireLease(
        storePaths,
        {
          ruleId: rule.id,
          issueKey,
          runId,
          kind: "local",
          expiresAtMs: leaseNow + leaseTtlMs,
        },
        leaseNow,
      );
    }

    let launchedThreadId: ThreadId | null = null;

    const executeThread = Effect.gen(function* () {
      runningCount += 1;
      const projectId = yield* resolveOrBootstrapProject(workspaceRoot, projectTitle);
      const threadId = ThreadId.make(`receiver:${rule.id}:${runId.slice(0, 12)}`);
      const commandId = CommandId.make(`receiver:launch:${runId}`);
      const messageId = MessageId.make(`receiver:msg:${runId}`);
      const title = issueKey
        ? `[${issueKey}] ${rule.name}${event.issue?.title ? ` · ${event.issue.title.slice(0, 48)}` : ""}`
        : `[${rule.id}] ${rule.name}`;

      const launched = yield* launches.launch({
        commandId,
        threadId,
        projectId,
        title,
        titleRenamed: true,
        modelSelection: {
          instanceId: ProviderInstanceId.make(action.provider),
          model: action.model,
        },
        runtimeMode: action.runtime_mode ?? "full-access",
        interactionMode: "default",
        ...(action.tool_overrides !== undefined ? { toolOverrides: action.tool_overrides } : {}),
        workspaceStrategy,
        initialMessage: {
          messageId,
          text: fullPrompt,
          attachments: [],
        },
        createdBy: "system",
        creationSource: "server",
      });
      launchedThreadId = launched.threadId;

      if (event.issue) {
        yield* threadIssues
          .link({
            threadId: launched.threadId,
            ref: {
              projectId,
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: event.issue.teamKey,
              key: event.issue.identifier,
            },
            url: event.issue.url,
            displayKey: event.issue.identifier,
            title: event.issue.title,
            source: "agent",
          })
          .pipe(Effect.ignore);

        if (action.auto_set_in_progress !== false && event.issue.stateName === "Todo") {
          const secrets = loadSecretsFromDisk(storePaths);
          const linearAuth = event.linearAuth ?? secrets.linear_api_key;
          if (linearAuth) {
            yield* Effect.tryPromise({
              try: () => setLinearIssueState(linearAuth, event.issue!.id, "In Progress"),
              catch: (cause) => new ReceiverOperationError({ cause }),
            }).pipe(Effect.ignore);
          }
        }
      }

      appendRunRecord(storePaths, {
        ...queuedRecord,
        threadId: launched.threadId,
        status: "running",
        summary: `Thread launched (${action.provider}/${action.model})`,
      });

      yield* syncLinearRunStatus({
        event,
        ruleId: rule.id,
        status: "running",
        runnerLabel: resolveLocalRunnerLabel(),
        model: action.model,
        startedAt,
        threadId: launched.threadId,
      });

      const run = launched.projection.runs.find((r) => r.userMessageId === messageId);
      if (!run) return;

      const timeoutMs = (action.timeout_s ?? 600) * 1000;
      let earlyHandedOff = false;
      const shouldWatchHandoff =
        Boolean(event.issue) &&
        (rule.id === "delegate-plan" ||
          rule.id === "delegate-implement" ||
          rule.id === "delegate-implement-art" ||
          rule.id === "delegate-triage" ||
          rule.id === "local-review" ||
          rule.id === "delegate-accept" ||
          rule.id === "parent-acceptance" ||
          rule.id === "human-decision-assist");
      const handoffWatcher = shouldWatchHandoff
        ? yield* Effect.gen(function* () {
            const secrets = loadSecretsFromDisk(storePaths);
            const linearAuth = event.linearAuth ?? secrets.linear_api_key;
            if (!linearAuth || !event.issue) return;
            // Initial grace period so the agent starts working before we check handoff
            yield* Effect.sleep(Duration.seconds(30));
            while (!earlyHandedOff) {
              const latest = yield* Effect.tryPromise({
                try: () => fetchLinearIssue(linearAuth, event.issue!.id),
                catch: (cause) => new ReceiverOperationError({ cause }),
              }).pipe(Effect.orElseSucceed(() => null));
              if (
                latest &&
                isHandoffStageCompleted(rule.id, {
                  stateName: latest.issue.stateName,
                  stateType: latest.issue.stateType,
                  labels: latest.issue.labels,
                })
              ) {
                earlyHandedOff = true;
                yield* orchestrator
                  .dispatch({
                    type: "thread.stop",
                    commandId: CommandId.make(`receiver:handoff-stop:${runId}`),
                    threadId: launched.threadId,
                    reason: "handoff_completed",
                  })
                  .pipe(Effect.ignore);
                return;
              }
              yield* Effect.sleep(Duration.seconds(20));
            }
          }).pipe(Effect.ignore, Effect.forkIn(scope))
        : null;

      const waited = yield* threads
        .waitForThread({
          projectId,
          threadId: launched.threadId,
          runId: run.id,
          timeoutMs,
        })
        .pipe(Effect.ensuring(handoffWatcher ? Fiber.interrupt(handoffWatcher) : Effect.void));

      let succeeded =
        earlyHandedOff ||
        (!waited.timedOut && waited.run !== null && waited.run.status === "completed");
      let recoveredAfterTimeout = earlyHandedOff;

      if (waited.timedOut) {
        yield* orchestrator
          .dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`receiver:stop:${runId}`),
            threadId: launched.threadId,
            stopDelegatedTasks: true,
            reason: `Receiver automation timeout after ${action.timeout_s ?? 600}s`,
          })
          .pipe(Effect.ignore);

        if (event.issue) {
          const linearAuth = event.linearAuth ?? loadSecretsFromDisk(storePaths).linear_api_key;
          if (linearAuth) {
            const latest = yield* Effect.tryPromise({
              try: () => fetchLinearIssue(linearAuth, event.issue!.id),
              catch: (cause) => new ReceiverOperationError({ cause }),
            }).pipe(Effect.orElseSucceed(() => null));
            if (
              latest &&
              !latest.archived &&
              isTimedOutDeliveryAlreadyCompleted(rule.id, startedAt, {
                stateName: latest.issue.stateName,
                stateType: latest.issue.stateType,
                labels: latest.issue.labels,
                comments: latest.comments,
              })
            ) {
              succeeded = true;
              recoveredAfterTimeout = true;
              if (
                (rule.id === "delegate-implement" || rule.id === "delegate-implement-art") &&
                latest.issue.labels.includes("!implement")
              ) {
                yield* Effect.tryPromise({
                  try: () =>
                    updateLinearIssueLabels(linearAuth, event.issue!.id, {
                      add: ["!review"],
                      remove: ["!implement"],
                    }),
                  catch: (cause) => new ReceiverOperationError({ cause }),
                }).pipe(Effect.ignore);
              }
            }
          }
        }
      }

      const finishedAt = yield* nowIso;
      const finishedRecord: ReceiverRunRecord = {
        ...queuedRecord,
        threadId: launched.threadId,
        status: succeeded ? "completed" : "failed",
        summary: earlyHandedOff
          ? "Handoff completed in Linear"
          : recoveredAfterTimeout
            ? `Timed out after ${action.timeout_s ?? 600}s (recovered: delivery already completed in Linear)`
            : waited.timedOut
              ? `Timed out after ${action.timeout_s ?? 600}s`
              : `Run ended with status=${waited.run?.status ?? "unknown"}`,
        finishedAt,
      };
      appendRunRecord(storePaths, finishedRecord);

      yield* syncLinearRunStatus({
        event,
        ruleId: rule.id,
        status: succeeded ? "completed" : "failed",
        runnerLabel: resolveLocalRunnerLabel(),
        model: action.model,
        startedAt,
        finishedAt,
        summary: finishedRecord.summary,
        threadId: launched.threadId,
      });

      const ruleStageMap: Readonly<Record<string, HandoffStage>> = {
        "delegate-plan": "!plan",
        "delegate-implement": "!implement",
        "delegate-implement-art": "!implement",
        "local-review": "!review",
        "delegate-triage": "!triage",
        "delegate-accept": "!accept",
        "parent-acceptance": "!accept",
      };
      const expectedStage = ruleStageMap[rule.id];
      if (!earlyHandedOff && expectedStage && event.issue) {
        const fallbackSecrets = loadSecretsFromDisk(storePaths);
        const fallbackAuth = event.linearAuth ?? fallbackSecrets.linear_api_key;
        if (fallbackAuth) {
          const fallbackRes = yield* Effect.tryPromise({
            try: () =>
              handoffEngine.handleRunExitFallback({
                issueKey: event.issue!.identifier,
                stage: expectedStage,
                sessionId: launched.threadId,
                runStartedAtMs: Date.parse(startedAt),
                linearAuth: fallbackAuth,
                ...(fallbackSecrets.gitlab_token
                  ? { gitlabToken: fallbackSecrets.gitlab_token }
                  : {}),
                ...(fallbackSecrets.dingtalk_webhook_url
                  ? { dingtalkWebhookUrl: fallbackSecrets.dingtalk_webhook_url }
                  : {}),
                reposConfig: loadReposConfigFromDisk(storePaths),
              }),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.orElseSucceed(() => null));
          if (fallbackRes?.ok) {
            succeeded = true;
            recoveredAfterTimeout = true;
          }
        }
      }

      if (succeeded) {
        clearRuleFailure(rule.id, issueKey);
        if (action.auto_archive_thread) {
          yield* orchestrator
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`receiver:archive:${runId}`),
              threadId: launched.threadId,
            })
            .pipe(Effect.ignore);
        }
      }
      if (succeeded && action.on_success?.enqueue_rule) {
        const nextRule = loadRulesFromDisk(storePaths).find(
          (r) => r.id === action.on_success?.enqueue_rule && r.enabled,
        );
        if (nextRule) {
          const nextRunId = NodeCrypto.randomUUID();
          yield* runRule(
            nextRule,
            {
              ...event,
              eventType: `chained_from:${rule.id}`,
              idempotencyKey: `chain:${nextRule.id}:${issueKey ?? nextRunId}`,
              sourceThreadId: launched.threadId,
            },
            nextRunId,
          );
        }
      } else if (!succeeded) {
        yield* applyThreadFailureAction(
          rule,
          action,
          event,
          finishedRecord.summary,
          launched.threadId,
        );
      }
    }).pipe(
      Effect.catch((err) =>
        Effect.gen(function* () {
          const msg = err instanceof Error ? err.message : String(err);
          const failedAt = yield* nowIso;
          appendRunRecord(storePaths, {
            ...queuedRecord,
            status: "failed",
            summary: `Dispatch error: ${msg}`,
            finishedAt: failedAt,
          });
          yield* syncLinearRunStatus({
            event,
            ruleId: rule.id,
            status: "failed",
            runnerLabel: resolveLocalRunnerLabel(),
            model: action.model,
            startedAt,
            finishedAt: failedAt,
            summary: `Dispatch error: ${msg}`,
          });
          yield* applyThreadFailureAction(rule, action, event, msg);
        }),
      ),
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
          if (interrupted && launchedThreadId !== null) {
            yield* orchestrator
              .dispatch({
                type: "thread.stop",
                commandId: CommandId.make(`receiver:shutdown-stop:${runId}`),
                threadId: launchedThreadId,
                stopDelegatedTasks: true,
                reason: "Receiver shutting down",
              })
              .pipe(Effect.ignore);
          }
          const endNow = yield* Clock.currentTimeMillis;
          if (inFlightKey) {
            inFlightIssueRules.delete(inFlightKey);
          }
          if (issueKey) {
            inFlightIssues.delete(issueKey);
            if (interrupted) {
              // Preserve a short grace lease across restart so the new process's startup
              // reconcile does not immediately re-dispatch while the previous child winds down.
              shortenLease(storePaths, rule.id, issueKey, runId, endNow, RESTART_LEASE_GRACE_MS);
            } else {
              releaseLease(storePaths, rule.id, issueKey, runId, endNow);
            }
          }
          runningCount = Math.max(0, runningCount - 1);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Receiver thread execution failed", { ruleId: rule.id, cause }),
      ),
    );

    const runEffect = semaphore ? semaphore.withPermits(1)(executeThread) : executeThread;
    yield* runEffect.pipe(Effect.forkIn(scope));
    return queuedRecord;
  });

  const dispatchEvents = Effect.fn("ReceiverService.dispatchEvents")(function* (
    events: ReadonlyArray<NormalizedEvent>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const rules = loadRulesFromDisk(storePaths);
    const records: Array<ReceiverRunRecord> = [];
    for (const event of events) {
      const secrets = loadSecretsFromDisk(storePaths);
      const linearAuth = event.linearAuth ?? secrets.linear_api_key;
      if (
        event.source === "linear" &&
        event.eventType === "agent_session_created" &&
        event.agentSession?.id &&
        selfCreatedAgentSessions.has(event.agentSession.id)
      ) {
        yield* Effect.logInfo("ignoring self-created Linear AgentSessionEvent", {
          issue: event.issue?.identifier,
          agentSessionId: event.agentSession.id,
        });
        continue;
      }
      if (
        event.source === "linear" &&
        (event.eventType === "agent_session_created" ||
          event.eventType === "agent_session_prompted") &&
        event.agentSession?.id &&
        event.issue?.identifier
      ) {
        const issueKeyUpper = event.issue.identifier.toUpperCase();
        activeAgentSessions.set(issueKeyUpper, event.agentSession.id);
        const agentAuth = yield* Effect.tryPromise({
          try: () =>
            resolveLinearAgentAuthHeader({
              ...(secrets.linear_agent_client_id
                ? { clientId: secrets.linear_agent_client_id }
                : {}),
              ...(secrets.linear_agent_client_secret
                ? { clientSecret: secrets.linear_agent_client_secret }
                : {}),
              ...(secrets.linear_agent_token ? { staticToken: secrets.linear_agent_token } : {}),
              ...(linearAuth ? { fallbackAuth: linearAuth } : {}),
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => linearAuth));
        yield* Effect.logInfo("acknowledging Linear AgentSessionEvent", {
          issue: issueKeyUpper,
          eventType: event.eventType,
          agentSessionId: event.agentSession.id,
          hasAgentToken: Boolean(
            secrets.linear_agent_token?.trim() ||
            (secrets.linear_agent_client_id?.trim() && secrets.linear_agent_client_secret?.trim()),
          ),
        });
        if (agentAuth) {
          yield* Effect.tryPromise({
            try: () =>
              emitLinearAgentActivity(agentAuth, {
                agentSessionId: event.agentSession!.id,
                type: "thought",
                body: `AutoDev-Local 已接单（${issueKeyUpper}），正在 Mac mini 本地调度执行...`,
              }),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(
            Effect.tap((ok) =>
              Effect.logInfo("initial agent activity emitted", {
                agentSessionId: event.agentSession!.id,
                issue: issueKeyUpper,
                ok,
              }),
            ),
            Effect.tapError((err) =>
              Effect.logWarning("initial agent activity failed", {
                agentSessionId: event.agentSession!.id,
                issue: issueKeyUpper,
                error: String(err.cause),
              }),
            ),
            Effect.ignore,
          );
        }
      }
      if (linearAuth) {
        const handoffRes = yield* Effect.tryPromise({
          try: () =>
            handoffEngine.handleAsyncEvent({
              event,
              linearAuth,
              ...(secrets.gitlab_token ? { gitlabToken: secrets.gitlab_token } : {}),
              ...(secrets.dingtalk_webhook_url
                ? { dingtalkWebhookUrl: secrets.dingtalk_webhook_url }
                : {}),
              reposConfig: loadReposConfigFromDisk(storePaths),
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(
          Effect.tapError((err) =>
            Effect.logWarning("handoffEngine.handleAsyncEvent failed", {
              source: event.source,
              eventType: event.eventType,
              issue: event.issue?.identifier,
              error: String(err.cause),
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (handoffRes) {
          yield* Effect.logInfo("handoffEngine.handleAsyncEvent completed", {
            issue: handoffRes.issueKey,
            action: handoffRes.action,
            ok: handoffRes.ok,
            summary: handoffRes.summary,
          });
        }
      }

      if (shouldReleaseRemoteLeasesOnEvent(event)) {
        releaseLeasesForIssue(storePaths, event.issue!.identifier, now, { onlyKind: "remote" });
      }
      for (const rule of rules) {
        if (!matchRule(rule, event)) continue;
        const issueKey = event.issue?.identifier ?? event.gitlab?.issueKey;
        if (
          event.eventType === "label_added" &&
          event.issue?.addedLabel !== undefined &&
          SESSION_STATUS_LABELS.has(event.issue.addedLabel) &&
          rule.action.type !== "script"
        ) {
          continue;
        }
        if (shouldSkipForRunningLabel(rule, event.issue)) {
          continue;
        }
        if (
          issueKey &&
          rule.action.type !== "script" &&
          (inFlightIssues.has(issueKey) ||
            inFlightIssueRules.has(`${rule.id}:${issueKey}`) ||
            hasActiveLease(storePaths, rule.id, issueKey, now) ||
            hasActiveLeaseForIssue(storePaths, issueKey, now))
        ) {
          continue;
        }
        const idemKey = `${rule.id}:${event.idempotencyKey}`;
        const runId = NodeCrypto.randomUUID();
        const existing = checkOrRecordIdem(idemKey, runId, now);
        if (existing) continue;
        const record = yield* runRule(rule, event, runId);
        records.push(record);
      }
    }
    return records;
  });

  const reconcileLinearOnce = Effect.fn("ReceiverService.reconcileLinearOnce")(function* () {
    const secrets = loadSecretsFromDisk(storePaths);
    if (!secrets.linear_api_key) return { scanned: 0, dispatched: 0 };
    const now = yield* Clock.currentTimeMillis;
    const issues = yield* Effect.tryPromise({
      try: () => listRecentActiveLinearIssues(secrets.linear_api_key!),
      catch: (cause) => new ReceiverOperationError({ cause }),
    }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<NormalizedEvent["issue"]>));

    let dispatched = 0;
    const rules = loadRulesFromDisk(storePaths).filter(
      (r) => r.enabled && r.trigger.source === "linear",
    );
    for (const issue of issues) {
      if (!issue) continue;
      const synthEvent: NormalizedEvent = {
        source: "linear",
        eventType: "reconcile",
        idempotencyKey: `reconcile:${issue.identifier}:${issue.stateName}:${issue.labels.toSorted().join(",")}`,
        issue,
        rawPayload: { reconcile: true },
      };
      if (issue.labels.includes("!review-gate") && issue.labels.includes("!accepted")) {
        const handoffRes = yield* Effect.tryPromise({
          try: () =>
            handoffEngine.handleAsyncEvent({
              event: synthEvent,
              linearAuth: secrets.linear_api_key!,
              ...(secrets.gitlab_token ? { gitlabToken: secrets.gitlab_token } : {}),
              ...(secrets.dingtalk_webhook_url
                ? { dingtalkWebhookUrl: secrets.dingtalk_webhook_url }
                : {}),
              reposConfig: loadReposConfigFromDisk(storePaths),
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(
          Effect.tapError((err) =>
            Effect.logWarning("reconcile handoffEngine failed", {
              issue: issue.identifier,
              error: String(err.cause),
            }),
          ),
          Effect.orElseSucceed(() => null),
        );
        if (handoffRes?.ok) {
          dispatched += 1;
          yield* Effect.logInfo("reconcile handoffEngine completed", {
            issue: issue.identifier,
            action: handoffRes.action,
            summary: handoffRes.summary,
          });
          continue;
        }
      }
      for (const rule of rules) {
        if (rule.trigger.when?.added_label) continue;
        if (
          rule.trigger.events &&
          rule.trigger.events.length > 0 &&
          rule.trigger.events.every((ev) => ev === "comment_created")
        ) {
          continue;
        }
        if (
          !matchRule(
            {
              ...rule,
              trigger: { ...rule.trigger, events: ["reconcile"] },
            },
            synthEvent,
          )
        ) {
          continue;
        }
        if (isInFailureBackoff(rule.id, issue.identifier, now)) continue;
        if (shouldSkipForRunningLabel(rule, issue)) continue;
        if (
          rule.action.type !== "script" &&
          (inFlightIssues.has(issue.identifier) ||
            inFlightIssueRules.has(`${rule.id}:${issue.identifier}`) ||
            hasActiveLease(storePaths, rule.id, issue.identifier, now) ||
            hasActiveLeaseForIssue(storePaths, issue.identifier, now))
        ) {
          continue;
        }
        const idemKey = `${rule.id}:${synthEvent.idempotencyKey}`;
        const runId = NodeCrypto.randomUUID();
        if (checkOrRecordIdem(idemKey, runId, now)) continue;
        yield* runRule(rule, synthEvent, runId);
        dispatched += 1;
      }
    }
    return { scanned: issues.length, dispatched };
  });

  const runScheduleTick = Effect.fn("ReceiverService.runScheduleTick")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const scheduledAt = yield* nowIso;
    const rules = loadRulesFromDisk(storePaths).filter(
      (r) => r.enabled && r.trigger.source === "schedule",
    );
    for (const rule of rules) {
      const intervalMs = (rule.trigger.interval_seconds ?? 3600) * 1000;
      const last = scheduleLastRun.get(rule.id) ?? 0;
      if (now - last < intervalMs) continue;
      scheduleLastRun.set(rule.id, now);
      const runId = NodeCrypto.randomUUID();
      yield* runRule(
        rule,
        {
          source: "schedule",
          eventType: "tick",
          idempotencyKey: `schedule:${rule.id}:${Math.floor(now / intervalMs)}`,
          rawPayload: { scheduledAt },
        },
        runId,
      );
    }
  });

  const runWatchdogTick = Effect.fn("ReceiverService.runWatchdogTick")(function* () {
    if (isWatchdogDisabled()) return;
    const watchdogConfig = loadWatchdogConfigFromDisk(storePaths);
    if (!watchdogConfig.enabled) return;
    const secrets = loadSecretsFromDisk(storePaths);
    if (!secrets.linear_api_key) return;
    const now = yield* Clock.currentTimeMillis;
    const stateFile = NodePath.join(storePaths.automationsDir, "watchdog-state.json");
    const due = shouldRunWatchdogTick(now, stateFile, watchdogConfig);
    if (!due) return;

    const runningKeys = new Set<string>(inFlightIssues);
    for (const lease of Object.values(readActiveLeases(storePaths, now))) {
      if (lease.issueKey) runningKeys.add(lease.issueKey);
    }

    const res = yield* Effect.tryPromise({
      try: () =>
        runLinearHealthWatchdog({
          secrets,
          runningIssueKeys: runningKeys,
          mode: due.mode,
          ...(due.mode === "heartbeat" ? { slotKey: due.slotKey, slotLabel: due.slotLabel } : {}),
          stateFile,
          slackThreadsFile: NodePath.join(storePaths.automationsDir, "slack-threads.json"),
          config: watchdogConfig,
          nowMs: now,
        }),
      catch: (cause) => new ReceiverOperationError({ cause }),
    }).pipe(
      Effect.catch((err) => {
        return Effect.logWarning("Linear health watchdog tick failed", { cause: err.cause }).pipe(
          Effect.as(null),
        );
      }),
    );

    if (res && res.reconcileIssueKeys.length > 0) {
      for (const issueKey of res.reconcileIssueKeys) {
        clearReconcileIdemForIssue(issueKey);
      }
      yield* reconcileLinearOnce().pipe(Effect.ignore);
    }
  });

  const runWatchdogNow = Effect.fn("ReceiverService.runWatchdogNow")(function* () {
    const secrets = loadSecretsFromDisk(storePaths);
    if (!secrets.linear_api_key) {
      return {
        ok: false,
        title: "Linear 巡检未就绪",
        text: "缺少 Linear API Key（linear_api_key），无法执行巡检。",
      };
    }
    const now = yield* Clock.currentTimeMillis;
    const stateFile = NodePath.join(storePaths.automationsDir, "watchdog-state.json");
    const runningKeys = new Set<string>(inFlightIssues);
    for (const lease of Object.values(readActiveLeases(storePaths, now))) {
      if (lease.issueKey) runningKeys.add(lease.issueKey);
    }

    const watchdogConfig = loadWatchdogConfigFromDisk(storePaths);
    const res = yield* Effect.tryPromise({
      try: () =>
        runLinearHealthWatchdog({
          secrets,
          runningIssueKeys: runningKeys,
          mode: "heartbeat",
          slotLabel: "手动触发",
          stateFile,
          skipSlackNotify: true,
          config: watchdogConfig,
          nowMs: now,
        }),
      catch: (cause) => new ReceiverOperationError({ cause }),
    });

    if (res.reconcileIssueKeys.length > 0) {
      for (const issueKey of res.reconcileIssueKeys) {
        clearReconcileIdemForIssue(issueKey);
      }
      yield* reconcileLinearOnce().pipe(Effect.ignore);
    }

    return {
      ok: res.ok,
      title: res.message?.title ?? "Linear 巡检汇总（手动触发）",
      text: res.message?.text ?? res.summary,
    };
  });

  return ReceiverService.of({
    health: Effect.fn("ReceiverService.health")(() =>
      Effect.sync(() => {
        const rules = loadRulesFromDisk(storePaths);
        const secrets = loadSecretsFromDisk(storePaths);
        return {
          ok: true,
          version: "t3code-receiver-v1",
          rules_total: rules.length,
          rules_enabled: rules.filter((r) => r.enabled).length,
          running: runningCount,
          max_concurrency: maxConcurrency,
          reconciler_enabled: !reconcilerDisabled,
          slack_agent_enabled: resolveSlackBridgeConfig(secrets, storePaths) !== null,
          automations_dir: storePaths.automationsDir,
        };
      }),
    ),

    listAutomations: Effect.fn("ReceiverService.listAutomations")(function* () {
      const rules = loadRulesFromDisk(storePaths);
      const runs = readRecentRuns(storePaths, 100);
      const allProviders = yield* providers.getProviders;
      const allowedProviders = allProviders
        .filter((p) => !isDisallowedProvider(p.instanceId) && !isDisallowedProvider(p.driver))
        .map((p) => ({
          instanceId: p.instanceId,
          label: p.displayName ?? p.instanceId,
          status: p.status,
        }));
      return {
        rules,
        runs,
        providers: allowedProviders,
        automationsDir: storePaths.automationsDir,
      };
    }),

    updateAutomation: Effect.fn("ReceiverService.updateAutomation")(function* (id, patch) {
      return yield* Effect.try({
        try: () => updateRuleOnDisk(storePaths, id, patch),
        catch: (cause) => new ReceiverOperationError({ cause }),
      }).pipe(Effect.orElseSucceed(() => null));
    }),

    triggerAutomation: Effect.fn("ReceiverService.triggerAutomation")(function* (id, input) {
      const rule = loadRulesFromDisk(storePaths).find((r) => r.id === id);
      if (!rule) {
        return { status: 404, body: { error: "rule_not_found", id } };
      }
      const secrets = loadSecretsFromDisk(storePaths);
      let issue: NormalizedEvent["issue"] = undefined;
      if (input.issueKey && secrets.linear_api_key) {
        const fetched = yield* Effect.tryPromise({
          try: () => fetchLinearIssue(secrets.linear_api_key!, input.issueKey!),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(Effect.orElseSucceed(() => null));
        issue = fetched?.issue;
      }
      const runId = NodeCrypto.randomUUID();
      const record = yield* runRule(
        rule,
        {
          source: rule.trigger.source,
          eventType: "manual_trigger",
          idempotencyKey: `manual:${rule.id}:${runId}`,
          ...(issue !== undefined ? { issue } : {}),
          rawPayload: { manual: true, issueKey: input.issueKey },
        },
        runId,
      );
      return { status: 202, body: { ok: true, run: record } };
    }),

    handleLinearWebhook: Effect.fn("ReceiverService.handleLinearWebhook")(
      function* (rawBody, headers) {
        const secrets = loadSecretsFromDisk(storePaths);
        const sig = headers["linear-signature"];
        const sigValid =
          verifyLinearSignature(rawBody, sig, secrets.linear_webhook_secret) ||
          (Boolean(secrets.linear_agent_webhook_secret) &&
            verifyLinearSignature(rawBody, sig, secrets.linear_agent_webhook_secret));
        if (!sigValid) {
          yield* Effect.logWarning("Linear webhook rejected: invalid signature", {
            delivery: headers["linear-delivery"],
          });
          return { status: 401, body: { error: "invalid_linear_signature" } };
        }
        const parsedOpt = yield* decodeJsonRecord(rawBody);
        if (Option.isNone(parsedOpt)) {
          return { status: 400, body: { error: "invalid_json" } };
        }
        const now = yield* Clock.currentTimeMillis;
        const events = normalizeLinearWebhook(parsedOpt.value, headers["linear-delivery"], now);
        yield* Effect.logInfo("Linear webhook received", {
          delivery: headers["linear-delivery"],
          type: String(parsedOpt.value.type ?? ""),
          action: String(parsedOpt.value.action ?? ""),
          events: events.map((e) => ({
            eventType: e.eventType,
            issue: e.issue?.identifier,
            addedLabel: e.issue?.addedLabel,
          })),
        });
        const runs = yield* dispatchEvents(events);
        return {
          status: 202,
          body: { ok: true, matched_events: events.length, dispatched: runs.length, runs },
        };
      },
    ),

    handleGitLabWebhook: Effect.fn("ReceiverService.handleGitLabWebhook")(
      function* (rawBody, headers) {
        const secrets = loadSecretsFromDisk(storePaths);
        const token = headers["x-gitlab-token"];
        if (secrets.gitlab_webhook_token && token !== secrets.gitlab_webhook_token) {
          return { status: 401, body: { error: "invalid_gitlab_token" } };
        }
        const parsedOpt = yield* decodeJsonRecord(rawBody);
        if (Option.isNone(parsedOpt)) {
          return { status: 400, body: { error: "invalid_json" } };
        }
        const now = yield* Clock.currentTimeMillis;
        let event = normalizeGitLabWebhook(parsedOpt.value, headers["x-gitlab-event"], now);
        if (event.gitlab?.issueKey && secrets.linear_api_key) {
          const fetched = yield* Effect.tryPromise({
            try: () => fetchLinearIssue(secrets.linear_api_key!, event.gitlab!.issueKey!),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }).pipe(Effect.orElseSucceed(() => null));
          if (fetched) {
            event = { ...event, issue: fetched.issue };
          }
        }
        const runs = yield* dispatchEvents([event]);
        return { status: 202, body: { ok: true, dispatched: runs.length, runs } };
      },
    ),

    handleHandoffSubmit: Effect.fn("ReceiverService.handleHandoffSubmit")(
      function* (rawBody, headers, isLoopback) {
        const secrets = loadSecretsFromDisk(storePaths);
        const auth = headers.authorization ?? "";
        if (!isLoopback && secrets.receiver_token && auth !== `Bearer ${secrets.receiver_token}`) {
          return { status: 401, body: { error: "unauthorized" } };
        }
        const bodyOpt = yield* decodeJsonRecord(rawBody);
        if (Option.isNone(bodyOpt)) {
          return { status: 400, body: { error: "invalid_json" } };
        }
        const linearAuth = String(
          headers["x-linear-authorization"] ?? secrets.linear_api_key ?? "",
        ).trim();
        if (!linearAuth) {
          return { status: 500, body: { error: "missing_linear_api_key" } };
        }
        const result = yield* Effect.tryPromise({
          try: () =>
            handoffEngine.submitHandoff({
              rawHandoff: bodyOpt.value,
              linearAuth,
              ...(secrets.gitlab_token ? { gitlabToken: secrets.gitlab_token } : {}),
              ...(secrets.dingtalk_webhook_url
                ? { dingtalkWebhookUrl: secrets.dingtalk_webhook_url }
                : {}),
              reposConfig: loadReposConfigFromDisk(storePaths),
              writeComment: true,
            }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(
          Effect.catch((err) =>
            Effect.succeed({
              ok: false,
              status: 500,
              action: "engine_error",
              summary: String(err.cause),
            }),
          ),
        );
        return { status: result.status, body: result as unknown as Record<string, unknown> };
      },
    ),

    handleConfirmSplit: Effect.fn("ReceiverService.handleConfirmSplit")(
      function* (rawBody, headers, isLoopback) {
        const secrets = loadSecretsFromDisk(storePaths);
        const auth = headers.authorization ?? "";
        if (!isLoopback && secrets.receiver_token && auth !== `Bearer ${secrets.receiver_token}`) {
          return { status: 401, body: { error: "unauthorized" } };
        }
        const bodyOpt = yield* decodeJsonRecord(rawBody);
        if (Option.isNone(bodyOpt)) {
          return { status: 400, body: { error: "invalid_json" } };
        }
        const issueKey = String(bodyOpt.value.issue_key ?? bodyOpt.value.issueKey ?? "").trim();
        if (!issueKey) {
          return { status: 400, body: { error: "issue_key_required" } };
        }
        const linearAuth = String(
          headers["x-linear-authorization"] ?? secrets.linear_api_key ?? "",
        ).trim();
        if (!linearAuth) {
          return { status: 500, body: { error: "missing_linear_api_key" } };
        }
        const result = yield* Effect.tryPromise({
          try: () => handoffEngine.confirmSplit({ issueKey, linearAuth }),
          catch: (cause) => new ReceiverOperationError({ cause }),
        }).pipe(
          Effect.catch((err) =>
            Effect.succeed({
              ok: false,
              status: 500,
              action: "engine_error",
              summary: String(err.cause),
            }),
          ),
        );
        return { status: result.status, body: result as unknown as Record<string, unknown> };
      },
    ),

    getDelegatesConfig: Effect.fn("ReceiverService.getDelegatesConfig")(() =>
      Effect.sync(() => loadDelegateRoutingConfig(storePaths.automationsDir)),
    ),

    updateDelegatesConfig: Effect.fn("ReceiverService.updateDelegatesConfig")(
      function* (rawBody, headers, isLoopback) {
        const secrets = loadSecretsFromDisk(storePaths);
        const auth = headers.authorization ?? "";
        if (!isLoopback && secrets.receiver_token && auth !== `Bearer ${secrets.receiver_token}`) {
          return { status: 401, body: { error: "unauthorized" } };
        }
        const bodyOpt = yield* decodeJsonRecord(rawBody);
        if (Option.isNone(bodyOpt)) {
          return { status: 400, body: { error: "invalid_json" } };
        }
        const current = loadDelegateRoutingConfig(storePaths.automationsDir);
        const raw = bodyOpt.value;
        const next: DelegateRoutingConfig = {
          agents:
            raw.agents && typeof raw.agents === "object" && !Array.isArray(raw.agents)
              ? (raw.agents as Readonly<Record<string, string>>)
              : current.agents,
          ...(typeof raw.default_agent === "string"
            ? { default_agent: raw.default_agent }
            : current.default_agent
              ? { default_agent: current.default_agent }
              : {}),
          routes: Array.isArray(raw.routes)
            ? (raw.routes as DelegateRoutingConfig["routes"])
            : current.routes,
        };
        const filePath = saveDelegateRoutingConfig(storePaths.automationsDir, next);
        return { status: 200, body: { ok: true, filePath, config: next } };
      },
    ),

    handleLegacyJob: Effect.fn("ReceiverService.handleLegacyJob")(
      function* (rawBody, headers, _isLoopback) {
        const secrets = loadSecretsFromDisk(storePaths);
        const auth = headers.authorization ?? "";
        if (secrets.receiver_token && auth !== `Bearer ${secrets.receiver_token}`) {
          return { status: 401, body: { error: "unauthorized" } };
        }

        const bodyOpt = yield* decodeJsonRecord(rawBody);
        if (Option.isNone(bodyOpt)) {
          return { status: 400, body: { error: "invalid_json" } };
        }
        const body = bodyOpt.value;
        const now = yield* Clock.currentTimeMillis;

        const taskKey = String(body.task_key ?? "").trim();
        if (taskKey === "asset_guard") {
          const res = runAssetGuardSync({
            source: "legacy_job",
            eventType: "asset_guard",
            idempotencyKey: `asset_guard:${now}`,
            rawPayload: body,
          });
          return {
            status: 200,
            body: {
              action: res.ok ? "accepted" : "fallback_devin",
              reason: res.summary,
              task_key: "asset_guard",
            },
          };
        }

        const issueRaw = (body.issue ?? {}) as Record<string, unknown>;
        const issueKey = String(issueRaw.identifier ?? issueRaw.id ?? "unknown");
        const matchedRule = loadRulesFromDisk(storePaths).find(
          (r) => r.enabled && r.trigger.when?.legacy_task_key === taskKey,
        );
        if (!matchedRule) {
          return {
            status: 200,
            body: { action: "fallback_devin", reason: `unsupported_task_key:${taskKey}` },
          };
        }

        if (consumeCloudFallback(matchedRule.id, issueKey, now)) {
          return {
            status: 200,
            body: { action: "fallback_devin", reason: `local_${taskKey}_failed_fallback_cloud` },
          };
        }

        const idemKey = String(headers["x-idempotency-key"] ?? body.idempotency_key ?? "");
        const runId = NodeCrypto.randomUUID();
        const dup = checkOrRecordIdem(idemKey, runId, now);
        if (dup) {
          return { status: 200, body: { action: "duplicate", job_id: dup } };
        }

        const linearAuth = String(
          headers["x-linear-authorization"] ?? body.linear_auth ?? "",
        ).trim();
        const event: NormalizedEvent = {
          source: "legacy_job",
          eventType: taskKey,
          legacyTaskKey: taskKey,
          idempotencyKey: idemKey || `${taskKey}:${issueKey}:${runId}`,
          ...(linearAuth ? { linearAuth } : {}),
          issue: {
            id: String(issueRaw.id ?? issueKey),
            identifier: issueKey,
            title: String(issueRaw.title ?? ""),
            description: String(issueRaw.description ?? ""),
            url: String(issueRaw.url ?? `https://linear.app/issue/${issueKey}`),
            teamKey: issueKey.split("-")[0] ?? "",
            stateName: String((issueRaw.state as { name?: string } | undefined)?.name ?? ""),
            stateType: String((issueRaw.state as { type?: string } | undefined)?.type ?? ""),
            labels: [],
          },
          rawPayload: body,
        };

        yield* runRule(matchedRule, event, runId);
        return { status: 202, body: { action: "accepted", job_id: runId, task_key: taskKey } };
      },
    ),

    reconcileLinearOnce,

    startBackgroundLoops: Effect.fn("ReceiverService.startBackgroundLoops")(function* () {
      const tick = reconcilerDisabled
        ? runScheduleTick()
        : reconcileLinearOnce().pipe(
            Effect.andThen(runScheduleTick()),
            Effect.andThen(runWatchdogTick()),
          );
      yield* tick.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Receiver background reconcile tick failed", { cause }),
        ),
        Effect.repeat(Schedule.spaced(RECONCILE_INTERVAL)),
        Effect.forkIn(scope),
        Effect.asVoid,
      );

      yield* runSlackAgentBridgeLoop({
        storePaths,
        scope,
        launches,
        threads,
        orchestrator,
        resolveOrBootstrapProject: (workspaceRoot, title) =>
          resolveOrBootstrapProject(workspaceRoot, title).pipe(
            Effect.mapError((cause) => new ReceiverOperationError({ cause })),
          ),
        getThreadUrl: (threadId) =>
          resolveThreadUrlForEvent(
            {
              source: "schedule",
              eventType: "slack_agent",
              idempotencyKey: threadId,
              rawPayload: {},
            },
            threadId,
          ),
        runWatchdogNow: () => runWatchdogNow(),
        runSelfUpdate: ({ force }) =>
          Effect.tryPromise({
            try: () =>
              runSafeSelfUpdate({
                runningCount,
                force,
              }),
            catch: (cause) => new ReceiverOperationError({ cause }),
          }),
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("SlackAgentBridge background loop stopped", { cause }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    }),
  });
});

export const layer = Layer.effect(ReceiverService, make);
