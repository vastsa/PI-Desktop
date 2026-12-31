import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  draftMatchesExisting,
  parseCcSwitchConfigJson,
  parseCcSwitchProviders,
  parseClaudeCodeModelConfig,
  parseCodexModelConfig,
  parseDeepSeekHarnessModelConfig,
  parseJsonDocument,
  parseOpenCodeModelConfig,
  parsePiAuthModelConfig,
  parsePiModelConfig,
  parseWorkBuddyModelConfig,
  type CcSwitchProviderRow,
  type ModelConfigImportDraft,
  type ModelConfigImportEnv,
} from "@pi-desktop/shared";

export type ModelConfigScanOptions = {
  homeDir?: string;
  env?: ModelConfigImportEnv;
};

const MAX_MODEL_CONFIG_BYTES = 2 * 1024 * 1024;

async function readText(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_MODEL_CONFIG_BYTES) return null;
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function readJson(filePath: string): Promise<unknown | null> {
  const text = await readText(filePath);
  if (text == null) return null;
  return parseJsonDocument(text);
}

async function readFirstText(...filePaths: string[]): Promise<string | null> {
  for (const filePath of filePaths) {
    const text = await readText(filePath);
    if (text != null) return text;
  }
  return null;
}

async function readFirstJson(...filePaths: string[]): Promise<unknown | null> {
  for (const filePath of filePaths) {
    const value = await readJson(filePath);
    if (value != null) return value;
  }
  return null;
}

export async function scanModelConfigs(
  options: ModelConfigScanOptions = {},
): Promise<ModelConfigImportDraft[]> {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const [ccSwitch, claude, opencode, codex, pi, workbuddy, deepseekHarness] =
    await Promise.all([
      scanCcSwitch(home, env),
      scanClaude(home),
      scanOpenCode(home, env),
      scanCodex(home, env),
      scanPi(home, env),
      scanWorkBuddy(home, env),
      scanDeepSeekHarness(home, env),
    ]);
  const extra = [
    ...claude,
    ...opencode,
    ...codex,
    ...pi,
    ...workbuddy,
    ...deepseekHarness,
  ].filter(
    (draft) => !ccSwitch.some((candidate) => draftMatchesExisting(draft, [candidate])),
  );
  return [...ccSwitch, ...extra];
}

async function scanClaude(home: string): Promise<ModelConfigImportDraft[]> {
  const settings = await readJson(path.join(home, ".claude", "settings.json"));
  const local = await readJson(path.join(home, ".claude", "settings.local.json"));
  return parseClaudeCodeModelConfig(settings, local);
}

async function scanOpenCode(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const configDir = path.join(home, ".config", "opencode");
  const config =
    (await readJson(path.join(configDir, "opencode.json"))) ??
    (await readJson(path.join(configDir, "opencode.jsonc")));
  const auth =
    (await readJson(path.join(home, ".local", "share", "opencode", "auth.json"))) ??
    (await readJson(path.join(configDir, "auth.json")));
  return parseOpenCodeModelConfig(config, auth, env);
}

async function scanCodex(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const text = await readText(path.join(home, ".codex", "config.toml"));
  if (text == null) return [];
  return parseCodexModelConfig(text, env);
}

function workBuddyModelEntries(doc: unknown): unknown[] {
  if (Array.isArray(doc)) return doc;
  if (doc && typeof doc === "object" && Array.isArray((doc as { models?: unknown }).models)) {
    return (doc as { models: unknown[] }).models;
  }
  return [];
}

async function scanWorkBuddy(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const [cnDoc, intlDoc] = await Promise.all([
    readJson(path.join(home, ".workbuddy", "models.json")),
    readJson(path.join(home, ".workbuddy-ai", "models.json")),
  ]);
  const entries = [
    ...workBuddyModelEntries(cnDoc),
    ...workBuddyModelEntries(intlDoc),
  ];
  if (entries.length === 0) return [];
  return parseWorkBuddyModelConfig(entries, env);
}

function dshHomeDir(home: string, env: ModelConfigImportEnv): string {
  const override = env.DSH_HOME?.trim();
  return override || path.join(home, ".dsh");
}

async function scanDeepSeekHarness(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const dshHome = dshHomeDir(home, env);
  const [settingsYaml, credentialsYaml, patchYaml] = await Promise.all([
    readFirstText(
      path.join(dshHome, "settings.yaml"),
      path.join(dshHome, "settings.yml"),
    ),
    readFirstText(
      path.join(dshHome, ".credentials.yaml"),
      path.join(dshHome, ".credentials.yml"),
    ),
    readFirstText(
      path.join(dshHome, "cordis.patch.yml"),
      path.join(dshHome, "cordis.patch.yaml"),
    ),
  ]);
  if (settingsYaml == null && credentialsYaml == null && patchYaml == null) {
    return [];
  }
  return parseDeepSeekHarnessModelConfig(
    { settingsYaml, credentialsYaml, patchYaml },
    env,
  );
}

async function scanPi(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const agentDir = path.join(home, ".pi", "agent");
  const fallbackDir = path.join(home, ".pi");
  const [models, auth, modelsStore] = await Promise.all([
    readFirstJson(
      path.join(agentDir, "models.json"),
      path.join(fallbackDir, "models.json"),
    ),
    readFirstJson(
      path.join(agentDir, "auth.json"),
      path.join(fallbackDir, "auth.json"),
    ),
    // Pi caches the resolved catalog (including built-in providers) beside
    // models.json. It is the only place an auth-only provider's base URL and
    // model limits are available.
    readFirstJson(
      path.join(agentDir, "models-store.json"),
      path.join(fallbackDir, "models-store.json"),
    ),
  ]);
  const drafts = parsePiModelConfig(models, env);
  const authConfig = parsePiAuthModelConfig(auth, modelsStore, env);
  const byProvider = new Map(drafts.map((draft) => [draft.externalId, draft]));
  for (const draft of authConfig.drafts) {
    // models.json stays authoritative when it already describes the provider.
    if (byProvider.has(draft.externalId)) continue;
    drafts.push(draft);
    byProvider.set(draft.externalId, draft);
  }
  return drafts.map((draft) => {
    if (draft.hasSecret) return draft;
    const secret = authConfig.apiKeys[draft.externalId];
    // A models.json `env:`/`$VAR` reference can resolve to nothing in the
    // Desktop process; auth.json still holds the key Pi actually uses.
    return secret ? { ...draft, secretValue: secret, hasSecret: true } : draft;
  });
}

async function scanCcSwitch(
  home: string,
  env: ModelConfigImportEnv,
): Promise<ModelConfigImportDraft[]> {
  const dir = path.join(home, ".cc-switch");
  const dbRows = await readCcSwitchSqlite(path.join(dir, "cc-switch.db"));
  if (dbRows.length > 0) return parseCcSwitchProviders(dbRows, env);
  const json = await readJson(path.join(dir, "config.json"));
  return parseCcSwitchProviders(parseCcSwitchConfigJson(json), env);
}

async function readCcSwitchSqlite(filePath: string): Promise<CcSwitchProviderRow[]> {
  try {
    await fs.access(filePath);
  } catch {
    return [];
  }
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(filePath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT id, app_type AS appType, name, settings_config AS settingsConfig FROM providers",
        )
        .all() as Array<{
        id: string;
        appType: string;
        name: string;
        settingsConfig: string;
      }>;
      return rows.map((row) => ({
        id: String(row.id ?? ""),
        appType: String(row.appType ?? ""),
        name: String(row.name || row.id || ""),
        settingsConfig: parseJsonDocument(String(row.settingsConfig ?? "{}")),
      }));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
