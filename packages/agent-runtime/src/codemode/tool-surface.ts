import type { AgentTool } from "@earendil-works/pi-agent-core";
import { scheduledToolParameters } from "../scheduled-tools.js";
import { scriptSignature } from "./tool.js";

const MAX_CATALOG_ENTRIES = 64;
const MAX_SIGNATURE_CHARS = 1600;

export function ptcControls(builtins: AgentTool[], controls: AgentTool[], search: string): Set<string> {
  const interactive = builtins.filter(tool => tool.name === "BrowserPreview" || tool.name === "Computer"
    || Object.hasOwn(scheduledToolParameters, tool.name));
  return new Set([search, ...interactive.map(tool => tool.name), ...controls.map(tool => tool.name)]);
}

export function activationInstructions(names: string[], catalog: ReadonlyMap<string, AgentTool>): string {
  if (!names.length) return "";
  const samples = names.flatMap(name => {
    const tool = catalog.get(name);
    if (!tool) return [];
    const signature = scriptSignature(tool);
    return [signature.length > MAX_SIGNATURE_CHARS
      ? `${name}: use await api(${JSON.stringify(name)}) inside codemode for the full signature.`
      : signature];
  });
  return ["", "Use inside codemode starting with the next script; never call directly:", ...samples].join("\n");
}

function catalogDescription(tool: AgentTool): string {
  switch (tool.name) {
    case "BrowserPreview": return "Preview an HTML file in the built-in browser panel.";
    case "PluginCheck": return "Validate a PI-Desktop plugin directory.";
    case "PluginScaffold": return "Create a PI-Desktop plugin from a template.";
    case "PluginPack": return "Validate and package a PI-Desktop plugin.";
    default: {
      const text = tool.description.replace(/\s+/g, " ").trim();
      return text.length <= 120 ? text : `${text.slice(0, 117)}...`;
    }
  }
}

export function optionalToolsPrompt(
  catalog: ReadonlyMap<string, AgentTool>, deferred: ReadonlySet<string>, ptc: boolean,
): string {
  if (!deferred.size) return "";
  const names = [...deferred];
  if (ptc) names.sort();
  const lines = names.slice(0, MAX_CATALOG_ENTRIES).flatMap(name => {
    const tool = catalog.get(name);
    return tool ? [`- ${name}: ${catalogDescription(tool)}`] : [];
  });
  if (names.length > MAX_CATALOG_ENTRIES) {
    lines.push(`- ... ${names.length - MAX_CATALOG_ENTRIES} more; search by exact name or capability`);
  }
  return [
    "# On-demand tools",
    ptc ? "Activate by name or capability with ToolSearch, then call inside codemode. Activation is not authorization."
      : "The following capabilities are available on demand. Call ToolSearch with an exact tool name or a short capability description before using an on-demand tool that has not been activated. A visible schema is not activation; the tool_activation section, when present, records active names.",
    ...lines,
  ].join("\n");
}
