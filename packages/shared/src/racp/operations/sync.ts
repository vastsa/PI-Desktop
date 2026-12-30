import Type from "typebox";

import type {
  ConfigSyncApprovalInput, ConfigSyncChangePasswordInput, ConfigSyncConfigureInput, ConfigSyncHistoryEntry, ConfigSyncProgress,
  ConfigSyncRestoreInput, ConfigSyncState, ConfigSyncTestInput, ConfigSyncTestResult,
} from "../../types/config-sync.js";
import type {
  RemoteHostBootstrapRequest, RemoteHostBootstrapResult, RemoteHostPairRequest, RemoteHostPairResult, RemoteHostSummary,
} from "../../types/remote-host.js";
import { EmptyParams, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

/** An object whose shape the Host validates; the wire only bounds what it is. */
const record = <T>() => Type.Unsafe<T>({ type: "object" });
const read = { role: "owner", idempotency: "none", params: EmptyParams } as const;
const write = { role: "owner", idempotency: "natural", params: EmptyParams } as const;
const State = typed<ConfigSyncState>();
const Path = Type.String({ minLength: 1, maxLength: 4096 });
const Password = Type.String({ minLength: 1, maxLength: 4096 });
const Approval = Type.Object({ input: record<ConfigSyncApprovalInput>() }, strict);
const HostKey = Type.Object({ hostKey: Type.String({ minLength: 1, maxLength: 200 }) }, strict);

/** Configuration sync, for the owner. Keys and passwords are write-only: no state, error or notice carries one. */
export const configSyncOperations = {
  "configSync/getState": defineOperation({ ...read, result: State }),
  /** What a running sync is doing, reread after a `configSyncProgress` notice. */
  "configSync/progress": defineOperation({ ...read, result: typed<{ progress: ConfigSyncProgress | null }>() }),
  "configSync/configure": defineOperation({ ...write, params: Type.Object({ input: record<ConfigSyncConfigureInput>() }, strict), result: State }),
  "configSync/test": defineOperation({ ...write, params: Type.Object({ input: record<ConfigSyncTestInput>() }, strict), result: typed<ConfigSyncTestResult>() }),
  "configSync/syncNow": defineOperation({ ...write, result: State }),
  "configSync/pause": defineOperation({ ...write, params: Type.Object({ paused: Type.Boolean() }, strict), result: State }),
  "configSync/unlock": defineOperation({ ...write, params: Type.Object({ backupPassword: Password }, strict), result: State }),
  "configSync/approve": defineOperation({ ...write, params: Approval, result: State }),
  "configSync/reject": defineOperation({ ...write, params: Approval, result: State }),
  /** Folders of this Host for a synced project, from `project/browse`. */
  "configSync/mapProject": defineOperation({
    ...write, params: Type.Object({ logicalId: Type.String({ minLength: 1, maxLength: 512 }), path: Type.Optional(Path), paths: Type.Optional(Type.Array(Path, { maxItems: 100 })) }, strict), result: State,
  }),
  "configSync/listHistory": defineOperation({ ...read, result: typed<{ history: ConfigSyncHistoryEntry[] }>() }),
  "configSync/restore": defineOperation({ ...write, params: Type.Object({ input: record<ConfigSyncRestoreInput>() }, strict), result: State }),
  "configSync/changePassword": defineOperation({ ...write, params: Type.Object({ input: record<ConfigSyncChangePasswordInput>() }, strict), result: State }),
  "configSync/disconnect": defineOperation({ ...write, result: State }),
};

/** Machines this Host controls in turn. A pairing token or SSH password is write-only. */
export const remoteHostOperations = {
  "remoteHost/list": defineOperation({ ...read, result: typed<{ hosts: RemoteHostSummary[] }>() }),
  "remoteHost/pair": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ input: record<RemoteHostPairRequest>() }, strict), result: typed<RemoteHostPairResult>(),
  }),
  /** Installs `pi-host` over SSH from the Host; answers when it is paired. */
  "remoteHost/bootstrap": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ input: record<RemoteHostBootstrapRequest>() }, strict), result: typed<RemoteHostBootstrapResult>(),
  }),
  "remoteHost/reconnect": defineOperation({ ...write, params: HostKey, result: typed<{ host: RemoteHostSummary }>() }),
  "remoteHost/remove": defineOperation({ ...write, params: HostKey, result: OkResult }),
};
