/**
 * ATLAS v1.5 · 统一任务状态（纯函数，主进程 / 渲染层 / 测试共用）
 *
 * 约定：
 * - 阶段文案只映射主进程真实上报的 TaskStage，UI 不得随机编造；
 * - 百分比只允许由 done/total 或显式真实统计得出，无法计算时宁可不显示；
 * - 所有函数都不读全局时间以外的东西，便于注入 now 做测试。
 */

import type {
  JobEvent,
  TaskStage,
  TaskState,
  TaskStatus,
  TaskType,
} from './types';

/** 阶段 → 中文文案（与主进程真实执行位置一一对应）。 */
export const TASK_STAGE_LABEL: Record<TaskStage, string> = {
  queued: '正在排队',
  preparing: '正在准备识别',
  reading: '正在读取图片',
  orienting: '正在校正图片方向',
  recognizing: '正在识别页面内容',
  'analyzing-marks': '正在分析视觉标记',
  structuring: '正在识别题目结构',
  tracing: '正在关联原题截图',
  solving: '正在生成解析',
  formulas: '正在整理数学公式',
  validating: '正在进行最终校验',
  mindmap: '正在生成思维导图',
  exporting: '正在生成 Word 文档',
  'rate-limit': '正在等待接口限流恢复',
  done: '处理完成',
  error: '处理失败',
  cancelled: '已取消',
};

/** 任务类型 → 中文名称（用于任务卡片标题）。 */
export const TASK_TYPE_LABEL: Record<TaskType, string> = {
  analyze: '照片识别',
  regenerate: '重新生成笔记',
  'analyze-image': '重新识别单张图片',
  'analyze-images': '批量重新识别图片',
  mindmap: '生成思维导图',
  export: '导出文档',
  'marking-ocr': '读取划线文字',
};

/** 任务是否仍在进行（starting / running / waiting）。 */
export function isTaskActive(task: Pick<TaskStatus, 'state'> | null | undefined): boolean {
  if (!task) return false;
  return task.state === 'starting' || task.state === 'running' || task.state === 'waiting';
}

/** 任务是否已结束（done / error / cancelled）。 */
export function isTaskFinished(task: Pick<TaskStatus, 'state'> | null | undefined): boolean {
  if (!task) return false;
  return task.state === 'done' || task.state === 'error' || task.state === 'cancelled';
}

/**
 * 真实进度：只有 total > 0 且已处理数量可信时返回 0~1，否则返回 null。
 * waiting 状态保留当前真实进度（不倒退），但不做任何“预计剩余”推断。
 */
export function taskPercent(task: Pick<TaskStatus, 'total' | 'done'> | null | undefined): number | null {
  if (!task) return null;
  const total = Number(task.total);
  const done = Number(task.done);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(done)) return null;
  return Math.max(0, Math.min(1, done / total));
}

/** 当前阶段文案；rate-limit 时明确写等待，避免误报卡死。 */
export function taskStageLabel(task: Pick<TaskStatus, 'stage' | 'state'> | null | undefined): string {
  if (!task) return '处理中';
  if (task.state === 'waiting') return TASK_STAGE_LABEL['rate-limit'];
  return TASK_STAGE_LABEL[task.stage] ?? '处理中';
}

/** 已完成阶段的清单（供任务卡片展示真实阶段轨迹）。 */
export function completedStages(task: Pick<TaskStatus, 'timings'>): TaskStage[] {
  return (task.timings ?? []).filter((entry) => entry.durationMs != null).map((entry) => entry.stage);
}

/** 把毫秒格式化成人类可读耗时（用于“已用时”与阶段耗时）。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 1) return '<1 秒';
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}

/** 任务从开始到完成/当前的耗时；运行中按 now 计算。 */
export function taskElapsedMs(
  task: Pick<TaskStatus, 'startedAt' | 'completedAt'> | null | undefined,
  now = Date.now(),
): number {
  if (!task) return 0;
  const end = task.completedAt ?? now;
  return Math.max(0, end - task.startedAt);
}

/**
 * 从旧版 JobEvent 推导任务快照。
 * 仅用于主进程 task:event 缺失（旧版主进程 / 事件丢失）时的兼容兜底，
 * 不替代正式任务状态。
 */
export function taskFromJobEvent(event: JobEvent): TaskStatus {
  const stage: TaskStage =
    event.stage === 'start'
      ? 'preparing'
      : event.stage === 'image-start'
        ? 'recognizing'
        : event.stage === 'image-done' || event.stage === 'image-error'
          ? 'validating'
          : event.stage === 'mindmap-start' || event.stage === 'mindmap-done'
            ? 'mindmap'
            : event.stage === 'done'
              ? 'done'
              : event.stage === 'cancelled'
                ? 'cancelled'
                : 'error';
  const state: TaskState =
    event.stage === 'start' || event.stage === 'image-start'
      ? 'running'
      : event.stage === 'done'
        ? 'done'
        : event.stage === 'cancelled'
          ? 'cancelled'
          : event.stage === 'error'
            ? 'error'
            : 'running';
  return {
    jobId: event.jobId,
    notebookId: event.notebookId,
    taskType: event.stage === 'mindmap-start' || event.stage === 'mindmap-done' ? 'mindmap' : 'analyze',
    state,
    stage,
    message: event.message,
    total: event.total,
    done: event.done,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...(event.error ? { error: event.error } : {}),
  };
}

/**
 * 合并任务状态：新快照覆盖旧快照；null/undefined 字段保留旧值，
 * 避免部分事件把已统计的 done/total 清空。
 */
export function mergeTaskStatus(
  previous: TaskStatus | null | undefined,
  next: Partial<TaskStatus> & Pick<TaskStatus, 'jobId'>,
  now = Date.now(),
): TaskStatus {
  const base: TaskStatus =
    previous ??
    {
      jobId: next.jobId,
      notebookId: next.notebookId ?? '',
      taskType: next.taskType ?? 'analyze',
      state: 'starting',
      stage: 'preparing',
      total: 0,
      done: 0,
      startedAt: next.startedAt ?? now,
      updatedAt: now,
    };
  const merged: TaskStatus = { ...base, ...stripUndefined(next), updatedAt: now };
  const percent = taskPercent(merged);
  if (percent == null) delete merged.percent;
  else merged.percent = percent;
  return merged;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  const output: Partial<T> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) (output as Record<string, unknown>)[key] = entry;
  }
  return output;
}

/** 判断两个任务是否是同一个逻辑任务的更新（不同窗口 / 本地乐观任务 → 服务端任务）。 */
export function sameTask(
  left: Pick<TaskStatus, 'jobId'> | null | undefined,
  right: Pick<TaskStatus, 'jobId'> | null | undefined,
): boolean {
  return Boolean(left && right && left.jobId === right.jobId);
}

/** 任务卡片上的关键真实数字：图片 done/total + 题目/画书统计。 */
export function taskCounters(task: TaskStatus | null | undefined): string[] {
  if (!task) return [];
  const parts: string[] = [];
  if (task.total > 0) parts.push(`${Math.min(task.done, task.total)} / ${task.total} 张`);
  if (typeof task.questions === 'number') parts.push(`${task.questions} 道题`);
  if (typeof task.highlights === 'number') parts.push(`${task.highlights} 处画书`);
  return parts;
}

/**
 * v1.5.1：笔记本仍在处理时的可读说明（用于所有“识别中禁止操作”的报错/横幅）。
 * 明确给出真实进度与后续动作，避免用户误以为任务已经结束。
 */
export function notebookBusyText(input: {
  done: number;
  total: number;
  currentImageName?: string | null;
  stageLabel?: string | null;
}): string {
  const done = Math.max(0, Math.round(Number(input.done) || 0));
  const total = Math.max(0, Math.round(Number(input.total) || 0));
  const progress = total > 0 ? `已完成 ${done}/${total} 张` : '正在处理';
  const current = input.currentImageName ? `，正在处理 ${input.currentImageName}` : '';
  const stage = input.stageLabel ? `（${input.stageLabel}）` : '';
  return `这本笔记仍在识别中：${progress}${current}${stage}。请等任务完成后再操作；紧急情况下可先在任务卡片点「取消」。`;
}

/** 从任务快照直接生成“识别中禁止操作”的提示（渲染层横幅/按钮 tooltip 共用）。 */
export function notebookBusyTextOf(task: TaskStatus | null | undefined): string | null {
  if (!task || !isTaskActive(task)) return null;
  return notebookBusyText({
    done: task.done,
    total: task.total,
    currentImageName: task.currentImageName ?? null,
    stageLabel: taskStageLabel(task),
  });
}
