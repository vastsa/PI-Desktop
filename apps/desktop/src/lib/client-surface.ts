/** True in a browser on another device, which cannot open this computer's file manager, dialogs or browser. */
export const isRemoteClient = (): boolean => window.piDesktop?.remote === true;
