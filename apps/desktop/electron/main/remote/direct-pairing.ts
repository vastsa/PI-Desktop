/** Pairs with any RACP-WS Host (PI-Desktop or `aiuo-host`) over its Noise channel. */
import { pairNativeDevice, type NativePairing } from "@pi-desktop/racp-client";
import type { RemoteHostRecord } from "./remote-host-registry.js";

/** Spends the code and returns what to store: device token, device id, endpoints, and pinned Host key. */
export async function pairDirectHost(
  code: NativePairing,
  options: { label: string; clientInfo: { name: string; version: string } },
): Promise<Omit<RemoteHostRecord, "hostKey">> {
  const { url, deviceId, deviceToken, hostId, hostPublicKey } = await pairNativeDevice(code, {
    label: options.label,
    client: options.clientInfo,
  });
  const endpoints = [url, ...code.endpoints.filter((endpoint) => endpoint !== url)].slice(0, 8);
  return {
    label: options.label,
    url,
    deviceToken,
    metadata: {
      transport: "direct",
      endpoints,
      deviceId,
      noise: { hostId, hostPublicKey },
    },
  };
}
