/**
 * DeepSeek Harness (`$DSH_HOME/cordis.patch.yml`) MCP scanner.
 *
 * Extracts `@deepseek-ai/dsh-mcp-client` plugin entries and statically resolves
 * safe Cordis `!!js` `process.env.*` references without executing JavaScript.
 * Unresolved env vars and unsupported `!!js` expressions are omitted (never
 * written as `""`) and recorded in `candidate.warnings`.
 */
import path from "node:path";
import {
  extractCordisPatchPlugins,
  isYamlJsExpression,
  parseYamlSubset,
  resolveYamlJsExpression,
} from "@pi-desktop/shared";
import type { McpCandidate, McpSourceKind, McpSourceReport } from "./agent-mcp-scan";

export interface DshMcpScanDeps {
  readText: (filePath: string) => Promise<{ text: string | null; error?: string }>;
  toCandidate: (
    source: McpSourceKind,
    sourcePath: string,
    rawKey: string,
    index: number,
    raw: Record<string, unknown>,
  ) => McpCandidate;
  dedupeById: (candidates: McpCandidate[]) => McpCandidate[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveDshString(
  raw: unknown,
  fieldLabel: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): string | undefined {
  if (isYamlJsExpression(raw)) {
    const resolved = resolveYamlJsExpression(raw.expression, env);
    if (!resolved.ok) {
      warnings.push(`skipped unsupported !!js expression in ${fieldLabel}`);
      return undefined;
    }
    if (resolved.missingVars.length > 0) {
      warnings.push(`unresolved env var in ${fieldLabel}: ${resolved.missingVars.join(", ")}`);
      return undefined;
    }
    return resolved.value;
  }
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return undefined;
}

function resolveDshStringMap(
  raw: unknown,
  section: string,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const resolved = resolveDshString(v, `${section}.${k}`, env, warnings);
    if (resolved !== undefined) {
      out[k] = resolved;
    }
  }
  return out;
}

function isDshMcpClientPlugin(name?: string): boolean {
  if (!name) return false;
  const lower = name.trim().toLowerCase();
  return (
    lower === "@deepseek-ai/dsh-mcp-client" ||
    lower === "dsh-mcp-client" ||
    lower.endsWith("/dsh-mcp-client")
  );
}

export async function scanDeepSeekHarnessMcp(
  home: string,
  env: NodeJS.ProcessEnv,
  deps: DshMcpScanDeps,
): Promise<{ report: McpSourceReport; candidates: McpCandidate[] }> {
  const dshHome = env.DSH_HOME?.trim() || path.join(home, ".dsh");
  const primary = path.join(dshHome, "cordis.patch.yml");
  const fallback = path.join(dshHome, "cordis.patch.yaml");
  const first = await deps.readText(primary);
  let chosenPath = primary;
  let text = first.text;
  let error = first.error;
  if (text == null && !error) {
    const second = await deps.readText(fallback);
    if (second.text != null || second.error) {
      chosenPath = fallback;
      text = second.text;
      error = second.error;
    }
  }
  const report: McpSourceReport = {
    kind: "deepseek-harness",
    path: chosenPath,
    exists: false,
    count: 0,
  };
  if (error) {
    report.error = error;
    return { report, candidates: [] };
  }
  if (text == null) return { report, candidates: [] };
  report.exists = true;

  let doc: unknown;
  try {
    doc = parseYamlSubset(text);
  } catch (err) {
    report.error = `yaml parse failed: ${(err as Error).message}`;
    return { report, candidates: [] };
  }

  const rows = extractCordisPatchPlugins(doc);
  const collected: McpCandidate[] = [];
  let index = 0;
  for (const row of rows) {
    if (!isDshMcpClientPlugin(row.name)) continue;
    const cfg = row.config ?? {};
    const warnings: string[] = [];
    const serverName =
      typeof cfg.serverName === "string" && cfg.serverName.trim()
        ? cfg.serverName.trim()
        : row.id ?? `dsh-mcp-${index + 1}`;
    const command = resolveDshString(cfg.command, "command", env, warnings);
    const url = resolveDshString(cfg.url, "url", env, warnings);
    const resolvedEnv = resolveDshStringMap(cfg.env, "env", env, warnings);
    const resolvedHeaders = resolveDshStringMap(cfg.headers, "headers", env, warnings);
    const resolvedArgs = Array.isArray(cfg.args)
      ? cfg.args.flatMap((arg, argIdx) => {
          const resolved = resolveDshString(arg, `args[${argIdx}]`, env, warnings);
          if (resolved !== undefined) return [resolved];
          if (isYamlJsExpression(arg)) {
            warnings.push(
              `preserved empty placeholder at args[${argIdx}] to keep argument positions`,
            );
            return [""];
          }
          return [];
        })
      : undefined;

    const normalizedRaw: Record<string, unknown> = {
      ...cfg,
      name:
        typeof cfg.label === "string" && cfg.label.trim()
          ? cfg.label.trim()
          : serverName,
      command,
      args: resolvedArgs,
      url,
      env: resolvedEnv,
      headers: resolvedHeaders,
      disabled: row.disabled === true || cfg.disabled === true || cfg.enabled === false,
    };
    const cand = deps.toCandidate("deepseek-harness", chosenPath, serverName, index, normalizedRaw);
    if (warnings.length > 0) {
      cand.warnings.push(...warnings);
    }
    collected.push(cand);
    index += 1;
  }

  const deduped = deps.dedupeById(collected);
  report.count = deduped.length;
  return { report, candidates: deduped };
}
