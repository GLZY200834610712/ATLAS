/**
 * v1.5 · 统一 API 调度器单元测试
 *
 * 覆盖：并发上限、FIFO、排队取消、RPM 令牌桶恢复、TPM 预扣/结算、
 * 指数退避 + 抖动 + Retry-After、统计计数、设置兼容。
 */

import type { TestContext } from './helpers';
import {
  ApiScheduler,
  computeBackoffMs,
  parseRetryAfterMs,
  schedulerConfigFromApiSettings,
  DEFAULT_SCHEDULER_CONFIG,
} from '../electron/lib/api-scheduler';

function fakeClock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
      return now;
    },
  };
}

export default async function run(t: TestContext): Promise<void> {
  t.section('指数退避：纯函数');
  const cfg = { retryBaseMs: 1000, retryMaxMs: 8000, jitterRatio: 0 };
  t.eq(computeBackoffMs(0, cfg), 1000, '第一次退避 = base');
  t.eq(computeBackoffMs(1, cfg), 2000, '第二次退避 = 2×base');
  t.eq(computeBackoffMs(2, cfg), 4000, '第三次退避 = 4×base');
  t.eq(computeBackoffMs(5, cfg), 8000, '退避不超过上限');
  const jittered = computeBackoffMs(0, { ...cfg, jitterRatio: 0.5 }, { random: () => 1 });
  t.eq(jittered, 1500, '抖动上限 +50%');
  const zeroJitter = computeBackoffMs(0, { ...cfg, jitterRatio: 0.5 }, { random: () => 0 });
  t.eq(zeroJitter, 1000, '抖动下限 +0%');
  const serverHint = computeBackoffMs(0, cfg, { retryAfterMs: 5000, random: () => 0 });
  t.eq(serverHint, 5000, '优先使用服务端 Retry-After');
  const clampHint = computeBackoffMs(0, cfg, { retryAfterMs: 999_999, random: () => 0 });
  t.eq(clampHint, 8000, 'Retry-After 也受上限约束');

  t.section('Retry-After 解析');
  t.eq(parseRetryAfterMs('3'), 3000, '秒数');
  t.eq(parseRetryAfterMs('0'), 0, '0 秒');
  t.eq(parseRetryAfterMs(null), null, '空值');
  t.eq(parseRetryAfterMs('not-a-date'), null, '非法值');
  const now = Date.now();
  const httpDate = new Date(now + 5000).toUTCString();
  const parsedDate = parseRetryAfterMs(httpDate, now);
  t.ok(parsedDate !== null && Math.abs(parsedDate - 5000) < 2000, 'HTTP 日期解析');

  t.section('并发上限与 FIFO');
  const clock = fakeClock();
  const scheduler = new ApiScheduler({ now: clock.now, sleep: async () => undefined });
  scheduler.configure({ maxConcurrent: 2, rpm: 0, tpm: 0, retryMax: 2 });
  const order: string[] = [];
  const leaseA = await scheduler.acquire({ label: 'a' });
  const leaseB = await scheduler.acquire({ label: 'b' });
  let cResolved = false;
  let dResolved = false;
  const cPromise = scheduler.acquire({ label: 'c' }).then((lease) => {
    cResolved = true;
    order.push('c');
    return lease;
  });
  const dPromise = scheduler.acquire({ label: 'd' }).then((lease) => {
    dResolved = true;
    order.push('d');
    return lease;
  });
  t.eq(scheduler.statsSnapshot().active, 2, '并发达到上限');
  t.eq(scheduler.statsSnapshot().queued, 2, '其余任务排队');
  t.ok(!cResolved, '排队任务未提前执行');
  leaseA.release();
  const leaseC = await cPromise;
  t.ok(cResolved, '释放后队列第一个任务执行（FIFO）');
  t.ok(!dResolved, '第二个排队任务仍在等待');
  leaseB.release();
  const leaseD = await dPromise;
  t.eq(order, ['c', 'd'], 'FIFO 顺序正确');
  leaseC.release();
  leaseD.release();
  t.eq(scheduler.statsSnapshot().active, 0, '全部释放后并发归零');
  t.eq(scheduler.statsSnapshot().totalRequests, 4, '统计真实请求数');

  t.section('排队中取消');
  const clock2 = fakeClock();
  const scheduler2 = new ApiScheduler({ now: clock2.now, sleep: async () => undefined });
  scheduler2.configure({ maxConcurrent: 1, rpm: 0, tpm: 0 });
  const hold = await scheduler2.acquire();
  const controller = new AbortController();
  const aborted = scheduler2.acquire({ signal: controller.signal });
  t.eq(scheduler2.statsSnapshot().queued, 1, '取消前在队列中');
  controller.abort();
  let abortError: unknown = null;
  try {
    await aborted;
  } catch (error) {
    abortError = error;
  }
  t.ok(abortError instanceof Error, '排队任务被取消');
  t.eq((abortError as Error).name, 'AbortError', '错误类型为 AbortError');
  t.eq(scheduler2.statsSnapshot().queued, 0, '取消后从队列移除');
  let alreadyAborted: unknown = null;
  try {
    await scheduler2.acquire({ signal: controller.signal });
  } catch (error) {
    alreadyAborted = error;
  }
  t.ok(alreadyAborted instanceof Error, '已取消的信号直接拒绝');
  hold.release();
  t.eq(scheduler2.statsSnapshot().active, 0, '释放后无泄漏');

  t.section('RPM 令牌桶：额度耗尽后等待回填');
  const clock3 = fakeClock();
  const scheduler3 = new ApiScheduler({ now: clock3.now, sleep: async () => undefined });
  scheduler3.configure({ maxConcurrent: 5, rpm: 2, tpm: 0 });
  const r1 = await scheduler3.acquire();
  const r2 = await scheduler3.acquire();
  let r3Resolved = false;
  const r3Promise = scheduler3.acquire().then((lease) => {
    r3Resolved = true;
    return lease;
  });
  t.ok(!r3Resolved, 'RPM 额度用完后第三个请求排队');
  // 推进 30 秒（2 RPM = 每 30 秒回填 1 个令牌），释放一个槽触发 pump。
  clock3.advance(30_000);
  r1.release();
  const r3 = await r3Promise;
  t.ok(r3Resolved, '令牌回填后继续执行');
  r2.release();
  r3.release();

  t.section('TPM 预扣与结算');
  const clock4 = fakeClock();
  const scheduler4 = new ApiScheduler({ now: clock4.now, sleep: async () => undefined });
  scheduler4.configure({ maxConcurrent: 8, rpm: 0, tpm: 1200 });
  const t1 = await scheduler4.acquire({ estTokens: 600 });
  const t2 = await scheduler4.acquire({ estTokens: 600 });
  let t3Resolved = false;
  const t3Promise = scheduler4.acquire({ estTokens: 600 }).then((lease) => {
    t3Resolved = true;
    return lease;
  });
  t.ok(!t3Resolved, 'TPM 额度不足时排队');
  // 实际用量远小于预估 → 结算后退还额度，第三个请求可以继续。
  t1.release(100);
  t2.release(100);
  const t3 = await t3Promise;
  t.ok(t3Resolved, '结算后额度恢复');
  t3.release(0);

  t.section('限流统计与配置兼容');
  const clock5 = fakeClock();
  const scheduler5 = new ApiScheduler({ now: clock5.now, sleep: async () => undefined });
  const wait1 = scheduler5.noteRateLimit(0, 2000);
  const wait2 = scheduler5.noteRateLimit(1, null);
  t.ok(wait1 >= 2000 && wait1 <= 2400, '首次 429 使用 Retry-After（含默认 20% 抖动）');
  t.ok(wait2 > 0, '第二次 429 有退避时间');
  t.eq(scheduler5.statsSnapshot().rateLimitHits, 2, '统计限流次数');
  t.eq(scheduler5.statsSnapshot().retries, 2, '统计重试次数');

  const defaults = schedulerConfigFromApiSettings({ concurrency: 3 });
  t.eq(defaults.maxConcurrent, 3, '旧设置只有 concurrency 时并发沿用');
  t.eq(defaults.rpm, DEFAULT_SCHEDULER_CONFIG.rpm, '旧设置缺 rpm 时用默认值');
  t.eq(defaults.tpm, DEFAULT_SCHEDULER_CONFIG.tpm, '旧设置缺 tpm 时用默认值');
  t.eq(defaults.retryMax, DEFAULT_SCHEDULER_CONFIG.retryMax, '旧设置缺重试时用默认值');
  const custom = schedulerConfigFromApiSettings({ concurrency: 99, rpm: 0, tpm: 100, maxRetries: 5 });
  t.eq(custom.maxConcurrent, 5, '并发上限钳制到 5');
  t.eq(custom.rpm, 0, 'rpm=0 表示不额外限制');
  t.eq(custom.retryMax, 5, '自定义重试次数');
  scheduler5.reset();
  t.eq(scheduler5.statsSnapshot().active, 0, 'reset 后无活跃请求');
}
