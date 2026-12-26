export type ExpertParentCallArgs = {
  method: string;
  payload: Record<string, unknown>;
  pluginPath: string;
  pluginModule: Record<string, unknown>;
  callBroker: (method: string, args: unknown[]) => Promise<unknown>;
  signal?: AbortSignal;
};

export function handleExpertParentCall(args: ExpertParentCallArgs): Promise<unknown>;
export function clearLoadedExpertModules(): void;
