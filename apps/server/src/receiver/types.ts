import type { ThreadToolOverrides } from "@t3tools/contracts";

export const DISALLOWED_PROVIDERS = new Set(["claudeAgent", "claude", "claude-code"]);

export type ReceiverTriggerSource = "linear" | "gitlab" | "schedule" | "legacy_job";

export interface ReceiverTriggerCondition {
  readonly state?: string | ReadonlyArray<string>;
  readonly states?: string | ReadonlyArray<string>;
  readonly not_state?: string | ReadonlyArray<string>;
  readonly state_not?: string | ReadonlyArray<string>;
  readonly added_label?: string | ReadonlyArray<string>;
  readonly has_labels?: ReadonlyArray<string>;
  readonly not_labels?: ReadonlyArray<string>;
  readonly team_keys?: ReadonlyArray<string>;
  readonly legacy_task_key?: string;
  readonly branch?: string;
  readonly gitlab_branch?: string;
  readonly gitlab_project?: string;
  readonly gitlab_pipeline_status?: string | ReadonlyArray<string>;
  readonly only_when_deliver_type_not_parent?: boolean;
}

export interface ReceiverTrigger {
  readonly source: ReceiverTriggerSource;
  readonly events?: ReadonlyArray<string>;
  readonly when?: ReceiverTriggerCondition;
  readonly interval_seconds?: number;
}

export type ReceiverScriptName =
  | "linear_set_in_progress"
  | "linear_downstream_todo"
  | "linear_parent_enter_review"
  | "linear_milestone_advance"
  | "dingtalk_notify"
  | "dotmail_forward"
  | "dot_dingtalk_bridge"
  | "linear_health_watchdog"
  | "asset_guard"
  | "review_auto_merge"
  | "custom";

export interface ReceiverScriptAction {
  readonly type: "script";
  readonly script: ReceiverScriptName;
  readonly command?: ReadonlyArray<string>;
  readonly timeout_s?: number;
}

export interface ReceiverThreadOnFailure {
  readonly fallback_cloud?: boolean;
  readonly swap_label?: readonly [string, string];
  readonly add_label?: string;
  readonly remove_label?: string;
  readonly comment?: string;
  readonly notify_dingtalk?: boolean;
}

export interface ReceiverThreadAction {
  readonly type: "thread";
  readonly provider: string;
  readonly model: string;
  readonly runtime_mode?: "full-access" | "approval-required";
  readonly workspace: "worktree" | "readonly_repo" | "workspace";
  readonly base_ref?: string;
  readonly branch_template?: string;
  readonly prompt_file: string;
  readonly skills?: ReadonlyArray<string>;
  readonly skill_from_deliver_type?: boolean;
  readonly precheck?:
    | "git_permission_denied"
    | "parent_all_children_terminal"
    | "review_not_already_approved";
  readonly auto_archive_thread?: boolean;
  readonly auto_set_in_progress?: boolean;
  readonly tool_overrides?: ThreadToolOverrides;
  readonly timeout_s?: number;
  readonly on_success?: { readonly enqueue_rule?: string };
  readonly on_failure?: ReceiverThreadOnFailure;
}

export interface ReceiverRemoteTargetAction {
  readonly type: "remote_target";
  readonly url: string;
  readonly rule_id: string;
  readonly auto_set_in_progress?: boolean;
  readonly lease_ttl_s?: number;
  readonly timeout_s?: number;
}

export type ReceiverAction =
  | ReceiverScriptAction
  | ReceiverThreadAction
  | ReceiverRemoteTargetAction;

export interface ReceiverRule {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly description?: string;
  readonly trigger: ReceiverTrigger;
  readonly action: ReceiverAction;
}

export interface RepoAliasEntry {
  readonly gitlab_path: string;
  readonly local_path: string;
  readonly default_branch?: string;
}

export interface ReceiverReposConfig {
  readonly gitlab_base: string;
  readonly default_workspace: string;
  readonly aliases: Readonly<Record<string, RepoAliasEntry>>;
}

export interface NormalizedIssue {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly description: string;
  readonly url: string;
  readonly teamKey: string;
  readonly teamId?: string;
  readonly stateName: string;
  readonly stateType: string;
  readonly labels: ReadonlyArray<string>;
  readonly addedLabel?: string;
  readonly parentId?: string;
  readonly parentIdentifier?: string;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly projectMilestoneId?: string;
  readonly delegateId?: string;
  readonly delegateName?: string;
  readonly priority?: number;
  readonly updatedAt?: string;
}

export interface NormalizedComment {
  readonly id: string;
  readonly body: string;
  readonly url?: string;
  readonly userName?: string;
  readonly issueId?: string;
}

export interface NormalizedAgentSession {
  readonly id: string;
  readonly action: string;
  readonly status?: string;
  readonly delegateId?: string;
  readonly promptBody?: string;
}

export interface NormalizedEvent {
  readonly source: ReceiverTriggerSource;
  readonly eventType: string;
  readonly idempotencyKey: string;
  readonly issue?: NormalizedIssue;
  readonly comment?: NormalizedComment;
  readonly agentSession?: NormalizedAgentSession;
  readonly legacyTaskKey?: string;
  readonly linearAuth?: string;
  readonly sourceThreadId?: string;
  readonly rawPayload: Record<string, unknown>;
  readonly gitlab?: {
    readonly eventKind: string;
    readonly projectPath?: string;
    readonly branch?: string;
    readonly before?: string;
    readonly after?: string;
    readonly sha?: string;
    readonly pipelineStatus?: string;
    readonly mrIid?: number;
    readonly noteBody?: string;
    readonly reviewReadySha?: string;
    readonly issueKey?: string;
  };
}

export type ReceiverRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "skipped"
  | "fallback_cloud";

export interface ReceiverRunRecord {
  readonly runId: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly source: ReceiverTriggerSource;
  readonly eventType: string;
  readonly issueKey?: string;
  readonly issueUrl?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly threadId?: string;
  readonly status: ReceiverRunStatus;
  readonly summary: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

export interface ReceiverRulePatch {
  readonly enabled?: boolean;
  readonly provider?: string;
  readonly model?: string;
  readonly workspace?: "worktree" | "readonly_repo" | "workspace";
  readonly timeout_s?: number;
  readonly skills?: ReadonlyArray<string>;
  readonly skill_from_deliver_type?: boolean;
}

export const isDisallowedProvider = (provider: string): boolean =>
  DISALLOWED_PROVIDERS.has(provider.trim()) || provider.trim().toLowerCase().startsWith("claude");
