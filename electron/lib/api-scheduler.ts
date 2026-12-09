/**
 * ATLAS v1.5 · 统一模型 API 调度器（纯逻辑，可注入时钟/随机数，离线可测）
 *
 * 目标（对应升级要求 6.4）：
 * - 全局并发上限（跨笔记本共享），不再由各模块各自起并发；
 * - RPM / TPM 连续令牌桶限速（0 表示不限）；
 * - 429/5xx 指数退避 + 随机抖动，优先使用服务端 Retry-After；
 * - 队列等待可被 AbortSignal 取消；
 * - 统计真实请求数、限流命中、重试次数与排队耗时，供日志/任务状态使用。
 *
 * 注意：调度器只负责“何时发请求”，不改变请求内容、模型、服务商。
 */

export interface ApiSchedulerConfig {
  /** 全局最大并发请求数（>=1）。 */
  maxConcurrent: number;
  /** 每分钟最大请求数；0 表示不限制。 */
  rpm: number;
  /** 每分钟最大 token 数（按估算预扣、响应后结算）；0 表示不限制。 */
  tpm: number;
  /** 额外重试次数（不含首次请求）。 */
  retryMax: number;
  /** 指数退避基数（毫秒）。 */
  retryBaseMs: number;
  /** 单次退避上限（毫秒）。 */
  retryMaxMs: number;
  /** 抖动比例 0~0.5。 */
  jitterRatio: number;
}

export const DEFAULT_SCHEDULER_CONFIG: ApiSchedulerConfig = {
  maxConcurrent: 3,
  rpm: 60,
  tpm: 600_000,
  retryMax: 2,
  retryBaseMs: 1200,
  retryMaxMs: 60_000,
  jitterRatio: 0.2,
};

export interface SchedulerDeps {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface AcquireOptions {
  /** 预估 token（用于 TPM 预扣）；缺省时按 0 处理。 */
  estTokens?: number;
  /** 排队/请求期间可取消。 */
  signal?: AbortSignal;
  label?: string;
}

export interface SchedulerLease {
  /** 释放并发槽位；actualTokens 用于按真实用量修正 TPM。 */
  release: (actualTokens?: number) => void;
}

export interface SchedulerStats {
  active: number;
  queued: number;
  totalRequests: number;
  rateLimitHits: number;
  retries: number;
  backoffMs: number;
  queuedMs: number;
  lastWaitMs: number;
  lastError: string | null;
}

export class SchedulerAbortError extends Error {
  readonly name = 'AbortError';
  constructor(message = '请求已取消') {
    super(message);
  }
}

interface Bucket {
  capacity: number;
  tokens: number;
  refillPerMs: number;
  lastAt: number;
}

interface Waiter {
  resolve: (lease: SchedulerLease) => void;
  reject: (error: Error) => void;
  estTokens: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  enqueuedAt: number;
  label?: string;
}

/** 纯函数：计算一次重试的等待时间（指数退避 + 抖动；优先 Retry-After）。 */
export function computeBackoffMs(
  attempt: number,
  config: Pick<ApiSchedulerConfig, 'retryBaseMs' | 'retryMaxMs' | 'jitterRatio'>,
  options: { retryAfterMs?: number | null; random?: () => number } = {},
): number {
  const random = options.random ?? Math.random;
  const base = Math.max(50, config.retryBaseMs);
  const cap = Math.max(base, config.retryMaxMs);
  const exponential = Math.min(cap, base * 2 ** Math.max(0, attempt));
  const serverHint =
    typeof options.retryAfterMs === 'number' && Number.isFinite(options.retryAfterMs)
      ? Math.max(0, Math.min(cap, options.retryAfterMs))
      : null;
  const baseDelay = serverHint != null ? Math.max(serverHint, base) : exponential;
  const jitter = baseDelay * Math.max(0, Math.min(0.5, config.jitterRatio)) * random();
  return Math.round(baseDelay + jitter);
}

/** 解析 Retry-After 响应头（秒数或 HTTP 日期）。 */
export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return null;
}

export class ApiScheduler {
  private config: ApiSchedulerConfig = { ...DEFAULT_SCHEDULER_CONFIG };
  private readonly deps: Required<SchedulerDeps>;
  private active = 0;
  private queue: Waiter[] = [];
  private requestBucket: Bucket = { capacity: Infinity, tokens: Infinity, refillPerMs: 0, lastAt: 0 };
  private tokenBucket: Bucket = { capacity: Infinity, tokens: Infinity, refillPerMs: 0, lastAt: 0 };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stats: SchedulerStats = {
    active: 0,
    queued: 0,
    totalRequests: 0,
    rateLimitHits: 0,
    retries: 0,
    backoffMs: 0,
    queuedMs: 0,
    lastWaitMs: 0,
    lastError: null,
  };

  constructor(deps: SchedulerDeps = {}) {
    this.deps = {
      now: deps.now ?? (() => Date.now()),
      sleep:
        deps.sleep ??
        ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))),
      random: deps.random ?? Math.random,
    };
    this.configure(DEFAULT_SCHEDULER_CONFIG);
  }

  configure(patch: Partial<ApiSchedulerConfig>): ApiSchedulerConfig {
    const merged = { ...this.config, ...sanitizeConfig(patch) };
    const changed =
      merged.maxConcurrent !== this.config.maxConcurrent ||
      merged.rpm !== this.config.rpm ||
      merged.tpm !== this.config.tpm;
    this.config = merged;
    if (changed) {
      this.rebuildBuckets();
      this.pump();
    }
    return { ...this.config };
  }

  getConfig(): ApiSchedulerConfig {
    return { ...this.config };
  }

  statsSnapshot(): SchedulerStats {
    return {
      ...this.stats,
      active: this.active,
      queued: this.queue.length,
    };
  }

  /** 排队获取一个并发槽 + 预扣请求/token 令牌。 */
  acquire(options: AcquireOptions = {}): Promise<SchedulerLease> {
    const signal = options.signal;
    if (signal?.aborted) return Promise.reject(new SchedulerAbortError());
    const estTokens = Math.max(0, Math.round(Number(options.estTokens) || 0));
    return new Promise<SchedulerLease>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        estTokens,
        signal,
        enqueuedAt: this.deps.now(),
        label: options.label,
        onAbort: undefined,
      };
      if (signal) {
        waiter.onAbort = () => {
          this.removeWaiter(waiter);
          reject(new SchedulerAbortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
      this.pump();
    });
  }

  /** 记录一次 429/5xx：返回建议等待毫秒数（并统计）。 */
  noteRateLimit(attempt: number, retryAfterMs?: number | null): number {
    this.stats.rateLimitHits += 1;
    this.stats.retries += 1;
    const wait = computeBackoffMs(attempt, this.config, {
      retryAfterMs: retryAfterMs ?? null,
      random: this.deps.random,
    });
    this.stats.backoffMs += wait;
    this.stats.lastWaitMs = wait;
    return wait;
  }

  noteServerError(): void {
    this.stats.retries += 1;
  }

  noteError(message: string): void {
    this.stats.lastError = message;
  }

  /** 等待指定毫秒（可被取消）。 */
  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return;
    if (signal?.aborted) throw new SchedulerAbortError();
    if (!signal) {
      await this.deps.sleep(ms);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new SchedulerAbortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private rebuildBuckets(): void {
    const now = this.deps.now();
    this.requestBucket = buildBucket(this.config.rpm, now);
    this.tokenBucket = buildBucket(this.config.tpm, now);
  }

  private refill(bucket: Bucket): void {
    const now = this.deps.now();
    if (bucket.capacity === Infinity) {
      bucket.tokens = Infinity;
      bucket.lastAt = now;
      return;
    }
    const elapsed = Math.max(0, now - bucket.lastAt);
    bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.refillPerMs);
    bucket.lastAt = now;
  }

  private canRun(estTokens: number): boolean {
    this.refill(this.requestBucket);
    this.refill(this.tokenBucket);
    if (this.active >= this.config.maxConcurrent) return false;
    if (this.config.rpm > 0 && this.requestBucket.tokens < 1) return false;
    if (this.config.tpm > 0 && this.tokenBucket.tokens < estTokens) return false;
    return true;
  }

  /** 计算下一次可重试的等待毫秒；-1 表示现在就可以。 */
  private nextAvailableDelay(estTokens: number): number {
    this.refill(this.requestBucket);
    this.refill(this.tokenBucket);
    if (this.active >= this.config.maxConcurrent) return 25;
    let delay = 0;
    if (this.config.rpm > 0 && this.requestBucket.tokens < 1) {
      const need = 1 - this.requestBucket.tokens;
      delay = Math.max(delay, Math.ceil(need / Math.max(1e-9, this.requestBucket.refillPerMs)));
    }
    if (this.config.tpm > 0 && this.tokenBucket.tokens < estTokens) {
      const need = estTokens - this.tokenBucket.tokens;
      delay = Math.max(delay, Math.ceil(need / Math.max(1e-9, this.tokenBucket.refillPerMs)));
    }
    return Math.max(10, Math.min(5_000, delay));
  }

  private pump(): void {
    while (this.queue.length) {
      const waiter = this.queue[0];
      if (!this.canRun(waiter.estTokens)) {
        this.scheduleNext();
        return;
      }
      this.queue.shift();
      this.consume(waiter.estTokens);
      this.active += 1;
      this.stats.totalRequests += 1;
      this.stats.queuedMs += Math.max(0, this.deps.now() - waiter.enqueuedAt);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      let released = false;
      waiter.resolve({
        release: (actualTokens?: number) => {
          if (released) return;
          released = true;
          this.active = Math.max(0, this.active - 1);
          if (typeof actualTokens === 'number' && Number.isFinite(actualTokens)) {
            this.settleTokens(Math.max(0, Math.round(actualTokens)) - waiter.estTokens);
          }
          this.pump();
        },
      });
    }
  }

  private consume(estTokens: number): void {
    if (this.config.rpm > 0) this.requestBucket.tokens = Math.max(0, this.requestBucket.tokens - 1);
    if (this.config.tpm > 0) this.tokenBucket.tokens = Math.max(0, this.tokenBucket.tokens - estTokens);
  }

  private settleTokens(delta: number): void {
    if (this.config.tpm <= 0 || delta === 0) return;
    this.refill(this.tokenBucket);
    // 实际用量超出预估时补扣；少于预估时退还，但不允许超过容量。
    this.tokenBucket.tokens = Math.max(
      -this.tokenBucket.capacity,
      Math.min(this.tokenBucket.capacity, this.tokenBucket.tokens - delta),
    );
  }

  private scheduleNext(): void {
    if (this.timer) return;
    const estTokens = this.queue[0]?.estTokens ?? 0;
    const delay = this.nextAvailableDelay(estTokens);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, delay);
    // Node 环境下不阻止进程退出。
    (this.timer as unknown as { unref?: () => void })?.unref?.();
  }

  private removeWaiter(waiter: Waiter): void {
    const index = this.queue.indexOf(waiter);
    if (index >= 0) this.queue.splice(index, 1);
  }

  /** 测试/退出用：清空队列和计时器。 */
  reset(): void {
    for (const waiter of this.queue) {
      waiter.reject(new SchedulerAbortError('调度器已重置'));
    }
    this.queue = [];
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.active = 0;
    this.rebuildBuckets();
  }
}

function buildBucket(perMinute: number, now: number): Bucket {
  const rate = Math.max(0, Number(perMinute) || 0);
  if (rate <= 0) return { capacity: Infinity, tokens: Infinity, refillPerMs: 0, lastAt: now };
  // capacity = 每分钟额度（允许一次性突发到一分钟额度），按毫秒连续回填。
  return {
    capacity: rate,
    tokens: rate,
    refillPerMs: rate / 60_000,
    lastAt: now,
  };
}

function sanitizeConfig(patch: Partial<ApiSchedulerConfig>): Partial<ApiSchedulerConfig> {
  const output: Partial<ApiSchedulerConfig> = {};
  if (patch.maxConcurrent != null) output.maxConcurrent = clampInt(patch.maxConcurrent, 1, 16);
  if (patch.rpm != null) output.rpm = clampInt(patch.rpm, 0, 6000);
  if (patch.tpm != null) output.tpm = clampInt(patch.tpm, 0, 20_000_000);
  if (patch.retryMax != null) output.retryMax = clampInt(patch.retryMax, 0, 8);
  if (patch.retryBaseMs != null) output.retryBaseMs = clampInt(patch.retryBaseMs, 50, 60_000);
  if (patch.retryMaxMs != null) output.retryMaxMs = clampInt(patch.retryMaxMs, 100, 600_000);
  if (patch.jitterRatio != null) {
    output.jitterRatio = Math.max(0, Math.min(0.5, Number(patch.jitterRatio) || 0));
  }
  return output;
}

function clampInt(value: unknown, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(Number(value) || 0)));
}

/** 从设置生成调度器配置（全部向后兼容：旧 settings 缺字段时用默认值）。 */
export function schedulerConfigFromApiSettings(api: {
  concurrency?: number;
  rpm?: number;
  tpm?: number;
  maxRetries?: number;
}): ApiSchedulerConfig {
  const concurrency = Math.max(1, Math.min(5, Math.round(Number(api.concurrency) || 3)));
  return {
    ...DEFAULT_SCHEDULER_CONFIG,
    maxConcurrent: concurrency,
    rpm: api.rpm != null ? Math.max(0, Math.round(Number(api.rpm))) : DEFAULT_SCHEDULER_CONFIG.rpm,
    tpm: api.tpm != null ? Math.max(0, Math.round(Number(api.tpm))) : DEFAULT_SCHEDULER_CONFIG.tpm,
    retryMax:
      api.maxRetries != null
        ? Math.max(0, Math.min(8, Math.round(Number(api.maxRetries))))
        : DEFAULT_SCHEDULER_CONFIG.retryMax,
  };
}
