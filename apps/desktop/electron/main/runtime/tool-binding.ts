import { createHash, randomUUID } from "node:crypto";
import type { RegisteredPluginTool } from "../plugin-runtime";
import type { UserMcpToolDescriptor } from "../user-mcp";

const generations = new WeakMap<object, string>();

export function toolBinding(registration: object, project: string | null | undefined, name: string): string {
  let generation = generations.get(registration);
  if (!generation) {
    generation = randomUUID();
    generations.set(registration, generation);
  }
  return createHash("sha256").update(JSON.stringify([generation, project ?? null, name])).digest("hex");
}

export function runtimeToolDefinitions(
  registrations: RegisteredPluginTool[], servers: UserMcpToolDescriptor[], project: string | null | undefined, scriptsEnabled: boolean,
) {
  return [
    ...registrations.map(tool => ({
      name: tool.fullName,
      pluginId: tool.pluginId,
      ...(scriptsEnabled ? { ptcBinding: toolBinding(tool, project, tool.fullName) } : {}),
      description: tool.description,
      parameters: tool.schema ?? { type: "object", properties: {} },
      ...(tool.risk === "low" || tool.risk === "medium" || tool.risk === "high" ? { risk: tool.risk } : {}),
      ...(tool.planSafeActions?.length ? { planSafeActions: tool.planSafeActions } : {}),
    })),
    ...servers.map(tool => ({
      name: tool.fullName,
      mcpServerId: tool.serverId,
      ...(scriptsEnabled ? { ptcBinding: tool.binding } : {}),
      description: tool.description,
      parameters: tool.schema ?? { type: "object", properties: {} },
    })),
  ];
}
