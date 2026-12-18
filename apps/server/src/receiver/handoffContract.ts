export const HANDOFF_SCHEMA_VERSION = "1.0" as const;
export const HANDOFF_FENCE_TAG = "autodev-handoff" as const;

export const DELIVER_STAGE_EXEC_LABELS = [
  "!plan",
  "!implement",
  "!review",
  "!triage",
  "!accept",
] as const;

export const DELIVER_STAGE_GATE_LABELS = ["!plan-gate", "!review-gate"] as const;

export const DELIVER_STAGE_ALL_LABELS = [
  ...DELIVER_STAGE_EXEC_LABELS,
  ...DELIVER_STAGE_GATE_LABELS,
] as const;

export type HandoffStage = (typeof DELIVER_STAGE_EXEC_LABELS)[number];
export type DeliverStageGateLabel = (typeof DELIVER_STAGE_GATE_LABELS)[number];
export type DeliverStageLabel = (typeof DELIVER_STAGE_ALL_LABELS)[number];

export const PARENT_ONLY_DELIVER_TYPES = new Set<string>(["!gameplay", "!game-system"]);

export const STAGE_OUTCOMES: Readonly<Record<HandoffStage, ReadonlyArray<string>>> = {
  "!plan": ["direct_implement", "split", "need_decision", "need_triage"],
  "!implement": [
    "ready_for_review",
    "direct_done",
    "need_replan",
    "need_triage",
    "blocked",
    "waiting",
  ],
  "!review": ["approved", "changes_requested", "need_triage", "blocked"],
  "!triage": ["to_plan", "to_implement", "to_review", "resume_source", "split_bugfix", "blocked"],
  "!accept": ["accepted", "changes_requested", "need_triage", "blocked"],
};

export type PlanOutcome = "direct_implement" | "split" | "need_decision" | "need_triage";
export type ImplementOutcome =
  | "ready_for_review"
  | "direct_done"
  | "need_replan"
  | "need_triage"
  | "blocked"
  | "waiting";
export type ReviewOutcome = "approved" | "changes_requested" | "need_triage" | "blocked";
export type TriageOutcome =
  | "to_plan"
  | "to_implement"
  | "to_review"
  | "resume_source"
  | "split_bugfix"
  | "blocked";
export type AcceptOutcome = "accepted" | "changes_requested" | "need_triage" | "blocked";

export type HandoffOutcome =
  | PlanOutcome
  | ImplementOutcome
  | ReviewOutcome
  | TriageOutcome
  | AcceptOutcome;

export interface HandoffMrRef {
  readonly project_path: string;
  readonly mr_iid: number;
  readonly head_sha?: string;
  readonly url?: string;
  readonly merge_order?: number;
}

export type HandoffExecutorSpec =
  | { readonly type: "agent"; readonly name: string }
  | { readonly type: "human"; readonly assignee?: string };

export interface HandoffSubtaskSpec {
  readonly stable_key: string;
  readonly title: string;
  readonly description: string;
  readonly deliver_type: string;
  readonly depends_on?: ReadonlyArray<string>;
  readonly executor?: HandoffExecutorSpec;
  readonly priority?: number;
  readonly labels?: ReadonlyArray<string>;
  readonly requires_manual_acceptance?: boolean;
}

export interface HandoffGitContext {
  readonly operation: string;
  readonly identity?: string;
  readonly repo?: string;
  readonly mr_iid?: number;
  readonly required_permission?: string;
}

export interface HandoffPayload {
  readonly requires_human_confirmation?: boolean;
  readonly subtasks?: ReadonlyArray<HandoffSubtaskSpec>;
  readonly mrs?: ReadonlyArray<HandoffMrRef>;
  readonly human_acceptance_required?: boolean;
  readonly blocker_reason?: string;
  readonly blocker_category?: "decision" | "git_permission" | "external" | "other";
  readonly git_context?: HandoffGitContext;
  readonly triage_reason?: string;
  readonly source_stage?: HandoffStage;
  readonly rework_notes?: string;
  readonly acceptance_notes?: string;
}

export interface AutodevHandoffV1 {
  readonly schema_version: typeof HANDOFF_SCHEMA_VERSION;
  readonly handoff_id: string;
  readonly issue_key: string;
  readonly stage: HandoffStage;
  readonly session_id: string;
  readonly outcome: HandoffOutcome;
  readonly summary: string;
  readonly payload: HandoffPayload;
}

export interface HandoffValidationContext {
  readonly issueDeliverTypes?: ReadonlyArray<string>;
  readonly issueKey?: string;
}

export type HandoffValidationResult =
  | { readonly ok: true; readonly handoff: AutodevHandoffV1 }
  | { readonly ok: false; readonly errors: ReadonlyArray<string> };

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const STABLE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const asTrimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export const isHandoffStage = (value: string): value is HandoffStage =>
  (DELIVER_STAGE_EXEC_LABELS as ReadonlyArray<string>).includes(value);

export const detectSubtaskCycle = (
  subtasks: ReadonlyArray<HandoffSubtaskSpec>,
): ReadonlyArray<string> | null => {
  const adj = new Map<string, ReadonlyArray<string>>();
  for (const s of subtasks) {
    adj.set(s.stable_key, s.depends_on ?? []);
  }
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const stack: Array<string> = [];

  const dfs = (node: string): ReadonlyArray<string> | null => {
    state.set(node, 1);
    stack.push(node);
    for (const dep of adj.get(node) ?? []) {
      if (!adj.has(dep)) continue;
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const idx = stack.indexOf(dep);
        return [...stack.slice(idx), dep];
      }
      if (depState === 0) {
        const cycle = dfs(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(node, 2);
    return null;
  };

  for (const s of subtasks) {
    if ((state.get(s.stable_key) ?? 0) === 0) {
      const cycle = dfs(s.stable_key);
      if (cycle) return cycle;
    }
  }
  return null;
};

const parseMrRefs = (
  rawMrs: unknown,
  errors: Array<string>,
): ReadonlyArray<HandoffMrRef> | undefined => {
  if (rawMrs === undefined) return undefined;
  if (!Array.isArray(rawMrs)) {
    errors.push("payload.mrs must be an array");
    return undefined;
  }
  const out: Array<HandoffMrRef> = [];
  for (let i = 0; i < rawMrs.length; i++) {
    const item = rawMrs[i];
    if (!isRecord(item)) {
      errors.push(`payload.mrs[${i}] must be an object`);
      continue;
    }
    const projectPath = asTrimmedString(item.project_path);
    const mrIid = typeof item.mr_iid === "number" ? item.mr_iid : Number(item.mr_iid);
    const headSha = asTrimmedString(item.head_sha);
    const url = asTrimmedString(item.url);
    const mergeOrder =
      item.merge_order !== undefined
        ? typeof item.merge_order === "number"
          ? item.merge_order
          : Number(item.merge_order)
        : undefined;

    if (!projectPath) {
      errors.push(`payload.mrs[${i}].project_path is required`);
    }
    if (!Number.isInteger(mrIid) || mrIid <= 0) {
      errors.push(`payload.mrs[${i}].mr_iid must be a positive integer`);
    }
    if (headSha && !SHA40_RE.test(headSha)) {
      errors.push(`payload.mrs[${i}].head_sha must be a 40-char hex SHA`);
    }
    if (mergeOrder !== undefined && (!Number.isInteger(mergeOrder) || mergeOrder < 0)) {
      errors.push(`payload.mrs[${i}].merge_order must be a non-negative integer`);
    }

    if (projectPath && Number.isInteger(mrIid) && mrIid > 0) {
      out.push({
        project_path: projectPath,
        mr_iid: mrIid,
        ...(headSha ? { head_sha: headSha.toLowerCase() } : {}),
        ...(url ? { url } : {}),
        ...(mergeOrder !== undefined && Number.isInteger(mergeOrder)
          ? { merge_order: mergeOrder }
          : {}),
      });
    }
  }
  return out;
};

const parseExecutor = (
  raw: unknown,
  path: string,
  errors: Array<string>,
): HandoffExecutorSpec | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${path} must be an object`);
    return undefined;
  }
  const type = asTrimmedString(raw.type);
  if (type === "agent") {
    const name = asTrimmedString(raw.name);
    if (!name) {
      errors.push(`${path}.name is required when type is "agent"`);
      return undefined;
    }
    return { type: "agent", name };
  }
  if (type === "human") {
    const assignee = asTrimmedString(raw.assignee);
    return assignee ? { type: "human", assignee } : { type: "human" };
  }
  errors.push(`${path}.type must be "agent" or "human"`);
  return undefined;
};

const parseSubtasks = (
  rawSubtasks: unknown,
  parentIssueKey: string,
  errors: Array<string>,
): ReadonlyArray<HandoffSubtaskSpec> | undefined => {
  if (rawSubtasks === undefined) return undefined;
  if (!Array.isArray(rawSubtasks)) {
    errors.push("payload.subtasks must be an array");
    return undefined;
  }
  const out: Array<HandoffSubtaskSpec> = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < rawSubtasks.length; i++) {
    const item = rawSubtasks[i];
    if (!isRecord(item)) {
      errors.push(`payload.subtasks[${i}] must be an object`);
      continue;
    }
    const stableKey = asTrimmedString(item.stable_key);
    const title = asTrimmedString(item.title);
    const description = asTrimmedString(item.description);
    const deliverType = asTrimmedString(item.deliver_type);

    if (!stableKey || !STABLE_KEY_RE.test(stableKey)) {
      errors.push(
        `payload.subtasks[${i}].stable_key must match ${STABLE_KEY_RE.source} (got "${stableKey}")`,
      );
    } else if (seenKeys.has(stableKey)) {
      errors.push(`payload.subtasks[${i}].stable_key "${stableKey}" is duplicated`);
    } else {
      seenKeys.add(stableKey);
    }

    if (!title) errors.push(`payload.subtasks[${i}].title is required`);
    if (!description) errors.push(`payload.subtasks[${i}].description is required`);
    if (!deliverType || !deliverType.startsWith("!")) {
      errors.push(`payload.subtasks[${i}].deliver_type must be a "!" Deliver Types label`);
    }

    let dependsOn: ReadonlyArray<string> | undefined;
    if (item.depends_on !== undefined) {
      if (!Array.isArray(item.depends_on)) {
        errors.push(`payload.subtasks[${i}].depends_on must be an array of stable_key strings`);
      } else {
        const deps: Array<string> = [];
        for (const d of item.depends_on) {
          const depKey = asTrimmedString(d);
          if (!depKey) continue;
          if (depKey === stableKey) {
            errors.push(`payload.subtasks[${i}].depends_on cannot reference itself ("${depKey}")`);
          }
          if (depKey.toUpperCase() === parentIssueKey.toUpperCase()) {
            errors.push(
              `payload.subtasks[${i}].depends_on cannot reference parent issue "${parentIssueKey}"`,
            );
          }
          deps.push(depKey);
        }
        dependsOn = deps;
      }
    }

    const executor = parseExecutor(item.executor, `payload.subtasks[${i}].executor`, errors);
    const priority =
      typeof item.priority === "number" && Number.isInteger(item.priority)
        ? item.priority
        : undefined;
    const labels = Array.isArray(item.labels)
      ? item.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
      : undefined;
    const requiresManualAcceptance =
      item.requires_manual_acceptance === true
        ? true
        : item.requires_manual_acceptance === false
          ? false
          : undefined;

    out.push({
      stable_key: stableKey,
      title,
      description,
      deliver_type: deliverType,
      ...(dependsOn && dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
      ...(executor !== undefined ? { executor } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(labels && labels.length > 0 ? { labels } : {}),
      ...(requiresManualAcceptance !== undefined
        ? { requires_manual_acceptance: requiresManualAcceptance }
        : {}),
    });
  }

  for (const s of out) {
    for (const dep of s.depends_on ?? []) {
      if (!seenKeys.has(dep) && !ISSUE_KEY_RE.test(dep.toUpperCase())) {
        errors.push(
          `subtask "${s.stable_key}" depends_on unknown key "${dep}" (not in subtasks and not an existing issue key)`,
        );
      }
    }
  }

  const cycle = detectSubtaskCycle(out);
  if (cycle) {
    errors.push(`subtasks dependency cycle detected: ${cycle.join(" -> ")}`);
  }

  return out;
};

const parseGitContext = (raw: unknown, errors: Array<string>): HandoffGitContext | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    errors.push("payload.git_context must be an object");
    return undefined;
  }
  const operation = asTrimmedString(raw.operation);
  if (!operation) {
    errors.push("payload.git_context.operation is required");
    return undefined;
  }
  const identity = asTrimmedString(raw.identity);
  const repo = asTrimmedString(raw.repo);
  const mrIid =
    raw.mr_iid !== undefined && Number.isInteger(Number(raw.mr_iid))
      ? Number(raw.mr_iid)
      : undefined;
  const requiredPermission = asTrimmedString(raw.required_permission);
  return {
    operation,
    ...(identity ? { identity } : {}),
    ...(repo ? { repo } : {}),
    ...(mrIid !== undefined ? { mr_iid: mrIid } : {}),
    ...(requiredPermission ? { required_permission: requiredPermission } : {}),
  };
};

export const validateAutodevHandoff = (
  raw: unknown,
  context?: HandoffValidationContext,
): HandoffValidationResult => {
  const errors: Array<string> = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ["handoff must be a JSON object"] };
  }

  const schemaVersion = asTrimmedString(raw.schema_version);
  if (schemaVersion !== HANDOFF_SCHEMA_VERSION) {
    errors.push(
      `schema_version must be "${HANDOFF_SCHEMA_VERSION}" (got "${schemaVersion || "missing"}")`,
    );
  }

  const handoffId = asTrimmedString(raw.handoff_id);
  if (!handoffId) errors.push("handoff_id is required");

  const issueKey = asTrimmedString(raw.issue_key).toUpperCase();
  if (!issueKey || !ISSUE_KEY_RE.test(issueKey)) {
    errors.push(`issue_key must match TEAM-123 format (got "${issueKey || "missing"}")`);
  } else if (context?.issueKey && context.issueKey.toUpperCase() !== issueKey) {
    errors.push(`issue_key "${issueKey}" does not match target issue "${context.issueKey}"`);
  }

  const stageRaw = asTrimmedString(raw.stage);
  if (!isHandoffStage(stageRaw)) {
    errors.push(
      `stage must be one of ${DELIVER_STAGE_EXEC_LABELS.join(", ")} (got "${stageRaw || "missing"}")`,
    );
  }

  const sessionId = asTrimmedString(raw.session_id);
  if (!sessionId) errors.push("session_id is required");

  const outcomeRaw = asTrimmedString(raw.outcome);
  if (isHandoffStage(stageRaw)) {
    const allowed = STAGE_OUTCOMES[stageRaw];
    if (!allowed.includes(outcomeRaw)) {
      errors.push(
        `outcome "${outcomeRaw || "missing"}" is not valid for stage "${stageRaw}" (allowed: ${allowed.join(", ")})`,
      );
    }
  } else if (!outcomeRaw) {
    errors.push("outcome is required");
  }

  const summary = asTrimmedString(raw.summary);
  if (!summary) errors.push("summary is required");

  const rawPayload = raw.payload === undefined ? {} : raw.payload;
  if (!isRecord(rawPayload)) {
    errors.push("payload must be an object");
  }
  const p = isRecord(rawPayload) ? rawPayload : {};

  const mrs = parseMrRefs(p.mrs, errors);
  const subtasks = parseSubtasks(p.subtasks, issueKey, errors);
  const gitContext = parseGitContext(p.git_context, errors);

  const sourceStageRaw = asTrimmedString(p.source_stage);
  let sourceStage: HandoffStage | undefined;
  if (sourceStageRaw) {
    if (isHandoffStage(sourceStageRaw)) {
      sourceStage = sourceStageRaw;
    } else {
      errors.push(`payload.source_stage "${sourceStageRaw}" is not a valid execution stage`);
    }
  }

  const blockerCategoryRaw = asTrimmedString(p.blocker_category);
  const validBlockerCategories = new Set(["decision", "git_permission", "external", "other"]);
  let blockerCategory: HandoffPayload["blocker_category"];
  if (blockerCategoryRaw) {
    if (validBlockerCategories.has(blockerCategoryRaw)) {
      blockerCategory = blockerCategoryRaw as HandoffPayload["blocker_category"];
    } else {
      errors.push(`payload.blocker_category "${blockerCategoryRaw}" is invalid`);
    }
  }

  // Stage-specific business invariants
  const deliverTypes = context?.issueDeliverTypes ?? [];
  const isParentDeliverType = deliverTypes.some((l) => PARENT_ONLY_DELIVER_TYPES.has(l));

  if (stageRaw === "!plan" && outcomeRaw === "direct_implement" && isParentDeliverType) {
    errors.push(
      `parent deliver type (${deliverTypes.filter((l) => PARENT_ONLY_DELIVER_TYPES.has(l)).join(", ")}) cannot use outcome "direct_implement"; must split into subtasks`,
    );
  }

  if (
    (stageRaw === "!plan" && outcomeRaw === "split") ||
    (stageRaw === "!triage" && outcomeRaw === "split_bugfix")
  ) {
    if (!subtasks || subtasks.length === 0) {
      errors.push(`outcome "${outcomeRaw}" requires a non-empty payload.subtasks array`);
    }
  }

  if (errors.length > 0 || !isHandoffStage(stageRaw)) {
    return { ok: false, errors };
  }

  const payload: HandoffPayload = {
    ...(typeof p.requires_human_confirmation === "boolean"
      ? { requires_human_confirmation: p.requires_human_confirmation }
      : {}),
    ...(subtasks !== undefined ? { subtasks } : {}),
    ...(mrs !== undefined ? { mrs } : {}),
    ...(typeof p.human_acceptance_required === "boolean"
      ? { human_acceptance_required: p.human_acceptance_required }
      : {}),
    ...(asTrimmedString(p.blocker_reason)
      ? { blocker_reason: asTrimmedString(p.blocker_reason) }
      : {}),
    ...(blockerCategory !== undefined ? { blocker_category: blockerCategory } : {}),
    ...(gitContext !== undefined ? { git_context: gitContext } : {}),
    ...(asTrimmedString(p.triage_reason)
      ? { triage_reason: asTrimmedString(p.triage_reason) }
      : {}),
    ...(sourceStage !== undefined ? { source_stage: sourceStage } : {}),
    ...(asTrimmedString(p.rework_notes) ? { rework_notes: asTrimmedString(p.rework_notes) } : {}),
    ...(asTrimmedString(p.acceptance_notes)
      ? { acceptance_notes: asTrimmedString(p.acceptance_notes) }
      : {}),
  };

  return {
    ok: true,
    handoff: {
      schema_version: HANDOFF_SCHEMA_VERSION,
      handoff_id: handoffId,
      issue_key: issueKey,
      stage: stageRaw,
      session_id: sessionId,
      outcome: outcomeRaw as HandoffOutcome,
      summary,
      payload,
    },
  };
};

export type ExtractedHandoff =
  | { readonly found: false }
  | { readonly found: true; readonly ok: true; readonly raw: unknown }
  | { readonly found: true; readonly ok: false; readonly parseError: string };

const HANDOFF_BLOCK_RE = /```autodev-handoff\s*\n([\s\S]*?)```/gi;

export const extractHandoffFromComment = (commentBody: string): ExtractedHandoff => {
  let lastBlock: string | null = null;
  for (const match of commentBody.matchAll(HANDOFF_BLOCK_RE)) {
    if (match[1] !== undefined) {
      lastBlock = match[1].trim();
    }
  }
  if (lastBlock === null) return { found: false };
  try {
    const parsed: unknown = JSON.parse(lastBlock);
    return { found: true, ok: true, raw: parsed };
  } catch (err) {
    return {
      found: true,
      ok: false,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
};

export const renderHandoffCommentMarkdown = (
  handoff: AutodevHandoffV1,
  engineNote?: string,
): string => {
  const lines: Array<string> = [
    `### [${handoff.stage}] 阶段交接：\`${handoff.outcome}\``,
    "",
    handoff.summary,
  ];
  if (handoff.payload.mrs && handoff.payload.mrs.length > 0) {
    lines.push("", "**关联 MR：**");
    for (const mr of handoff.payload.mrs) {
      const ref = mr.url ?? `${mr.project_path}!${mr.mr_iid}`;
      const sha = mr.head_sha ? ` (\`${mr.head_sha.slice(0, 12)}\`)` : "";
      lines.push(`- ${ref}${sha}`);
    }
  }
  if (handoff.payload.subtasks && handoff.payload.subtasks.length > 0) {
    lines.push("", `**拆单清单（${handoff.payload.subtasks.length} 项）：**`);
    for (const s of handoff.payload.subtasks) {
      const deps =
        s.depends_on && s.depends_on.length > 0 ? ` ← 依赖 ${s.depends_on.join(", ")}` : "";
      lines.push(`- \`${s.stable_key}\` [${s.deliver_type}] ${s.title}${deps}`);
    }
  }
  if (engineNote) {
    lines.push("", `> 状态机流转：${engineNote}`);
  }
  lines.push("", "```autodev-handoff", JSON.stringify(handoff, null, 2), "```");
  return lines.join("\n");
};
