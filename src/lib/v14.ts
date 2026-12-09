/**
 * ATLAS v1.4 界面辅助函数（Track G 专用，纯函数，不依赖 React）。
 *
 * 只从 `shared/types.ts` 已定义的类型里取数据，不在这里造新的持久化字段：
 * - 截图状态兼容映射（新字段 screenshotStatus / trace.screenshot.status，旧字段 cropStatus）
 * - 图片方向记录 → 中文 chip 文案 / tooltip
 * - 待确认标记范围（ScopeManifest + scopePending 父题）→ 弹窗用的视图数据
 */
import type {
  Notebook,
  OrientationConfidence,
  OrientationMethod,
  QuestionItem,
  RotationAngle,
  ScopeGroup,
  ScopeSubpartState,
  ScreenshotStatus,
  SelectionState,
  SourceImage,
} from '@shared/types';

export type ChipTone = 'green' | 'blue' | 'orange' | 'red' | 'muted' | 'accent';

/** chip 的配色类：绿色的复用现有 .chip--green；蓝色/灰色是 v1.4 新追加的。 */
export function chipToneClass(tone: ChipTone): string {
  switch (tone) {
    case 'green':
      return 'chip--green';
    case 'orange':
      return 'chip--orange';
    case 'red':
      return 'chip--red';
    case 'accent':
      return 'chip--accent';
    case 'blue':
      return 'v14-chip--blue';
    case 'muted':
    default:
      return 'v14-chip--muted';
  }
}

/* ------------------------------------------------------------------ */
/* 截图状态                                                            */
/* ------------------------------------------------------------------ */

export interface ScreenshotStatusMeta {
  label: string;
  tone: ChipTone;
  /** 一句话说明，放在 chip tooltip / 状态块里 */
  description: string;
}

export const SCREENSHOT_STATUS_META: Record<ScreenshotStatus, ScreenshotStatusMeta> = {
  MATCHED: {
    label: '校验通过',
    tone: 'green',
    description: '截图通过了题号、题干、选项等一致性校验，已确认对应本题。',
  },
  RECOVERED: {
    label: '自动恢复',
    tone: 'blue',
    description: '首次截图未通过校验，已通过多级恢复重新定位到本题的原始截图。',
  },
  PAGE_FALLBACK: {
    label: '整页兜底',
    tone: 'orange',
    description: '无法可靠定位本题的精确区域，已使用整页截图兜底；这不是精准裁剪。',
  },
  PENDING_REVIEW: {
    label: '待核对',
    tone: 'orange',
    description: '截图存在不确定项，请人工核对后再依赖这张截图。',
  },
  NOT_FOUND: {
    label: '未找到',
    tone: 'red',
    description: '没有找到本题的来源截图。系统不会伪造截图，导出时请以原题文字为准。',
  },
};

/** 1.3.0 旧字段 → v1.4 截图状态。 */
const LEGACY_CROP_STATUS: Record<NonNullable<QuestionItem['cropStatus']>, ScreenshotStatus> = {
  verified: 'MATCHED',
  corrected: 'RECOVERED',
  repaired: 'RECOVERED',
  unverified: 'PENDING_REVIEW',
  failed: 'NOT_FOUND',
};

/**
 * 取一道题的截图状态：
 * 1. question.screenshotStatus（v1.4 快速字段）
 * 2. question.trace.screenshot.status（v1.4 溯源记录）
 * 3. 旧字段 cropStatus 兼容映射（1.3.0 数据）
 */
export function screenshotStatusOf(question: QuestionItem): ScreenshotStatus | null {
  if (question.screenshotStatus) return question.screenshotStatus;
  const traced = question.trace?.screenshot?.status;
  if (traced) return traced;
  if (question.cropStatus) return LEGACY_CROP_STATUS[question.cropStatus] ?? null;
  return null;
}

export function screenshotStatusMeta(status: ScreenshotStatus): ScreenshotStatusMeta {
  return SCREENSHOT_STATUS_META[status];
}

export interface ScreenshotStatusCounts {
  total: number;
  matched: number;
  recovered: number;
  pageFallback: number;
  pendingReview: number;
  notFound: number;
  /** 没有任何截图状态信息（旧数据）的题数 */
  unknown: number;
  /** 需要用户留意 / 不能当作精准裁剪的题数 */
  issues: number;
}

export function screenshotStatusCounts(questions: QuestionItem[]): ScreenshotStatusCounts {
  const counts: ScreenshotStatusCounts = {
    total: questions.length,
    matched: 0,
    recovered: 0,
    pageFallback: 0,
    pendingReview: 0,
    notFound: 0,
    unknown: 0,
    issues: 0,
  };
  for (const question of questions) {
    const status = screenshotStatusOf(question);
    if (!status) {
      counts.unknown += 1;
      continue;
    }
    if (status === 'MATCHED') counts.matched += 1;
    else if (status === 'RECOVERED') counts.recovered += 1;
    else if (status === 'PAGE_FALLBACK') counts.pageFallback += 1;
    else if (status === 'PENDING_REVIEW') counts.pendingReview += 1;
    else if (status === 'NOT_FOUND') counts.notFound += 1;
  }
  counts.issues = counts.pageFallback + counts.pendingReview + counts.notFound;
  return counts;
}

/** chip tooltip：状态说明 + 溯源摘要（来源图/页码/恢复尝试次数）。 */
export function screenshotStatusTitle(question: QuestionItem): string {
  const status = screenshotStatusOf(question);
  if (!status) return '这道题还没有截图状态信息。';
  const meta = SCREENSHOT_STATUS_META[status];
  const trace = question.trace;
  const details: string[] = [];
  if (trace) {
    if (trace.sourcePage != null) details.push(`来源 P.${trace.sourcePage}`);
    else if (trace.sourcePageId) details.push(`来源 ${trace.sourcePageId}`);
    if (trace.screenshot?.bbox) details.push('坐标：标准图归一化');
    const attempts = trace.screenshot?.attempts?.length ?? 0;
    if (attempts > 0) details.push(`恢复尝试 ${attempts} 次`);
  }
  if (question.cropWarning) details.push(question.cropWarning);
  return details.length ? `${meta.description}\n${details.join(' · ')}` : meta.description;
}

/* ------------------------------------------------------------------ */
/* 图片方向                                                            */
/* ------------------------------------------------------------------ */

export function rotationLabel(angle: RotationAngle | number | null | undefined): string {
  const value = typeof angle === 'number' ? angle : 0;
  const normalized = ((value % 360) + 360) % 360;
  return `${normalized}°`;
}

export function orientationMethodLabel(method: OrientationMethod): string {
  switch (method) {
    case 'exif':
      return 'EXIF';
    case 'local':
      return '本地检测';
    case 'vision':
      return '视觉模型';
    case 'analysis':
      return '主识别模型';
    case 'user':
      return '手动旋转';
    case 'legacy':
      return '旧数据';
    case 'none':
    default:
      return '未检测';
  }
}

export function orientationConfidenceLabel(confidence: OrientationConfidence): string {
  switch (confidence) {
    case 'high':
      return '高';
    case 'medium':
      return '中';
    case 'low':
    default:
      return '低';
  }
}

export interface OrientationChipView {
  label: string;
  tone: ChipTone;
  title: string;
}

/**
 * 图片方向状态 chip：
 * - preview：已自动转正，请确认
 * - confirm：方向待确认
 * - appliedRotation≠0：已旋转 90/180/270
 * - 没有 orientation：方向待检测
 * - 其余（方向判断为正向）：方向正常
 */
export function orientationChip(image: SourceImage): OrientationChipView {
  const record = image.orientation;
  if (!record) {
    return {
      label: '方向待检测',
      tone: 'muted',
      title: '这张照片还没有方向记录。开始识别时会自动检测；也可以在照片下方手动旋转。',
    };
  }
  const details = [
    `来源：${orientationMethodLabel(record.method)}`,
    `置信度：${orientationConfidenceLabel(record.confidence)}`,
    `当前旋转：${rotationLabel(record.appliedRotation)}`,
  ].join(' · ');
  const exif = record.exifOrientation ? `EXIF 方向 ${record.exifOrientation}` : '无 EXIF 方向';
  const title = `${details} · ${exif}`;
  if (record.decision === 'preview') {
    return {
      label: '已自动转正，请确认',
      tone: 'orange',
      title: `系统已自动旋转 ${rotationLabel(record.appliedRotation)}，方向可能仍有偏差，请确认。\n${title}\n如果不正确，点下方旋转按钮修正。`,
    };
  }
  if (record.decision === 'confirm') {
    return {
      label: '方向待确认',
      tone: 'orange',
      title: `方向无法可靠判断，暂未自动旋转（当前 ${rotationLabel(record.appliedRotation)}）。请手动确认。\n${title}`,
    };
  }
  if (record.appliedRotation !== 0) {
    return {
      label: `已旋转 ${rotationLabel(record.appliedRotation)}`,
      tone: 'accent',
      title: `已按${orientationMethodLabel(record.method)}结果校正方向，原图保留不变。\n${title}`,
    };
  }
  return {
    label: '方向正常',
    tone: 'green',
    title: `方向判断为正向，无需旋转。\n${title}`,
  };
}

/** 需要用户在「原图」页留意的图片（已自动转正待确认 / 方向待确认）。 */
export function imagesNeedingOrientationConfirm(images: SourceImage[]): SourceImage[] {
  return images.filter((image) => {
    if (image.orientation?.confirmedAt) return false;
    const decision = image.orientation?.decision;
    return decision === 'preview' || decision === 'confirm';
  });
}

/** v1.5.3：已人工修改框选、但还没按新框选重新识别的图片（批量识别队列）。 */
export function imagesPendingBatchReanalysis(images: SourceImage[]): SourceImage[] {
  return images.filter((image) => image.status !== 'done' && Boolean(image.regionsUpdatedAt));
}

/** 方向记录的中文摘要，RegionEditor 顶部用。 */
export function orientationRecordLines(image: SourceImage): string[] {
  const record = image.orientation;
  if (!record) return ['这张照片还没有方向记录，识别时会自动检测。'];
  const lines = [
    `来源 ${orientationMethodLabel(record.method)} · 置信度 ${orientationConfidenceLabel(record.confidence)} · 当前旋转 ${rotationLabel(record.appliedRotation)}`,
  ];
  if (record.detectedRotation) lines.push(`自动检测建议 ${rotationLabel(record.detectedRotation)}`);
  if (record.exifOrientation) lines.push(`EXIF 方向 ${record.exifOrientation}（导入时已烘焙）`);
  if (record.ambiguous180) lines.push('本地检测无法区分 0°/180°，已交给主识别模型判断');
  if (record.originalSize.width && record.standardSize.width) {
    lines.push(
      `原图 ${record.originalSize.width}×${record.originalSize.height} → 标准图 ${record.standardSize.width}×${record.standardSize.height}`,
    );
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* 标记范围确认                                                         */
/* ------------------------------------------------------------------ */

export function selectionStateLabel(state: SelectionState): string {
  switch (state) {
    case 'SELECTED':
      return '已选中';
    case 'INHERITED_SELECTED':
      return '父题范围包含';
    case 'NOT_SELECTED':
      return '未选中';
    case 'INHERITED_NOT_SELECTED':
      return '父题未选';
    case 'UNCERTAIN':
    default:
      return '不确定';
  }
}

export function selectionStateTone(state: SelectionState): ChipTone {
  switch (state) {
    case 'SELECTED':
      return 'green';
    case 'INHERITED_SELECTED':
      return 'accent';
    case 'NOT_SELECTED':
    case 'INHERITED_NOT_SELECTED':
      return 'muted';
    case 'UNCERTAIN':
    default:
      return 'orange';
  }
}

export interface PendingScopeView {
  key: string;
  /** notebook.scope.groups[].id（用于回查题组/引导框）；没有 scope group 的兼容记录为 null。 */
  groupId: string | null;
  /** 提交给主进程的父题 questionId；null 表示这条记录暂时无法提交确认。 */
  parentQuestionId: string | null;
  parentNumber: string;
  page: number | null;
  sourceImageId: string | null;
  imageLabel: string | null;
  subparts: ScopeSubpartState[];
  /** 供 UI 说明为什么不能勾选 / 需要整题确认 */
  note?: string;
}

function fallbackParentNumber(question: QuestionItem | undefined, group: ScopeGroup): string {
  return (
    group.parentNumber ||
    question?.parentNumber ||
    question?.number ||
    '未知题号'
  );
}

function subpartsOfGroup(group: ScopeGroup): ScopeSubpartState[] {
  return (group.subparts ?? []).map((subpart, index) => ({
    ...subpart,
    label: subpart.label?.trim() || String(index + 1),
  }));
}

/**
 * 收集所有「标记范围待确认」的题组：
 * - notebook.scope.groups 里 resolution === 'pending'
 * - questions 里 scopePending === true 且没有出现在上面的父题
 * 只为 scope.groups 里确实 pending 的组和 scopePending 父题生成记录。
 */
export function collectPendingScope(notebook: Notebook | null): PendingScopeView[] {
  if (!notebook) return [];
  const views: PendingScopeView[] = [];
  const seenParents = new Set<string>();
  const questionsById = new Map(notebook.questions.map((question) => [question.id, question]));
  const imagesById = new Map(notebook.sourceImages.map((image) => [image.id, image]));

  const imageLabelOf = (sourceImageId: string | null): string | null => {
    if (!sourceImageId) return null;
    const image = imagesById.get(sourceImageId);
    if (!image) return null;
    if (image.page) return `第 ${image.page} 页照片`;
    const index = notebook.sourceImages.findIndex((row) => row.id === sourceImageId);
    return `第 ${index + 1} 张照片`;
  };

  for (const group of notebook.scope?.groups ?? []) {
    if (group.resolution !== 'pending') continue;
    const parentQuestionId = group.parentQuestionId ?? null;
    const parent = parentQuestionId ? questionsById.get(parentQuestionId) : undefined;
    if (parentQuestionId) {
      if (seenParents.has(parentQuestionId)) continue;
      seenParents.add(parentQuestionId);
    }
    const subparts = subpartsOfGroup(group);
    views.push({
      key: `scope-${group.id}`,
      groupId: group.id,
      parentQuestionId,
      parentNumber: fallbackParentNumber(parent, group),
      page: group.page ?? parent?.page ?? null,
      sourceImageId: group.sourceImageId ?? parent?.sourceImageId ?? null,
      imageLabel: imageLabelOf(group.sourceImageId ?? parent?.sourceImageId ?? null),
      subparts,
      note: parentQuestionId
        ? group.evidence
        : '这条题组缺少父题 ID，暂时无法从这里提交确认；可以到「题目」页手动处理。',
    });
  }

  // 兼容：只写了 scopePending 的父题（没有生成 scope.groups 的旧数据 / 识别中断）
  for (const question of notebook.questions) {
    if (!question.scopePending) continue;
    if (seenParents.has(question.id)) continue;
    const children = notebook.questions.filter((row) => row.parentQuestionId === question.id);
    const subparts: ScopeSubpartState[] = children.length
      ? children.map((child) => ({
          label: (child.subpart ?? child.number ?? '').trim() || child.number,
          state: child.selection ?? 'UNCERTAIN',
          questionId: child.id,
          bbox: child.bbox ?? null,
          reason: child.selectionReason,
        }))
      : [
          {
            label: (question.subpart ?? question.number ?? '').trim() || question.number,
            state: question.selection ?? 'UNCERTAIN',
            questionId: question.id,
            bbox: question.bbox ?? null,
            reason: question.selectionReason,
          },
        ];
    seenParents.add(question.id);
    views.push({
      key: `question-${question.id}`,
      groupId: null,
      parentQuestionId: question.id,
      parentNumber: question.parentNumber || question.number,
      page: question.page,
      sourceImageId: question.sourceImageId,
      imageLabel: imageLabelOf(question.sourceImageId),
      subparts,
      note: children.length ? undefined : '这道题没有细分小题，勾选后将按整题处理。',
    });
  }

  return views;
}

/** 默认勾选：只勾视觉标记明确选中的小题，UNCERTAIN / NOT_SELECTED 一律不勾。 */
export function defaultCheckedSubparts(subparts: ScopeSubpartState[]): string[] {
  return subparts
    .filter((subpart) => subpart.state === 'SELECTED' || subpart.state === 'INHERITED_SELECTED')
    .map((subpart) => subpart.label);
}

export function pendingScopeSubpartCount(views: PendingScopeView[]): number {
  return views.reduce((total, view) => total + view.subparts.length, 0);
}
