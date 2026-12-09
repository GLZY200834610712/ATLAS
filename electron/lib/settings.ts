import { safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type {
  ApiSettings,
  AppearanceSettings,
  LlmProtocol,
  PublicSettings,
  SettingsPatch,
} from '../../shared/types';
import { dataPaths } from './paths';
import { log } from './logger';

interface SecretState {
  apiKeyEnc: string | null;
  apiKeyTail: string;
  plain: boolean;
  /** 本机备用加密：safeStorage 上下文变化时仍能取回密钥 */
  apiKeyFallback: string;
}

interface StoredSettings {
  version: number;
  api: ApiSettings;
  appearance: AppearanceSettings;
  secret: SecretState;
  onboardingDone: boolean;
}

const DEFAULT_API: ApiSettings = {
  provider: 'deepseek',
  protocol: 'openai',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash',
  visionModel: 'deepseek-flash',
  temperature: 0.15,
  maxTokens: 16384,
  jsonMode: true,
  concurrency: 3,
  timeoutSec: 180,
  // v1.5：统一 API 调度的保守默认值；旧 settings.json 缺这些字段时自动补齐。
  rpm: 60,
  tpm: 600_000,
  maxRetries: 2,
  cache: true,
};

function defaults(): StoredSettings {
  return {
    version: 1,
    api: { ...DEFAULT_API },
    appearance: { theme: 'auto', reduceMotion: false },
    secret: { apiKeyEnc: null, apiKeyTail: '', plain: false, apiKeyFallback: '' },
    onboardingDone: false,
  };
}

let cache: StoredSettings | null = null;
let keyCache: { fingerprint: string; key: string; error: string | null } | null = null;

function fallbackSecret(): Buffer {
  let username = 'atlas-user';
  try {
    username = os.userInfo().username;
  } catch {
    /* ignore */
  }
  return scryptSync(`atlas-local::${username}::${os.hostname()}`, 'atlas-salt-v1', 32);
}

function fallbackEncrypt(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', fallbackSecret(), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')}`;
}

function fallbackDecrypt(payload: string): string {
  if (!payload.startsWith('v1.')) throw new Error('未知的备用密钥格式');
  const raw = Buffer.from(payload.slice(3), 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', fallbackSecret(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function clampProtocol(value: unknown): LlmProtocol {
  return value === 'gemini' ? 'gemini' : 'openai';
}

function normalizeApi(base: ApiSettings, patch?: Partial<ApiSettings>): ApiSettings {
  const merged = { ...base, ...(patch ?? {}) };
  return {
    provider: String(merged.provider || 'custom').slice(0, 60),
    protocol: clampProtocol(merged.protocol),
    baseUrl: String(merged.baseUrl || '').trim().slice(0, 500),
    model: String(merged.model || '').trim().slice(0, 200),
    visionModel: String(merged.visionModel || merged.model || '').trim().slice(0, 200),
    temperature: Math.min(2, Math.max(0, Number(merged.temperature) || 0.15)),
    maxTokens: Math.min(32000, Math.max(512, Math.round(Number(merged.maxTokens) || 16384))),
    jsonMode: Boolean(merged.jsonMode),
    concurrency: Math.min(5, Math.max(1, Math.round(Number(merged.concurrency) || 3))),
    timeoutSec: Math.min(600, Math.max(20, Math.round(Number(merged.timeoutSec) || 180))),
    // v1.5：0 表示“不额外限制”，由服务商实际额度决定；这里只做保护上限。
    rpm: Math.min(6000, Math.max(0, Math.round(Number(merged.rpm ?? 60)))),
    tpm: Math.min(20_000_000, Math.max(0, Math.round(Number(merged.tpm ?? 600_000)))),
    maxRetries: Math.min(8, Math.max(0, Math.round(Number(merged.maxRetries ?? 2)))),
    cache: merged.cache !== false,
  };
}

function readFile(): StoredSettings {
  const file = dataPaths().settingsFile;
  try {
    if (!fs.existsSync(file)) return defaults();
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text) as Partial<StoredSettings> & {
      api?: Partial<ApiSettings>;
    };
    const base = defaults();
    return {
      version: 1,
      api: normalizeApi(base.api, raw.api),
      appearance: {
        theme: raw.appearance?.theme === 'light' || raw.appearance?.theme === 'dark' ? raw.appearance.theme : 'auto',
        reduceMotion: Boolean(raw.appearance?.reduceMotion),
      },
      secret: {
        apiKeyEnc: raw.secret?.apiKeyEnc ?? null,
        apiKeyTail: raw.secret?.apiKeyTail ?? '',
        plain: Boolean(raw.secret?.plain),
        apiKeyFallback: raw.secret?.apiKeyFallback ?? '',
      },
      onboardingDone: Boolean(raw.onboardingDone),
    };
  } catch (error) {
    log.warn(`读取设置失败，使用默认值：${String(error)}`);
    return defaults();
  }
}

function getStore(): StoredSettings {
  if (!cache) cache = readFile();
  return cache;
}

function writeStore(store: StoredSettings): void {
  const dir = dataPaths().configDir;
  fs.mkdirSync(dir, { recursive: true });
  const file = dataPaths().settingsFile;
  const tmp = path.join(dir, `.settings.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  cache = store;
  keyCache = null;
}

export function encryptApiKey(key: string): SecretState {
  const trimmed = key.trim();
  if (!trimmed) return { apiKeyEnc: null, apiKeyTail: '', plain: false, apiKeyFallback: '' };
  const tail = trimmed.slice(-4);
  const fallback = fallbackEncrypt(trimmed);
  try {
    if (safeStorage.isEncryptionAvailable()) {
      const encrypted = safeStorage.encryptString(trimmed);
      const roundtrip = safeStorage.decryptString(encrypted);
      if (roundtrip === trimmed) {
        return {
          apiKeyEnc: encrypted.toString('base64'),
          apiKeyTail: tail,
          plain: false,
          apiKeyFallback: fallback,
        };
      }
      log.warn('safeStorage 往返校验不一致，改用本机备用加密保存 API Key');
    }
  } catch (error) {
    log.warn(`safeStorage 加密失败，改用本机备用加密保存 API Key：${String(error)}`);
  }
  return {
    apiKeyEnc: fallback,
    apiKeyTail: tail,
    plain: true,
    apiKeyFallback: fallback,
  };
}

export function getApiKeyState(): { key: string; error: string | null; stored: boolean } {
  const secret = getStore().secret;
  if (!secret.apiKeyEnc) return { key: '', error: null, stored: false };
  const fingerprint = `${secret.apiKeyEnc}|${secret.apiKeyFallback}|${secret.plain}`;
  if (keyCache?.fingerprint === fingerprint) {
    return { key: keyCache.key, error: keyCache.error, stored: true };
  }
  let key = '';
  let error: string | null = null;
  try {
    const buffer = Buffer.from(secret.apiKeyEnc, 'base64');
    if (secret.plain) {
      key = secret.apiKeyEnc.startsWith('v1.')
        ? fallbackDecrypt(secret.apiKeyEnc)
        : buffer.toString('utf8');
    } else {
      key = safeStorage.decryptString(buffer);
    }
  } catch (cause) {
    error = `API Key 解密失败：${cause instanceof Error ? cause.message : String(cause)}`;
    try {
      if (secret.apiKeyFallback) {
        key = fallbackDecrypt(secret.apiKeyFallback);
        error = null;
        log.warn('safeStorage 解密失败，已使用本机备用加密读取 API Key');
      }
    } catch (fallbackCause) {
      error = `API Key 解密失败：${fallbackCause instanceof Error ? fallbackCause.message : String(fallbackCause)}`;
    }
    if (error) log.error(error);
  }
  keyCache = { fingerprint, key, error };
  return { key, error, stored: true };
}

export function getApiKey(): string {
  return getApiKeyState().key;
}

export function getApiSettings(): ApiSettings {
  return { ...getStore().api };
}

export function getAppearance(): AppearanceSettings {
  return { ...getStore().appearance };
}

export function isOnboardingDone(): boolean {
  return getStore().onboardingDone;
}

export function publicSettings(): PublicSettings {
  const store = getStore();
  const paths = dataPaths();
  const keyState = getApiKeyState();
  return {
    version: store.version,
    api: { ...store.api },
    appearance: { ...store.appearance },
    storage: {
      root: paths.root,
      exportWordDir: paths.wordDir,
      exportMindmapDir: paths.mindmapDir,
    },
    hasApiKey: Boolean(keyState.key),
    hasStoredKey: Boolean(store.secret.apiKeyEnc),
    apiKeyError: keyState.error,
    apiKeyPreview: store.secret.apiKeyTail,
    onboardingDone: store.onboardingDone,
  };
}

export function updateSettings(patch: SettingsPatch): PublicSettings {
  const store = getStore();
  const next: StoredSettings = {
    ...store,
    api: normalizeApi(store.api, patch.api),
    appearance: {
      ...store.appearance,
      ...(patch.appearance?.theme ? { theme: patch.appearance.theme } : {}),
      ...(patch.appearance && 'reduceMotion' in patch.appearance
        ? { reduceMotion: Boolean(patch.appearance.reduceMotion) }
        : {}),
    },
    onboardingDone: patch.onboardingDone ?? store.onboardingDone,
    secret: patch.apiKey !== undefined ? encryptApiKey(patch.apiKey ?? '') : store.secret,
  };
  writeStore(next);
  log.info('设置已更新');
  return publicSettings();
}

export function markOnboardingDone(): PublicSettings {
  return updateSettings({ onboardingDone: true });
}
