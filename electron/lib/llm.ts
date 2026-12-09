import type { ApiSettings, TestConnectionResult } from '../../shared/types';
import type { ModelImage } from './images';
import { log } from './logger';
import { PROMPT_VERSION } from '../../shared/versions';
import {
  ApiScheduler,
  parseRetryAfterMs,
  schedulerConfigFromApiSettings,
  type SchedulerLease,
} from './api-scheduler';
import {
  buildCacheKey,
  estimatePromptTokens,
  getCachedChat,
  putCachedChat,
} from './analysis-cache';
import { currentTaskSignal, reportRateLimitResume, reportRateLimitWait } from './task-center';

export class LlmError extends Error {
  readonly status: number | null;
  readonly hint: string | null;

  constructor(message: string, status: number | null = null, hint: string | null = null) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.hint = hint;
  }
}

export interface ChatMessage {
  system: string;
  user: string;
  images?: ModelImage[];
}

export interface ChatOptions {
  settings: ApiSettings;
  apiKey: string;
  model: string;
  messages: ChatMessage;
  jsonMode?: boolean;
  temperature?: number;
  maxTokens?: number;
  /** 覆盖默认推理强度；截图定位/校验可设为 none 以降低延迟 */
  reasoningEffort?: string;
  signal?: AbortSignal;
  /** 提示词/调用结构版本：参与缓存 key，版本变化会自动失效旧缓存。 */
  promptVersion?: string;
  /** 禁止使用缓存（连接测试等）。 */
  noCache?: boolean;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResult {
  text: string;
  usage: Usage;
  model: string;
  /** true = 来自本地缓存（没有产生真实请求）。 */
  cached?: boolean;
}

const DEFAULT_TIMEOUT_SEC = 180;

/**
 * 全进程唯一调度器：所有模型请求（整页识别 / 截图恢复 / 方向回退 / 划线 OCR / 导图）
 * 都经过同一队列，保证并发、RPM/TPM 与 429 退避是全局统一的。
 */
const scheduler = new ApiScheduler();

export function getApiScheduler(): ApiScheduler {
  return scheduler;
}

/** 用当前 API 设置刷新调度参数（每次 chat 前调用，开销极小）。 */
export function configureApiScheduler(settings: ApiSettings): void {
  scheduler.configure(schedulerConfigFromApiSettings(settings));
}

/** 调度器真实统计（诊断/任务状态用）。 */
export function apiSchedulerStats() {
  return scheduler.statsSnapshot();
}

function assertConfigured(settings: ApiSettings, apiKey: string): void {
  if (!apiKey.trim()) {
    throw new LlmError('尚未配置 API Key', null, '打开「设置 → 模型服务」，填入任意 OpenAI 兼容接口的 API Key。');
  }
  if (!settings.baseUrl.trim()) {
    throw new LlmError('尚未填写 API Base URL', null, 'Base URL 示例：https://api.openai.com/v1');
  }
}

function openAiEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new LlmError('API Base URL 为空');
  if (base.endsWith('/chat/completions')) return base;
  if (/\/v\d+[a-z]*$/i.test(base) || /compatible-mode\/v\d+$/i.test(base)) {
    return `${base}/chat/completions`;
  }
  return `${base}/v1/chat/completions`;
}

function geminiEndpoint(baseUrl: string, model: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new LlmError('API Base URL 为空');
  if (/:(generateContent|streamGenerateContent)$/i.test(base)) return base;
  const cleanModel = model.trim().replace(/^models\//, '');
  return `${base}/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

function redact(text: string, apiKey: string): string {
  let output = text;
  if (apiKey && apiKey.length > 6) {
    output = output.split(apiKey).join('[已隐藏 API Key]');
  }
  return output.length > 600 ? `${output.slice(0, 600)}…` : output;
}

function httpHint(status: number): string {
  switch (status) {
    case 400:
      return '请求参数被拒绝：检查模型名是否支持图片输入、Base URL 是否包含 /v1。';
    case 401:
      return '身份验证失败，请检查 API Key 是否正确。';
    case 403:
      return '账户或模型没有权限，请确认已开通该模型。';
    case 404:
      return '接口或模型不存在：检查 Base URL 与模型名称。';
    case 413:
      return '请求体过大：可以降低并发或拆分图片。';
    case 429:
      return '触发限流或额度不足，请稍后再试。';
    case 500:
    case 502:
    case 503:
    case 504:
      return '模型服务暂时不可用，请稍后重试。';
    default:
      return '';
  }
}

function friendlyNetworkError(error: unknown): LlmError {
  const message = error instanceof Error ? error.message : String(error);
  if (/aborted|AbortError/i.test(message)) return new LlmError('请求已取消', null, null);
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(message)) {
    return new LlmError('无法解析 API 域名，请检查网络或 Base URL。', null, message);
  }
  if (/ECONNREFUSED|ECONNRESET|socket hang up|fetch failed/i.test(message)) {
    return new LlmError('无法连接模型服务，可能是网络被拦截或 Base URL 错误。', null, message);
  }
  if (/certificate|self-signed/i.test(message)) {
    return new LlmError('HTTPS 证书校验失败，请检查代理设置。', null, message);
  }
  if (/timeout|timed out/i.test(message)) {
    return new LlmError('模型响应超时，可以在设置里调大超时时间。', null, message);
  }
  return new LlmError(`请求失败：${message}`, null, null);
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cancel: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
    timedOut: () => timedOut,
  };
}

function readOpenAiText(payload: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = payload as any;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => {
        const item = part as { text?: string; content?: string };
        return item?.text ?? item?.content ?? '';
      })
      .join('')
      .trim();
  }
  if (typeof data?.choices?.[0]?.text === 'string') return data.choices[0].text;
  return '';
}

function readGeminiText(payload: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = payload as any;
  const parts = data?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    return parts
      .map((part: { text?: string }) => part?.text ?? '')
      .join('')
      .trim();
  }
  return '';
}

function openAiBody(
  options: ChatOptions,
  imageParts: string[],
  attempts: { stripJson: boolean; maxKey: string; noTemperature: boolean; noReasoning: boolean },
): Record<string, unknown> {
  const content: unknown[] = [{ type: 'text', text: options.messages.user }];
  for (const url of imageParts) content.push({ type: 'image_url', image_url: { url } });
  const body: Record<string, unknown> = {
    model: options.model,
    messages: [
      { role: 'system', content: options.messages.system },
      { role: 'user', content },
    ],
    temperature: options.temperature ?? options.settings.temperature,
    [attempts.maxKey]: options.maxTokens ?? options.settings.maxTokens,
  };
  if (attempts.noTemperature) delete body.temperature;
  const isDeepSeek =
    /deepseek/i.test(options.model) || /deepseek/i.test(options.settings.provider || '');
  if (isDeepSeek && !attempts.noReasoning) {
    // DeepSeek 的视觉模型默认推理非常长，限制为 low，避免整页题目还没输出就被截断
    body.reasoning_effort = options.reasoningEffort || 'low';
  }
  if (options.jsonMode !== false && !attempts.stripJson) {
    body.response_format = { type: 'json_object' };
  }
  return body;
}

async function requestOpenAi(options: ChatOptions, apiKey: string): Promise<ChatResult> {
  const endpoint = openAiEndpoint(options.settings.baseUrl);
  const imageParts = (options.messages.images ?? []).map((image) => `data:${image.mime};base64,${image.base64}`);
  const attemptConfig = {
    stripJson: false,
    maxKey: 'max_tokens',
    noTemperature: false,
    noReasoning: false,
  };
  const timeoutMs = (options.settings.timeoutSec || DEFAULT_TIMEOUT_SEC) * 1000;
  const retryMax = scheduler.getConfig().retryMax;
  const maxAttempts = retryMax + 1;
  const estTokens = estimatePromptTokens(options);
  let lastError: LlmError | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const { signal, cancel, timedOut } = combineSignals(options.signal, timeoutMs);
    let lease: SchedulerLease | null = null;
    let actualTokens: number | undefined;
    try {
      try {
        lease = await scheduler.acquire({
          estTokens,
          signal: options.signal,
          label: `openai:${options.model}`,
        });
      } catch (error) {
        cancel();
        if (error instanceof Error && error.name === 'AbortError') {
          throw new LlmError('请求已取消', null, null);
        }
        throw friendlyNetworkError(error);
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(openAiBody(options, imageParts, attemptConfig)),
        signal,
      });
      const rawText = await response.text();
      if (!response.ok) {
        const status = response.status;
        const body = redact(rawText, apiKey);
        const hint = httpHint(status);
        // 针对部分兼容接口不支持 response_format / max_tokens / temperature 的自动降级
        if (status === 400) {
          if (!attemptConfig.stripJson && /response_format|json_schema|json_object/i.test(body)) {
            attemptConfig.stripJson = true;
            log.warn('接口不接受 response_format，已自动改用提示词约束 JSON');
            continue;
          }
          if (attemptConfig.maxKey === 'max_tokens' && /max_tokens|max_completion_tokens/i.test(body)) {
            attemptConfig.maxKey = 'max_completion_tokens';
            continue;
          }
          if (!attemptConfig.noTemperature && /temperature/i.test(body)) {
            attemptConfig.noTemperature = true;
            continue;
          }
          if (!attemptConfig.noReasoning && /reasoning_effort/i.test(body)) {
            attemptConfig.noReasoning = true;
            continue;
          }
        }
        if (status === 429 || status >= 500) {
          lastError = new LlmError(`模型服务返回 ${status}`, status, hint);
          if (attempt < retryMax) {
            const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
            const waitMs = scheduler.noteRateLimit(attempt, retryAfterMs);
            // 退避期间先释放并发槽，避免占着位置空等。
            lease?.release();
            lease = null;
            const hits = scheduler.statsSnapshot().rateLimitHits;
            reportRateLimitWait(waitMs, hits);
            log.warn(
              `模型服务 ${status}，第 ${attempt + 1}/${retryMax} 次退避 ${waitMs}ms 后重试（优先 Retry-After ${retryAfterMs ?? '无'}）`,
            );
            try {
              await scheduler.wait(waitMs, options.signal);
            } catch (waitError) {
              cancel();
              throw waitError instanceof Error && waitError.name === 'AbortError'
                ? new LlmError('请求已取消', null, null)
                : waitError;
            }
            reportRateLimitResume();
            cancel();
            continue;
          }
        }
        throw new LlmError(`模型服务返回 ${status}：${body}`, status, hint);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new LlmError(`模型返回了无法解析的响应：${redact(rawText, apiKey)}`);
      }
      const text = readOpenAiText(payload);
      if (!text) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const refusal = (payload as any)?.choices?.[0]?.message?.refusal;
        throw new LlmError(refusal ? `模型拒绝了请求：${refusal}` : '模型返回了空内容');
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const usage = (payload as any)?.usage ?? {};
      const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
      const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
      actualTokens = promptTokens + completionTokens;
      return {
        text,
        usage: {
          promptTokens,
          completionTokens,
        },
        model: options.model,
      };
    } catch (error) {
      if (error instanceof LlmError && error.status === 401) throw error;
      if (error instanceof LlmError) throw error;
      const wrapped = timedOut()
        ? new LlmError('模型响应超时，可以在设置里调大超时时间。')
        : friendlyNetworkError(error);
      lastError = wrapped;
      if (attempt < retryMax && !/取消/.test(wrapped.message)) {
        scheduler.noteServerError();
        lease?.release();
        lease = null;
        const waitMs = scheduler.noteRateLimit(attempt, null);
        reportRateLimitWait(waitMs, scheduler.statsSnapshot().rateLimitHits);
        try {
          await scheduler.wait(waitMs, options.signal);
        } catch {
          /* 取消时直接走上面的错误 */
        }
        reportRateLimitResume();
        cancel();
        continue;
      }
      throw wrapped;
    } finally {
      cancel();
      lease?.release(actualTokens);
    }
  }
  throw lastError ?? new LlmError('模型请求失败');
}

async function requestGemini(options: ChatOptions, apiKey: string): Promise<ChatResult> {
  const endpoint = geminiEndpoint(options.settings.baseUrl, options.model);
  const parts: unknown[] = [{ text: options.messages.user }];
  for (const image of options.messages.images ?? []) {
    parts.push({ inline_data: { mime_type: image.mime, data: image.base64 } });
  }
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: options.messages.system }] },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: options.temperature ?? options.settings.temperature,
      maxOutputTokens: options.maxTokens ?? options.settings.maxTokens,
      ...(options.jsonMode !== false ? { responseMimeType: 'application/json' } : {}),
    },
  };
  const timeoutMs = (options.settings.timeoutSec || DEFAULT_TIMEOUT_SEC) * 1000;
  const retryMax = scheduler.getConfig().retryMax;
  const maxAttempts = retryMax + 1;
  const estTokens = estimatePromptTokens(options);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const { signal, cancel, timedOut } = combineSignals(options.signal, timeoutMs);
    let lease: SchedulerLease | null = null;
    let actualTokens: number | undefined;
    try {
      try {
        lease = await scheduler.acquire({
          estTokens,
          signal: options.signal,
          label: `gemini:${options.model}`,
        });
      } catch (error) {
        cancel();
        if (error instanceof Error && error.name === 'AbortError') {
          throw new LlmError('请求已取消', null, null);
        }
        throw friendlyNetworkError(error);
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal,
      });
      const rawText = await response.text();
      if (!response.ok) {
        const status = response.status;
        const detail = redact(rawText, apiKey);
        if (status === 429 || status >= 500) {
          if (attempt < retryMax) {
            const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
            const waitMs = scheduler.noteRateLimit(attempt, retryAfterMs);
            lease?.release();
            lease = null;
            reportRateLimitWait(waitMs, scheduler.statsSnapshot().rateLimitHits);
            try {
              await scheduler.wait(waitMs, options.signal);
            } catch (waitError) {
              cancel();
              throw waitError instanceof Error && waitError.name === 'AbortError'
                ? new LlmError('请求已取消', null, null)
                : waitError;
            }
            reportRateLimitResume();
            cancel();
            continue;
          }
        }
        throw new LlmError(`模型服务返回 ${status}：${detail}`, status, httpHint(status));
      }
      const payload = JSON.parse(rawText) as unknown;
      const text = readGeminiText(payload);
      if (!text) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const block = (payload as any)?.promptFeedback?.blockReason;
        throw new LlmError(block ? `请求被 Gemini 安全策略拦截：${block}` : 'Gemini 返回了空内容');
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const usage = (payload as any)?.usageMetadata ?? {};
      const promptTokens = Number(usage.promptTokenCount ?? 0) || 0;
      const completionTokens = Number(usage.candidatesTokenCount ?? 0) || 0;
      actualTokens = promptTokens + completionTokens;
      return {
        text,
        usage: {
          promptTokens,
          completionTokens,
        },
        model: options.model,
      };
    } catch (error) {
      if (error instanceof LlmError) {
        if (error.status === 429 || (error.status !== null && error.status >= 500)) {
          if (attempt < retryMax) {
            scheduler.noteServerError();
            lease?.release();
            lease = null;
            const waitMs = scheduler.noteRateLimit(attempt, null);
            reportRateLimitWait(waitMs, scheduler.statsSnapshot().rateLimitHits);
            try {
              await scheduler.wait(waitMs, options.signal);
            } catch {
              /* 取消 */
            }
            reportRateLimitResume();
            cancel();
            continue;
          }
        }
        throw error;
      }
      if (attempt < retryMax) {
        scheduler.noteServerError();
        lease?.release();
        lease = null;
        const waitMs = scheduler.noteRateLimit(attempt, null);
        reportRateLimitWait(waitMs, scheduler.statsSnapshot().rateLimitHits);
        try {
          await scheduler.wait(waitMs, options.signal);
        } catch {
          /* 取消 */
        }
        reportRateLimitResume();
        cancel();
        continue;
      }
      throw timedOut() ? new LlmError('Gemini 响应超时') : friendlyNetworkError(error);
    } finally {
      cancel();
      lease?.release(actualTokens);
    }
  }
  throw new LlmError('Gemini 请求失败');
}

export async function chat(options: ChatOptions, apiKey: string): Promise<ChatResult> {
  assertConfigured(options.settings, apiKey);
  if (!options.model.trim()) throw new LlmError('没有填写模型名称', null, '在设置中填写支持图片输入的模型名。');
  configureApiScheduler(options.settings);
  const promptVersion = options.promptVersion ?? PROMPT_VERSION;
  const cacheEnabled = options.noCache !== true && options.settings.cache !== false;
  const cacheKey = cacheEnabled ? buildCacheKey(options, promptVersion) : null;
  if (cacheKey) {
    const hit = getCachedChat(cacheKey, {
      model: options.model,
      baseUrl: options.settings.baseUrl,
      promptVersion,
    });
    if (hit) {
      log.info(`LLM 缓存命中：${options.model}（避免一次重复请求）`);
      return hit;
    }
  }
  // 任务上下文里的取消信号自动透传：cancelJob 能真正中断在途请求。
  const signal = options.signal ?? currentTaskSignal() ?? undefined;
  const effective: ChatOptions = signal && signal !== options.signal ? { ...options, signal } : options;
  const startedAt = Date.now();
  let result: ChatResult;
  try {
    result =
      options.settings.protocol === 'gemini'
        ? await requestGemini(effective, apiKey)
        : await requestOpenAi(effective, apiKey);
  } catch (error) {
    scheduler.noteError(error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (cacheKey) {
    putCachedChat(cacheKey, result, {
      model: options.model,
      baseUrl: options.settings.baseUrl,
      promptVersion,
    });
  }
  log.info(
    `LLM 调用：${options.model} 耗时 ${Date.now() - startedAt}ms，` +
      `prompt=${result.usage.promptTokens} completion=${result.usage.completionTokens}` +
      `${cacheKey ? '（已写入缓存）' : ''}`,
  );
  return result;
}

export async function testConnection(
  settings: ApiSettings,
  apiKey: string,
): Promise<TestConnectionResult> {
  const started = Date.now();
  try {
    const result = await chat(
      {
        settings,
        apiKey,
        model: settings.model || settings.visionModel,
        messages: {
          system: '你是一个连接测试助手。请只回复两个字符：OK。',
          user: 'ping',
        },
        jsonMode: false,
        temperature: 0,
        // 推理型视觉模型会先消耗 reasoning tokens，过小的上限会导致 content 为空
        maxTokens: 1024,
        // 连接测试必须真实请求，不能读缓存。
        noCache: true,
      },
      apiKey,
    );
    return {
      ok: true,
      latencyMs: Date.now() - started,
      model: result.model,
      reply: result.text.trim().slice(0, 80),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = error instanceof LlmError ? error.hint : null;
    return { ok: false, error: hint ? `${message}\n${hint}` : message };
  }
}
