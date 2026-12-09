import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const FALLBACK_ROOT = 'E:\\ATLAS';

let cachedRoot: string | null = null;

/**
 * 数据根目录：
 * - 优先 ATLAS_HOME 环境变量（开发/测试用）
 * - 便携版：<根>\\01-程序\\ATLAS\\ATLAS.exe → 上两级
 * - 开发环境：固定 E:\\ATLAS
 */
export function resolveDataRoot(): string {
  if (cachedRoot) return cachedRoot;
  if (process.env.ATLAS_HOME) {
    cachedRoot = path.resolve(process.env.ATLAS_HOME);
    return cachedRoot;
  }
  if (app.isPackaged) {
    const exeDir = path.dirname(app.getPath('exe'));
    const candidate = path.resolve(exeDir, '..', '..');
    if (fs.existsSync(candidate) && path.basename(candidate).toUpperCase() === 'ATLAS') {
      cachedRoot = candidate;
      return cachedRoot;
    }
  }
  if (fs.existsSync(FALLBACK_ROOT)) {
    cachedRoot = FALLBACK_ROOT;
    return cachedRoot;
  }
  cachedRoot = app.getPath('userData');
  return cachedRoot;
}

export interface DataPaths {
  root: string;
  appDir: string;
  sourceDir: string;
  notebooksDir: string;
  dataDir: string;
  wordDir: string;
  mindmapDir: string;
  configDir: string;
  settingsFile: string;
  logDir: string;
  downloadDir: string;
  demoDir: string;
}

export function dataPaths(): DataPaths {
  const root = resolveDataRoot();
  return {
    root,
    appDir: path.join(root, '01-程序'),
    sourceDir: path.join(root, '02-源码'),
    dataDir: path.join(root, '03-数据'),
    notebooksDir: path.join(root, '03-数据', 'notebooks'),
    wordDir: path.join(root, '04-输出', 'Word'),
    mindmapDir: path.join(root, '04-输出', '思维导图'),
    configDir: path.join(root, '05-配置'),
    settingsFile: path.join(root, '05-配置', 'settings.json'),
    logDir: path.join(root, '06-日志'),
    downloadDir: path.join(root, '07-下载'),
    demoDir: path.join(root, '08-示例'),
  };
}

export function ensureDataStructure(): DataPaths {
  const p = dataPaths();
  for (const dir of [
    p.dataDir,
    p.notebooksDir,
    p.wordDir,
    p.mindmapDir,
    p.configDir,
    p.logDir,
    p.downloadDir,
    p.demoDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return p;
}

export function notebookDir(notebookId: string): string {
  return path.join(dataPaths().notebooksDir, notebookId);
}

export function notebookFile(notebookId: string): string {
  return path.join(notebookDir(notebookId), 'notebook.json');
}

export function notebookSubDir(notebookId: string, sub: string): string {
  return path.join(notebookDir(notebookId), sub);
}

/** 只允许访问数据根目录内部的文件，用于自定义协议与导出。 */
export function isInsideRoot(candidate: string): boolean {
  const root = path.resolve(dataPaths().root);
  const resolved = path.resolve(candidate);
  const rel = path.relative(root, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function sanitizeFilename(name: string, fallback = 'ATLAS 笔记'): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  return (cleaned || fallback).slice(0, 80);
}

/** 生成不覆盖已有文件的路径。 */
export function uniqueFilePath(dir: string, base: string, ext: string): string {
  fs.mkdirSync(dir, { recursive: true });
  let candidate = path.join(dir, `${base}${ext}`);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${index})${ext}`);
    index += 1;
    if (index > 999) break;
  }
  return candidate;
}
