/**
 * ATLAS v1.5 · 任务进度卡片（真实任务状态唯一来源）
 *
 * 只消费主进程 TaskStatus 快照：
 * - 有真实 total 才显示百分比与进度条，否则显示不定式；
 * - 阶段文案来自真实 stage；
 * - 限流等待显示可读的等待原因与剩余时间，不误报“卡死”；
 * - 完成/失败/取消都有明确收束态与关闭入口。
 */

import { useEffect, useState } from 'react';
import { CircleAlert, ListChecks, X } from 'lucide-react';
import type { TaskStatus } from '@shared/types';
import {
  TASK_TYPE_LABEL,
  formatDuration,
  isTaskActive,
  isTaskFinished,
  taskCounters,
  taskElapsedMs,
  taskPercent,
  taskStageLabel,
} from '@shared/task';
import { AtlasLoading, type AtlasLoadingState } from './AtlasLoading';

function useSecondTick(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return now;
}

function loadingStateOf(task: TaskStatus): AtlasLoadingState {
  if (task.state === 'done') return 'done';
  if (task.state === 'error' || task.state === 'cancelled') return 'error';
  if (task.state === 'waiting') return 'waiting';
  if (task.state === 'starting' || task.state === 'running') return 'running';
  return 'idle';
}

function titleOf(task: TaskStatus): string {
  if (task.state === 'done') return `${TASK_TYPE_LABEL[task.taskType]}完成`;
  if (task.state === 'cancelled') return `${TASK_TYPE_LABEL[task.taskType]}已取消`;
  if (task.state === 'error') return `${TASK_TYPE_LABEL[task.taskType]}失败`;
  return TASK_TYPE_LABEL[task.taskType];
}

export interface TaskProgressCardProps {
  task: TaskStatus;
  onCancel?: (task: TaskStatus) => void;
  onDismiss?: (task: TaskStatus) => void;
  onOpenNotebook?: (task: TaskStatus) => void;
  /** 紧凑模式：用于悬浮指示器等空间受限的位置。 */
  compact?: boolean;
  className?: string;
}

export function TaskProgressCard({
  task,
  onCancel,
  onDismiss,
  onOpenNotebook,
  compact = false,
  className,
}: TaskProgressCardProps) {
  const active = isTaskActive(task);
  const now = useSecondTick(active);
  const percent = task.state === 'done' ? 1 : taskPercent(task);
  const counters = taskCounters(task);
  const stageLabel = taskStageLabel(task);
  const elapsed = formatDuration(taskElapsedMs(task, now));
  const waitingLeftMs =
    task.waitUntil && task.waitUntil > now ? task.waitUntil - now : null;
  const waitingText =
    task.state === 'waiting'
      ? waitingLeftMs != null
        ? `预计 ${Math.max(1, Math.ceil(waitingLeftMs / 1000))} 秒后自动继续`
        : '等待恢复后自动继续'
      : null;

  const warning = task.state === 'waiting';
  const failed = task.state === 'error';
  const classes = [
    'task-card',
    `is-${task.state}`,
    warning ? 'is-warning' : '',
    failed ? 'is-error' : '',
    compact ? 'is-compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  if (compact) {
    return (
      <div className={classes} role="status" aria-live="polite">
        <AtlasLoading
          state={loadingStateOf(task)}
          percent={percent}
          size={40}
          compact
        />
        <div className="task-card__compact-main">
          <strong className="truncate">{titleOf(task)}</strong>
          <span className="truncate">{task.message || stageLabel}</span>
        </div>
        {onOpenNotebook && (
          <button className="btn btn--sm btn--soft" onClick={() => onOpenNotebook(task)}>
            查看进度
          </button>
        )}
        {isTaskFinished(task) && onDismiss && (
          <button
            className="icon-btn"
            aria-label="关闭"
            onClick={() => onDismiss(task)}
          >
            <X />
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={classes} role="status" aria-live="polite">
      <div className="task-card__head">
        <AtlasLoading
          state={loadingStateOf(task)}
          percent={percent}
          size={72}
          compact
        />
        <div className="task-card__titles">
          <div className="task-card__title">
            <strong>{titleOf(task)}</strong>
            <span className="task-card__stage">{stageLabel}</span>
          </div>
          <div className="task-card__message">
            {task.state === 'done'
              ? task.message || '已完成，结果已保存'
              : task.state === 'cancelled'
                ? '已取消，已完成的图片不会丢失'
                : task.state === 'error'
                  ? task.error || task.message || '处理失败，请重试'
                  : task.message || stageLabel}
          </div>
          <div className="task-card__meta">
            {task.currentImageName && (
              <span className="chip chip--xs">
                第 {task.currentIndex ?? '?'} 张 · {task.currentImageName}
              </span>
            )}
            {waitingText && (
              <span className="chip chip--xs task-card__wait-chip">
                <CircleAlert />
                {waitingText}
              </span>
            )}
            {typeof task.rateLimitHits === 'number' && task.rateLimitHits > 0 && (
              <span className="chip chip--xs">限流 {task.rateLimitHits} 次</span>
            )}
            {(task.activeImageIds?.length ?? 0) > 1 && (
              <span className="chip chip--xs">并行识别 {task.activeImageIds!.length} 张</span>
            )}
            <span className="chip chip--xs">已用时 {elapsed}</span>
          </div>
        </div>
        <div className="task-card__actions">
          {active && onCancel && (
            <button className="btn btn--sm btn--ghost" onClick={() => onCancel(task)}>
              取消
            </button>
          )}
          {isTaskFinished(task) && onDismiss && (
            <button className="btn btn--sm btn--ghost" onClick={() => onDismiss(task)}>
              关闭
            </button>
          )}
          {onOpenNotebook && (
            <button className="btn btn--sm" onClick={() => onOpenNotebook(task)}>
              查看进度
            </button>
          )}
        </div>
      </div>

      <div className="task-card__progress" data-indeterminate={percent == null && active ? 'true' : 'false'}>
        <div
          className="task-card__progress-fill"
          style={percent == null ? undefined : { width: `${Math.round(percent * 100)}%` }}
        />
      </div>
      <div className="task-card__progress-meta">
        <span className="task-card__counters">
          {counters.length ? counters.join(' · ') : task.total > 0 ? `${task.done} / ${task.total}` : stageLabel}
        </span>
        <span>{percent == null ? '处理中' : `真实进度 ${Math.round(percent * 100)}%`}</span>
      </div>

      {task.state === 'error' && (
        <div className="task-card__recover">
          <ListChecks />
          <span>已完成的图片和题目不会丢失；修复后可以继续识别剩余图片。</span>
        </div>
      )}
    </div>
  );
}
