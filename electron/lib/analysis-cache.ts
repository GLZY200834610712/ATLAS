/**
 * ATLAS v1.5 · 识别结果缓存（按请求内容哈希）
 *
 * 目的（对应升级要求 6.3）：
 * - 相同原图 + 相同模型 + 相同提示词版本 + 相同参数，直接复用上一次成功结果；
 * - 缓存有明确版本与失效规则：schema 版本、提示词版本、模型/接口变化、TTL；
 * - 只缓存成功响应，不缓存错误；
 * - 缓存目录放在 05-配置/缓存（不写 03-数据，避免影响用户数据只读验收）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChatResult, ChatOptions, Usage } from './llm';
import { dataPaths } from './paths';
import { log } from './logger';

/** 缓存文件结构版本：结构变化时 +1，旧缓存整体失效。 */
export const CACHE_SCHEMA_VERSION = 2;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 4000;

interface CacheEntry {
  schema: number;
  createdAt: number;
  model: string;
  baseUrl: string;
  promptVersion: string;
  text: string;
  usage: Usage;
}

export interface CacheStats {
  hits: number;
  misses: number;
  writes: number;
  errors: number;
}

const stats: CacheStats = { hits: 0, misses: 0, writes: 0, errors: 0 };
let cleanupDone = false;

function cacheDir(): string {
  return path.join(dataPaths().configDir, '缓存', 'llm');
}

function entryPath(key: string): string {
  return path.join(cacheDir(), key.slice(0, 2), `${key}.json`);
}

/** 计算稳定缓存 key：模型/接口/提示词版本/文本/图片/参数全部参与。 */
export function buildCacheKey(
  options: ChatOptions,
  promptVersion: string,
): string {
  const hash = crypto.createHash('sha256');
  const settings = options.settings;
  const parts = [
    `schema:${CACHE_SCHEMA_VERSION}`,
    `prompt:${promptVersion}`,
    `protocol:${settings.protocol}`,
    `base:${settings.baseUrl}`,
    `model:${options.model}`,
    `json:${options.jsonMode === false ? 0 : 1}`,
    `temperature:${options.temperature ?? settings.temperature}`,
    `maxTokens:${options.maxTokens ?? settings.maxTokens}`,
    `reasoning:${options.reasoningEffort ?? ''}`,
    `system:${options.messages.system}`,
    `user:${options.messages.user}`,
  ];
  hash.update(parts.join('\u0000'));
  for (const image of options.messages.images ?? []) {
    const imageHash = crypto.createHash('sha256').update(image.base64).digest('hex');
    hash.update(`|img:${image.mime}:${image.width}x${image.height}:${imageHash}`);
  }
  return hash.digest('hex');
}

function ensureCleanup(): void {
  if (cleanupDone) return;
  cleanupDone = true;
  try {
    const dir = cacheDir();
    if (!fs.existsSync(dir)) return;
    const entries: Array<{ file: string; mtime: number }> = [];
    const walk = (folder: string) => {
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, item.name);
        if (item.isDirectory()) {
          walk(full);
        } else if (item.isFile() && item.name.endsWith('.json')) {
          try {
            entries.push({ file: full, mtime: fs.statSync(full).mtimeMs });
          } catch {
            /* ignore */
          }
        }
      }
    };
    walk(dir);
    const now = Date.now();
    let removed = 0;
    for (const entry of entries) {
      if (now - entry.mtime > DEFAULT_TTL_MS) {
        try {
          fs.rmSync(entry.file, { force: true });
          removed += 1;
        } catch {
          /* ignore */
        }
      }
    }
    if (entries.length - removed > MAX_ENTRIES) {
      const sorted = entries
        .filter((entry) => fs.existsSync(entry.file))
        .sort((left, right) => left.mtime - right.mtime);
      const overflow = sorted.length - MAX_ENTRIES;
      for (let index = 0; index < overflow; index += 1) {
        try {
          fs.rmSync(sorted[index].file, { force: true });
          removed += 1;
        } catch {
          /* ignore */
        }
      }
    }
    if (removed > 0) log.info(`LLM 缓存清理：移除 ${removed} 个过期/超量条目`);
  } catch (error) {
    log.warn(`LLM 缓存清理失败（不影响识别）：${String(error)}`);
  }
}

/** 命中缓存返回 ChatResult；未命中/过期/版本不符返回 null。 */
export function getCachedChat(
  key: string,
  expectations: { model: string; baseUrl: string; promptVersion: string },
): ChatResult | null {
  ensureCleanup();
  try {
    const file = entryPath(key);
    if (!fs.existsSync(file)) {
      stats.misses += 1;
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<CacheEntry>;
    if (
      raw.schema !== CACHE_SCHEMA_VERSION ||
      raw.model !== expectations.model ||
      raw.baseUrl !== expectations.baseUrl ||
      raw.promptVersion !== expectations.promptVersion ||
      typeof raw.text !== 'string' ||
      !raw.text
    ) {
      stats.misses += 1;
      return null;
    }
    if (typeof raw.createdAt === 'number' && Date.now() - raw.createdAt > DEFAULT_TTL_MS) {
      stats.misses += 1;
      return null;
    }
    stats.hits += 1;
    return {
      text: raw.text,
      model: expectations.model,
      usage: {
        promptTokens: Number(raw.usage?.promptTokens ?? 0) || 0,
        completionTokens: Number(raw.usage?.completionTokens ?? 0) || 0,
      },
      cached: true,
    };
  } catch {
    stats.errors += 1;
    return null;
  }
}

/** 写入成功结果（失败静默，不影响主流程）。 */
export function putCachedChat(
  key: string,
  result: ChatResult,
  expectations: { model: string; baseUrl: string; promptVersion: string },
): void {
  ensureCleanup();
  try {
    const file = entryPath(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const entry: CacheEntry = {
      schema: CACHE_SCHEMA_VERSION,
      createdAt: Date.now(),
      model: expectations.model,
      baseUrl: expectations.baseUrl,
      promptVersion: expectations.promptVersion,
      text: result.text,
      usage: result.usage,
    };
    fs.writeFileSync(file, JSON.stringify(entry), 'utf8');
    stats.writes += 1;
  } catch (error) {
    stats.errors += 1;
    log.warn(`LLM 缓存写入失败（不影响识别）：${String(error)}`);
  }
}

export function cacheStats(): CacheStats {
  return { ...stats };
}

export function resetCacheStatsForTest(): void {
  stats.hits = 0;
  stats.misses = 0;
  stats.writes = 0;
  stats.errors = 0;
  cleanupDone = false;
}

/** 粗略估算请求 token（用于 TPM 预扣）：每张图约 1600，文本按 3 字符/token。 */
export function estimatePromptTokens(options: ChatOptions): number {
  const images = (options.messages.images ?? []).length;
  const textLength =
    (options.messages.system?.length ?? 0) + (options.messages.user?.length ?? 0);
  return images * 1600 + Math.ceil(textLength / 3);
}
