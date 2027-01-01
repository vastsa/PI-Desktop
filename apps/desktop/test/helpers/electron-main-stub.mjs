/**
 * Minimal `electron` module stub for exercising the real main-process
 * application lifecycle under `node --test`. Only the module-level import
 * surface is provided; window behavior is supplied per test.
 */
import { EventEmitter } from "node:events";

export const app = Object.assign(new EventEmitter(), {
  getLocale: () => "en",
  getAppPath: () => "/",
  getName: () => "test",
  getVersion: () => "0.0.0",
  isPackaged: false,
  whenReady: () => Promise.resolve(),
  quit: () => {},
  dock: undefined,
  getAppMetrics: () => [],
  commandLine: { appendSwitch: () => {} },
});

export const BrowserWindow = class BrowserWindow extends EventEmitter {
  static getAllWindows() {
    return [];
  }

  static getFocusedWindow() {
    return null;
  }

  static fromWebContents() {
    return null;
  }
};

export const Menu = {
  buildFromTemplate: () => ({}),
  setApplicationMenu: () => {},
};

export const nativeImage = {
  createFromPath: () => ({
    isEmpty: () => true,
    resize: () => ({ setTemplateImage: () => {} }),
  }),
};

export const nativeTheme = Object.assign(new EventEmitter(), {
  themeSource: "system",
  shouldUseDarkColors: false,
});

export const powerSaveBlocker = {
  start: () => 1,
  stop: () => {},
  isStarted: () => false,
};

export const screen = Object.assign(new EventEmitter(), {
  getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }),
  getPrimaryDisplay: () => ({
    workArea: { x: 0, y: 0, width: 1000, height: 800 },
    scaleFactor: 1,
  }),
  getDisplayNearestPoint: () => ({
    workArea: { x: 0, y: 0, width: 1000, height: 800 },
    scaleFactor: 1,
  }),
});

export const Tray = class Tray extends EventEmitter {};

export const dialog = {
  showMessageBox: async () => ({ response: 0 }),
  showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
};

export const MessageChannelMain = class MessageChannelMain {};

export const shell = {
  openExternal: async () => {},
  showItemInFolder: () => {},
};

export const ipcMain = Object.assign(new EventEmitter(), {
  handle: () => {},
  on: () => {},
});

export const contextBridge = { exposeInMainWorld: () => {} };

export const webContents = { getAllWebContents: () => [] };

export const clipboard = { readText: () => "", writeText: () => {} };

export const globalShortcut = {
  register: () => true,
  unregister: () => {},
  unregisterAll: () => {},
};

export const session = { defaultSession: {} };

export const systemPreferences = { getMediaAccessStatus: () => "granted" };

export default {
  app,
  BrowserWindow,
  Menu,
  nativeImage,
  nativeTheme,
  powerSaveBlocker,
  screen,
  Tray,
  dialog,
  MessageChannelMain,
  shell,
  ipcMain,
  contextBridge,
  webContents,
  clipboard,
  globalShortcut,
  session,
  systemPreferences,
};
