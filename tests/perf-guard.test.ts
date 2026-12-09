/**
 * v1.5 · 性能守卫与本地处理基准（离线、无 API）
 *
 * 目的：
 * - 证明扩容后（500 marks / 50 题 / 80 画书）纯本地解析仍在可接受耗时内；
 * - 记录 API 调度器、缓存 key、任务状态更新的本地开销；
 * - 与“升级前后真实 API 跑批耗时”区分：本测试只覆盖本地计算，真实跑批需要 API，
 *   不在自动化测试中消耗用户 token。
 */

import type { TestContext } from './helpers';
import { normalizeAnalysis } from '../electron/lib/normalize';
import { normalizeScopeMarks, resolveScope } from '../electron/lib/annotation-scope';
import { buildHierarchy } from '../shared/hierarchy';
import { ApiScheduler } from '../electron/lib/api-scheduler';
import { TaskStore } from '../electron/lib/task-core';
import { buildCacheKey } from '../electron/lib/analysis-cache';

function context() {
  return {
    notebook: { kind: 'stem', name: '性能测试', subject: 'math', bookName: '', analysisNote: '' } as any,
    sourceImageId: 'img-1',
    suggestedPage: 1,
  };
}

function makeQuestions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `q-${index}`,
    number: `${Math.floor(index / 4) + 1}.${(index % 4) + 1}`,
    original: `题目 ${index} 题干内容`,
    options: [],
    bbox: [
      0.04,
      Math.min(0.94, 0.02 + index * 0.004),
      0.9,
      Math.min(0.1, 0.004 * (index + 1) + 0.02),
    ] as [number, number, number, number],
    page: 1,
    sourceImageId: 'img-1',
    parentNumber: `${Math.floor(index / 4) + 1}.${(index % 4) + 1}`,
    subpart: null,
  }));
}

function elapsed(fn: () => unknown): { ms: number; result: unknown } {
  const started = performance.now();
  const result = fn();
  return { ms: performance.now() - started, result };
}

export default async function run(t: TestContext): Promise<void> {
  t.section('本地解析：扩容后的规模仍可接受');
  const questions = makeQuestions(200);
  const marks = Array.from({ length: 300 }, (_, index) => ({
    id: `m-${index}`,
    bbox: [0.05, 0.02 + (index % 180) * 0.005, 0.2, 0.02] as [number, number, number, number],
    targetNumber: `${Math.floor(index / 2) + 1}.${(index % 4) + 1}`,
    coverage: 'label' as const,
  }));

  const hierarchyBench = elapsed(() => buildHierarchy(questions, { parentScoring: 'joint' }));
  t.ok((hierarchyBench.result as any).nodes.length >= 200, '200 题层级节点完整');
  t.ok(hierarchyBench.ms < 1500, `200 题层级构建耗时 ${hierarchyBench.ms.toFixed(1)}ms < 1500ms`);

  const scopeBench = elapsed(() =>
    resolveScope({ questions, marks, questionFilter: 'marked_only' }),
  );
  const resolution = scopeBench.result as ReturnType<typeof resolveScope>;
  t.ok(resolution.entries.length >= 200, '200 题范围解析完整');
  t.ok(scopeBench.ms < 2500, `200 题 × 300 标记范围解析 ${scopeBench.ms.toFixed(1)}ms < 2500ms`);

  const raw = {
    questions: makeQuestions(50).map((question) => ({
      number: question.number,
      original: question.original,
      bbox: question.bbox,
      selected: true,
      mark_type: 'circle',
    })),
    marks: Array.from({ length: 500 }, (_, index) => ({
      id: `m${index}`,
      mark_type: 'circle',
      bbox: [0.1, 0.01 + (index % 200) * 0.004, 0.2, 0.02],
      target_number: `${index + 1}`,
      coverage: 'full',
    })),
    highlights: Array.from({ length: 80 }, (_, index) => ({
      text: `画书 ${index}`,
      bbox: [0.1, 0.01 + index * 0.01, 0.8, 0.05],
    })),
  };
  const normalizeBench = elapsed(() => normalizeAnalysis(raw as any, context() as any));
  const normalized = normalizeBench.result as ReturnType<typeof normalizeAnalysis>;
  t.eq(normalized.questions.length, 50, '50 题全部解析');
  t.eq(normalized.highlights.length, 80, '80 画书全部解析');
  t.eq(normalizeScopeMarks(raw.marks).length, 500, '500 marks 全部解析');
  t.ok(normalizeBench.ms < 300, `50 题 + 500 marks + 80 画书解析 ${normalizeBench.ms.toFixed(1)}ms < 300ms`);

  t.section('API 调度器本地开销');
  const scheduler = new ApiScheduler({ sleep: async () => undefined });
  scheduler.configure({ maxConcurrent: 8, rpm: 0, tpm: 0 });
  const schedulerBench = await (async () => {
    const started = performance.now();
    // 顺序获取/释放，避免 Promise.all 自己把并发槽占满造成等待。
    for (let index = 0; index < 200; index += 1) {
      const lease = await scheduler.acquire({ estTokens: 100 });
      lease.release(120);
    }
    return performance.now() - started;
  })();
  t.eq(scheduler.statsSnapshot().active, 0, '200 次请求全部释放，无并发泄漏');
  t.eq(scheduler.statsSnapshot().totalRequests, 200, '统计 200 次真实请求');
  t.ok(schedulerBench < 500, `200 次调度获取/释放 ${schedulerBench.toFixed(1)}ms < 500ms`);

  t.section('任务状态更新开销');
  const clock = { value: 1_000_000 };
  const store = new TaskStore(() => clock.value, 60_000);
  store.create({ jobId: 'perf', notebookId: 'nb', taskType: 'analyze', total: 100 });
  const storeBench = elapsed(() => {
    for (let index = 0; index < 5000; index += 1) {
      clock.value += 1;
      store.update('perf', { done: index % 100, message: `第 ${index} 次更新` });
    }
  });
  t.ok(storeBench.ms < 1000, `5000 次任务状态更新 ${storeBench.ms.toFixed(1)}ms < 1000ms`);
  t.eq(store.get('perf')?.done, 4999 % 100, '最后状态正确');

  t.section('缓存 key 计算开销');
  const options = {
    settings: {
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
    },
    apiKey: 'test',
    model: 'deepseek-flash',
    messages: {
      system: 'system prompt '.repeat(200),
      user: 'user prompt '.repeat(400),
      images: [
        { base64: 'a'.repeat(1_600_000), mime: 'image/jpeg' as const, width: 1200, height: 1600 },
        { base64: 'b'.repeat(1_600_000), mime: 'image/jpeg' as const, width: 1200, height: 1600 },
      ],
    },
  };
  const cacheBench = elapsed(() => buildCacheKey(options as any, 'perf-v1'));
  t.eq(String(cacheBench.result).length, 64, '缓存 key 为 64 位 sha256');
  t.ok(cacheBench.ms < 300, `2 张大图缓存 key 计算 ${cacheBench.ms.toFixed(1)}ms < 300ms`);
  const keyA = buildCacheKey(options as any, 'perf-v1');
  const keyB = buildCacheKey(options as any, 'perf-v2');
  t.neq(keyA, keyB, '提示词版本变化会生成不同 key（旧缓存自动失效）');
  const keyC = buildCacheKey(
    { ...options, messages: { ...options.messages, images: [] } } as any,
    'perf-v1',
  );
  t.neq(keyA, keyC, '图片内容变化会生成不同 key');

  t.note(
    `性能守卫：层级 ${hierarchyBench.ms.toFixed(1)}ms / 范围 ${scopeBench.ms.toFixed(1)}ms / ` +
      `normalize ${normalizeBench.ms.toFixed(1)}ms / 调度 ${schedulerBench.toFixed(1)}ms / ` +
      `状态更新 ${storeBench.ms.toFixed(1)}ms / 缓存key ${cacheBench.ms.toFixed(1)}ms`,
  );
}
