/**
 * ATLAS v1.5 · Loading System
 *
 * 设计语言：动态环形核心 + 中央 ATLAS 标识 + 柔和流动光效 + 阶段状态文字。
 * 原则：
 * - 只用 transform / opacity 做持续动画（GPU 友好），不触发布局；
 * - 环形进度只在有真实百分比时显示，绝不伪造进度；
 * - 尊重 prefers-reduced-motion 与「减少动态效果」设置；
 * - 页面隐藏时由全局 data-app-hidden 暂停动画（CSS 里处理）。
 */

import { Check, TriangleAlert, WifiOff } from 'lucide-react';
import type { CSSProperties } from 'react';

export type AtlasLoadingState = 'running' | 'waiting' | 'done' | 'error' | 'idle';

const GLYPH_PATH =
  'M32 11 L15 51 H23.4 L27.2 41.4 H37.6 L33.8 33.2 H30.4 L32.6 27.6 L41 51 H49 Z';
const GLYPH_BAR = 'M25.4 33.2 H38.6';

export function AtlasMark({ size = 44, tone = 'accent' }: { size?: number; tone?: 'accent' | 'green' | 'red' | 'muted' }) {
  return (
    <svg
      className={`atlas-mark is-${tone}`}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`atlas-mark-grad-${tone}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.95" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0.55" />
        </linearGradient>
      </defs>
      <path
        d={GLYPH_PATH}
        fill={`url(#atlas-mark-grad-${tone})`}
        stroke="none"
        strokeLinejoin="round"
      />
      <path
        d={GLYPH_BAR}
        stroke="currentColor"
        strokeWidth="3.4"
        strokeLinecap="round"
        fill="none"
        opacity="0.9"
      />
    </svg>
  );
}

export interface AtlasLoadingProps {
  state?: AtlasLoadingState;
  /** 真实进度 0~1；没有真实数据时必须传 null（显示不定式动画，不显示假百分比）。 */
  percent?: number | null;
  size?: number;
  label?: string;
  detail?: string;
  /** 紧凑模式：只有图形，不渲染文字（用于按钮/浮层）。 */
  compact?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function AtlasLoading({
  state = 'running',
  percent = null,
  size = 96,
  label,
  detail,
  compact = false,
  className,
  style,
}: AtlasLoadingProps) {
  const radius = 46;
  const circumference = 2 * Math.PI * radius;
  const clamped = percent == null ? null : Math.max(0, Math.min(1, percent));
  const done = state === 'done';
  const error = state === 'error';
  const waiting = state === 'waiting';
  const effectivePercent = done ? 1 : clamped;
  const offset = effectivePercent == null ? null : circumference * (1 - effectivePercent);

  const classes = [
    'atlas-loading',
    `is-${state}`,
    waiting ? 'is-waiting' : '',
    compact ? 'is-compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={classes}
      style={{ ['--atlas-loader-size' as string]: `${size}px`, ...style }}
      role="status"
      aria-live="polite"
      aria-label={label ?? (error ? '处理失败' : done ? '处理完成' : '正在处理')}
      data-percent={effectivePercent == null ? 'indeterminate' : Math.round(effectivePercent * 100)}
    >
      <div className="atlas-loading__stage">
        <span className="atlas-loading__halo" aria-hidden="true" />
        <svg className="atlas-loading__ring" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
          <circle className="atlas-loading__track" cx="60" cy="60" r={radius} />
          {effectivePercent != null && (
            <circle
              className="atlas-loading__progress"
              cx="60"
              cy="60"
              r={radius}
              strokeDasharray={circumference}
              strokeDashoffset={offset ?? circumference}
            />
          )}
          <circle className="atlas-loading__orbit" cx="60" cy="60" r={radius} />
          <circle className="atlas-loading__orbit-dash" cx="60" cy="60" r={radius - 9} />
        </svg>
        <span className="atlas-loading__spark" aria-hidden="true" />
        <span className="atlas-loading__core">
          {done ? (
            <Check className="atlas-loading__icon" aria-hidden="true" />
          ) : error ? (
            <TriangleAlert className="atlas-loading__icon" aria-hidden="true" />
          ) : waiting ? (
            <WifiOff className="atlas-loading__icon" aria-hidden="true" />
          ) : (
            <AtlasMark size={Math.round(size * 0.42)} tone="accent" />
          )}
        </span>
      </div>
      {!compact && (label || detail) && (
        <div className="atlas-loading__text">
          {label && <strong>{label}</strong>}
          {detail && <span>{detail}</span>}
        </div>
      )}
    </div>
  );
}

/** 只取真实百分比：没有 total 时返回 null（调用方不要自己编造）。 */
export function realPercent(done: number, total: number): number | null {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(1, done / total));
}
