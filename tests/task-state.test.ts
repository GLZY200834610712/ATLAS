/**
 * v1.5 · 统一任务状态（Task Center）单元测试
 *
 * 覆盖：真实进度、阶段计时、限流等待/恢复、状态合并、多任务选择、保留策略、
 * 旧 JobEvent 兜底推导、断点恢复识别。
 */

import type { TestContext } from './helpers';
import { TaskStore, taskForNotebook, interruptedNotebookIds } from '../electron/lib/task-core';
import {
  TASK_STAGE_LABEL,
  formatDuration,
  isTaskActive,
  isTaskFinished,
  mergeTaskStatus,
  taskCounters,
  taskElapsedMs,
  taskFromJobEvent,
  taskPercent,
  taskStageLabel,
} from '../shared/task';
import type { JobEvent } from '../shared/types';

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
  t.section('真实进度：只有 total>0 才有百分比');
  t.eq(taskPercent({ total: 0, done: 0 }), null, 'total=0 时没有百分比');
  t.eq(taskPercent({ total: 10, done: 0 }), 0, '完成 0/10');
  t.eq(taskPercent({ total: 10, done: 5 }), 0.5, '完成 5/10');
  t.eq(taskPercent({ total: 4, done: 9 }), 1, '超出上限时钳制到 100%');
  t.eq(taskPercent({ total: Number.NaN, done: 1 }), null, '非法 total 不返回假进度');

  t.section('阶段文案与运行状态');
  t.eq(TASK_STAGE_LABEL.recognizing, '正在识别页面内容', '识别阶段文案');
  t.eq(TASK_STAGE_LABEL['rate-limit'], '正在等待接口限流恢复', '限流等待文案');
  t.eq(taskStageLabel({ stage: 'orienting', state: 'running' }), '正在校正图片方向', 'running 用真实阶段');
  t.eq(taskStageLabel({ stage: 'recognizing', state: 'waiting' }), '正在等待接口限流恢复', 'waiting 明确显示等待限流，不误报卡死');
  t.ok(isTaskActive({ state: 'starting' }), 'starting 属于活跃任务');
  t.ok(isTaskActive({ state: 'waiting' }), 'waiting 属于活跃任务');
  t.ok(!isTaskActive({ state: 'done' }), 'done 不是活跃任务');
  t.ok(isTaskFinished({ state: 'done' }), 'done 是结束任务');
  t.ok(isTaskFinished({ state: 'error' }), 'error 是结束任务');
  t.ok(isTaskFinished({ state: 'cancelled' }), 'cancelled 是结束任务');

  t.section('耗时格式化与计数');
  t.eq(formatDuration(500), '<1 秒', '亚秒');
  t.eq(formatDuration(59_000), '59 秒', '秒级');
  t.eq(formatDuration(61_000), '1 分 1 秒', '分钟级');
  t.eq(formatDuration(3_600_000 + 120_000), '1 小时 2 分', '小时级');
  const elapsed = taskElapsedMs({ startedAt: 1000, completedAt: 5000 });
  t.eq(elapsed, 4000, '已完成任务按完成时间计算');
  t.eq(taskCounters({ total: 10, done: 3, questions: 5, highlights: 2 } as any), ['3 / 10 张', '5 道题', '2 处画书'], '任务卡片真实计数');

  t.section('状态合并：部分更新不丢已有统计');
  const merged = mergeTaskStatus(
    {
      jobId: 'job-1',
      notebookId: 'nb',
      taskType: 'analyze',
      state: 'running',
      stage: 'recognizing',
      total: 10,
      done: 4,
      startedAt: 100,
      updatedAt: 200,
    },
    { jobId: 'job-1', stage: 'validating', message: '校验中' },
    300,
  );
  t.eq(merged.done, 4, 'partial update 保留 done');
  t.eq(merged.total, 10, 'partial update 保留 total');
  t.eq(merged.stage, 'validating', '更新阶段');
  t.eq(merged.updatedAt, 300, '更新 updatedAt');
  t.eq(merged.percent, 0.4, '重算百分比');

  t.section('TaskStore：创建 / 阶段计时 / 完成');
  const clock = fakeClock();
  const store = new TaskStore(clock.now, 60_000);
  const created = store.create({ jobId: 'j1', notebookId: 'nb1', taskType: 'analyze', total: 3 });
  t.eq(created.state, 'running', '新任务默认 running');
  t.eq(created.stage, 'preparing', '新任务默认 preparing');
  t.eq(created.percent, 0, '真实进度从 0 开始');
  clock.advance(1000);
  store.startStage('j1', 'orienting', { message: '校正方向' });
  clock.advance(2000);
  const afterStage = store.startStage('j1', 'recognizing', { message: '识别内容' });
  t.eq(afterStage?.stage, 'recognizing', '阶段切换');
  const timings = afterStage?.timings ?? [];
  t.eq(timings.length, 2, '两个阶段已计时');
  t.eq(timings[0].stage, 'preparing', '第一阶段 preparing');
  t.eq(timings[0].durationMs, 1000, '第一阶段真实耗时');
  t.eq(timings[1].stage, 'orienting', '第二阶段 orienting');
  t.eq(timings[1].durationMs, 2000, '第二阶段真实耗时');
  clock.advance(500);
  const done = store.finish('j1', 'done', { done: 3, total: 3, questions: 8 });
  t.eq(done?.state, 'done', '任务完成');
  t.eq(done?.stage, 'done', '完成阶段');
  t.eq(done?.percent, 1, '完成时 100%');
  t.ok(Boolean(done?.completedAt), '记录完成时间');
  t.eq(store.activeForNotebook('nb1').length, 0, '完成后不再算活跃');

  t.section('TaskStore：限流等待与恢复');
  const clock2 = fakeClock();
  const store2 = new TaskStore(clock2.now, 60_000);
  store2.create({ jobId: 'j2', notebookId: 'nb2', taskType: 'analyze', total: 5 });
  clock2.advance(1000);
  const waiting = store2.wait('j2', 1_030_000, 2);
  t.eq(waiting?.state, 'waiting', '进入等待');
  t.eq(waiting?.stage, 'rate-limit', '等待阶段');
  t.eq(waiting?.rateLimitHits, 2, '记录限流次数');
  t.ok((waiting?.waitUntil ?? 0) > clock2.now(), 'waitUntil 在未来');
  t.ok(isTaskActive(waiting!), '等待中的任务仍属于活跃');
  clock2.advance(30_000);
  const resumed = store2.resume('j2', 'recognizing');
  t.eq(resumed?.state, 'running', '限流恢复为 running');
  t.eq(resumed?.stage, 'recognizing', '恢复到真实阶段');
  t.eq(resumed?.waitUntil, undefined, '清除 waitUntil');

  t.section('TaskStore：多任务与保留策略');
  const clock3 = fakeClock();
  const store3 = new TaskStore(clock3.now, 10_000);
  store3.create({ jobId: 'a', notebookId: 'nb-a', taskType: 'analyze', total: 1 });
  store3.create({ jobId: 'b', notebookId: 'nb-b', taskType: 'mindmap', total: 0 });
  t.eq(store3.active().length, 2, '两个不同笔记本可同时运行');
  t.eq(taskForNotebook(store3.list(true).tasks, 'nb-a')?.jobId, 'a', '按笔记本取任务');
  t.eq(taskForNotebook(store3.list(true).tasks, 'nb-missing'), null, '没有任务时返回 null');
  store3.finish('a', 'done');
  t.eq(taskForNotebook(store3.list(true).tasks, 'nb-a')?.state, 'done', '完成后显示完成态（用于反馈）');
  clock3.advance(11_000);
  t.eq(store3.list(true).tasks.length, 1, '超过保留期的结束任务被清理');
  t.eq(store3.list(true).tasks[0].jobId, 'b', '运行中的任务不被清理');

  t.section('旧 JobEvent 兜底推导（向后兼容）');
  const event: JobEvent = {
    jobId: 'legacy-1',
    notebookId: 'nb-legacy',
    stage: 'image-start',
    total: 4,
    done: 1,
    message: '正在识别第 2/4 张',
  };
  const derived = taskFromJobEvent(event);
  t.eq(derived.jobId, 'legacy-1', 'jobId 一致');
  t.eq(derived.state, 'running', 'image-start 推导为 running');
  t.eq(derived.stage, 'recognizing', 'image-start 推导为 recognizing');
  t.eq(derived.total, 4, 'total 一致');
  const doneEvent = taskFromJobEvent({ ...event, stage: 'done', done: 4 });
  t.eq(doneEvent.state, 'done', 'done 事件推导完成');
  t.eq(doneEvent.stage, 'done', 'done 事件阶段');
  const errorEvent = taskFromJobEvent({ ...event, stage: 'error', error: '失败' });
  t.eq(errorEvent.state, 'error', 'error 事件推导失败');
  t.eq(errorEvent.error, '失败', '保留错误信息');

  t.section('断点恢复：识别中断的笔记本');
  t.eq(
    interruptedNotebookIds([
      { id: 'a', status: 'processing' },
      { id: 'b', status: 'ready' },
      { id: 'c', status: 'processing' },
    ]),
    ['a', 'c'],
    '只返回 processing 状态',
  );
}
