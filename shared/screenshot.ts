/**
 * ATLAS v1.5 · 截图状态判定（纯函数，主进程与渲染层共用）
 *
 * - 人工截图优先级判断；
 * - 哪些截图需要人工确认；
 * - 不确定原因的可读文案。
 */

import type { QuestionItem, ScreenshotStatus } from './types';

/** 人工来源优先级判断：只要存在人工记录，自动流程就必须跳过。 */
export function isManualScreenshotProtected(
  question: Pick<QuestionItem, 'screenshotManual' | 'trace'> | null | undefined,
): boolean {
  if (!question) return false;
  return Boolean(question.screenshotManual || question.trace?.screenshot?.manual);
}

const CONSULT_STATUSES = new Set<ScreenshotStatus>(['PAGE_FALLBACK', 'PENDING_REVIEW', 'NOT_FOUND']);

/**
 * 是否需要向用户发起截图人工确认。
 * 只有确实不确定的状态才询问；MATCHED / RECOVERED 继续自动处理。
 * 用户已经确认/跳过（manual.source = confirm/editor/skip）的不再重复打扰。
 */
export function screenshotNeedsConsult(
  question: Pick<QuestionItem, 'screenshotStatus' | 'screenshotManual' | 'trace'>,
): boolean {
  const status = question.screenshotStatus ?? question.trace?.screenshot.status;
  if (!status || !CONSULT_STATUSES.has(status)) return false;
  const manual = question.trace?.screenshot.manual;
  if (manual && (manual.source === 'confirm' || manual.source === 'editor' || manual.source === 'skip')) {
    return false;
  }
  return true;
}

/** 生成“为什么需要确认”的可读理由（用于确认弹窗与题目卡片）。 */
export function screenshotConsultReason(
  question: Pick<QuestionItem, 'cropWarning' | 'trace' | 'screenshotStatus'>,
): string {
  const status = question.screenshotStatus ?? question.trace?.screenshot.status;
  const note = question.cropWarning || question.trace?.screenshot.note;
  switch (status) {
    case 'PAGE_FALLBACK':
      return note || '自动定位失败，当前只是整页兜底截图（非精准裁剪）';
    case 'PENDING_REVIEW':
      return note || '题号/题干一致性未能完全确认，可能存在空白、截断或串题';
    case 'NOT_FOUND':
      return note || '来源图片缺失或无法生成截图';
    default:
      return note || '';
  }
}

/** 截图状态是否可执行（人工确认后应视为可用）。 */
export function screenshotUsable(question: QuestionItem): boolean {
  const status = question.screenshotStatus ?? question.trace?.screenshot.status;
  return status === 'MATCHED' || status === 'RECOVERED' || Boolean(question.trace?.screenshot.manual?.images.length);
}

/** 过滤出需要人工确认的题目（跳过待确认范围题：它们还没有解析与截图）。 */
export function collectScreenshotConsults(questions: QuestionItem[]): QuestionItem[] {
  return questions.filter((question) => !question.scopePending && screenshotNeedsConsult(question));
}

/**
 * v1.5.3：低风险待确认截图——题号、题干都命中且相似度达标，
 * 只有“读回疑似截断”这类提示，本地贴边墨迹并未超阈值。
 * 这类截图可由用户一次性批量确认，不必逐题点开。
 */
export function screenshotLowRiskConfirmable(question: QuestionItem): boolean {
  if (question.scopePending) return false;
  const status = question.screenshotStatus ?? question.trace?.screenshot.status;
  if (status !== 'PENDING_REVIEW') return false;
  if (!screenshotNeedsConsult(question)) return false;
  if (isManualScreenshotProtected(question)) return false;
  const validation = question.trace?.screenshot.validation ?? question.cropValidation;
  if (!validation || validation.passed !== true) return false;
  const checks = validation.checks;
  const stemScore = Number(checks.stemScore) || 0;
  if (checks.number !== true || checks.stem !== true) return false;
  if (checks.borderTruncated === true) {
    // 贴边墨迹略高但题号+题干仍匹配：仍可由用户一次性确认（人工在环），
    // 但不接受墨迹密差特别大的候选，避免明显截断混入。
    return stemScore >= 0.75 && (Number(checks.borderInk) || 0) <= 6;
  }
  // v1.5.3：真实跑批中大量“读回疑似截断但题号/题干匹配”的题干相似度在 0.75~0.8，
  // 继续要求 0.8 会让用户逐题点开；放宽到 0.75，仍然只进入“一次性人工确认”。
  return stemScore >= 0.75;
}

/** 收集可一次性批量确认的低风险截图题。 */
export function collectLowRiskScreenshots(questions: QuestionItem[]): QuestionItem[] {
  return questions.filter(screenshotLowRiskConfirmable);
}
