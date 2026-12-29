/** Pairs with a `pi-host` that listens beyond loopback, over its encrypted channel. */
import { pairNativeDevice, type NativePairing } from "@pi-desktop/racp-client";
import type { RemoteHostRecord } from "./remote-host-registry.js";

/** Spends the code and returns what to store: the device token and the Host key that every later connection must prove. */
export async function pairDirectHost(
  code: NativePairing, options: { label: string; clientInfo: { name: string; version: string } },
): Promise<Omit<RemoteHostRecord, "hostKey">> {
  const { url, deviceToken, hostId, hostPublicKey } = await pairNativeDevice(code, { label: options.label, client: options.clientInfo });
  return { label: options.label, url, deviceToken, metadata: { transport: "direct", noise: { hostId, hostPublicKey } } };
}
