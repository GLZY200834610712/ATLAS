import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  process.env.ATLAS_ELECTRON,
  'E:\\ATLAS\\07-下载\\electron-v38.8.6-win32-x64\\electron.exe',
  'E:\\ATLAS\\01-程序\\ATLAS\\ATLAS.exe',
  'E:\\DSH-Home\\dsh-build\\electron test space\\electron.exe',
].filter(Boolean);

const electron = candidates.find((p) => p && fs.existsSync(p));
if (!electron) {
  console.error('[atlas] 找不到 Electron 运行时，请设置 ATLAS_ELECTRON');
  process.exit(1);
}

const args = [root];
if (process.env.ATLAS_DEV_URL) args.push('--dev');

const env = { ...process.env, ATLAS_DEV: process.env.ATLAS_DEV_URL ? '1' : '0' };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, args, {
  stdio: 'inherit',
  env,
});
child.on('exit', (code) => process.exit(code ?? 0));
