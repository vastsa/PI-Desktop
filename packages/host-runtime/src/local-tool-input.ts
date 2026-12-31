/** Result shape the sidecar's tool executor expects from tools.execute. */
export type LocalToolResult = {
  ok: boolean;
  content: unknown;
  isError?: boolean;
  errorCode?: string;
};

export type LocalToolHandler = (input: {
  sessionId: string;
  toolCallId: string;
  args: unknown;
  expertRole?: string;
  privateSkill?: { owner: string; turnId: string; delegationId: string };
  signal: AbortSignal;
}) => Promise<LocalToolResult>;

/** Identity belongs to the trusted execution envelope, never to model arguments. */
export function localToolInput(params: Record<string, unknown>): Omit<Parameters<LocalToolHandler>[0], "signal"> {
  const { expertRole, privateSkillOwner, backgroundDelegationId, turnId } = params;
  const privateDelegation = params.toolName === "Skill" && params.backgroundSubagent === true &&
    typeof privateSkillOwner === "string" && privateSkillOwner === expertRole &&
    typeof backgroundDelegationId === "string" && typeof turnId === "string";
  return {
    sessionId: String(params.sessionId ?? ""),
    toolCallId: String(params.toolCallId ?? ""),
    args: params.args,
    ...(typeof expertRole === "string" ? { expertRole } : {}),
    ...(privateDelegation ? { privateSkill: { owner: privateSkillOwner, delegationId: backgroundDelegationId, turnId } } : {}),
  };
}
