import fs from 'node:fs';
import path from 'node:path';
import { dataPaths } from './paths';

let ready = false;
let logFile = '';
const MAX_BYTES = 3 * 1024 * 1024;

function ensure(): void {
  if (ready) return;
  try {
    const dir = dataPaths().logDir;
    fs.mkdirSync(dir, { recursive: true });
    const date = new Date().toISOString().slice(0, 10);
    logFile = path.join(dir, `atlas-${date}.log`);
    ready = true;
  } catch {
    ready = false;
  }
}

function write(level: string, message: string): void {
  const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
  if (level === 'ERROR') console.error(line.trim());
  else if (level === 'WARN') console.warn(line.trim());
  else console.log(line.trim());
  try {
    ensure();
    if (!logFile) return;
    const stat = fs.existsSync(logFile) ? fs.statSync(logFile) : null;
    if (stat && stat.size > MAX_BYTES) {
      fs.renameSync(logFile, `${logFile}.1`);
    }
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    /* 日志失败不影响主流程 */
  }
}

export const log = {
  info(message: string): void {
    write('INFO', message);
  },
  warn(message: string): void {
    write('WARN', message);
  },
  error(message: string): void {
    write('ERROR', message);
  },
};
