import { app, BrowserWindow, ipcMain, net, protocol, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ensureDataStructure, dataPaths, isInsideRoot } from './lib/paths';
import { registerIpc } from './lib/ipc';
import { repairInterruptedNotebooks } from './lib/notebooks';
import { log } from './lib/logger';
import { IPC } from '../shared/ipc';

// 数据与缓存全部收进 E:\ATLAS，避免散落到 C 盘
const earlyRoot = process.env.ATLAS_HOME
  ? path.resolve(process.env.ATLAS_HOME)
  : app.isPackaged
    ? path.resolve(path.dirname(app.getPath('exe')), '..', '..')
    : 'E:\\ATLAS';
try {
  const runtimeData = path.join(earlyRoot, '05-配置', '运行时数据');
  fs.mkdirSync(runtimeData, { recursive: true });
  app.setPath('userData', runtimeData);
  app.setPath('sessionData', runtimeData);
} catch {
  /* 路径不可写时回退默认 */
}

app.setName('ATLAS');
app.setAppUserModelId('com.atlas.study');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'atlas',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: false,
    },
  },
]);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;

  const registerMediaProtocol = (): void => {
    protocol.handle('atlas', async (request) => {
      try {
        const url = new URL(request.url);
        if (url.hostname !== 'media') return new Response('Not found', { status: 404 });
        const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
        const absolute = path.resolve(dataPaths().root, rel.split('/').join(path.sep));
        if (!isInsideRoot(absolute) || !fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
          return new Response('Not found', { status: 404 });
        }
        // v1.4.1：图片会在原地被方向校正/重裁覆盖（relPath 不变），必须禁用缓存，
        // 否则旋转后点开预览仍看到旧照片。本地文件读取，no-store 的代价可以忽略。
        const response = await net.fetch(pathToFileURL(absolute).toString());
        const headers = new Headers(response.headers);
        headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        headers.set('Pragma', 'no-cache');
        headers.set('Expires', '0');
        return new Response(response.body, { status: response.status, headers });
      } catch (error) {
        log.warn(`媒体协议请求失败：${String(error)}`);
        return new Response('Bad request', { status: 400 });
      }
    });
  };

  const createWindow = (): void => {
    mainWindow = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 1080,
      minHeight: 720,
      show: false,
      frame: false,
      titleBarStyle: 'hidden',
      backgroundColor: '#f3f3f5',
      roundedCorners: true,
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        webviewTag: false,
      },
    });
    mainWindow.setMenu(null);

    const devUrl = process.env.ATLAS_DEV_URL;
    if (devUrl) {
      void mainWindow.loadURL(devUrl);
    } else {
      const rendererDir = app.isPackaged
        ? path.join(__dirname, 'dist', 'index.html')
        : path.join(__dirname, '..', 'dist', 'index.html');
      void mainWindow.loadFile(rendererDir);
    }

    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
      mainWindow?.focus();
      // 窗口真正显示后才通知渲染层开始开屏动画；
      // 再补发一次，避免 React 尚未挂载时错过第一次事件。
      const notifyShown = (): void => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.appShown);
        }
      };
      notifyShown();
      setTimeout(notifyShown, 320);
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });

    mainWindow.webContents.on('will-navigate', (event, url) => {
      const current = mainWindow?.webContents.getURL() ?? '';
      if (url !== current) event.preventDefault();
    });

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      log.error(`渲染进程异常退出：${details.reason}`);
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });

    if (!app.isPackaged && process.env.ATLAS_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  };

  app.whenReady().then(() => {
    ensureDataStructure();
    // v1.5：崩溃/强退遗留的“识别中”状态在启动时如实复位，避免永久假进度。
    try {
      repairInterruptedNotebooks();
    } catch (error) {
      log.warn(`启动任务断点恢复失败：${String(error)}`);
    }
    registerMediaProtocol();
    registerIpc();
    ipcMain.handle(IPC.appIsShown, () => mainWindow?.isVisible() ?? false);
    createWindow();
    log.info(`ATLAS 启动 v${app.getVersion()} · 数据目录 ${dataPaths().root}`);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
