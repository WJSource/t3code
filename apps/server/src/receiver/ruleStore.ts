// oxlint-disable effecttsgo/node-builtin-import -- receiver external YAML/JSON rule store on disk
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as YAML from "yaml";
import {
  isDisallowedProvider,
  type ReceiverReposConfig,
  type ReceiverRule,
  type ReceiverRulePatch,
  type ReceiverRunRecord,
} from "./types.ts";

const DEFAULT_REPOS_CONFIG: ReceiverReposConfig = {
  gitlab_base: "http://192.168.0.11",
  default_workspace: "/Volumes/wjdata/t3code-server/workspace",
  aliases: {},
};

export interface ReceiverSecrets {
  readonly linear_api_key?: string;
  readonly linear_webhook_secret?: string;
  readonly gitlab_webhook_token?: string;
  readonly receiver_token?: string;
  readonly dingtalk_webhook_url?: string;
  readonly gitlab_token?: string;
}

export interface RuleStorePaths {
  readonly automationsDir: string;
  readonly rulesDir: string;
  readonly promptsDir: string;
  readonly reposFile: string;
  readonly runsFile: string;
  readonly secretsFile: string;
  readonly defaultWorkspaceDir: string;
}

export const resolveRuleStorePaths = (baseDir: string): RuleStorePaths => {
  const automationsDir = NodePath.join(baseDir, "automations");
  return {
    automationsDir,
    rulesDir: NodePath.join(automationsDir, "rules"),
    promptsDir: NodePath.join(automationsDir, "prompts"),
    reposFile: NodePath.join(automationsDir, "repos.yaml"),
    runsFile: NodePath.join(automationsDir, "runs.jsonl"),
    secretsFile: NodePath.join(automationsDir, "secrets.json"),
    defaultWorkspaceDir: NodePath.join(baseDir, "workspace"),
  };
};

export const ensureRuleStoreDirs = (paths: RuleStorePaths): void => {
  NodeFS.mkdirSync(paths.rulesDir, { recursive: true });
  NodeFS.mkdirSync(paths.promptsDir, { recursive: true });
  NodeFS.mkdirSync(paths.defaultWorkspaceDir, { recursive: true });
};

const isRuleFile = (name: string): boolean =>
  name.endsWith(".yaml") || name.endsWith(".yml") || name.endsWith(".json");

export const loadRulesFromDisk = (paths: RuleStorePaths): ReadonlyArray<ReceiverRule> => {
  if (!NodeFS.existsSync(paths.rulesDir)) return [];
  const entries = NodeFS.readdirSync(paths.rulesDir).filter(isRuleFile).toSorted();
  const rules: Array<ReceiverRule> = [];
  for (const fileName of entries) {
    const fullPath = NodePath.join(paths.rulesDir, fileName);
    try {
      const raw = NodeFS.readFileSync(fullPath, "utf8");
      const parsed = (
        fileName.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)
      ) as Partial<ReceiverRule> | null;
      if (!parsed || typeof parsed.id !== "string" || !parsed.trigger || !parsed.action) continue;
      if (parsed.action.type === "thread" && isDisallowedProvider(parsed.action.provider)) {
        continue;
      }
      rules.push({
        id: parsed.id,
        name: parsed.name ?? parsed.id,
        enabled: parsed.enabled !== false,
        ...(parsed.description !== undefined ? { description: parsed.description } : {}),
        trigger: parsed.trigger,
        action: parsed.action,
      });
    } catch {
      // Skip malformed rule file rather than taking down the server.
    }
  }
  return rules;
};

export const updateRuleOnDisk = (
  paths: RuleStorePaths,
  ruleId: string,
  patch: ReceiverRulePatch,
): ReceiverRule | null => {
  if (!NodeFS.existsSync(paths.rulesDir)) return null;
  if (patch.provider !== undefined && isDisallowedProvider(patch.provider)) {
    throw new Error(`Provider "${patch.provider}" is disallowed by receiver policy.`);
  }
  const entries = NodeFS.readdirSync(paths.rulesDir).filter(isRuleFile).toSorted();
  for (const fileName of entries) {
    const fullPath = NodePath.join(paths.rulesDir, fileName);
    const raw = NodeFS.readFileSync(fullPath, "utf8");
    const parsed = (
      fileName.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw)
    ) as ReceiverRule | null;
    if (!parsed || parsed.id !== ruleId) continue;

    const nextAction =
      parsed.action.type === "thread"
        ? {
            ...parsed.action,
            ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
            ...(patch.model !== undefined ? { model: patch.model } : {}),
            ...(patch.workspace !== undefined ? { workspace: patch.workspace } : {}),
            ...(patch.timeout_s !== undefined ? { timeout_s: patch.timeout_s } : {}),
          }
        : parsed.action;

    const updated: ReceiverRule = {
      ...parsed,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      action: nextAction,
    };

    const serialized = fileName.endsWith(".json")
      ? `${JSON.stringify(updated, null, 2)}\n`
      : YAML.stringify(updated);
    const tmpPath = `${fullPath}.tmp.${process.pid}`;
    NodeFS.writeFileSync(tmpPath, serialized, "utf8");
    NodeFS.renameSync(tmpPath, fullPath);
    return updated;
  }
  return null;
};

export const loadReposConfigFromDisk = (paths: RuleStorePaths): ReceiverReposConfig => {
  if (!NodeFS.existsSync(paths.reposFile)) {
    return {
      ...DEFAULT_REPOS_CONFIG,
      default_workspace: paths.defaultWorkspaceDir,
    };
  }
  try {
    const raw = NodeFS.readFileSync(paths.reposFile, "utf8");
    const parsed = YAML.parse(raw) as Partial<ReceiverReposConfig> | null;
    return {
      gitlab_base: parsed?.gitlab_base ?? DEFAULT_REPOS_CONFIG.gitlab_base,
      default_workspace: parsed?.default_workspace ?? paths.defaultWorkspaceDir,
      aliases: parsed?.aliases ?? {},
    };
  } catch {
    return {
      ...DEFAULT_REPOS_CONFIG,
      default_workspace: paths.defaultWorkspaceDir,
    };
  }
};

export const loadSecretsFromDisk = (paths: RuleStorePaths): ReceiverSecrets => {
  const fromFile: ReceiverSecrets = NodeFS.existsSync(paths.secretsFile)
    ? (() => {
        try {
          return JSON.parse(NodeFS.readFileSync(paths.secretsFile, "utf8")) as ReceiverSecrets;
        } catch {
          return {};
        }
      })()
    : {};

  const legacyTokenPath = "/Users/wjai/.config/devin-local-receiver/preflight-token";
  const legacyToken = NodeFS.existsSync(legacyTokenPath)
    ? NodeFS.readFileSync(legacyTokenPath, "utf8").trim()
    : undefined;

  const linearApiKey = process.env.LINEAR_API_KEY ?? fromFile.linear_api_key;
  const linearWebhookSecret = process.env.LINEAR_WEBHOOK_SECRET ?? fromFile.linear_webhook_secret;
  const gitlabWebhookToken = process.env.GITLAB_WEBHOOK_TOKEN ?? fromFile.gitlab_webhook_token;
  const receiverToken = process.env.DEVIN_RECEIVER_TOKEN ?? fromFile.receiver_token ?? legacyToken;
  const dingtalkWebhookUrl = process.env.DINGTALK_WEBHOOK_URL ?? fromFile.dingtalk_webhook_url;
  const gitlabToken = process.env.GITLAB_TOKEN ?? fromFile.gitlab_token;

  return {
    ...(linearApiKey !== undefined ? { linear_api_key: linearApiKey } : {}),
    ...(linearWebhookSecret !== undefined ? { linear_webhook_secret: linearWebhookSecret } : {}),
    ...(gitlabWebhookToken !== undefined ? { gitlab_webhook_token: gitlabWebhookToken } : {}),
    ...(receiverToken !== undefined ? { receiver_token: receiverToken } : {}),
    ...(dingtalkWebhookUrl !== undefined ? { dingtalk_webhook_url: dingtalkWebhookUrl } : {}),
    ...(gitlabToken !== undefined ? { gitlab_token: gitlabToken } : {}),
  };
};

export const readPromptFile = (paths: RuleStorePaths, relPath: string): string => {
  const resolved = NodePath.isAbsolute(relPath)
    ? relPath
    : NodePath.join(paths.automationsDir, relPath);
  return NodeFS.readFileSync(resolved, "utf8").trim();
};

export const appendRunRecord = (paths: RuleStorePaths, record: ReceiverRunRecord): void => {
  NodeFS.mkdirSync(paths.automationsDir, { recursive: true });
  NodeFS.appendFileSync(paths.runsFile, `${JSON.stringify(record)}\n`, "utf8");
};

export const readRecentRuns = (
  paths: RuleStorePaths,
  limit = 100,
): ReadonlyArray<ReceiverRunRecord> => {
  if (!NodeFS.existsSync(paths.runsFile)) return [];
  try {
    const lines = NodeFS.readFileSync(paths.runsFile, "utf8")
      .split("\n")
      .filter((line: string) => line.trim().length > 0);
    const tail = lines.slice(-limit).toReversed();
    const out: Array<ReceiverRunRecord> = [];
    for (const line of tail) {
      try {
        out.push(JSON.parse(line) as ReceiverRunRecord);
      } catch {
        // Ignore malformed line.
      }
    }
    return out;
  } catch {
    return [];
  }
};
