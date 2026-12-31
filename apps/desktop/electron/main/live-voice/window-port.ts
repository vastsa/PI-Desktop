import { MessageChannelMain, type WebFrameMain } from "electron";
import { IPC } from "@pi-desktop/shared";
import type { LiveAudioLink } from "./audio-port";

/** Hand one end of a call's audio port to the main window's frame. */
export function openWindowPort(frame: WebFrameMain, callId: string, nonce: string, receive: (message: unknown) => void): LiveAudioLink {
  const { port1, port2 } = new MessageChannelMain();
  const close = () => {
    port1.removeAllListeners();
    port1.close();
    port2.close();
  };
  port1.on("message", (event: { data: unknown }) => receive(event.data));
  port1.start();
  try {
    frame.postMessage(IPC.event.liveVoicePort, { callId, nonce }, [port2]);
  } catch (error) {
    close();
    throw error;
  }
  return { post: (message) => port1.postMessage(message), close };
}
