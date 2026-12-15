import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ExternalLinkIcon, PlayIcon, RefreshCwIcon, SaveIcon, ZapIcon } from "lucide-react";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentSession } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

interface AutomationRule {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly description?: string;
  readonly trigger: {
    readonly source: string;
    readonly events?: ReadonlyArray<string>;
    readonly interval_seconds?: number;
    readonly when?: Record<string, unknown>;
  };
  readonly action:
    | {
        readonly type: "script";
        readonly kind: string;
      }
    | {
        readonly type: "thread";
        readonly provider: string;
        readonly model: string;
        readonly workspace: string;
        readonly prompt_file: string;
        readonly timeout_s?: number;
      }
    | {
        readonly type: "remote_target";
        readonly url: string;
        readonly rule_id: string;
        readonly timeout_s?: number;
      };
}

interface AutomationRun {
  readonly runId: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly source: string;
  readonly eventType: string;
  readonly issueKey?: string;
  readonly issueUrl?: string;
  readonly threadId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly status: string;
  readonly summary: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
}

interface ProviderOption {
  readonly instanceId: string;
  readonly label: string;
  readonly status: string;
}

interface AutomationsResponse {
  readonly rules: ReadonlyArray<AutomationRule>;
  readonly runs: ReadonlyArray<AutomationRun>;
  readonly providers: ReadonlyArray<ProviderOption>;
  readonly automationsDir: string;
}

interface ResolvedAutomationsTarget {
  readonly baseUrl: string;
  readonly environmentId: EnvironmentId | null;
  readonly data: AutomationsResponse;
}

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/u, "");

const tryFetchAutomations = async (baseUrl: string): Promise<AutomationsResponse | null> => {
  try {
    const res = await fetch(`${baseUrl}/v1/automations`);
    if (!res.ok) return null;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) return null;
    const json = (await res.json()) as Partial<AutomationsResponse>;
    if (!Array.isArray(json.rules) || !Array.isArray(json.runs)) return null;
    return json as AutomationsResponse;
  } catch {
    return null;
  }
};

const resolveAutomationsTarget = async (
  primaryEnvironmentId: EnvironmentId | null,
): Promise<ResolvedAutomationsTarget> => {
  const candidates: Array<{ baseUrl: string; environmentId: EnvironmentId | null }> = [];
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;

  // Prefer connected remote environments (e.g. standalone receiver server on :3873)
  // before falling back to the primary local environment or relative same-origin.
  for (const [environmentId, entry] of entries) {
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    const conn = appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId));
    if (conn._tag === "Some" && conn.value.httpBaseUrl) {
      candidates.push({ baseUrl: stripTrailingSlash(conn.value.httpBaseUrl), environmentId });
    }
  }
  for (const [environmentId, entry] of entries) {
    if (entry.target._tag !== "PrimaryConnectionTarget") continue;
    const conn = appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId));
    if (conn._tag === "Some" && conn.value.httpBaseUrl) {
      candidates.push({ baseUrl: stripTrailingSlash(conn.value.httpBaseUrl), environmentId });
    }
  }
  candidates.push({ baseUrl: "", environmentId: primaryEnvironmentId });

  let fallback: ResolvedAutomationsTarget | null = null;
  for (const candidate of candidates) {
    const data = await tryFetchAutomations(candidate.baseUrl);
    if (!data) continue;
    if (data.rules.length > 0) {
      return { baseUrl: candidate.baseUrl, environmentId: candidate.environmentId, data };
    }
    if (!fallback) {
      fallback = { baseUrl: candidate.baseUrl, environmentId: candidate.environmentId, data };
    }
  }
  if (fallback) return fallback;
  throw new Error("Unable to reach /v1/automations on any connected environment.");
};

const buildDrafts = (rules: ReadonlyArray<AutomationRule>) => {
  const nextDrafts: Record<string, { provider: string; model: string }> = {};
  for (const rule of rules) {
    if (rule.action.type === "thread") {
      nextDrafts[rule.id] = {
        provider: rule.action.provider,
        model: rule.action.model,
      };
    }
  }
  return nextDrafts;
};

export function AutomationsPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [targetEnvironmentId, setTargetEnvironmentId] = useState<EnvironmentId | null>(null);
  const [data, setData] = useState<AutomationsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, { provider: string; model: string }>>({});
  const [issueInputs, setIssueInputs] = useState<Record<string, string>>({});

  const reload = async () => {
    setLoading(true);
    setError(null);
    try {
      const resolved = await resolveAutomationsTarget(primaryEnvironmentId);
      setApiBaseUrl(resolved.baseUrl);
      setTargetEnvironmentId(resolved.environmentId);
      setData(resolved.data);
      setDrafts(buildDrafts(resolved.data.rules));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads external receiver rules and recent runs from /v1/automations on mount
  useEffect(() => {
    let cancelled = false;
    void resolveAutomationsTarget(primaryEnvironmentId)
      .then((resolved) => {
        if (cancelled) return;
        setApiBaseUrl(resolved.baseUrl);
        setTargetEnvironmentId(resolved.environmentId);
        setData(resolved.data);
        setDrafts(buildDrafts(resolved.data.rules));
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [primaryEnvironmentId]);

  const toggleRule = async (rule: AutomationRule) => {
    setStatusMsg(null);
    const res = await fetch(`${apiBaseUrl}/v1/automations/${encodeURIComponent(rule.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !rule.enabled }),
    });
    if (!res.ok) {
      setError(gt`Failed to update ${rule.id}: HTTP ${res.status}`);
      return;
    }
    setStatusMsg(!rule.enabled ? gt`Enabled ${rule.id}` : gt`Disabled ${rule.id}`);
    await reload();
  };

  const saveModel = async (ruleId: string) => {
    const draft = drafts[ruleId];
    if (!draft) return;
    setStatusMsg(null);
    const res = await fetch(`${apiBaseUrl}/v1/automations/${encodeURIComponent(ruleId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: draft.provider, model: draft.model }),
    });
    if (!res.ok) {
      setError(gt`Failed to save ${ruleId}: HTTP ${res.status}`);
      return;
    }
    setStatusMsg(gt`Saved ${ruleId}: ${draft.provider} / ${draft.model}`);
    await reload();
  };

  const runRuleNow = async (ruleId: string) => {
    setStatusMsg(null);
    const issueKey = (issueInputs[ruleId] ?? "").trim();
    const res = await fetch(`${apiBaseUrl}/v1/automations/${encodeURIComponent(ruleId)}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(issueKey ? { issueKey } : {}),
    });
    if (!res.ok) {
      setError(gt`Manual run failed for ${ruleId}: HTTP ${res.status}`);
      return;
    }
    setStatusMsg(issueKey ? gt`Triggered ${ruleId} for ${issueKey}` : gt`Triggered ${ruleId}`);
    await reload();
  };

  const reconcileNow = async () => {
    setStatusMsg(null);
    const res = await fetch(`${apiBaseUrl}/v1/automations/reconcile`, { method: "POST" });
    if (!res.ok) {
      setError(gt`Reconcile failed: HTTP ${res.status}`);
      return;
    }
    const body = (await res.json()) as { scanned?: number; dispatched?: number };
    setStatusMsg(
      gt`Reconciled Linear: scanned ${body.scanned ?? 0}, dispatched ${body.dispatched ?? 0}`,
    );
    await reload();
  };

  const defaultProviderOptions: ReadonlyArray<ProviderOption> = [
    { instanceId: "devin-acp", label: "devin-acp", status: "configured" },
    { instanceId: "codex", label: "codex", status: "configured" },
    { instanceId: "dsh-acp", label: "dsh-acp", status: "configured" },
    { instanceId: "antigravity", label: "antigravity", status: "configured" },
  ];

  const mergedProviders = new Map<string, ProviderOption>();
  for (const opt of defaultProviderOptions) mergedProviders.set(opt.instanceId, opt);
  for (const opt of data?.providers ?? []) mergedProviders.set(opt.instanceId, opt);
  const providerOptions = [...mergedProviders.values()];

  return (
    <div className="scrollbar-gutter-both flex h-full flex-col overflow-auto bg-background p-6 text-foreground">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <ZapIcon className="size-5 text-primary" />
              <h1 className="text-xl font-semibold">
                <T>Automations</T>
              </h1>
              {data ? (
                <Badge variant="secondary">
                  {data.rules.filter((r) => r.enabled).length} / {data.rules.length}
                </Badge>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              <T>Externalized YAML rules (hot-reloaded):</T>{" "}
              <code>{data?.automationsDir ?? "..."}</code>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void reconcileNow()}>
              <RefreshCwIcon className="mr-1.5 size-3.5" />
              <T>Reconcile Linear</T>
            </Button>
            <Button size="sm" variant="outline" onClick={() => void reload()} disabled={loading}>
              <T>Refresh</T>
            </Button>
          </div>
        </div>

        {error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        ) : null}
        {statusMsg ? (
          <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
            {statusMsg}
          </div>
        ) : null}

        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-muted-foreground">
            <T>Rules</T>
          </h2>
          <div className="grid grid-cols-1 gap-3">
            {(data?.rules ?? []).map((rule) => {
              const draft = drafts[rule.id];
              return (
                <div
                  key={rule.id}
                  className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{rule.name}</span>
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{rule.id}</code>
                        <Badge variant="outline">{rule.trigger.source}</Badge>
                        <Badge variant="outline">{rule.action.type}</Badge>
                      </div>
                      {rule.description ? (
                        <p className="text-xs text-muted-foreground">{rule.description}</p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant={rule.enabled ? "default" : "outline"}
                        onClick={() => void toggleRule(rule)}
                      >
                        {rule.enabled ? <T>Enabled</T> : <T>Disabled</T>}
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {rule.action.type === "thread" && draft ? (
                      <>
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">
                            <T>Provider</T>
                          </span>
                          <select
                            className="rounded border border-border bg-background px-2 py-1 text-xs"
                            value={draft.provider}
                            onChange={(e) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [rule.id]: { ...draft, provider: e.target.value },
                              }))
                            }
                          >
                            {providerOptions.map((opt) => (
                              <option key={opt.instanceId} value={opt.instanceId}>
                                {opt.label} ({opt.instanceId})
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">
                            <T>Model</T>
                          </span>
                          <input
                            className="w-44 rounded border border-border bg-background px-2 py-1 text-xs"
                            value={draft.model}
                            onChange={(e) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [rule.id]: { ...draft, model: e.target.value },
                              }))
                            }
                          />
                        </label>
                        <Button size="sm" variant="outline" onClick={() => void saveModel(rule.id)}>
                          <SaveIcon className="mr-1 size-3" />
                          <T>Save</T>
                        </Button>
                        <span className="text-muted-foreground">
                          <code>{rule.action.workspace}</code>
                        </span>
                      </>
                    ) : rule.action.type === "script" ? (
                      <span className="text-muted-foreground">
                        <code>{rule.action.kind}</code>
                      </span>
                    ) : rule.action.type === "remote_target" ? (
                      <span className="text-muted-foreground">
                        <code>
                          {rule.action.url} → {rule.action.rule_id}
                        </code>
                      </span>
                    ) : null}

                    <div className="ml-auto flex items-center gap-1.5">
                      <input
                        className="w-28 rounded border border-border bg-background px-2 py-1 text-xs"
                        placeholder={gt`Issue key`}
                        value={issueInputs[rule.id] ?? ""}
                        onChange={(e) =>
                          setIssueInputs((prev) => ({ ...prev, [rule.id]: e.target.value }))
                        }
                      />
                      <Button size="sm" variant="outline" onClick={() => void runRuleNow(rule.id)}>
                        <PlayIcon className="mr-1 size-3" />
                        <T>Run</T>
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
            {!loading && (data?.rules.length ?? 0) === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>No YAML rules found yet.</T>
              </p>
            ) : null}
          </div>
        </section>

        <section className="flex flex-col gap-3">
          <h2 className="text-sm font-medium text-muted-foreground">
            <T>Recent Runs</T>
          </h2>
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-border bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">
                    <T>Time</T>
                  </th>
                  <th className="px-3 py-2">
                    <T>Rule</T>
                  </th>
                  <th className="px-3 py-2">
                    <T>Issue</T>
                  </th>
                  <th className="px-3 py-2">
                    <T>Provider / Model</T>
                  </th>
                  <th className="px-3 py-2">
                    <T>Status</T>
                  </th>
                  <th className="px-3 py-2">
                    <T>Summary</T>
                  </th>
                  <th className="px-3 py-2">
                    <T>Thread</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {(data?.runs ?? []).map((run) => (
                  <tr
                    key={`${run.runId}-${run.status}-${run.finishedAt ?? ""}`}
                    className="border-b border-border/60"
                  >
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {run.startedAt.slice(0, 19).replace("T", " ")}
                    </td>
                    <td className="px-3 py-2 font-medium">{run.ruleId}</td>
                    <td className="px-3 py-2">
                      {run.issueKey ? (
                        run.issueUrl ? (
                          <a
                            href={run.issueUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-primary underline"
                          >
                            {run.issueKey}
                            <ExternalLinkIcon className="size-3" />
                          </a>
                        ) : (
                          run.issueKey
                        )
                      ) : (
                        "-"
                      )}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {run.provider ? `${run.provider} / ${run.model ?? ""}` : "script"}
                    </td>
                    <td className="px-3 py-2">
                      <Badge
                        variant={
                          run.status === "completed"
                            ? "secondary"
                            : run.status === "failed"
                              ? "destructive"
                              : "outline"
                        }
                      >
                        {run.status}
                      </Badge>
                    </td>
                    <td className="max-w-xs truncate px-3 py-2 text-muted-foreground">
                      {run.summary}
                    </td>
                    <td className="px-3 py-2">
                      {run.threadId && (targetEnvironmentId ?? primaryEnvironmentId) ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: {
                                environmentId: (targetEnvironmentId ?? primaryEnvironmentId)!,
                                threadId: run.threadId!,
                              },
                            })
                          }
                        >
                          <T>Open Thread</T>
                        </Button>
                      ) : (
                        "-"
                      )}
                    </td>
                  </tr>
                ))}
                {!loading && (data?.runs.length ?? 0) === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-4 text-center text-muted-foreground">
                      <T>No runs recorded yet.</T>
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
