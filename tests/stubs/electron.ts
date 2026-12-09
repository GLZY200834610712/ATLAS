/**
 * ATLAS 测试用 Electron stub。
 *
 * test-all.mjs 通过 esbuild 插件把 `electron` 模块重定向到本文件，
 * 这样 `electron/lib/*.ts` 里 import 的 electron 在纯 Node 测试中也能加载。
 *
 * 约定：
 * - 只提供最小实现，不做任何 I/O 猜测；
 * - 需要真实 Electron 能力的 API 一律抛出「测试环境不可用」错误，
 *   避免测试悄悄依赖窗口/原生图片等不可复现的环境；
 * - 测试中需要像素处理时，请注入纯函数实现或直接读 `.gray` fixture。
 */

import os from 'node:os';
import path from 'node:path';

/** Electron 原生能力在测试环境不可用时统一抛出的错误。 */
export class ElectronUnavailableError extends Error {
  constructor(api: string) {
    super(`测试环境不可用：electron.${api}。请注入纯函数实现，或使用 tests/fixtures 中的 .gray 数据。`);
    this.name = 'ElectronUnavailableError';
  }
}

function unavailable(api: string): never {
  throw new ElectronUnavailableError(api);
}

/** app 的最小实现：版本、路径、打包状态。 */
export const app = {
  getVersion: (): string => process.env.ATLAS_APP_VERSION || '1.4.0-test',
  getName: (): string => 'ATLAS',
  getPath: (name: string): string => {
    if (name === 'userData') return path.join(os.tmpdir(), 'atlas-test-electron', 'userData');
    if (name === 'temp') return os.tmpdir();
    if (name === 'exe') return path.join(process.cwd(), 'ATLAS.exe');
    return path.join(os.tmpdir(), 'atlas-test-electron', name);
  },
  getAppPath: (): string => process.cwd(),
  isPackaged: false,
  whenReady: async (): Promise<void> => undefined,
  on: (_event: string, _listener: (...args: unknown[]) => void): void => undefined,
  once: (_event: string, _listener: (...args: unknown[]) => void): void => undefined,
  quit: (): void => undefined,
};

/** nativeImage：测试环境一律不可用（需要真实解码能力时请走注入或 .gray fixture）。 */
export const nativeImage = {
  createFromPath: (_filePath: string): never => unavailable('nativeImage.createFromPath'),
  createFromBuffer: (_buffer: Buffer, _options?: unknown): never => unavailable('nativeImage.createFromBuffer'),
  createFromDataURL: (_dataUrl: string): never => unavailable('nativeImage.createFromDataURL'),
  createEmpty: (): never => unavailable('nativeImage.createEmpty'),
  createThumbnailFromPath: async (_filePath: string, _size: unknown): Promise<never> =>
    unavailable('nativeImage.createThumbnailFromPath'),
};

/** IPC：测试里调用真实 IPC 没有意义，全部注册为 no-op。 */
export const ipcMain = {
  handle: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
  handleOnce: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
  removeHandler: (_channel: string): void => undefined,
  on: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
  once: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
};

export const ipcRenderer = {
  invoke: (_channel: string, ..._args: unknown[]): never => unavailable('ipcRenderer.invoke'),
  send: (_channel: string, ..._args: unknown[]): void => undefined,
  on: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
  once: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
  removeListener: (_channel: string, _listener: (...args: unknown[]) => unknown): void => undefined,
};

/** 系统弹窗/外壳：测试中不允许真的弹窗或打开文件夹。 */
export const dialog = {
  showOpenDialog: async (..._args: unknown[]): Promise<never> => unavailable('dialog.showOpenDialog'),
  showSaveDialog: async (..._args: unknown[]): Promise<never> => unavailable('dialog.showSaveDialog'),
  showMessageBox: async (..._args: unknown[]): Promise<never> => unavailable('dialog.showMessageBox'),
};

export const shell = {
  openPath: async (_target: string): Promise<string> => '',
  openExternal: async (_url: string): Promise<void> => undefined,
  showItemInFolder: (_fullPath: string): void => undefined,
};

/**
 * safeStorage：测试环境没有系统密钥环。按「能存在、不崩溃、可逆」的最小语义实现：
 * - isEncryptionAvailable() 返回 false（业务层据此回退本机备用加密）；
 * - encryptString/decryptString 用 UTF-8 直通，只保证 round-trip 可用。
 */
export const safeStorage = {
  isEncryptionAvailable: (): boolean => false,
  encryptString: (value: string): Buffer => Buffer.from(value, 'utf8'),
  decryptString: (buffer: Buffer): string => buffer.toString('utf8'),
};

/** preload 用的 contextBridge：no-op 注册，不真正暴露到渲染进程。 */
export const contextBridge = {
  exposeInMainWorld: (_apiKey: string, _api: unknown): void => undefined,
  exposeInIsolatedWorld: (_worldId: number, _apiKey: string, _api: unknown): void => undefined,
};

/** preload 用的 webUtils：拿不到真实文件路径，返回空串。 */
export const webUtils = {
  getPathForFile: (_file: File): string => '',
};

/** net：测试中禁止真实网络请求。 */
export const net = {
  fetch: async (..._args: unknown[]): Promise<never> => unavailable('net.fetch'),
  request: (..._args: unknown[]): never => unavailable('net.request'),
};

/** protocol：测试里注册自定义协议没有意义，no-op。 */
export const protocol = {
  handle: (_scheme: string, _handler: (...args: unknown[]) => unknown): void => undefined,
  unhandle: (_scheme: string): void => undefined,
  registerSchemesAsPrivileged: (_schemes: unknown[]): void => undefined,
};

/** 极简 BrowserWindow：只用于避免 import 期报错，不提供真实窗口。 */
export class BrowserWindow {
  static getAllWindows(): unknown[] {
    return [];
  }
  static getFocusedWindow(): null {
    return null;
  }
  constructor(_options?: unknown) {
    unavailable('BrowserWindow');
  }
}

/** 默认导出：兼容 `import electron from 'electron'` 的写法。 */
export default {
  app,
  nativeImage,
  ipcMain,
  ipcRenderer,
  dialog,
  shell,
  safeStorage,
  contextBridge,
  webUtils,
  net,
  protocol,
  BrowserWindow,
};
