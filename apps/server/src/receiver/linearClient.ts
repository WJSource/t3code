import type { NormalizedIssue } from "./types.ts";

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

interface GraphQLResponse<T> {
  readonly data?: T;
  readonly errors?: ReadonlyArray<{ readonly message: string }>;
}

const graphql = async <T>(
  authHeader: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> => {
  // oxlint-disable-next-line effecttsgo/global-fetch -- standalone Linear GraphQL client
  const response = await fetch(LINEAR_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: authHeader,
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(
      `Linear GraphQL HTTP ${response.status}${errText ? `: ${errText.slice(0, 300)}` : ""}`,
    );
  }
  const json = (await response.json()) as GraphQLResponse<T>;
  if (json.errors && json.errors.length > 0) {
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }
  if (!json.data) {
    throw new Error("Linear GraphQL returned empty data");
  }
  return json.data;
};

interface RawIssueNode {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly description?: string | null;
  readonly url: string;
  readonly updatedAt?: string | null;
  readonly archivedAt?: string | null;
  readonly state?: { readonly id?: string; readonly name: string; readonly type: string } | null;
  readonly team?: {
    readonly id: string;
    readonly key: string;
    readonly states?: {
      readonly nodes: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly type: string;
      }>;
    };
  } | null;
  readonly labels?: {
    readonly nodes: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  } | null;
  readonly parent?: { readonly id: string; readonly identifier?: string | null } | null;
  readonly project?: { readonly id: string; readonly name?: string | null } | null;
  readonly projectMilestone?: { readonly id: string } | null;
  readonly delegate?: { readonly id: string; readonly name?: string | null } | null;
  readonly priority?: number | null;
  readonly children?: {
    readonly nodes: ReadonlyArray<{
      readonly identifier: string;
      readonly title: string;
      readonly archivedAt?: string | null;
      readonly state?: { readonly name: string; readonly type: string } | null;
    }>;
  } | null;
  readonly comments?: {
    readonly nodes: ReadonlyArray<{
      readonly id: string;
      readonly body: string;
      readonly createdAt: string;
    }>;
  } | null;
}

const toNormalizedIssue = (raw: RawIssueNode): NormalizedIssue => ({
  id: raw.id,
  identifier: raw.identifier,
  title: raw.title,
  description: raw.description ?? "",
  url: raw.url,
  teamKey: raw.team?.key ?? raw.identifier.split("-")[0] ?? "",
  ...(raw.team?.id !== undefined ? { teamId: raw.team.id } : {}),
  stateName: raw.state?.name ?? "",
  stateType: raw.state?.type ?? "",
  labels: (raw.labels?.nodes ?? []).map((l) => l.name),
  ...(raw.parent?.id !== undefined ? { parentId: raw.parent.id } : {}),
  ...(raw.parent?.identifier ? { parentIdentifier: raw.parent.identifier } : {}),
  ...(raw.project?.id !== undefined ? { projectId: raw.project.id } : {}),
  ...(raw.project?.name ? { projectName: raw.project.name } : {}),
  ...(raw.projectMilestone?.id !== undefined
    ? { projectMilestoneId: raw.projectMilestone.id }
    : {}),
  ...(raw.delegate?.id !== undefined ? { delegateId: raw.delegate.id } : {}),
  ...(raw.delegate?.name ? { delegateName: raw.delegate.name } : {}),
  ...(typeof raw.priority === "number" ? { priority: raw.priority } : {}),
  ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
});

export interface LinearIssueWithComments {
  readonly issue: NormalizedIssue;
  readonly comments: ReadonlyArray<{
    readonly id: string;
    readonly body: string;
    readonly createdAt: string;
  }>;
  readonly children?: ReadonlyArray<{
    readonly identifier: string;
    readonly title: string;
    readonly stateName: string;
    readonly stateType: string;
  }>;
  readonly stateIds: Readonly<Record<string, string>>;
  readonly labelIds: Readonly<Record<string, string>>;
  readonly archived: boolean;
}

export const fetchLinearIssue = async (
  authHeader: string,
  ref: string,
): Promise<LinearIssueWithComments | null> => {
  const data = await graphql<{ readonly issue: RawIssueNode | null }>(
    authHeader,
    `
      query FetchIssue($ref: String!) {
        issue(id: $ref) {
          id
          identifier
          title
          description
          url
          updatedAt
          archivedAt
          state {
            id
            name
            type
          }
          team {
            id
            key
            states(first: 100) {
              nodes {
                id
                name
                type
              }
            }
          }
          labels(first: 50) {
            nodes {
              id
              name
            }
          }
          parent {
            id
            identifier
          }
          project {
            id
            name
          }
          projectMilestone {
            id
          }
          delegate {
            id
            name
          }
          priority
          children(first: 30) {
            nodes {
              identifier
              title
              archivedAt
              state {
                name
                type
              }
            }
          }
          comments(first: 20) {
            nodes {
              id
              body
              createdAt
            }
          }
        }
      }
    `,
    { ref },
  );
  if (!data.issue) return null;
  const stateIds: Record<string, string> = {};
  for (const st of data.issue.team?.states?.nodes ?? []) {
    stateIds[st.name] = st.id;
  }
  const labelIds: Record<string, string> = {};
  for (const lbl of data.issue.labels?.nodes ?? []) {
    labelIds[lbl.name] = lbl.id;
  }
  const children = (data.issue.children?.nodes ?? [])
    .filter((c) => !c.archivedAt)
    .map((c) => ({
      identifier: c.identifier,
      title: c.title,
      stateName: c.state?.name ?? "",
      stateType: c.state?.type ?? "",
    }));
  return {
    issue: toNormalizedIssue(data.issue),
    comments: data.issue.comments?.nodes ?? [],
    ...(children.length > 0 ? { children } : {}),
    stateIds,
    labelIds,
    archived: Boolean(data.issue.archivedAt),
  };
};

const findWorkspaceLabelId = async (
  authHeader: string,
  labelName: string,
): Promise<string | null> => {
  const data = await graphql<{
    readonly issueLabels: {
      readonly nodes: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    };
  }>(
    authHeader,
    `
      query FindLabel($name: String!) {
        issueLabels(first: 5, filter: { name: { eq: $name } }) {
          nodes {
            id
            name
          }
        }
      }
    `,
    { name: labelName },
  );
  return data.issueLabels.nodes[0]?.id ?? null;
};

export const setLinearIssueState = async (
  authHeader: string,
  issueRef: string,
  targetStateName: string,
): Promise<{ readonly changed: boolean; readonly detail: string }> => {
  const info = await fetchLinearIssue(authHeader, issueRef);
  if (!info || info.archived) return { changed: false, detail: "issue_not_found_or_archived" };
  if (info.issue.stateName === targetStateName) {
    return { changed: false, detail: `already_${targetStateName}` };
  }
  const targetId = info.stateIds[targetStateName];
  if (!targetId) return { changed: false, detail: `state_not_found:${targetStateName}` };
  await graphql(
    authHeader,
    `
      mutation UpdateState($id: String!, $stateId: String!) {
        issueUpdate(id: $id, input: { stateId: $stateId }) {
          success
        }
      }
    `,
    { id: info.issue.id, stateId: targetId },
  );
  return { changed: true, detail: `moved_to_${targetStateName}` };
};

export const updateLinearIssueLabels = async (
  authHeader: string,
  issueRef: string,
  ops: { readonly add?: ReadonlyArray<string>; readonly remove?: ReadonlyArray<string> },
): Promise<boolean> => {
  const info = await fetchLinearIssue(authHeader, issueRef);
  if (!info || info.archived) return false;
  const nextIds = new Set(Object.values(info.labelIds));
  for (const rm of ops.remove ?? []) {
    const id = info.labelIds[rm];
    if (id) nextIds.delete(id);
  }
  for (const add of ops.add ?? []) {
    const existing = info.labelIds[add];
    if (existing) {
      nextIds.add(existing);
    } else {
      const found = await findWorkspaceLabelId(authHeader, add);
      if (found) nextIds.add(found);
    }
  }
  await graphql(
    authHeader,
    `
      mutation UpdateLabels($id: String!, $labelIds: [String!]!) {
        issueUpdate(id: $id, input: { labelIds: $labelIds }) {
          success
        }
      }
    `,
    { id: info.issue.id, labelIds: [...nextIds] },
  );
  return true;
};

export const updateLinearIssueStateAndLabels = async (
  authHeader: string,
  issueRef: string,
  ops: {
    readonly stateName?: string;
    readonly addLabels?: ReadonlyArray<string>;
    readonly removeLabels?: ReadonlyArray<string>;
    readonly delegateId?: string | null;
  },
): Promise<boolean> => {
  const info = await fetchLinearIssue(authHeader, issueRef);
  if (!info || info.archived) return false;
  const input: Record<string, unknown> = {};
  if (ops.stateName) {
    const targetId = info.stateIds[ops.stateName];
    if (targetId && info.issue.stateName !== ops.stateName) {
      input.stateId = targetId;
    }
  }
  if (
    (ops.addLabels && ops.addLabels.length > 0) ||
    (ops.removeLabels && ops.removeLabels.length > 0)
  ) {
    const nextIds = new Set(Object.values(info.labelIds));
    for (const rm of ops.removeLabels ?? []) {
      const id = info.labelIds[rm];
      if (id) nextIds.delete(id);
    }
    for (const add of ops.addLabels ?? []) {
      const existing = info.labelIds[add];
      if (existing) {
        nextIds.add(existing);
      } else {
        const found = await findWorkspaceLabelId(authHeader, add);
        if (found) nextIds.add(found);
      }
    }
    input.labelIds = [...nextIds];
  }
  if (ops.delegateId !== undefined) {
    if (ops.delegateId !== (info.issue.delegateId ?? null)) {
      input.delegateId = ops.delegateId;
    }
  }
  if (Object.keys(input).length === 0) return true;
  await graphql(
    authHeader,
    `
      mutation UpdateIssueStateAndLabels($id: String!, $input: IssueUpdateInput!) {
        issueUpdate(id: $id, input: $input) {
          success
        }
      }
    `,
    { id: info.issue.id, input },
  );
  return true;
};

export const commentOnLinearIssue = async (
  authHeader: string,
  issueRef: string,
  body: string,
): Promise<boolean> => {
  const info = await fetchLinearIssue(authHeader, issueRef);
  if (!info || info.archived) return false;
  await graphql(
    authHeader,
    `
      mutation CreateComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) {
          success
        }
      }
    `,
    { issueId: info.issue.id, body },
  );
  return true;
};

export const upsertLinearStatusComment = async (
  authHeader: string,
  issueRef: string,
  marker: string,
  body: string,
): Promise<"created" | "updated" | "skipped"> => {
  const info = await fetchLinearIssue(authHeader, issueRef);
  if (!info || info.archived) return "skipped";
  const existing = info.comments.find((c) => c.body.includes(marker));
  if (existing?.id) {
    await graphql(
      authHeader,
      `
        mutation UpdateComment($id: String!, $body: String!) {
          commentUpdate(id: $id, input: { body: $body }) {
            success
          }
        }
      `,
      { id: existing.id, body },
    );
    return "updated";
  }
  await graphql(
    authHeader,
    `
      mutation CreateComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) {
          success
        }
      }
    `,
    { issueId: info.issue.id, body },
  );
  return "created";
};

export const moveUnblockedDownstreamToTodo = async (
  authHeader: string,
  doneIssueRef: string,
): Promise<ReadonlyArray<string>> => {
  const data = await graphql<{
    readonly issue: {
      readonly archivedAt?: string | null;
      readonly state?: { readonly name: string; readonly type: string } | null;
      readonly relations?: {
        readonly nodes: ReadonlyArray<{
          readonly type: string;
          readonly relatedIssue?: { readonly id: string } | null;
        }>;
      } | null;
    } | null;
  }>(
    authHeader,
    `
      query DirectDownstream($id: String!) {
        issue(id: $id) {
          archivedAt
          state {
            name
            type
          }
          relations(first: 50) {
            nodes {
              type
              relatedIssue {
                id
              }
            }
          }
        }
      }
    `,
    { id: doneIssueRef },
  );
  const doneIssue = data.issue;
  if (!doneIssue || doneIssue.archivedAt || doneIssue.state?.type !== "completed") {
    return [];
  }
  const downstreamIds = (doneIssue.relations?.nodes ?? [])
    .filter((rel) => rel.type === "blocks" && rel.relatedIssue?.id)
    .map((rel) => rel.relatedIssue!.id);

  const moved: Array<string> = [];
  for (const candidateId of downstreamIds) {
    const candidateData = await graphql<{
      readonly issue: {
        readonly id: string;
        readonly identifier: string;
        readonly archivedAt?: string | null;
        readonly state?: { readonly name: string; readonly type: string } | null;
        readonly team?: {
          readonly states: {
            readonly nodes: ReadonlyArray<{
              readonly id: string;
              readonly name: string;
              readonly type: string;
            }>;
          };
        } | null;
        readonly inverseRelations?: {
          readonly nodes: ReadonlyArray<{
            readonly type: string;
            readonly issue?: {
              readonly id: string;
              readonly state?: { readonly type: string } | null;
            } | null;
          }>;
        } | null;
      } | null;
    }>(
      authHeader,
      `
        query DownstreamReadiness($id: String!) {
          issue(id: $id) {
            id
            identifier
            archivedAt
            state {
              name
              type
            }
            team {
              states(first: 100) {
                nodes {
                  id
                  name
                  type
                }
              }
            }
            inverseRelations(first: 50) {
              nodes {
                type
                issue {
                  id
                  state {
                    type
                  }
                }
              }
            }
          }
        }
      `,
      { id: candidateId },
    );
    const candidate = candidateData.issue;
    if (!candidate || candidate.archivedAt || candidate.state?.type !== "backlog") continue;
    const blockers = (candidate.inverseRelations?.nodes ?? []).filter((r) => r.type === "blocks");
    const allBlockersDone = blockers.every(
      (b) => b.issue?.state?.type === "completed" || b.issue?.state?.type === "canceled",
    );
    if (!allBlockersDone) continue;
    const todoState = candidate.team?.states.nodes.find(
      (s) => s.name === "Todo" || s.type === "unstarted",
    );
    if (!todoState) continue;
    await graphql(
      authHeader,
      `
        mutation MoveDownstreamToTodo($id: String!, $stateId: String!) {
          issueUpdate(id: $id, input: { stateId: $stateId }) {
            success
          }
        }
      `,
      { id: candidate.id, stateId: todoState.id },
    );
    moved.push(candidate.identifier);
  }
  return moved;
};

const PARENT_DELIVER_TYPES = new Set(["!gameplay", "!game-system"]);
const KNOWN_DELIVER_TYPES = new Set([
  "!gameplay",
  "!game-system",
  "!game-feature",
  "!game-config",
  "!game-asset",
  "!localization",
  "!bug-fix",
  "!document",
  "!automation-implementation",
]);

export interface UnlockedIssueRef {
  readonly id: string;
  readonly identifier: string;
  readonly labels: ReadonlyArray<string>;
}

const isBlockerPastPlanning = (blocker: {
  readonly state?: { readonly type: string } | null;
  readonly labels?: { readonly nodes: ReadonlyArray<{ readonly name: string }> } | null;
}): boolean => {
  const stateType = blocker.state?.type;
  if (stateType === "completed" || stateType === "canceled") return true;
  if (stateType === "backlog") return false;
  const names = (blocker.labels?.nodes ?? []).map((l) => l.name);
  return !names.includes("!plan") && !names.includes("!plan-gate");
};

export const fetchUnfinishedBlockerIds = async (
  authHeader: string,
  issueId: string,
): Promise<ReadonlyArray<string>> => {
  const data = await graphql<{
    readonly issue: {
      readonly inverseRelations?: {
        readonly nodes: ReadonlyArray<{
          readonly type: string;
          readonly issue?: {
            readonly id: string;
            readonly state?: { readonly type: string } | null;
          } | null;
        }>;
      } | null;
    } | null;
  }>(
    authHeader,
    `
      query UnfinishedBlockers($id: String!) {
        issue(id: $id) {
          inverseRelations(first: 50) {
            nodes {
              type
              issue {
                id
                state {
                  type
                }
              }
            }
          }
        }
      }
    `,
    { id: issueId },
  );
  return (data.issue?.inverseRelations?.nodes ?? [])
    .filter(
      (rel) =>
        rel.type === "blocks" &&
        rel.issue?.id &&
        rel.issue.state?.type !== "completed" &&
        rel.issue.state?.type !== "canceled",
    )
    .map((rel) => rel.issue!.id);
};

export const unlockDownstreamParentsForPrePlan = async (
  authHeader: string,
  sourceIssueRef: string,
): Promise<ReadonlyArray<UnlockedIssueRef>> => {
  const data = await graphql<{
    readonly issue: {
      readonly archivedAt?: string | null;
      readonly relations?: {
        readonly nodes: ReadonlyArray<{
          readonly type: string;
          readonly relatedIssue?: { readonly id: string } | null;
        }>;
      } | null;
    } | null;
  }>(
    authHeader,
    `
      query DirectDownstreamForPrePlan($id: String!) {
        issue(id: $id) {
          archivedAt
          relations(first: 50) {
            nodes {
              type
              relatedIssue {
                id
              }
            }
          }
        }
      }
    `,
    { id: sourceIssueRef },
  );
  if (!data.issue || data.issue.archivedAt) return [];
  const downstreamIds = (data.issue.relations?.nodes ?? [])
    .filter((rel) => rel.type === "blocks" && rel.relatedIssue?.id)
    .map((rel) => rel.relatedIssue!.id);

  const unlocked: Array<UnlockedIssueRef> = [];
  for (const candidateId of downstreamIds) {
    const candidateData = await graphql<{
      readonly issue: {
        readonly id: string;
        readonly identifier: string;
        readonly archivedAt?: string | null;
        readonly state?: { readonly name: string; readonly type: string } | null;
        readonly labels?: { readonly nodes: ReadonlyArray<{ readonly name: string }> } | null;
        readonly team?: {
          readonly states: {
            readonly nodes: ReadonlyArray<{
              readonly id: string;
              readonly name: string;
              readonly type: string;
            }>;
          };
        } | null;
        readonly inverseRelations?: {
          readonly nodes: ReadonlyArray<{
            readonly type: string;
            readonly issue?: {
              readonly id: string;
              readonly state?: { readonly type: string } | null;
              readonly labels?: { readonly nodes: ReadonlyArray<{ readonly name: string }> } | null;
            } | null;
          }>;
        } | null;
      } | null;
    }>(
      authHeader,
      `
        query PrePlanCandidate($id: String!) {
          issue(id: $id) {
            id
            identifier
            archivedAt
            state {
              name
              type
            }
            labels(first: 50) {
              nodes {
                name
              }
            }
            team {
              states(first: 100) {
                nodes {
                  id
                  name
                  type
                }
              }
            }
            inverseRelations(first: 50) {
              nodes {
                type
                issue {
                  id
                  state {
                    type
                  }
                  labels(first: 50) {
                    nodes {
                      name
                    }
                  }
                }
              }
            }
          }
        }
      `,
      { id: candidateId },
    );
    const candidate = candidateData.issue;
    if (!candidate || candidate.archivedAt || candidate.state?.type !== "backlog") continue;
    const labelNames = (candidate.labels?.nodes ?? []).map((l) => l.name);
    if (!labelNames.some((l) => PARENT_DELIVER_TYPES.has(l))) continue;
    const blockers = (candidate.inverseRelations?.nodes ?? []).filter((r) => r.type === "blocks");
    if (!blockers.every((b) => b.issue && isBlockerPastPlanning(b.issue))) continue;
    const todoState = candidate.team?.states.nodes.find(
      (s) => s.name === "Todo" || s.type === "unstarted",
    );
    if (!todoState) continue;
    await graphql(
      authHeader,
      `
        mutation MovePrePlanToTodo($id: String!, $stateId: String!) {
          issueUpdate(id: $id, input: { stateId: $stateId }) {
            success
          }
        }
      `,
      { id: candidate.id, stateId: todoState.id },
    );
    unlocked.push({ id: candidate.id, identifier: candidate.identifier, labels: labelNames });
  }
  return unlocked;
};

export const replenishTodoWatermark = async (
  authHeader: string,
  params: {
    readonly projectId?: string;
    readonly teamId?: string;
    readonly watermark: number;
  },
): Promise<UnlockedIssueRef | null> => {
  if (params.watermark <= 0) return null;
  if (!params.projectId && !params.teamId) return null;

  const filter: Record<string, unknown> = {
    state: { type: { nin: ["completed", "canceled"] } },
  };
  if (params.projectId) {
    filter.project = { id: { eq: params.projectId } };
  } else if (params.teamId) {
    filter.team = { id: { eq: params.teamId } };
  }

  const data = await graphql<{
    readonly issues: {
      readonly nodes: ReadonlyArray<{
        readonly id: string;
        readonly identifier: string;
        readonly priority?: number | null;
        readonly createdAt?: string | null;
        readonly archivedAt?: string | null;
        readonly assignee?: { readonly id: string } | null;
        readonly delegate?: { readonly id: string } | null;
        readonly state?: { readonly name: string; readonly type: string } | null;
        readonly labels?: { readonly nodes: ReadonlyArray<{ readonly name: string }> } | null;
        readonly team?: {
          readonly states: {
            readonly nodes: ReadonlyArray<{
              readonly id: string;
              readonly name: string;
              readonly type: string;
            }>;
          };
        } | null;
        readonly inverseRelations?: {
          readonly nodes: ReadonlyArray<{
            readonly type: string;
            readonly issue?: {
              readonly id: string;
              readonly state?: { readonly type: string } | null;
              readonly labels?: { readonly nodes: ReadonlyArray<{ readonly name: string }> } | null;
            } | null;
          }>;
        } | null;
      }>;
    };
  }>(
    authHeader,
    `
      query WatermarkScopeIssues($filter: IssueFilter) {
        issues(first: 100, filter: $filter) {
          nodes {
            id
            identifier
            priority
            createdAt
            archivedAt
            assignee {
              id
            }
            delegate {
              id
            }
            state {
              name
              type
            }
            labels(first: 50) {
              nodes {
                name
              }
            }
            team {
              states(first: 100) {
                nodes {
                  id
                  name
                  type
                }
              }
            }
            inverseRelations(first: 50) {
              nodes {
                type
                issue {
                  id
                  state {
                    type
                  }
                  labels(first: 50) {
                    nodes {
                      name
                    }
                  }
                }
              }
            }
          }
        }
      }
    `,
    { filter },
  );

  const nodes = (data.issues?.nodes ?? []).filter((n) => !n.archivedAt);
  const activeCount = nodes.filter((n) => {
    const stName = n.state?.name ?? "";
    const stType = n.state?.type ?? "";
    if (stName === "Blocked") return false;
    return stName === "Todo" || stType === "unstarted" || stType === "started";
  }).length;

  if (activeCount >= params.watermark) return null;

  const candidates = nodes
    .filter((n) => {
      if (n.state?.type !== "backlog") return false;
      if (n.state?.name === "Blocked") return false;
      const labels = (n.labels?.nodes ?? []).map((l) => l.name);
      const isHumanOnly = Boolean(n.assignee?.id) && !n.delegate?.id && !labels.includes("!devin");
      if (isHumanOnly) return false;
      const hasDeliverType = labels.some((l) => KNOWN_DELIVER_TYPES.has(l));
      if (!hasDeliverType && !labels.includes("!devin")) return false;
      const blockers = (n.inverseRelations?.nodes ?? []).filter((r) => r.type === "blocks");
      const isParent = labels.some((l) => PARENT_DELIVER_TYPES.has(l));
      if (isParent) {
        return blockers.every((b) => b.issue && isBlockerPastPlanning(b.issue));
      }
      return blockers.every(
        (b) => b.issue?.state?.type === "completed" || b.issue?.state?.type === "canceled",
      );
    })
    .toSorted((a, b) => {
      const aLabels = (a.labels?.nodes ?? []).map((l) => l.name);
      const bLabels = (b.labels?.nodes ?? []).map((l) => l.name);
      const aParent = aLabels.some((l) => PARENT_DELIVER_TYPES.has(l)) ? 0 : 1;
      const bParent = bLabels.some((l) => PARENT_DELIVER_TYPES.has(l)) ? 0 : 1;
      if (aParent !== bParent) return aParent - bParent;
      const aPrio = a.priority && a.priority > 0 ? a.priority : 5;
      const bPrio = b.priority && b.priority > 0 ? b.priority : 5;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
    });

  const chosen = candidates[0];
  if (!chosen) return null;
  const todoState = chosen.team?.states.nodes.find(
    (s) => s.name === "Todo" || s.type === "unstarted",
  );
  if (!todoState) return null;
  await graphql(
    authHeader,
    `
      mutation ReplenishBacklogToTodo($id: String!, $stateId: String!) {
        issueUpdate(id: $id, input: { stateId: $stateId }) {
          success
        }
      }
    `,
    { id: chosen.id, stateId: todoState.id },
  );
  return {
    id: chosen.id,
    identifier: chosen.identifier,
    labels: (chosen.labels?.nodes ?? []).map((l) => l.name),
  };
};

export const listRecentActiveLinearIssues = async (
  authHeader: string,
  teamKeys?: ReadonlyArray<string>,
): Promise<ReadonlyArray<NormalizedIssue>> => {
  const filter: Record<string, unknown> = {
    state: { type: { nin: ["completed", "canceled"] } },
  };
  if (teamKeys && teamKeys.length > 0) {
    filter.team = { key: { in: teamKeys } };
  }
  const data = await graphql<{
    readonly issues: { readonly nodes: ReadonlyArray<RawIssueNode> };
  }>(
    authHeader,
    `
      query ReconcileIssues($filter: IssueFilter) {
        issues(first: 50, orderBy: updatedAt, filter: $filter) {
          nodes {
            id
            identifier
            title
            description
            url
            updatedAt
            archivedAt
            state {
              id
              name
              type
            }
            team {
              id
              key
            }
            labels(first: 50) {
              nodes {
                id
                name
              }
            }
            parent {
              id
              identifier
            }
          }
        }
      }
    `,
    { filter },
  );
  return data.issues.nodes.filter((n) => !n.archivedAt).map(toNormalizedIssue);
};

export const hasBlockedGitPermissionIssues = async (authHeader: string): Promise<boolean> => {
  const data = await graphql<{
    readonly issues: {
      readonly nodes: ReadonlyArray<{
        readonly id: string;
        readonly archivedAt?: string | null;
      }>;
    };
  }>(
    authHeader,
    `
      query BlockedGitPermissionIssues {
        issues(
          first: 5
          filter: {
            state: { name: { eq: "Blocked" } }
            labels: { some: { name: { eq: "!git-permission-denied" } } }
          }
        ) {
          nodes {
            id
            archivedAt
          }
        }
      }
    `,
    {},
  );
  return data.issues.nodes.some((n) => !n.archivedAt);
};

export const isParentReadyForAcceptance = async (
  authHeader: string,
  childRef: string,
): Promise<{
  readonly ready: boolean;
  readonly reason: string;
  readonly parentId?: string;
  readonly parentIdentifier?: string;
  readonly parentTitle?: string;
  readonly parentDescription?: string;
  readonly parentUrl?: string;
  readonly parentStateName?: string;
  readonly parentLabels?: ReadonlyArray<string>;
  readonly parentParentId?: string;
}> => {
  const data = await graphql<{
    readonly issue: {
      readonly parent?: {
        readonly id: string;
        readonly identifier: string;
        readonly title?: string | null;
        readonly description?: string | null;
        readonly url?: string | null;
        readonly archivedAt?: string | null;
        readonly parent?: { readonly id: string } | null;
        readonly state?: { readonly name: string; readonly type: string } | null;
        readonly labels?: {
          readonly nodes: ReadonlyArray<{ readonly name: string }>;
        } | null;
        readonly children?: {
          readonly nodes: ReadonlyArray<{
            readonly archivedAt?: string | null;
            readonly state?: { readonly type: string } | null;
          }>;
        } | null;
      } | null;
    } | null;
  }>(
    authHeader,
    `
      query ParentAcceptancePrecheck($ref: String!) {
        issue(id: $ref) {
          parent {
            id
            identifier
            title
            description
            url
            updatedAt
            archivedAt
            parent {
              id
            }
            state {
              name
              type
            }
            labels(first: 30) {
              nodes {
                name
              }
            }
            children(first: 50) {
              nodes {
                archivedAt
                state {
                  type
                }
              }
            }
          }
        }
      }
    `,
    { ref: childRef },
  );
  const parent = data.issue?.parent;
  if (!parent || parent.archivedAt) {
    return { ready: false, reason: "no_active_parent" };
  }
  if (parent.state?.type === "completed" || parent.state?.type === "canceled") {
    return { ready: false, reason: `parent_already_terminal:${parent.identifier}` };
  }
  const parentLabels = (parent.labels?.nodes ?? []).map((l) => l.name);
  if (parentLabels.includes("!plan")) {
    return { ready: false, reason: `parent_still_planning:${parent.identifier}` };
  }
  const activeChildren = (parent.children?.nodes ?? []).filter((c) => !c.archivedAt);
  if (activeChildren.length === 0) {
    return { ready: false, reason: `parent_no_children:${parent.identifier}` };
  }
  const allTerminal = activeChildren.every(
    (c) => c.state?.type === "completed" || c.state?.type === "canceled",
  );
  if (!allTerminal) {
    return { ready: false, reason: `parent_children_remaining:${parent.identifier}` };
  }
  return {
    ready: true,
    reason: `parent_ready:${parent.identifier}`,
    parentId: parent.id,
    parentIdentifier: parent.identifier,
    ...(parent.title ? { parentTitle: parent.title } : {}),
    ...(parent.description ? { parentDescription: parent.description } : {}),
    ...(parent.url ? { parentUrl: parent.url } : {}),
    ...(parent.state?.name ? { parentStateName: parent.state.name } : {}),
    ...(parent.parent?.id ? { parentParentId: parent.parent.id } : {}),
    parentLabels,
  };
};

export const findExistingMilestoneIssue = async (
  authHeader: string,
  params: {
    readonly teamId: string;
    readonly projectId?: string;
    readonly marker: string;
  },
): Promise<{ readonly id: string; readonly identifier: string; readonly url: string } | null> => {
  const filter: Record<string, unknown> = {
    team: { id: { eq: params.teamId } },
    description: { containsIgnoreCase: params.marker },
  };
  if (params.projectId) {
    filter.project = { id: { eq: params.projectId } };
  }
  const data = await graphql<{
    readonly issues: {
      readonly nodes: ReadonlyArray<{
        readonly id: string;
        readonly identifier: string;
        readonly url: string;
        readonly archivedAt?: string | null;
      }>;
    };
  }>(
    authHeader,
    `
      query FindExistingMilestoneIssue($filter: IssueFilter) {
        issues(first: 10, filter: $filter) {
          nodes {
            id
            identifier
            url
            archivedAt
          }
        }
      }
    `,
    { filter },
  );
  const active = data.issues.nodes.find((n) => !n.archivedAt);
  if (!active) return null;
  return { id: active.id, identifier: active.identifier, url: active.url };
};

export const findProjectMilestoneId = async (
  authHeader: string,
  projectId: string,
  milestoneTag: "M1" | "M2" | "M3",
): Promise<string | null> => {
  const data = await graphql<{
    readonly project?: {
      readonly projectMilestones?: {
        readonly nodes: ReadonlyArray<{ readonly id: string; readonly name: string }>;
      } | null;
    } | null;
  }>(
    authHeader,
    `
      query FindProjectMilestones($projectId: String!) {
        project(id: $projectId) {
          projectMilestones(first: 50) {
            nodes {
              id
              name
            }
          }
        }
      }
    `,
    { projectId },
  );
  const nodes = data.project?.projectMilestones?.nodes ?? [];
  const prefixRe = new RegExp(`^${milestoneTag}(?:\\b|[\\s·:：-])`, "iu");
  const matched = nodes.find((n) => prefixRe.test(n.name.trim()));
  return matched?.id ?? null;
};

export const createLinearIssue = async (
  authHeader: string,
  params: {
    readonly teamId: string;
    readonly projectId?: string;
    readonly projectMilestoneId?: string;
    readonly parentId?: string;
    readonly priority?: number;
    readonly delegateId?: string;
    readonly assigneeId?: string;
    readonly title: string;
    readonly description: string;
    readonly stateName: string;
    readonly stateIds: Readonly<Record<string, string>>;
    readonly labelNames: ReadonlyArray<string>;
  },
): Promise<{ readonly id: string; readonly identifier: string; readonly url: string } | null> => {
  const labelIds: Array<string> = [];
  for (const name of params.labelNames) {
    const id = await findWorkspaceLabelId(authHeader, name);
    if (id) labelIds.push(id);
  }
  const stateId = params.stateIds[params.stateName];
  const input: Record<string, unknown> = {
    teamId: params.teamId,
    title: params.title,
    description: params.description,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(params.projectMilestoneId ? { projectMilestoneId: params.projectMilestoneId } : {}),
    ...(params.parentId ? { parentId: params.parentId } : {}),
    ...(typeof params.priority === "number" ? { priority: params.priority } : {}),
    ...(params.delegateId ? { delegateId: params.delegateId } : {}),
    ...(params.assigneeId ? { assigneeId: params.assigneeId } : {}),
    ...(stateId ? { stateId } : {}),
    ...(labelIds.length > 0 ? { labelIds } : {}),
  };
  const data = await graphql<{
    readonly issueCreate: {
      readonly success: boolean;
      readonly issue?: {
        readonly id: string;
        readonly identifier: string;
        readonly url: string;
      } | null;
    };
  }>(
    authHeader,
    `
      mutation CreateLinearIssue($input: IssueCreateInput!) {
        issueCreate(input: $input) {
          success
          issue {
            id
            identifier
            url
          }
        }
      }
    `,
    { input },
  );
  if (!data.issueCreate.success || !data.issueCreate.issue) return null;
  return data.issueCreate.issue;
};

export const createLinearIssueRelation = async (
  authHeader: string,
  params: {
    readonly issueId: string;
    readonly relatedIssueId: string;
    readonly type: "blocks" | "related" | "duplicate";
  },
): Promise<boolean> => {
  const data = await graphql<{
    readonly issueRelationCreate: { readonly success: boolean };
  }>(
    authHeader,
    `
      mutation CreateIssueRelation($input: IssueRelationCreateInput!) {
        issueRelationCreate(input: $input) {
          success
        }
      }
    `,
    {
      input: {
        issueId: params.issueId,
        relatedIssueId: params.relatedIssueId,
        type: params.type,
      },
    },
  );
  return data.issueRelationCreate.success;
};

const cachedAgentOAuthTokens = new Map<
  string,
  { readonly authHeader: string; readonly expiresAtMs: number }
>();

export const resolveLinearAgentAuthHeader = async (
  opts: {
    readonly clientId?: string;
    readonly clientSecret?: string;
    readonly staticToken?: string;
    readonly fallbackAuth?: string;
  },
  // oxlint-disable-next-line effecttsgo/global-date -- standalone Linear OAuth token cache
  nowMs = Date.now(),
): Promise<string | undefined> => {
  const clientId = opts.clientId?.trim();
  const clientSecret = opts.clientSecret?.trim();
  if (clientId && clientSecret) {
    const cacheKey = `${clientId}:${clientSecret.slice(0, 8)}`;
    const cached = cachedAgentOAuthTokens.get(cacheKey);
    if (cached && cached.expiresAtMs - 3_600_000 > nowMs) {
      return cached.authHeader;
    }
    try {
      const form = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "read,write,app:assignable,app:mentionable",
      });
      // oxlint-disable-next-line effecttsgo/global-fetch -- standalone Linear OAuth client
      const res = await fetch("https://api.linear.app/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          readonly access_token?: string;
          readonly expires_in?: number;
        };
        if (json.access_token) {
          const authHeader = `Bearer ${json.access_token}`;
          const ttlSec =
            typeof json.expires_in === "number" && json.expires_in > 0
              ? json.expires_in
              : 24 * 3600;
          cachedAgentOAuthTokens.set(cacheKey, {
            authHeader,
            expiresAtMs: nowMs + ttlSec * 1000,
          });
          return authHeader;
        }
      }
    } catch {
      // Fall back to static token if OAuth refresh fails transiently.
    }
  }

  const rawStatic = opts.staticToken?.trim();
  if (rawStatic) {
    return rawStatic.startsWith("Bearer ") ? rawStatic : `Bearer ${rawStatic}`;
  }
  return opts.fallbackAuth;
};

export const createLinearAgentSessionOnIssue = async (
  authHeader: string,
  params: {
    readonly issueId: string;
    readonly externalLink?: string | null;
  },
): Promise<string | null> => {
  const input: Record<string, unknown> = {
    issueId: params.issueId,
    ...(params.externalLink ? { externalLink: params.externalLink } : {}),
  };
  const data = await graphql<{
    readonly agentSessionCreateOnIssue: {
      readonly success: boolean;
      readonly agentSession?: { readonly id: string } | null;
    };
  }>(
    authHeader,
    `
      mutation CreateAgentSessionOnIssue($input: AgentSessionCreateOnIssue!) {
        agentSessionCreateOnIssue(input: $input) {
          success
          agentSession {
            id
          }
        }
      }
    `,
    { input },
  );
  if (!data.agentSessionCreateOnIssue.success) return null;
  return data.agentSessionCreateOnIssue.agentSession?.id ?? null;
};

export const emitLinearAgentActivity = async (
  authHeader: string,
  params: {
    readonly agentSessionId: string;
    readonly type: "thought" | "action" | "response" | "error";
    readonly body: string;
  },
): Promise<boolean> => {
  const data = await graphql<{
    readonly agentActivityCreate: { readonly success: boolean };
  }>(
    authHeader,
    `
      mutation EmitAgentActivity($input: AgentActivityCreateInput!) {
        agentActivityCreate(input: $input) {
          success
        }
      }
    `,
    {
      input: {
        agentSessionId: params.agentSessionId,
        content: {
          type: params.type,
          body: params.body,
        },
      },
    },
  );
  return data.agentActivityCreate.success;
};
