// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-date -- standalone state-machine ledger on disk
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as YAML from "yaml";
import {
  DELIVER_STAGE_ALL_LABELS,
  PARENT_ONLY_DELIVER_TYPES,
  extractHandoffFromComment,
  renderHandoffCommentMarkdown,
  validateAutodevHandoff,
  type AutodevHandoffV1,
  type HandoffStage,
  type HandoffSubtaskSpec,
} from "./handoffContract.ts";
import {
  commentOnLinearIssue,
  createLinearIssue,
  createLinearIssueRelation,
  fetchLinearIssue,
  fetchUnfinishedBlockerIds,
  isParentReadyForAcceptance,
  moveUnblockedDownstreamToTodo,
  replenishTodoWatermark,
  unlockDownstreamParentsForPrePlan,
  updateLinearIssueStateAndLabels,
  type LinearIssueWithComments,
} from "./linearClient.ts";
import { requiresManualAcceptance, runReviewAutoMerge } from "./scriptActions.ts";
import type { NormalizedEvent, ReceiverReposConfig } from "./types.ts";

export const MAX_REWORK_BEFORE_CIRCUIT_BREAK = 3;
export const DEFAULT_TODO_WATERMARK = 8;

export const resolveInitialStageForDeliverType = (deliverType: string): HandoffStage => {
  if (PARENT_ONLY_DELIVER_TYPES.has(deliverType)) return "!plan";
  if (deliverType === "!bug-fix") return "!triage";
  return "!implement";
};

export const resolveInitialStageFromLabels = (labels: ReadonlyArray<string>): HandoffStage => {
  if (labels.some((l) => PARENT_ONLY_DELIVER_TYPES.has(l))) return "!plan";
  if (labels.includes("!bug-fix")) return "!triage";
  return "!implement";
};

export interface ProcessedHandoffEntry {
  readonly handoffId: string;
  readonly issueKey: string;
  readonly stage: HandoffStage;
  readonly outcome: string;
  readonly action: string;
  readonly processedAt: string;
}

export interface CreatedSubtaskRef {
  readonly id: string;
  readonly identifier: string;
  readonly url: string;
}

export interface IssueLedgerEntry {
  readonly reworkCount: number;
  readonly lastSourceStage?: HandoffStage;
  readonly pendingSplit?: AutodevHandoffV1;
  readonly pendingReview?: AutodevHandoffV1;
  readonly createdSubtasks: Readonly<Record<string, CreatedSubtaskRef>>;
  readonly notifiedBlockers: Readonly<Record<string, string>>;
  readonly lastHandoffId?: string;
  readonly lastSessionId?: string;
  readonly lastHandoffAt?: string;
}

export interface HandoffLedgerData {
  readonly version: 1;
  readonly processedHandoffs: Readonly<Record<string, ProcessedHandoffEntry>>;
  readonly issues: Readonly<Record<string, IssueLedgerEntry>>;
}

export interface DelegateRoutingRule {
  readonly deliver_type?: string;
  readonly stage?: HandoffStage;
  readonly agent: string;
}

export interface DelegateRoutingConfig {
  readonly agents: Readonly<Record<string, string>>;
  readonly default_agent?: string;
  readonly routes: ReadonlyArray<DelegateRoutingRule>;
}

export interface HandoffTransitionResult {
  readonly ok: boolean;
  readonly status: number;
  readonly duplicate?: boolean;
  readonly action: string;
  readonly summary: string;
  readonly errors?: ReadonlyArray<string>;
  readonly issueKey?: string;
  readonly nextStage?: string | null;
  readonly nextState?: string;
  readonly delegateId?: string | null;
  readonly createdSubtasks?: ReadonlyArray<CreatedSubtaskRef>;
  readonly circuitBroken?: boolean;
}

export interface HandoffEngineDeps {
  readonly fetchIssue: typeof fetchLinearIssue;
  readonly updateIssue: typeof updateLinearIssueStateAndLabels;
  readonly commentIssue: typeof commentOnLinearIssue;
  readonly createIssue: typeof createLinearIssue;
  readonly createRelation: typeof createLinearIssueRelation;
  readonly fetchUnfinishedBlockerIds: typeof fetchUnfinishedBlockerIds;
  readonly moveUnblockedDownstream: typeof moveUnblockedDownstreamToTodo;
  readonly unlockDownstreamForPrePlan: typeof unlockDownstreamParentsForPrePlan;
  readonly replenishTodoWatermark: typeof replenishTodoWatermark;
  readonly checkParentReadyForAcceptance: typeof isParentReadyForAcceptance;
  readonly runReviewMerge: typeof runReviewAutoMerge;
  readonly notifyDingTalk: (webhookUrl: string, title: string, markdown: string) => Promise<void>;
  readonly nowMs: () => number;
}

const defaultNotifyDingTalk = async (
  webhookUrl: string,
  title: string,
  markdown: string,
): Promise<void> => {
  if (!webhookUrl) return;
  // oxlint-disable-next-line effecttsgo/global-fetch -- DingTalk webhook notification
  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ msgtype: "markdown", markdown: { title, text: markdown } }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
};

export const defaultHandoffEngineDeps = (): HandoffEngineDeps => ({
  fetchIssue: fetchLinearIssue,
  updateIssue: updateLinearIssueStateAndLabels,
  commentIssue: commentOnLinearIssue,
  createIssue: createLinearIssue,
  createRelation: createLinearIssueRelation,
  fetchUnfinishedBlockerIds,
  moveUnblockedDownstream: moveUnblockedDownstreamToTodo,
  unlockDownstreamForPrePlan: unlockDownstreamParentsForPrePlan,
  replenishTodoWatermark,
  checkParentReadyForAcceptance: isParentReadyForAcceptance,
  runReviewMerge: runReviewAutoMerge,
  notifyDingTalk: defaultNotifyDingTalk,
  nowMs: () => Date.now(),
});

const EMPTY_LEDGER: HandoffLedgerData = {
  version: 1,
  processedHandoffs: {},
  issues: {},
};

const MR_URL_PATTERN = /https?:\/\/[^\s)]+\/merge_requests\/\d+/u;

const hasMentionedMr = (info: LinearIssueWithComments): boolean => {
  if (MR_URL_PATTERN.test(info.issue.description)) return true;
  return info.comments.some((c) => MR_URL_PATTERN.test(c.body));
};

const EMPTY_ISSUE_ENTRY: IssueLedgerEntry = {
  reworkCount: 0,
  createdSubtasks: {},
  notifiedBlockers: {},
};

export const loadHandoffLedger = (filePath: string): HandoffLedgerData => {
  if (!NodeFS.existsSync(filePath)) return EMPTY_LEDGER;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Partial<HandoffLedgerData>;
    return {
      version: 1,
      processedHandoffs: parsed.processedHandoffs ?? {},
      issues: parsed.issues ?? {},
    };
  } catch {
    return EMPTY_LEDGER;
  }
};

export const saveHandoffLedger = (filePath: string, data: HandoffLedgerData): void => {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  NodeFS.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tmpPath, filePath);
};

export const DEFAULT_DELEGATE_ROUTING_CONFIG: DelegateRoutingConfig = {
  agents: {
    "autodev-local": "f164cca3-f39e-4354-bb87-23266eb88dab",
    "codex-art": "8fd4f815-f5a8-4e4e-94eb-f9cc680e2567",
    codex: "dfccfed3-474b-44aa-a22f-5c1e350421d8",
    build: "c70ea53e-a141-454d-929b-16d211c4b207",
    "github-copilot": "68439e1f-3719-4a68-98ba-1536489b439a",
  },
  default_agent: "autodev-local",
  routes: [
    { deliver_type: "!game-asset", stage: "!implement", agent: "codex-art" },
    { stage: "!plan", agent: "autodev-local" },
    { stage: "!implement", agent: "autodev-local" },
    { stage: "!review", agent: "autodev-local" },
    { stage: "!triage", agent: "autodev-local" },
    { stage: "!accept", agent: "autodev-local" },
  ],
};

export const saveDelegateRoutingConfig = (
  automationsDir: string,
  config: DelegateRoutingConfig,
): string => {
  const filePath = NodePath.join(automationsDir, "delegates.yaml");
  NodeFS.mkdirSync(automationsDir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  NodeFS.writeFileSync(tmpPath, YAML.stringify(config), "utf8");
  NodeFS.renameSync(tmpPath, filePath);
  return filePath;
};

export const loadDelegateRoutingConfig = (automationsDir: string): DelegateRoutingConfig => {
  const candidates = [
    NodePath.join(automationsDir, "delegates.yaml"),
    NodePath.join(automationsDir, "delegates.yml"),
    NodePath.join(automationsDir, "delegates.json"),
  ];
  const filePath = candidates.find((p) => NodeFS.existsSync(p));
  if (!filePath) {
    try {
      saveDelegateRoutingConfig(automationsDir, DEFAULT_DELEGATE_ROUTING_CONFIG);
    } catch {
      // Fall back to in-memory defaults if automationsDir is read-only.
    }
    return DEFAULT_DELEGATE_ROUTING_CONFIG;
  }
  try {
    const raw = NodeFS.readFileSync(filePath, "utf8");
    const parsed = (
      filePath.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)
    ) as Partial<DelegateRoutingConfig> | null;
    return {
      agents: parsed?.agents ?? {},
      ...(parsed?.default_agent ? { default_agent: parsed.default_agent } : {}),
      routes: Array.isArray(parsed?.routes) ? parsed.routes : [],
    };
  } catch {
    return DEFAULT_DELEGATE_ROUTING_CONFIG;
  }
};

export const resolveDelegateId = (
  routing: DelegateRoutingConfig,
  labels: ReadonlyArray<string>,
  stage: HandoffStage,
  explicitAgentName?: string,
): string | undefined => {
  if (explicitAgentName) {
    const direct = routing.agents[explicitAgentName];
    if (direct) return direct;
  }
  const labelSet = new Set(labels);
  // Exact (deliver_type + stage) match first
  for (const r of routing.routes) {
    if (r.deliver_type && r.stage && labelSet.has(r.deliver_type) && r.stage === stage) {
      return routing.agents[r.agent];
    }
  }
  // Stage-only or deliver_type-only match
  for (const r of routing.routes) {
    if (r.deliver_type && !r.stage && labelSet.has(r.deliver_type)) {
      return routing.agents[r.agent];
    }
    if (!r.deliver_type && r.stage === stage) {
      return routing.agents[r.agent];
    }
  }
  if (routing.default_agent) {
    return routing.agents[routing.default_agent];
  }
  return undefined;
};

const stageSwapLabels = (
  nextStage: string | null,
  extraAdd: ReadonlyArray<string> = [],
  extraRemove: ReadonlyArray<string> = [],
): { readonly addLabels: ReadonlyArray<string>; readonly removeLabels: ReadonlyArray<string> } => {
  const remove = new Set<string>([...DELIVER_STAGE_ALL_LABELS, "!running", ...extraRemove]);
  if (nextStage) {
    remove.delete(nextStage);
  }
  const add = [...(nextStage ? [nextStage] : []), ...extraAdd];
  return { addLabels: add, removeLabels: [...remove] };
};

const hashBlocker = (issueKey: string, category: string, reason: string): string =>
  NodeCrypto.createHash("sha256")
    .update(`${issueKey}:${category}:${reason.trim().slice(0, 200)}`)
    .digest("hex")
    .slice(0, 16);

export class HandoffStateMachineEngine {
  private readonly ledgerFile: string;
  private readonly automationsDir: string;
  private readonly deps: HandoffEngineDeps;
  private readonly todoWatermark: number;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(params: {
    readonly automationsDir: string;
    readonly deps?: Partial<HandoffEngineDeps>;
    readonly todoWatermark?: number;
  }) {
    this.automationsDir = params.automationsDir;
    this.ledgerFile = NodePath.join(params.automationsDir, "handoff-ledger.json");
    this.deps = { ...defaultHandoffEngineDeps(), ...params.deps };
    this.todoWatermark = params.todoWatermark ?? DEFAULT_TODO_WATERMARK;
  }

  private withIssueLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const key = lockKey.toUpperCase();
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const tracked = next.finally(() => {
      if (this.locks.get(key) === tracked) {
        this.locks.delete(key);
      }
    });
    this.locks.set(key, tracked);
    return next;
  }

  private readIssueEntry(ledger: HandoffLedgerData, issueKey: string): IssueLedgerEntry {
    return ledger.issues[issueKey.toUpperCase()] ?? EMPTY_ISSUE_ENTRY;
  }

  private updateLedger(
    mutator: (ledger: HandoffLedgerData) => HandoffLedgerData,
  ): HandoffLedgerData {
    const current = loadHandoffLedger(this.ledgerFile);
    const next = mutator(current);
    saveHandoffLedger(this.ledgerFile, next);
    return next;
  }

  private async notifyBlockerOnce(params: {
    readonly webhookUrl?: string;
    readonly issueKey: string;
    readonly issueUrl: string;
    readonly category: string;
    readonly reason: string;
    readonly title: string;
  }): Promise<boolean> {
    if (!params.webhookUrl) return false;
    const h = hashBlocker(params.issueKey, params.category, params.reason);
    const ledger = loadHandoffLedger(this.ledgerFile);
    const entry = this.readIssueEntry(ledger, params.issueKey);
    if (entry.notifiedBlockers[h]) return false;

    const md = [
      `### ${params.title}`,
      `- 工单：[${params.issueKey}](${params.issueUrl})`,
      `- 类别：\`${params.category}\``,
      `- 原因：${params.reason}`,
    ].join("\n");
    await this.deps.notifyDingTalk(params.webhookUrl, params.title, md);

    const nowIso = new Date(this.deps.nowMs()).toISOString();
    this.updateLedger((cur) => {
      const curEntry = this.readIssueEntry(cur, params.issueKey);
      return {
        ...cur,
        issues: {
          ...cur.issues,
          [params.issueKey.toUpperCase()]: {
            ...curEntry,
            notifiedBlockers: { ...curEntry.notifiedBlockers, [h]: nowIso },
          },
        },
      };
    });
    return true;
  }

  private async unlockDownstreamForPrePlanSafe(
    linearAuth: string,
    sourceIssueId: string,
    routing: DelegateRoutingConfig,
  ): Promise<ReadonlyArray<string>> {
    try {
      const unlocked = await this.deps.unlockDownstreamForPrePlan(linearAuth, sourceIssueId);
      for (const issue of unlocked) {
        const delegateId = resolveDelegateId(routing, issue.labels, "!plan");
        const hasStage = issue.labels.some((l) =>
          (DELIVER_STAGE_ALL_LABELS as ReadonlyArray<string>).includes(l),
        );
        await this.deps
          .updateIssue(linearAuth, issue.id, {
            ...(!hasStage ? { addLabels: ["!plan"] } : {}),
            ...(delegateId ? { delegateId } : {}),
          })
          .catch(() => false);
      }
      return unlocked.map((u) => u.identifier);
    } catch {
      return [];
    }
  }

  private async executeTerminalSideEffects(
    linearAuth: string,
    info: LinearIssueWithComments,
  ): Promise<{
    readonly unlockedDownstream: number;
    readonly parentAcceptedKey?: string;
    readonly replenishedKey?: string;
  }> {
    let unlockedDownstream = 0;
    try {
      const moved = await this.deps.moveUnblockedDownstream(linearAuth, info.issue.id);
      unlockedDownstream = moved.length;
      if (moved.length > 0) {
        const routing = loadDelegateRoutingConfig(this.automationsDir);
        for (const movedKey of moved) {
          const downstreamInfo = await this.deps.fetchIssue(linearAuth, movedKey).catch(() => null);
          if (!downstreamInfo || downstreamInfo.archived) continue;
          const existingStage = downstreamInfo.issue.labels.find((l) =>
            (DELIVER_STAGE_ALL_LABELS as ReadonlyArray<string>).includes(l),
          ) as HandoffStage | undefined;
          const stageForRouting: HandoffStage =
            existingStage ?? resolveInitialStageFromLabels(downstreamInfo.issue.labels);
          const delegateId = resolveDelegateId(
            routing,
            downstreamInfo.issue.labels,
            stageForRouting,
          );
          if (!existingStage || delegateId) {
            await this.deps
              .updateIssue(linearAuth, downstreamInfo.issue.id, {
                ...(!existingStage ? { addLabels: [stageForRouting] } : {}),
                ...(delegateId ? { delegateId } : {}),
              })
              .catch(() => false);
          }
        }
      }
    } catch {
      // Non-fatal: downstream unlock can be retried by reconcile.
    }

    let parentAcceptedKey: string | undefined;
    if (info.issue.parentId) {
      const parentId = info.issue.parentId;
      await this.withIssueLock(`parent:${parentId}`, async () => {
        try {
          const check = await this.deps.checkParentReadyForAcceptance(linearAuth, info.issue.id);
          if (check.ready && check.parentId) {
            const routing = loadDelegateRoutingConfig(this.automationsDir);
            const delegateId = resolveDelegateId(routing, check.parentLabels ?? [], "!accept");
            const swap = stageSwapLabels("!accept");
            await this.deps.updateIssue(linearAuth, check.parentId, {
              stateName: "In Progress",
              addLabels: swap.addLabels,
              removeLabels: swap.removeLabels,
              ...(delegateId ? { delegateId } : {}),
            });
            parentAcceptedKey = check.parentIdentifier ?? check.parentId;
          }
        } catch {
          // Non-fatal.
        }
      });
    }

    let replenishedKey: string | undefined;
    if (this.todoWatermark > 0 && (info.issue.projectId || info.issue.teamId)) {
      try {
        const replenished = await this.deps.replenishTodoWatermark(linearAuth, {
          ...(info.issue.projectId ? { projectId: info.issue.projectId } : {}),
          ...(info.issue.teamId ? { teamId: info.issue.teamId } : {}),
          watermark: this.todoWatermark,
        });
        if (replenished) {
          const routing = loadDelegateRoutingConfig(this.automationsDir);
          const entryStage = resolveInitialStageFromLabels(replenished.labels);
          const delegateId = resolveDelegateId(routing, replenished.labels, entryStage);
          const hasStage = replenished.labels.some((l) =>
            (DELIVER_STAGE_ALL_LABELS as ReadonlyArray<string>).includes(l),
          );
          await this.deps
            .updateIssue(linearAuth, replenished.id, {
              ...(!hasStage ? { addLabels: [entryStage] } : {}),
              ...(delegateId ? { delegateId } : {}),
            })
            .catch(() => false);
          replenishedKey = replenished.identifier;
        }
      } catch {
        // Non-fatal: watermark replenishment is best-effort.
      }
    }

    return {
      unlockedDownstream,
      ...(parentAcceptedKey ? { parentAcceptedKey } : {}),
      ...(replenishedKey ? { replenishedKey } : {}),
    };
  }

  private async materializeSubtasks(params: {
    readonly linearAuth: string;
    readonly parentInfo: LinearIssueWithComments;
    readonly subtasks: ReadonlyArray<HandoffSubtaskSpec>;
    readonly routing: DelegateRoutingConfig;
  }): Promise<ReadonlyArray<CreatedSubtaskRef>> {
    const { linearAuth, parentInfo, subtasks, routing } = params;
    const parentKey = parentInfo.issue.identifier.toUpperCase();
    const ledger = loadHandoffLedger(this.ledgerFile);
    const existingMap: Record<string, CreatedSubtaskRef> = {
      ...this.readIssueEntry(ledger, parentKey).createdSubtasks,
    };

    const parentUnfinishedBlockers = await this.deps
      .fetchUnfinishedBlockerIds(linearAuth, parentInfo.issue.id)
      .catch(() => [] as ReadonlyArray<string>);

    const createdNow: Array<CreatedSubtaskRef> = [];

    for (const spec of subtasks) {
      if (existingMap[spec.stable_key]) {
        continue;
      }
      const isParentSubtask = PARENT_ONLY_DELIVER_TYPES.has(spec.deliver_type);
      const inheritedBlockers = isParentSubtask ? [] : parentUnfinishedBlockers;
      const hasDeps = (spec.depends_on?.length ?? 0) > 0 || inheritedBlockers.length > 0;
      const initialState = hasDeps ? "Backlog" : "Todo";
      const entryStage = resolveInitialStageForDeliverType(spec.deliver_type);

      const labelSet = new Set<string>([spec.deliver_type, ...(spec.labels ?? [])]);
      if (spec.requires_manual_acceptance !== true && spec.deliver_type !== "!gameplay") {
        labelSet.add("!milestone-auto");
      }
      const hasExistingStage = [...labelSet].some((l) =>
        (DELIVER_STAGE_ALL_LABELS as ReadonlyArray<string>).includes(l),
      );
      if (initialState === "Todo" && !hasExistingStage) {
        labelSet.add(entryStage);
      }
      const labels = [...labelSet];

      const explicitAgent = spec.executor?.type === "agent" ? spec.executor.name : undefined;
      const delegateId =
        initialState !== "Todo" || spec.executor?.type === "human"
          ? undefined
          : resolveDelegateId(routing, labels, entryStage, explicitAgent);

      const created = await this.deps.createIssue(linearAuth, {
        teamId: parentInfo.issue.teamId ?? "",
        ...(parentInfo.issue.projectId ? { projectId: parentInfo.issue.projectId } : {}),
        ...(parentInfo.issue.projectMilestoneId
          ? { projectMilestoneId: parentInfo.issue.projectMilestoneId }
          : {}),
        parentId: parentInfo.issue.id,
        ...(spec.priority !== undefined
          ? { priority: spec.priority }
          : parentInfo.issue.priority !== undefined
            ? { priority: parentInfo.issue.priority }
            : {}),
        ...(delegateId ? { delegateId } : {}),
        title: spec.title,
        description: `${spec.description}\n\n<!-- autodev:stable_key=${spec.stable_key} -->`,
        stateName: initialState,
        stateIds: parentInfo.stateIds,
        labelNames: labels,
      });

      if (created) {
        existingMap[spec.stable_key] = created;
        createdNow.push(created);
      }
    }

    // Wire Blocked-by dependencies between subtasks and inherit parent hard blockers onto leaf tasks
    for (const spec of subtasks) {
      const target = existingMap[spec.stable_key];
      if (!target) continue;
      for (const depKey of spec.depends_on ?? []) {
        const blocker = existingMap[depKey];
        if (blocker) {
          await this.deps
            .createRelation(linearAuth, {
              issueId: blocker.id,
              relatedIssueId: target.id,
              type: "blocks",
            })
            .catch(() => false);
        }
      }
      if (!PARENT_ONLY_DELIVER_TYPES.has(spec.deliver_type)) {
        for (const parentBlockerId of parentUnfinishedBlockers) {
          await this.deps
            .createRelation(linearAuth, {
              issueId: parentBlockerId,
              relatedIssueId: target.id,
              type: "blocks",
            })
            .catch(() => false);
        }
      }
    }

    this.updateLedger((cur) => {
      const curEntry = this.readIssueEntry(cur, parentKey);
      return {
        ...cur,
        issues: {
          ...cur.issues,
          [parentKey]: {
            ...curEntry,
            createdSubtasks: existingMap,
          },
        },
      };
    });

    return createdNow;
  }

  public async submitHandoff(params: {
    readonly rawHandoff: unknown;
    readonly linearAuth: string;
    readonly gitlabToken?: string;
    readonly dingtalkWebhookUrl?: string;
    readonly reposConfig?: ReceiverReposConfig;
    readonly writeComment: boolean;
  }): Promise<HandoffTransitionResult> {
    const rawRec =
      typeof params.rawHandoff === "object" && params.rawHandoff !== null
        ? (params.rawHandoff as Record<string, unknown>)
        : {};
    const prelimKey =
      typeof rawRec.issue_key === "string" ? rawRec.issue_key.trim().toUpperCase() : "";

    const lockKey = prelimKey || "unknown";
    return this.withIssueLock(lockKey, async () => {
      const info = prelimKey
        ? await this.deps.fetchIssue(params.linearAuth, prelimKey).catch(() => null)
        : null;

      const validation = validateAutodevHandoff(
        params.rawHandoff,
        info
          ? { issueDeliverTypes: info.issue.labels, issueKey: info.issue.identifier }
          : undefined,
      );
      if (!validation.ok) {
        return {
          ok: false,
          status: 400,
          action: "validation_failed",
          summary: `autodev-handoff 校验失败：${validation.errors.join("; ")}`,
          errors: validation.errors,
        };
      }

      const handoff = validation.handoff;
      if (!info || info.archived) {
        return {
          ok: false,
          status: 404,
          action: "issue_not_found",
          summary: `Linear 工单 ${handoff.issue_key} 不存在或已归档`,
          issueKey: handoff.issue_key,
        };
      }

      const ledger = loadHandoffLedger(this.ledgerFile);
      const existingProcessed = ledger.processedHandoffs[handoff.handoff_id];
      if (existingProcessed) {
        return {
          ok: true,
          status: 200,
          duplicate: true,
          action: existingProcessed.action,
          summary: `幂等跳过重复 handoff_id=${handoff.handoff_id}`,
          issueKey: handoff.issue_key,
        };
      }

      const routing = loadDelegateRoutingConfig(this.automationsDir);
      const issueKey = info.issue.identifier.toUpperCase();
      const issueEntry = this.readIssueEntry(ledger, issueKey);
      const nowIso = new Date(this.deps.nowMs()).toISOString();

      let action = "noop";
      let summary = "";
      let nextStage: string | null | undefined;
      let nextState: string | undefined;
      let delegateId: string | null | undefined;
      let createdSubtasks: ReadonlyArray<CreatedSubtaskRef> | undefined;
      let circuitBroken = false;
      let nextEntry: IssueLedgerEntry = {
        ...issueEntry,
        lastHandoffId: handoff.handoff_id,
        lastSessionId: handoff.session_id,
        lastHandoffAt: nowIso,
      };

      const applyStageTransition = async (opts: {
        readonly stage: string | null;
        readonly stateName?: string;
        readonly extraAdd?: ReadonlyArray<string>;
        readonly extraRemove?: ReadonlyArray<string>;
        readonly routeDelegateStage?: HandoffStage;
      }): Promise<void> => {
        const swap = stageSwapLabels(opts.stage, opts.extraAdd, opts.extraRemove);
        const resolvedDelegate = opts.routeDelegateStage
          ? resolveDelegateId(routing, info.issue.labels, opts.routeDelegateStage)
          : undefined;
        await this.deps.updateIssue(params.linearAuth, info.issue.id, {
          ...(opts.stateName ? { stateName: opts.stateName } : {}),
          addLabels: swap.addLabels,
          removeLabels: swap.removeLabels,
          ...(resolvedDelegate ? { delegateId: resolvedDelegate } : {}),
        });
        nextStage = opts.stage;
        if (opts.stateName) nextState = opts.stateName;
        if (resolvedDelegate) delegateId = resolvedDelegate;
      };

      if (handoff.stage === "!plan") {
        if (handoff.outcome === "direct_implement") {
          await applyStageTransition({
            stage: "!implement",
            stateName: "In Progress",
            routeDelegateStage: "!implement",
          });
          await this.unlockDownstreamForPrePlanSafe(params.linearAuth, info.issue.id, routing);
          action = "plan_to_implement";
          summary = "规划完成，直接进入 !implement";
        } else if (handoff.outcome === "split") {
          if (handoff.payload.requires_human_confirmation) {
            const { pendingSplit: _prev, ...rest } = nextEntry;
            nextEntry = { ...rest, pendingSplit: handoff };
            await applyStageTransition({ stage: "!plan-gate", stateName: "Blocked" });
            await this.notifyBlockerOnce({
              ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
              issueKey,
              issueUrl: info.issue.url,
              category: "plan_split_confirmation",
              reason: `规划已拆出 ${handoff.payload.subtasks?.length ?? 0} 张子单，等待负责人确认后自动建单`,
              title: `[${issueKey}] 拆单方案待确认`,
            });
            action = "plan_waiting_split_confirmation";
            summary = "拆单方案已存档，停留在 !plan-gate 等待负责人确认";
          } else {
            createdSubtasks = await this.materializeSubtasks({
              linearAuth: params.linearAuth,
              parentInfo: info,
              subtasks: handoff.payload.subtasks ?? [],
              routing,
            });
            await applyStageTransition({ stage: null, stateName: "In Progress" });
            await this.unlockDownstreamForPrePlanSafe(params.linearAuth, info.issue.id, routing);
            action = "plan_split_created";
            summary = `已幂等创建 ${createdSubtasks.length} 张子单并清除父单阶段标签`;
          }
        } else if (handoff.outcome === "need_decision") {
          await applyStageTransition({ stage: "!plan-gate", stateName: "Blocked" });
          await this.notifyBlockerOnce({
            ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
            issueKey,
            issueUrl: info.issue.url,
            category: "decision",
            reason: handoff.payload.blocker_reason ?? handoff.summary,
            title: `[${issueKey}] 规划阶段需要人工拍板`,
          });
          action = "plan_blocked_decision";
          summary = "需人工决策，已转 Blocked 并停在 !plan-gate";
        } else if (handoff.outcome === "need_triage") {
          nextEntry = { ...nextEntry, lastSourceStage: "!plan" };
          await applyStageTransition({
            stage: "!triage",
            stateName: "In Progress",
            routeDelegateStage: "!triage",
          });
          action = "plan_to_triage";
          summary = "规划转入 !triage 独立调查";
        }
      } else if (handoff.stage === "!implement") {
        if (handoff.outcome === "ready_for_review") {
          await applyStageTransition({
            stage: "!review",
            stateName: "In Progress",
            routeDelegateStage: "!review",
          });
          action = "implement_to_review";
          summary = "实现完成，已进入 !review";
        } else if (handoff.outcome === "direct_done") {
          // Never blindly trust LLM human_acceptance_required=false for manual-acceptance deliver types
          const mustHumanAccept =
            requiresManualAcceptance(info.issue) &&
            !info.issue.labels.includes("!accepted") &&
            !info.issue.labels.includes("!milestone-auto");
          if (mustHumanAccept) {
            nextEntry = { ...nextEntry, pendingReview: handoff };
            await applyStageTransition({ stage: "!review-gate", stateName: "In Progress" });
            await this.notifyBlockerOnce({
              ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
              issueKey,
              issueUrl: info.issue.url,
              category: "manual_acceptance",
              reason: "该交付类型要求人工验收，请在验收通过后添加 !accepted 标签",
              title: `[${issueKey}] 待人工验收 (!accepted)`,
            });
            action = "implement_waiting_manual_acceptance";
            summary = "需人工验收，已停在 !review-gate 等待 !accepted";
          } else {
            nextEntry = { ...nextEntry, reworkCount: 0 };
            await applyStageTransition({ stage: null, stateName: "Done" });
            const effects = await this.executeTerminalSideEffects(params.linearAuth, info);
            action = "implement_direct_done";
            summary = `已直接关单 Done（解锁下游 ${effects.unlockedDownstream} 单${effects.parentAcceptedKey ? `，父单 ${effects.parentAcceptedKey} 进入 !accept` : ""}）`;
          }
        } else if (handoff.outcome === "need_replan") {
          await applyStageTransition({
            stage: "!plan",
            stateName: "In Progress",
            routeDelegateStage: "!plan",
          });
          action = "implement_to_plan";
          summary = "实施退回 !plan 重新规划";
        } else if (handoff.outcome === "need_triage") {
          nextEntry = { ...nextEntry, lastSourceStage: "!implement" };
          await applyStageTransition({
            stage: "!triage",
            stateName: "In Progress",
            routeDelegateStage: "!triage",
          });
          action = "implement_to_triage";
          summary = "实施转入 !triage 独立调查";
        } else if (handoff.outcome === "blocked") {
          const isGitPerm = handoff.payload.blocker_category === "git_permission";
          await applyStageTransition({
            stage: "!implement",
            stateName: "Blocked",
            ...(isGitPerm ? { extraAdd: ["!git-permission-denied"] } : {}),
          });
          await this.notifyBlockerOnce({
            ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
            issueKey,
            issueUrl: info.issue.url,
            category: handoff.payload.blocker_category ?? "blocked",
            reason: handoff.payload.blocker_reason ?? handoff.summary,
            title: `[${issueKey}] 实施受阻 (${isGitPerm ? "Git 权限" : "Blocked"})`,
          });
          action = isGitPerm ? "implement_blocked_git_permission" : "implement_blocked";
          summary = isGitPerm
            ? "Git 权限阻塞，已转 Blocked 并贴 !git-permission-denied"
            : "已转 Blocked";
        } else if (handoff.outcome === "waiting") {
          action = "implement_waiting";
          summary = "实施等待外部条件，保留 !implement";
        }
      } else if (handoff.stage === "!review") {
        if (handoff.outcome === "approved") {
          nextEntry = { ...nextEntry, reworkCount: 0 };
          const hasMr = (handoff.payload.mrs?.length ?? 0) > 0 || hasMentionedMr(info);
          const mustHumanAccept =
            requiresManualAcceptance(info.issue) &&
            !info.issue.labels.includes("!accepted") &&
            !info.issue.labels.includes("!milestone-auto");

          if (mustHumanAccept) {
            nextEntry = { ...nextEntry, pendingReview: handoff };
            await applyStageTransition({ stage: "!review-gate", stateName: "In Progress" });
            await this.notifyBlockerOnce({
              ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
              issueKey,
              issueUrl: info.issue.url,
              category: "manual_acceptance",
              reason: "评审已通过，但该交付类型需人工验收，请确认后贴 !accepted",
              title: `[${issueKey}] 评审通过，待人工验收 (!accepted)`,
            });
            action = "review_waiting_manual_acceptance";
            summary = "评审通过，已停在 !review-gate 等待 !accepted";
          } else if (hasMr && params.gitlabToken) {
            const syntheticEvent: NormalizedEvent = {
              source: "linear",
              eventType: "handoff_review_approved",
              idempotencyKey: `handoff:${handoff.handoff_id}`,
              issue: info.issue,
              linearAuth: params.linearAuth,
              rawPayload: { handoff },
            };
            const mergeRes = await this.deps.runReviewMerge(
              syntheticEvent,
              {
                linear_api_key: params.linearAuth,
                gitlab_token: params.gitlabToken,
                ...(params.dingtalkWebhookUrl
                  ? { dingtalk_webhook_url: params.dingtalkWebhookUrl }
                  : {}),
              },
              params.reposConfig?.gitlab_base ?? "http://192.168.0.11",
              params.reposConfig ? { reposConfig: params.reposConfig } : undefined,
            );
            if (mergeRes.ok && /done|merged|合并/i.test(mergeRes.summary)) {
              const { pendingReview: _cleared, ...rest } = nextEntry;
              nextEntry = rest;
              await applyStageTransition({ stage: null, stateName: "Done" });
              const effects = await this.executeTerminalSideEffects(params.linearAuth, info);
              action = "review_merged_done";
              summary = `评审通过并自动合单关单（${mergeRes.summary}；解锁下游 ${effects.unlockedDownstream} 单${effects.parentAcceptedKey ? `，父单 ${effects.parentAcceptedKey} 进入 !accept` : ""}）`;
            } else if (/403|401|permission/i.test(mergeRes.summary)) {
              await applyStageTransition({
                stage: "!review-gate",
                stateName: "Blocked",
                extraAdd: ["!git-permission-denied"],
              });
              await this.notifyBlockerOnce({
                ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
                issueKey,
                issueUrl: info.issue.url,
                category: "git_permission",
                reason: mergeRes.summary,
                title: `[${issueKey}] 合单遇到 Git 权限拒绝`,
              });
              action = "review_blocked_git_permission";
              summary = `合单权限受阻：${mergeRes.summary}`;
            } else if (/conflict|冲突/i.test(mergeRes.summary)) {
              await applyStageTransition({
                stage: "!implement",
                stateName: "In Progress",
                routeDelegateStage: "!implement",
              });
              action = "review_merge_conflict_to_implement";
              summary = `合单冲突，已自动退回 !implement：${mergeRes.summary}`;
            } else {
              nextEntry = { ...nextEntry, pendingReview: handoff };
              await applyStageTransition({ stage: "!review-gate", stateName: "In Progress" });
              action = "review_waiting_ci_gate";
              summary = `评审通过，等待 CI/门禁满足自动合单（${mergeRes.summary}）`;
            }
          } else {
            const { pendingReview: _cleared, ...rest } = nextEntry;
            nextEntry = rest;
            await applyStageTransition({ stage: null, stateName: "Done" });
            const effects = await this.executeTerminalSideEffects(params.linearAuth, info);
            action = "review_approved_done";
            summary = `评审通过并关单 Done（解锁下游 ${effects.unlockedDownstream} 单${effects.parentAcceptedKey ? `，父单 ${effects.parentAcceptedKey} 进入 !accept` : ""}）`;
          }
        } else if (handoff.outcome === "changes_requested") {
          const nextRework = issueEntry.reworkCount + 1;
          nextEntry = { ...nextEntry, reworkCount: nextRework };
          if (nextRework >= MAX_REWORK_BEFORE_CIRCUIT_BREAK) {
            circuitBroken = true;
            await applyStageTransition({ stage: "!review-gate", stateName: "Blocked" });
            await this.notifyBlockerOnce({
              ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
              issueKey,
              issueUrl: info.issue.url,
              category: "rework_circuit_breaker",
              reason: `连续返工已达 ${nextRework} 次（阈值 ${MAX_REWORK_BEFORE_CIRCUIT_BREAK}），触发熔断转人工介入：${handoff.payload.rework_notes ?? handoff.summary}`,
              title: `[${issueKey}] 连续返工 ${nextRework} 次触发熔断`,
            });
            action = "review_rework_circuit_broken";
            summary = `连续返工达 ${nextRework} 次触发熔断，已转 Blocked 并升级人工`;
          } else {
            await applyStageTransition({
              stage: "!implement",
              stateName: "In Progress",
              routeDelegateStage: "!implement",
            });
            action = "review_changes_requested_to_implement";
            summary = `评审打回修改（第 ${nextRework}/${MAX_REWORK_BEFORE_CIRCUIT_BREAK} 次），已退回 !implement`;
          }
        } else if (handoff.outcome === "need_triage") {
          nextEntry = { ...nextEntry, lastSourceStage: "!review" };
          await applyStageTransition({
            stage: "!triage",
            stateName: "In Progress",
            routeDelegateStage: "!triage",
          });
          action = "review_to_triage";
          summary = "评审转入 !triage 独立调查";
        } else if (handoff.outcome === "blocked") {
          await applyStageTransition({ stage: "!review-gate", stateName: "Blocked" });
          await this.notifyBlockerOnce({
            ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
            issueKey,
            issueUrl: info.issue.url,
            category: handoff.payload.blocker_category ?? "blocked",
            reason: handoff.payload.blocker_reason ?? handoff.summary,
            title: `[${issueKey}] 评审受阻`,
          });
          action = "review_blocked";
          summary = "评审受阻，已转 Blocked";
        }
      } else if (handoff.stage === "!triage") {
        if (handoff.outcome === "to_plan") {
          await applyStageTransition({
            stage: "!plan",
            stateName: "In Progress",
            routeDelegateStage: "!plan",
          });
          action = "triage_to_plan";
          summary = "调查完成，转入 !plan";
        } else if (handoff.outcome === "to_implement") {
          await applyStageTransition({
            stage: "!implement",
            stateName: "In Progress",
            routeDelegateStage: "!implement",
          });
          action = "triage_to_implement";
          summary = "调查完成，转入 !implement";
        } else if (handoff.outcome === "to_review") {
          await applyStageTransition({
            stage: "!review",
            stateName: "In Progress",
            routeDelegateStage: "!review",
          });
          action = "triage_to_review";
          summary = "调查完成，转入 !review";
        } else if (handoff.outcome === "resume_source") {
          const target = handoff.payload.source_stage ?? issueEntry.lastSourceStage ?? "!implement";
          await applyStageTransition({
            stage: target,
            stateName: "In Progress",
            routeDelegateStage: target,
          });
          action = "triage_resume_source";
          summary = `调查完成，恢复原阶段 ${target}`;
        } else if (handoff.outcome === "split_bugfix") {
          createdSubtasks = await this.materializeSubtasks({
            linearAuth: params.linearAuth,
            parentInfo: info,
            subtasks: handoff.payload.subtasks ?? [],
            routing,
          });
          await applyStageTransition({ stage: null, stateName: "Blocked" });
          action = "triage_split_bugfix";
          summary = `已拆出 ${createdSubtasks.length} 张修复子单，原单转 Blocked 等待修复`;
        } else if (handoff.outcome === "blocked") {
          await applyStageTransition({ stage: "!triage", stateName: "Blocked" });
          await this.notifyBlockerOnce({
            ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
            issueKey,
            issueUrl: info.issue.url,
            category: handoff.payload.blocker_category ?? "triage_blocked",
            reason: handoff.payload.blocker_reason ?? handoff.summary,
            title: `[${issueKey}] 调查受阻，需人工介入`,
          });
          action = "triage_blocked";
          summary = "调查受阻，已转 Blocked";
        }
      } else if (handoff.stage === "!accept") {
        if (handoff.outcome === "accepted") {
          await applyStageTransition({ stage: null, stateName: "Done" });
          const effects = await this.executeTerminalSideEffects(params.linearAuth, info);
          action = "accept_done";
          summary = `父单整体验收通过并关单 Done（解锁下游 ${effects.unlockedDownstream} 单）`;
        } else if (handoff.outcome === "changes_requested") {
          await applyStageTransition({
            stage: "!plan",
            stateName: "In Progress",
            routeDelegateStage: "!plan",
          });
          action = "accept_changes_requested_to_plan";
          summary = "父单验收发现缺口，退回 !plan 补单";
        } else if (handoff.outcome === "need_triage") {
          nextEntry = { ...nextEntry, lastSourceStage: "!accept" };
          await applyStageTransition({
            stage: "!triage",
            stateName: "In Progress",
            routeDelegateStage: "!triage",
          });
          action = "accept_to_triage";
          summary = "父单验收转入 !triage 调查";
        } else if (handoff.outcome === "blocked") {
          await applyStageTransition({ stage: "!accept", stateName: "Blocked" });
          await this.notifyBlockerOnce({
            ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
            issueKey,
            issueUrl: info.issue.url,
            category: handoff.payload.blocker_category ?? "accept_blocked",
            reason: handoff.payload.blocker_reason ?? handoff.summary,
            title: `[${issueKey}] 父单整体验收受阻`,
          });
          action = "accept_blocked";
          summary = "父单整体验收受阻，已转 Blocked";
        }
      }

      // Record idempotency ledger entry
      this.updateLedger((cur) => ({
        ...cur,
        processedHandoffs: {
          ...cur.processedHandoffs,
          [handoff.handoff_id]: {
            handoffId: handoff.handoff_id,
            issueKey,
            stage: handoff.stage,
            outcome: handoff.outcome,
            action,
            processedAt: nowIso,
          },
        },
        issues: {
          ...cur.issues,
          [issueKey]: nextEntry,
        },
      }));

      if (params.writeComment) {
        const body = renderHandoffCommentMarkdown(handoff, summary);
        await this.deps.commentIssue(params.linearAuth, info.issue.id, body).catch(() => false);
      }

      return {
        ok: true,
        status: 200,
        action,
        summary,
        issueKey,
        ...(nextStage !== undefined ? { nextStage } : {}),
        ...(nextState !== undefined ? { nextState } : {}),
        ...(delegateId !== undefined ? { delegateId } : {}),
        ...(createdSubtasks !== undefined ? { createdSubtasks } : {}),
        ...(circuitBroken ? { circuitBroken: true } : {}),
      };
    });
  }

  public async confirmSplit(params: {
    readonly issueKey: string;
    readonly linearAuth: string;
  }): Promise<HandoffTransitionResult> {
    const issueKey = params.issueKey.trim().toUpperCase();
    return this.withIssueLock(issueKey, async () => {
      const ledger = loadHandoffLedger(this.ledgerFile);
      const entry = this.readIssueEntry(ledger, issueKey);
      if (!entry.pendingSplit || !entry.pendingSplit.payload.subtasks?.length) {
        return {
          ok: false,
          status: 404,
          action: "no_pending_split",
          summary: `${issueKey} 没有待确认的存档拆单方案`,
          issueKey,
        };
      }
      const info = await this.deps.fetchIssue(params.linearAuth, issueKey).catch(() => null);
      if (!info || info.archived) {
        return {
          ok: false,
          status: 404,
          action: "issue_not_found",
          summary: `Linear 工单 ${issueKey} 不存在或已归档`,
          issueKey,
        };
      }
      const routing = loadDelegateRoutingConfig(this.automationsDir);
      const created = await this.materializeSubtasks({
        linearAuth: params.linearAuth,
        parentInfo: info,
        subtasks: entry.pendingSplit.payload.subtasks,
        routing,
      });
      const swap = stageSwapLabels(null);
      await this.deps.updateIssue(params.linearAuth, info.issue.id, {
        stateName: "In Progress",
        addLabels: swap.addLabels,
        removeLabels: swap.removeLabels,
      });
      await this.unlockDownstreamForPrePlanSafe(params.linearAuth, info.issue.id, routing);
      this.updateLedger((cur) => {
        const curEntry = this.readIssueEntry(cur, issueKey);
        const { pendingSplit: _cleared, ...rest } = curEntry;
        return {
          ...cur,
          issues: {
            ...cur.issues,
            [issueKey]: rest,
          },
        };
      });
      const summary = `负责人已确认拆单，幂等创建 ${created.length} 张子单并清除 !plan-gate`;
      await this.deps
        .commentIssue(params.linearAuth, info.issue.id, `> 状态机流转：${summary}`)
        .catch(() => false);
      return {
        ok: true,
        status: 200,
        action: "plan_split_confirmed",
        summary,
        issueKey,
        nextStage: null,
        nextState: "In Progress",
        createdSubtasks: created,
      };
    });
  }

  public async handleAsyncEvent(params: {
    readonly event: NormalizedEvent;
    readonly linearAuth: string;
    readonly gitlabToken?: string;
    readonly dingtalkWebhookUrl?: string;
    readonly reposConfig?: ReceiverReposConfig;
  }): Promise<HandoffTransitionResult | null> {
    const { event, linearAuth } = params;

    // 1. Comment fallback path: Comment.create containing ```autodev-handoff```
    if (event.source === "linear" && event.eventType === "comment_created" && event.comment?.body) {
      const extracted = extractHandoffFromComment(event.comment.body);
      if (!extracted.found) return null;
      if (!extracted.ok) {
        return {
          ok: false,
          status: 400,
          action: "comment_handoff_parse_error",
          summary: `评论中的 autodev-handoff JSON 解析失败：${extracted.parseError}`,
        };
      }
      return this.submitHandoff({
        rawHandoff: extracted.raw,
        linearAuth,
        ...(params.gitlabToken ? { gitlabToken: params.gitlabToken } : {}),
        ...(params.dingtalkWebhookUrl ? { dingtalkWebhookUrl: params.dingtalkWebhookUrl } : {}),
        ...(params.reposConfig ? { reposConfig: params.reposConfig } : {}),
        writeComment: false,
      });
    }

    // 2. Child issue entered terminal state -> unlock downstream + check parent ready for !accept
    if (
      event.source === "linear" &&
      event.eventType === "status_changed" &&
      event.issue &&
      (event.issue.stateType === "completed" ||
        event.issue.stateType === "canceled" ||
        event.issue.stateName === "Done" ||
        event.issue.stateName === "Canceled" ||
        event.issue.stateName === "Duplicate")
    ) {
      const info = await this.deps.fetchIssue(linearAuth, event.issue.id).catch(() => null);
      if (!info) return null;
      const effects = await this.executeTerminalSideEffects(linearAuth, info);
      if (effects.unlockedDownstream === 0 && !effects.parentAcceptedKey) return null;
      return {
        ok: true,
        status: 200,
        action: "terminal_side_effects",
        summary: `终态联动：解锁下游 ${effects.unlockedDownstream} 单${effects.parentAcceptedKey ? `，父单 ${effects.parentAcceptedKey} 推进到 !accept` : ""}`,
        issueKey: info.issue.identifier,
      };
    }

    // 3. !accepted added OR GitLab terminal pipeline / review-ready <sha> on !review / !review-gate
    const isAcceptedAdded =
      event.source === "linear" &&
      event.eventType === "label_added" &&
      event.issue?.addedLabel === "!accepted";
    const isReviewGateManualRetrigger =
      event.source === "linear" &&
      event.eventType === "label_added" &&
      event.issue?.addedLabel === "!review-gate";
    const isReviewGateAcceptedSnapshot =
      event.source === "linear" &&
      Boolean(event.issue?.labels.includes("!review-gate")) &&
      Boolean(event.issue?.labels.includes("!accepted"));
    const isReviewGateReconcile =
      event.source === "linear" &&
      event.eventType === "reconcile" &&
      Boolean(event.issue?.labels.includes("!review-gate"));
    const isGitLabTerminalPipeline =
      event.source === "gitlab" &&
      event.gitlab?.eventKind === "pipeline" &&
      (event.gitlab.pipelineStatus === "success" || event.gitlab.pipelineStatus === "failed");
    const isGitLabReviewReadyNote =
      event.source === "gitlab" &&
      event.gitlab?.eventKind === "note" &&
      Boolean(event.gitlab.reviewReadySha);

    const asyncIssueKey = (event.issue?.identifier ?? event.gitlab?.issueKey)?.toUpperCase();
    if (
      (isAcceptedAdded ||
        isReviewGateManualRetrigger ||
        isReviewGateAcceptedSnapshot ||
        isReviewGateReconcile ||
        isGitLabTerminalPipeline ||
        isGitLabReviewReadyNote) &&
      asyncIssueKey
    ) {
      const issueKey = asyncIssueKey;
      return this.withIssueLock(issueKey, async () => {
        const info = await this.deps.fetchIssue(linearAuth, issueKey).catch(() => null);
        if (!info || info.archived) return null;
        const inReviewStage =
          info.issue.labels.includes("!review") || info.issue.labels.includes("!review-gate");
        if (!inReviewStage) return null;

        const mustHumanAccept =
          requiresManualAcceptance(info.issue) &&
          !info.issue.labels.includes("!accepted") &&
          !info.issue.labels.includes("!milestone-auto");
        if (mustHumanAccept) return null;

        const ledger = loadHandoffLedger(this.ledgerFile);
        const entry = this.readIssueEntry(ledger, issueKey);
        if (
          !entry.pendingReview &&
          !isAcceptedAdded &&
          !isReviewGateManualRetrigger &&
          !isReviewGateAcceptedSnapshot &&
          !isReviewGateReconcile
        ) {
          return null;
        }

        const hasPendingMr =
          (entry.pendingReview?.payload.mrs?.length ?? 0) > 0 || hasMentionedMr(info);
        if (params.gitlabToken && hasPendingMr) {
          const mergeRes = await this.deps.runReviewMerge(
            {
              ...event,
              eventType: entry.pendingReview ? "handoff_review_approved" : event.eventType,
              issue: info.issue,
              linearAuth,
            },
            {
              linear_api_key: linearAuth,
              gitlab_token: params.gitlabToken,
              ...(params.dingtalkWebhookUrl
                ? { dingtalk_webhook_url: params.dingtalkWebhookUrl }
                : {}),
            },
            params.reposConfig?.gitlab_base ?? "http://192.168.0.11",
            params.reposConfig ? { reposConfig: params.reposConfig } : undefined,
          );
          if (!mergeRes.ok || !/done|merged|合并/i.test(mergeRes.summary)) {
            return {
              ok: false,
              status: 202,
              action: "review_gate_still_waiting",
              summary: mergeRes.summary,
              issueKey,
            };
          }
        }

        const swap = stageSwapLabels(null);
        await this.deps.updateIssue(linearAuth, info.issue.id, {
          stateName: "Done",
          addLabels: swap.addLabels,
          removeLabels: swap.removeLabels,
        });
        this.updateLedger((cur) => {
          const curEntry = this.readIssueEntry(cur, issueKey);
          const { pendingReview: _cleared, ...rest } = curEntry;
          return { ...cur, issues: { ...cur.issues, [issueKey]: rest } };
        });
        const effects = await this.executeTerminalSideEffects(linearAuth, info);
        return {
          ok: true,
          status: 200,
          action: "review_gate_auto_completed",
          summary: `异步门禁满足，已自动关单 Done（解锁下游 ${effects.unlockedDownstream} 单${effects.parentAcceptedKey ? `，父单 ${effects.parentAcceptedKey} 进入 !accept` : ""}）`,
          issueKey,
          nextStage: null,
          nextState: "Done",
        };
      });
    }

    return null;
  }

  public async handleRunExitFallback(params: {
    readonly issueKey: string;
    readonly stage: HandoffStage;
    readonly sessionId: string;
    readonly runStartedAtMs: number;
    readonly linearAuth: string;
    readonly gitlabToken?: string;
    readonly dingtalkWebhookUrl?: string;
    readonly reposConfig?: ReceiverReposConfig;
  }): Promise<HandoffTransitionResult | null> {
    const issueKey = params.issueKey.trim().toUpperCase();
    const ledger = loadHandoffLedger(this.ledgerFile);
    const entry = this.readIssueEntry(ledger, issueKey);
    if (entry.lastHandoffAt && Date.parse(entry.lastHandoffAt) >= params.runStartedAtMs - 1000) {
      // Handoff was already submitted during this run.
      return null;
    }

    const info = await this.deps.fetchIssue(params.linearAuth, issueKey).catch(() => null);
    if (!info || info.archived) return null;
    // If stage label was already changed away from the starting stage, nothing to recover.
    if (!info.issue.labels.includes(params.stage)) return null;

    // Try recovering from any fenced handoff block in recent comments
    for (let i = info.comments.length - 1; i >= 0; i--) {
      const c = info.comments[i];
      if (!c) continue;
      if (Date.parse(c.createdAt) < params.runStartedAtMs - 5_000) continue;
      const extracted = extractHandoffFromComment(c.body);
      if (extracted.found && extracted.ok) {
        return this.submitHandoff({
          rawHandoff: extracted.raw,
          linearAuth: params.linearAuth,
          ...(params.gitlabToken ? { gitlabToken: params.gitlabToken } : {}),
          ...(params.dingtalkWebhookUrl ? { dingtalkWebhookUrl: params.dingtalkWebhookUrl } : {}),
          ...(params.reposConfig ? { reposConfig: params.reposConfig } : {}),
          writeComment: false,
        });
      }
    }

    // Missing handoff after run exit -> prevent silent hang by blocking + notifying
    await this.deps.updateIssue(params.linearAuth, info.issue.id, {
      stateName: "Blocked",
      removeLabels: ["!running"],
    });
    await this.notifyBlockerOnce({
      ...(params.dingtalkWebhookUrl ? { webhookUrl: params.dingtalkWebhookUrl } : {}),
      issueKey,
      issueUrl: info.issue.url,
      category: "missing_handoff",
      reason: `执行会话 (${params.sessionId}) 在 ${params.stage} 阶段退出但未调用 autodev-handoff submit`,
      title: `[${issueKey}] 会话退出未提交交接 (Blocked)`,
    });
    return {
      ok: false,
      status: 200,
      action: "missing_handoff_blocked",
      summary: `会话 ${params.sessionId} 退出未提交 autodev-handoff，已转 Blocked 并告警`,
      issueKey,
      nextState: "Blocked",
    };
  }
}
