import fs from 'node:fs';
import path from 'node:path';
import type { ExportResult, Notebook } from '../../shared/types';
import { sanitizeFilename, uniqueFilePath } from './paths';

export function saveMindmapPng(notebook: Notebook, dataUrl: string, outDir: string): ExportResult {
  const match = /^data:image\/png;base64,(.+)$/i.exec(dataUrl);
  if (!match) throw new Error('思维导图图片数据无效');
  const buffer = Buffer.from(match[1], 'base64');
  if (buffer.length < 1000) throw new Error('思维导图图片为空');
  fs.mkdirSync(outDir, { recursive: true });
  const base = `${sanitizeFilename(notebook.name)} 思维导图`;
  const target = uniqueFilePath(outDir, base, '.png');
  fs.writeFileSync(target, buffer);
  return { path: target, filename: path.basename(target), bytes: buffer.length };
}

export function saveMindmapSvg(notebook: Notebook, svg: string, outDir: string): ExportResult {
  if (!svg || !svg.includes('<svg')) throw new Error('思维导图 SVG 数据无效');
  fs.mkdirSync(outDir, { recursive: true });
  const base = `${sanitizeFilename(notebook.name)} 思维导图`;
  const target = uniqueFilePath(outDir, base, '.svg');
  const buffer = Buffer.from(svg, 'utf8');
  fs.writeFileSync(target, buffer);
  return { path: target, filename: path.basename(target), bytes: buffer.length };
}
