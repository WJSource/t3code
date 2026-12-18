// oxlint-disable effecttsgo/node-builtin-import -- HMAC verification for Linear webhooks
import * as NodeCrypto from "node:crypto";
import type {
  NormalizedEvent,
  NormalizedIssue,
  ReceiverReposConfig,
  ReceiverRule,
  RepoAliasEntry,
} from "./types.ts";

const GITLAB_URL_RE =
  /http:\/\/192\.168\.0\.11\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/|\s|$|\)|\]|"|')/;
const ISSUE_KEY_RE = /\b([A-Z]{2,10}-\d+)\b/i;
const PARENT_DELIVER_LABELS = new Set(["!gameplay", "!game-system"]);

const toArray = (value: string | ReadonlyArray<string> | undefined): ReadonlyArray<string> =>
  value === undefined ? [] : typeof value === "string" ? [value] : value;

export const verifyLinearSignature = (
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string | undefined,
): boolean => {
  if (!secret) return true;
  if (!signatureHeader) return false;
  const expected = NodeCrypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const actual = signatureHeader.trim();
  if (expected.length !== actual.length) return false;
  return NodeCrypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
};

export const matchRule = (rule: ReceiverRule, event: NormalizedEvent): boolean => {
  if (!rule.enabled) return false;
  const { trigger } = rule;

  if (trigger.source !== event.source) {
    // Allow legacy_job events to match linear/gitlab rules if legacy_task_key matches explicitly.
    const matchesLegacyKey =
      event.source === "legacy_job" &&
      trigger.when?.legacy_task_key !== undefined &&
      trigger.when.legacy_task_key === event.legacyTaskKey;
    if (!matchesLegacyKey) return false;
  }

  const isAgentSessionRetryOrPrompt =
    event.source === "linear" &&
    rule.action.type === "thread" &&
    (event.eventType === "agent_session_created" || event.eventType === "agent_session_prompted") &&
    Boolean(
      trigger.events?.some((ev) =>
        ["create", "label_added", "status_changed", "label_removed"].includes(ev),
      ),
    );

  if (
    event.source !== "legacy_job" &&
    !isAgentSessionRetryOrPrompt &&
    trigger.events &&
    trigger.events.length > 0 &&
    !trigger.events.includes(event.eventType)
  ) {
    return false;
  }

  const when = trigger.when;
  if (!when) return true;

  if (when.legacy_task_key && event.source === "legacy_job") {
    if (event.legacyTaskKey !== when.legacy_task_key) return false;
  }

  const expectedBranch = when.branch ?? when.gitlab_branch;
  if (expectedBranch && event.gitlab?.branch && event.gitlab.branch !== expectedBranch) {
    return false;
  }

  if (
    when.gitlab_project &&
    event.gitlab?.projectPath &&
    event.gitlab.projectPath !== when.gitlab_project
  ) {
    return false;
  }

  const expectedPipelineStatuses = toArray(when.gitlab_pipeline_status);
  if (
    expectedPipelineStatuses.length > 0 &&
    (!event.gitlab?.pipelineStatus ||
      !expectedPipelineStatuses.includes(event.gitlab.pipelineStatus))
  ) {
    return false;
  }

  const issue = event.issue;
  const rawState = when.state ?? when.states;
  const rawNotState = when.not_state ?? when.state_not;
  if (!issue) {
    return (
      rawState === undefined &&
      rawNotState === undefined &&
      when.added_label === undefined &&
      when.has_labels === undefined &&
      when.team_keys === undefined
    );
  }

  const teamKeys = toArray(when.team_keys);
  if (teamKeys.length > 0 && !teamKeys.includes(issue.teamKey)) {
    return false;
  }

  const states = toArray(rawState);
  if (states.length > 0 && !states.includes(issue.stateName)) {
    return false;
  }

  const notStates = toArray(rawNotState);
  if (notStates.length > 0 && notStates.includes(issue.stateName)) {
    return false;
  }

  const addedLabels = toArray(when.added_label);
  if (addedLabels.length > 0) {
    if (!issue.addedLabel || !addedLabels.includes(issue.addedLabel)) {
      return false;
    }
  }

  if (when.has_labels && when.has_labels.length > 0) {
    for (const required of when.has_labels) {
      if (!issue.labels.includes(required)) return false;
    }
  }

  if (when.not_labels && when.not_labels.length > 0) {
    for (const forbidden of when.not_labels) {
      if (issue.labels.includes(forbidden)) return false;
    }
  }

  if (when.only_when_deliver_type_not_parent) {
    if (issue.labels.some((label) => PARENT_DELIVER_LABELS.has(label))) {
      return false;
    }
  }

  return true;
};

export const resolveRepoForText = (
  text: string,
  reposConfig: ReceiverReposConfig,
): RepoAliasEntry | null => {
  if (!text) return null;
  const urlMatch = GITLAB_URL_RE.exec(text);
  if (urlMatch?.[1]) {
    const projectPath = urlMatch[1];
    for (const entry of Object.values(reposConfig.aliases)) {
      if (entry.gitlab_path === projectPath) return entry;
    }
    return {
      gitlab_path: projectPath,
      local_path: `${reposConfig.default_workspace}/repos/${projectPath.replaceAll("/", "__")}`,
      default_branch: "master",
    };
  }
  for (const [alias, entry] of Object.entries(reposConfig.aliases)) {
    if (text.includes(alias) || text.includes(entry.gitlab_path)) {
      return entry;
    }
  }
  return null;
};

const extractLabels = (raw: unknown): ReadonlyArray<string> => {
  if (!Array.isArray(raw)) return [];
  const names: Array<string> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      names.push(item);
    } else if (item && typeof item === "object" && "name" in item) {
      const name = (item as { name?: unknown }).name;
      if (typeof name === "string") names.push(name);
    }
  }
  return names;
};

export const normalizeLinearWebhook = (
  body: Record<string, unknown>,
  deliveryId?: string,
  nowMs = 0,
): ReadonlyArray<NormalizedEvent> => {
  const action = String(body.action ?? "").toLowerCase();
  const type = String(body.type ?? "");

  if (type === "Comment") {
    if (action !== "create") return [];
    const data = (body.data ?? {}) as Record<string, unknown>;
    const commentId = String(data.id ?? "");
    const commentBody = String(data.body ?? "");
    if (!commentBody.trim()) return [];
    const issueObj = (data.issue ?? {}) as Record<string, unknown>;
    const userObj = (data.user ?? {}) as Record<string, unknown>;
    const issueId =
      (typeof data.issueId === "string" && data.issueId) ||
      (typeof issueObj.id === "string" && issueObj.id) ||
      "";
    const issueIdentifier = String(issueObj.identifier ?? issueId);
    const issueState = (issueObj.state ?? {}) as Record<string, unknown>;
    const issueTeam = (issueObj.team ?? {}) as Record<string, unknown>;
    const commentUrl =
      (typeof body.url === "string" && body.url) ||
      (typeof data.url === "string" && data.url) ||
      undefined;
    const userName = typeof userObj.name === "string" ? userObj.name : undefined;
    const issue: NormalizedIssue | undefined =
      issueId || issueIdentifier
        ? {
            id: issueId || issueIdentifier,
            identifier: issueIdentifier || issueId,
            title: String(issueObj.title ?? ""),
            description: String(issueObj.description ?? ""),
            url: String(
              issueObj.url ??
                (issueIdentifier ? `https://linear.app/issue/${issueIdentifier}` : ""),
            ),
            teamKey: String(issueTeam.key ?? issueIdentifier.split("-")[0] ?? ""),
            stateName: String(issueState.name ?? ""),
            stateType: String(issueState.type ?? ""),
            labels: extractLabels(issueObj.labels),
          }
        : undefined;
    const baseKey =
      deliveryId || commentId || `${issueIdentifier}:${String(body.webhookTimestamp ?? nowMs)}`;
    return [
      {
        source: "linear",
        eventType: "comment_created",
        idempotencyKey: `linear:comment:${commentId || baseKey}`,
        ...(issue !== undefined ? { issue } : {}),
        comment: {
          id: commentId || baseKey,
          body: commentBody,
          ...(commentUrl !== undefined ? { url: commentUrl } : {}),
          ...(userName !== undefined ? { userName } : {}),
          ...(issueId ? { issueId } : {}),
        },
        rawPayload: body,
      },
    ];
  }

  if (type === "AgentSessionEvent") {
    const sessionObj = (body.agentSession ?? body.data ?? {}) as Record<string, unknown>;
    const sessionId = String(sessionObj.id ?? "");
    const issueObj = (sessionObj.issue ?? {}) as Record<string, unknown>;
    const issueId = String(issueObj.id ?? sessionObj.issueId ?? "");
    const issueIdentifier = String(issueObj.identifier ?? issueId);
    const issueState = (issueObj.state ?? {}) as Record<string, unknown>;
    const issueTeam = (issueObj.team ?? {}) as Record<string, unknown>;
    const status = typeof sessionObj.status === "string" ? sessionObj.status : undefined;
    const delegateId =
      typeof sessionObj.appUserId === "string"
        ? sessionObj.appUserId
        : typeof sessionObj.delegateId === "string"
          ? sessionObj.delegateId
          : undefined;
    const activityObj = (body.agentActivity ?? {}) as Record<string, unknown>;
    const contentObj = (activityObj.content ?? {}) as Record<string, unknown>;
    const promptBody =
      typeof contentObj.body === "string"
        ? contentObj.body
        : typeof body.promptContext === "string"
          ? body.promptContext
          : undefined;
    const issue: NormalizedIssue | undefined =
      issueId || issueIdentifier
        ? {
            id: issueId || issueIdentifier,
            identifier: issueIdentifier || issueId,
            title: String(issueObj.title ?? ""),
            description: String(issueObj.description ?? ""),
            url: String(
              issueObj.url ??
                (issueIdentifier ? `https://linear.app/issue/${issueIdentifier}` : ""),
            ),
            teamKey: String(issueTeam.key ?? issueIdentifier.split("-")[0] ?? ""),
            stateName: String(issueState.name ?? ""),
            stateType: String(issueState.type ?? ""),
            labels: extractLabels(issueObj.labels),
            ...(delegateId !== undefined ? { delegateId } : {}),
          }
        : undefined;
    const baseKey =
      deliveryId ||
      `${sessionId || issueIdentifier}:${action}:${String(body.webhookTimestamp ?? nowMs)}`;
    return [
      {
        source: "linear",
        eventType: `agent_session_${action || "event"}`,
        idempotencyKey: `linear:agent_session:${baseKey}`,
        ...(issue !== undefined ? { issue } : {}),
        agentSession: {
          id: sessionId || baseKey,
          action: action || "event",
          ...(status !== undefined ? { status } : {}),
          ...(delegateId !== undefined ? { delegateId } : {}),
          ...(promptBody !== undefined ? { promptBody } : {}),
        },
        rawPayload: body,
      },
    ];
  }

  if (type && type !== "Issue") return [];

  const data = (body.data ?? body.issue ?? {}) as Record<string, unknown>;
  const id = String(data.id ?? "");
  const identifier = String(data.identifier ?? id);
  if (!id && !identifier) return [];

  const stateObj = (data.state ?? {}) as Record<string, unknown>;
  const teamObj = (data.team ?? {}) as Record<string, unknown>;
  const labels = extractLabels(
    Array.isArray(data.labels)
      ? data.labels
      : ((data.labels as { nodes?: unknown } | undefined)?.nodes ?? []),
  );
  const updatedFrom = (body.updatedFrom ?? {}) as Record<string, unknown>;

  const baseIssue: NormalizedIssue = {
    id: id || identifier,
    identifier,
    title: String(data.title ?? ""),
    description: String(data.description ?? ""),
    url: String(data.url ?? (identifier ? `https://linear.app/issue/${identifier}` : "")),
    teamKey: String(teamObj.key ?? identifier.split("-")[0] ?? ""),
    ...(typeof teamObj.id === "string" ? { teamId: teamObj.id } : {}),
    stateName: String(stateObj.name ?? ""),
    stateType: String(stateObj.type ?? ""),
    labels,
    ...(typeof data.parentId === "string" ? { parentId: data.parentId } : {}),
    ...(typeof data.delegateId === "string" ? { delegateId: data.delegateId } : {}),
  };

  const events: Array<NormalizedEvent> = [];
  const baseKey = deliveryId || `${identifier}:${String(body.webhookTimestamp ?? nowMs)}`;

  if (action === "create") {
    events.push({
      source: "linear",
      eventType: "create",
      idempotencyKey: `linear:create:${baseKey}`,
      issue: baseIssue,
      rawPayload: body,
    });
  }

  if (action === "update" && "stateId" in updatedFrom) {
    events.push({
      source: "linear",
      eventType: "status_changed",
      idempotencyKey: `linear:status:${baseKey}:${baseIssue.stateName}`,
      issue: baseIssue,
      rawPayload: body,
    });
  }

  if (action === "update" && "labelIds" in updatedFrom) {
    const prevIds = new Set(
      Array.isArray(updatedFrom.labelIds)
        ? updatedFrom.labelIds.filter((v): v is string => typeof v === "string")
        : [],
    );
    const rawLabels = Array.isArray(data.labels) ? data.labels : [];
    const currentIds = new Set<string>();
    const addedNames: Array<string> = [];
    for (const lbl of rawLabels) {
      if (lbl && typeof lbl === "object") {
        const rec = lbl as { id?: string; name?: string };
        if (rec.id) currentIds.add(rec.id);
        if (rec.id && rec.name && !prevIds.has(rec.id)) {
          addedNames.push(rec.name);
        }
      }
    }
    for (const added of addedNames) {
      events.push({
        source: "linear",
        eventType: "label_added",
        idempotencyKey: `linear:label:${baseKey}:${added}`,
        issue: { ...baseIssue, addedLabel: added },
        rawPayload: body,
      });
    }
    const removedIds: Array<string> = [];
    for (const prevId of prevIds) {
      if (!currentIds.has(prevId)) {
        removedIds.push(prevId);
      }
    }
    if (removedIds.length > 0) {
      events.push({
        source: "linear",
        eventType: "label_removed",
        idempotencyKey: `linear:label_removed:${baseKey}:${removedIds.toSorted().join(",")}`,
        issue: baseIssue,
        rawPayload: body,
      });
    }
  }

  if (action === "update" && "delegateId" in updatedFrom) {
    events.push({
      source: "linear",
      eventType: "delegate_changed",
      idempotencyKey: `linear:delegate:${baseKey}:${baseIssue.delegateId ?? "none"}`,
      issue: baseIssue,
      rawPayload: body,
    });
  }

  // Fallback if caller sent a synthetic event_type (e.g. from Cloudflare Worker router).
  if (events.length === 0 && typeof body.event_type === "string") {
    const syntheticType = body.event_type.replace(/^linear:/, "");
    const addedLabelObj = body.addedLabel as { name?: string } | undefined;
    events.push({
      source: "linear",
      eventType: syntheticType,
      idempotencyKey: `linear:${syntheticType}:${baseKey}`,
      issue:
        addedLabelObj?.name !== undefined
          ? { ...baseIssue, addedLabel: addedLabelObj.name }
          : baseIssue,
      rawPayload: body,
    });
  }

  return events;
};

export const normalizeGitLabWebhook = (
  body: Record<string, unknown>,
  eventHeader?: string,
  nowMs = 0,
): NormalizedEvent => {
  const objectKind = String(body.object_kind ?? eventHeader ?? "unknown").toLowerCase();
  const project = (body.project ?? {}) as Record<string, unknown>;
  const objectAttributes = (body.object_attributes ?? {}) as Record<string, unknown>;
  const mergeRequest = (body.merge_request ?? {}) as Record<string, unknown>;
  const projectPath =
    typeof project.path_with_namespace === "string" ? project.path_with_namespace : undefined;
  const ref = typeof body.ref === "string" ? body.ref : "";
  const branchFromRef = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined;
  const branch =
    branchFromRef ??
    (typeof objectAttributes.ref === "string" ? objectAttributes.ref : undefined) ??
    (typeof objectAttributes.source_branch === "string"
      ? objectAttributes.source_branch
      : undefined) ??
    (typeof mergeRequest.source_branch === "string" ? mergeRequest.source_branch : undefined);
  const before = typeof body.before === "string" ? body.before : undefined;
  const after = typeof body.after === "string" ? body.after : undefined;
  const pipelineStatus =
    objectKind === "pipeline" && typeof objectAttributes.status === "string"
      ? objectAttributes.status.toLowerCase()
      : undefined;
  const mrLastCommit = (mergeRequest.last_commit ?? {}) as Record<string, unknown>;
  const sha =
    (typeof objectAttributes.sha === "string" ? objectAttributes.sha : undefined) ??
    (typeof mrLastCommit.id === "string" ? mrLastCommit.id : undefined) ??
    after;
  const mrIid =
    typeof mergeRequest.iid === "number"
      ? mergeRequest.iid
      : objectKind === "merge_request" && typeof objectAttributes.iid === "number"
        ? objectAttributes.iid
        : undefined;
  const noteBody =
    objectKind === "note" && typeof objectAttributes.note === "string"
      ? objectAttributes.note
      : undefined;
  const reviewReadyMatch = noteBody?.trim().match(/^review-ready\s+([0-9a-f]{40})$/i);
  const reviewReadySha = reviewReadyMatch?.[1]?.toLowerCase();

  const textCandidates = [
    JSON.stringify(objectAttributes),
    JSON.stringify(mergeRequest),
    JSON.stringify(body.commit ?? {}),
    ref,
  ].join(" ");
  const issueMatch = ISSUE_KEY_RE.exec(textCandidates);
  const issueKey = issueMatch?.[1]?.toUpperCase();

  const idemSuffix = [
    pipelineStatus,
    sha ?? after ?? issueKey ?? String(nowMs),
    mrIid !== undefined ? `mr${mrIid}` : undefined,
    typeof objectAttributes.id === "number" ? `ev${objectAttributes.id}` : undefined,
  ]
    .filter((v): v is string => Boolean(v))
    .join(":");

  return {
    source: "gitlab",
    eventType: objectKind,
    idempotencyKey: `gitlab:${objectKind}:${projectPath ?? "unknown"}:${idemSuffix}`,
    rawPayload: body,
    gitlab: {
      eventKind: objectKind,
      ...(projectPath !== undefined ? { projectPath } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(sha !== undefined ? { sha } : {}),
      ...(pipelineStatus !== undefined ? { pipelineStatus } : {}),
      ...(mrIid !== undefined ? { mrIid } : {}),
      ...(noteBody !== undefined ? { noteBody } : {}),
      ...(reviewReadySha !== undefined ? { reviewReadySha } : {}),
      ...(issueKey !== undefined ? { issueKey } : {}),
    },
  };
};
