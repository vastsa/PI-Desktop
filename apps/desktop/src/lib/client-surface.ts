/** True in a browser on another device, which cannot open this computer's file manager, dialogs or browser. */
export const isRemoteClient = (): boolean => window.piDesktop?.remote === true;

/** Open a conversation in that browser, where conversations are another page. */
export const openRemoteConversation = (sessionId: string): void => location.assign(`/#/s/${encodeURIComponent(sessionId)}`);
