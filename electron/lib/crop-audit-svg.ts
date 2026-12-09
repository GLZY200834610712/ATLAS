/**
 * ATLAS v1.4 · 截图定位/恢复调试 SVG（人工核对用）
 *
 * 在 1.3.0 的基础上扩展为「恢复前后对比」：
 *  - 灰色虚线：模型最初给出的原始 bbox（before）；
 *  - 状态色实线：最终截图框（after）——
 *      MATCHED 绿色 / RECOVERED 橙色 / PAGE_FALLBACK 红色 / PENDING_REVIEW 黄色 / NOT_FOUND 红色虚线；
 *  - PAGE_FALLBACK：整页截图 + 题目估计区域框（红框）；
 *  - 标注：question_id 短码 + 题号 + 状态 + 最终/失败阶段；
 *  - 黄色虚线：画书/标记候选。
 */

import type { HighlightItem, QuestionItem, QuestionTrace, ScreenshotStatus } from '../../shared/types';

type BBox = [number, number, number, number];

const COLOR_MATCHED = '#30d158';
const COLOR_RECOVERED = '#ff9f0a';
const COLOR_PAGE_FALLBACK = '#ff3b30';
const COLOR_PENDING = '#ffd60a';
const COLOR_NOT_FOUND = '#ff3b30';
const COLOR_ORIGINAL = '#8e8e93';
const COLOR_HIGHLIGHT = '#ffb300';
const COLOR_PAGE_BORDER = '#0a84ff';

function escape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** question_id 短码：便于在报告/日志里人工对应题目。 */
export function shortQuestionId(questionId: string): string {
  const compact = String(questionId || '').replace(/[^a-zA-Z0-9]/g, '');
  return (compact.slice(-6) || 'unknown').toUpperCase();
}

function statusColor(status: ScreenshotStatus | undefined): string {
  switch (status) {
    case 'MATCHED':
      return COLOR_MATCHED;
    case 'RECOVERED':
      return COLOR_RECOVERED;
    case 'PAGE_FALLBACK':
      return COLOR_PAGE_FALLBACK;
    case 'PENDING_REVIEW':
      return COLOR_PENDING;
    case 'NOT_FOUND':
      return COLOR_NOT_FOUND;
    default:
      return COLOR_PAGE_FALLBACK;
  }
}

function finalStageOf(trace: QuestionTrace | undefined): number | null {
  if (!trace) return null;
  const attempts = trace.screenshot.attempts ?? [];
  if (!attempts.length) return null;
  const ok = [...attempts].reverse().find((attempt) => attempt.ok);
  return (ok ?? attempts[attempts.length - 1]).stage;
}

function failedStageOf(trace: QuestionTrace | undefined): number | null {
  if (!trace) return null;
  const attempts = trace.screenshot.attempts ?? [];
  const failed = [...attempts].reverse().find((attempt) => !attempt.ok);
  return failed ? failed.stage : null;
}

export interface ValidationSvgInput {
  width: number;
  height: number;
  imageBase64: string;
  questions: QuestionItem[];
  /** 1.3.0 兼容：二次定位 bbox（新引擎不再使用，保留可选）。 */
  located?: Map<string, BBox>;
  /** 1.3.0 兼容：旧校验结果（traces 缺失时用它着色）。 */
  verified?: Map<string, { bbox: BBox; status: string; note: string }>;
  highlights: HighlightItem[];
  status: string;
  /** v1.4：完整溯源信息（状态/最终 bbox/attempts）。 */
  traces?: Map<string, QuestionTrace>;
  /** v1.4：恢复前的原始 bbox（灰色虚线，“before”）。 */
  originalBboxes?: Map<string, BBox | null>;
  /** v1.4：是否画“恢复前后对比”。 */
  beforeAfter?: boolean;
  /** v1.4：恢复报告相对路径（图例里显示）。 */
  recoveryReportRel?: string;
}

export function renderValidationSvg(input: ValidationSvgInput): string {
  const {
    width,
    height,
    imageBase64,
    questions,
    located = new Map(),
    verified = new Map(),
    highlights,
    status,
    traces = new Map(),
    originalBboxes = new Map(),
    beforeAfter = true,
  } = input;
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="#fff"/>`,
    `<image href="data:image/jpeg;base64,${imageBase64}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none"/>`,
  );

  const px = (bbox: BBox): string =>
    `${(bbox[0] * width).toFixed(1)} ${(bbox[1] * height).toFixed(1)} ${(bbox[2] * width).toFixed(1)} ${(bbox[3] * height).toFixed(1)}`;

  for (const highlight of highlights) {
    if (!highlight.bbox) continue;
    parts.push(
      `<rect x="${(highlight.bbox[0] * width).toFixed(1)}" y="${(highlight.bbox[1] * height).toFixed(1)}" width="${(highlight.bbox[2] * width).toFixed(1)}" height="${(highlight.bbox[3] * height).toFixed(1)}" fill="none" stroke="${COLOR_HIGHLIGHT}" stroke-width="2" stroke-dasharray="8 5" opacity="0.9"/>`,
    );
  }

  for (const question of questions) {
    const trace = traces.get(question.id);
    const screenshot = trace?.screenshot;
    const screenshotStatus = question.screenshotStatus ?? screenshot?.status;
    const original = beforeAfter
      ? (originalBboxes.get(question.id) ?? null)
      : (question.bbox ?? null);
    const finalBBox =
      (trace?.bbox as BBox | null | undefined) ??
      (screenshot?.bbox as BBox | null | undefined) ??
      question.bbox ??
      null;
    const color = statusColor(screenshotStatus);
    const shortId = shortQuestionId(question.id);
    const stage = finalStageOf(trace);
    const failedStage = failedStageOf(trace);

    // before：原始 bbox（灰虚线）
    if (original) {
      parts.push(
        `<rect x="${(original[0] * width).toFixed(1)}" y="${(original[1] * height).toFixed(1)}" width="${(original[2] * width).toFixed(1)}" height="${(original[3] * height).toFixed(1)}" fill="none" stroke="${COLOR_ORIGINAL}" stroke-width="2" stroke-dasharray="5 5"/>`,
      );
    }
    // 1.3.0 兼容：二次定位 bbox（蓝虚线）
    const locatedBox = located.get(question.id);
    if (locatedBox) {
      parts.push(
        `<rect x="${(locatedBox[0] * width).toFixed(1)}" y="${(locatedBox[1] * height).toFixed(1)}" width="${(locatedBox[2] * width).toFixed(1)}" height="${(locatedBox[3] * height).toFixed(1)}" fill="none" stroke="${COLOR_PAGE_BORDER}" stroke-width="2" stroke-dasharray="9 5"/>`,
      );
    }
    // PAGE_FALLBACK：整页边框，提示“这是整页兜底”
    if (screenshotStatus === 'PAGE_FALLBACK') {
      parts.push(
        `<rect x="1.5" y="1.5" width="${Math.max(1, width - 3)}" height="${Math.max(1, height - 3)}" fill="none" stroke="${COLOR_PAGE_BORDER}" stroke-width="3" stroke-dasharray="14 8"/>`,
      );
    }

    if (finalBBox) {
      const dash = screenshotStatus === 'NOT_FOUND' ? ' stroke-dasharray="6 4"' : '';
      parts.push(
        `<rect x="${(finalBBox[0] * width).toFixed(1)}" y="${(finalBBox[1] * height).toFixed(1)}" width="${(finalBBox[2] * width).toFixed(1)}" height="${(finalBBox[3] * height).toFixed(1)}" fill="none" stroke="${color}" stroke-width="4"${dash}/>`,
      );
    }
    // 标注：短码 · 题号 · 状态 · 阶段
    const statusText = screenshotStatus ?? (verified.get(question.id)?.status ?? 'failed');
    const stageText =
      screenshotStatus === 'MATCHED' || screenshotStatus === 'RECOVERED'
        ? stage
          ? `S${stage}`
          : ''
        : failedStage
          ? `失败@S${failedStage}`
          : 'S6';
    const label = `${shortId} · ${question.number} · ${statusText}${stageText ? ` · ${stageText}` : ''}`;
    const labelY = finalBBox ? Math.max(22, finalBBox[1] * height - 9) : 22;
    const labelX = finalBBox ? finalBBox[0] * width + 8 : 20;
    const labelWidth = Math.min(width - labelX - 4, Math.max(240, label.length * 12));
    parts.push(
      `<rect x="${Math.max(0, labelX - 4).toFixed(1)}" y="${Math.max(0, labelY - 18).toFixed(1)}" width="${Math.max(40, labelWidth).toFixed(1)}" height="26" rx="7" fill="${color}" opacity="0.95"/>`,
      `<text x="${Math.max(0, labelX).toFixed(1)}" y="${labelY.toFixed(1)}" font-family="Microsoft YaHei, sans-serif" font-size="17" font-weight="700" fill="#fff">${escape(label)}</text>`,
    );
    // PAGE_FALLBACK / PENDING_REVIEW：把 note 画在最终框下方，方便一眼看出“非精准”
    if ((screenshotStatus === 'PAGE_FALLBACK' || screenshotStatus === 'PENDING_REVIEW') && screenshot?.note) {
      const note = screenshot.note.slice(0, 46);
      const noteY = finalBBox ? Math.min(height - 20, finalBBox[1] * height + finalBBox[3] * height + 20) : 40;
      parts.push(
        `<text x="20" y="${noteY.toFixed(1)}" font-family="Microsoft YaHei, sans-serif" font-size="15" fill="#ff3b30" stroke="#ffffff" stroke-width="3" paint-order="stroke">${escape(`${shortId} ${note}`)}</text>`,
      );
    }
  }

  const stats = summarizeTraceStatuses(traces);
  const legend = [
    `校验状态：${status}｜${stats.text}`,
    beforeAfter ? '灰虚线 = 恢复前原始 bbox' : '灰虚线 = 模型 bbox',
    '绿实线 = MATCHED｜橙实线 = RECOVERED',
    '红/黄实线 = PAGE_FALLBACK / PENDING_REVIEW',
    '蓝虚线 = 整页兜底边框｜黄虚线 = 画书/标记候选',
  ];
  if (input.recoveryReportRel) legend.push(`恢复报告：${input.recoveryReportRel}`);
  legend.forEach((line, index) => {
    parts.push(
      `<text x="20" y="${height - 120 + index * 20}" font-family="Microsoft YaHei, sans-serif" font-size="16" fill="#ffffff" stroke="#000000" stroke-width="3" paint-order="stroke">${escape(line)}</text>`,
    );
  });
  parts.push('</svg>');
  return parts.join('\n');
}

function summarizeTraceStatuses(traces: Map<string, QuestionTrace>): { text: string } {
  let matched = 0;
  let recovered = 0;
  let pageFallback = 0;
  let pending = 0;
  let notFound = 0;
  for (const trace of traces.values()) {
    switch (trace.screenshot.status) {
      case 'MATCHED':
        matched += 1;
        break;
      case 'RECOVERED':
        recovered += 1;
        break;
      case 'PAGE_FALLBACK':
        pageFallback += 1;
        break;
      case 'PENDING_REVIEW':
        pending += 1;
        break;
      case 'NOT_FOUND':
        notFound += 1;
        break;
      default:
        break;
    }
  }
  return {
    text: `MATCHED ${matched} / RECOVERED ${recovered} / PAGE_FALLBACK ${pageFallback} / PENDING ${pending} / NOT_FOUND ${notFound}`,
  };
}
