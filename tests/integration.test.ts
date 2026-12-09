/**
 * Track F（主进程集成）纯逻辑集成测试。
 *
 * 覆盖：
 *  1. normalize → hierarchy → ScopeResolver → manifest → apply/validate 全链路：
 *     4 小题父题只保留被标记的小题，未标记题/模型多输出的未选子题被丢弃；
 *  2. 模糊标记 → pending 题组，不会自动扩成全部小题；
 *  3. 180°/90° 坐标转置一致性（bbox / sourceBbox / markBBox / trace / region /
 *     marking / scope 组 bbox），四次转置回到原值（幂等）；
 *  4. trace 字段完整性（来源图/页 id、原图与标准图尺寸、方向、坐标系）与状态映射；
 *  5. 主识别 image_orientation=upside_down / marks / parent_number 的 normalize 解析。
 *
 * 不调用任何真实 API，也不依赖 Electron（只 import 纯函数模块）。
 */

import type { BBox, Notebook, QuestionItem, SourceImage } from '../shared/types';
import fs from 'node:fs';
import { normalizeAnalysis } from '../electron/lib/normalize';
import {
  applyScopeToQuestions,
  isExecutableState,
  resolveScope,
  summarizeManifest,
  validateAgainstManifest,
} from '../electron/lib/annotation-scope';
import { buildHierarchy } from '../shared/hierarchy';
import {
  deriveLegacyTrace,
  buildSourcePageId,
  cropStatusFromScreenshotStatus,
  screenshotStatusFromCropStatus,
} from '../electron/lib/question-trace';
import { transposeNotebookCoordinates } from '../electron/lib/orientation-core';
import { rotateRect } from '../shared/coords';
import type { HierarchyQuestionInput } from '../shared/hierarchy';
import type { TracePageImage } from '../electron/lib/question-trace';
import { exportNotebookWord } from '../electron/lib/export-word';
import * as helpers from './helpers';

/** 构造 normalizeAnalysis 所需的最小 Notebook（只用到 kind / bookName）。 */
function stemNotebook(): Notebook {
  return {
    id: 'nb-integration',
    name: '集成测试笔记',
    kind: 'stem',
    bookName: '测试教材',
    analysisNote: '',
    subject: 'math',
    customSubject: '',
  } as unknown as Notebook;
}

function hierarchyInputs(questions: QuestionItem[], imageId: string): HierarchyQuestionInput[] {
  return questions.map((question) => ({
    id: question.id,
    number: question.number,
    original: question.original,
    bbox: question.bbox ?? null,
    page: question.page ?? null,
    sourceImageId: question.sourceImageId ?? imageId,
    parentNumber: question.parentNumber ?? null,
    subpart: question.subpart ?? null,
    selection: question.selection,
    independentMark: question.independentMark,
    selectedByMark: question.selectedByMark,
    markType: question.markType,
  }));
}

function fakeSourceImage(id = 'image-1'): SourceImage {
  return {
    id,
    fileName: 'page-12.jpg',
    relPath: `03-数据/notebooks/nb-integration/images/${id}.jpg`,
    thumbRelPath: null,
    width: 1200,
    height: 1600,
    page: 12,
    status: 'done',
    error: null,
    regions: [],
    markings: [],
    addedAt: 1,
    analyzedAt: 2,
    originalRelPath: `03-数据/notebooks/nb-integration/originals/${id}.jpg`,
    originalWidth: 1200,
    originalHeight: 1600,
    orientation: {
      exifOrientation: null,
      exifRotation: 0,
      appliedRotation: 0,
      detectedRotation: 0,
      method: 'local',
      confidence: 'high',
      candidateScores: [],
      decision: 'auto',
      ambiguous180: false,
      originalSize: { width: 1200, height: 1600 },
      standardSize: { width: 1200, height: 1600 },
      checkedAt: 1,
      userOverride: false,
      log: [],
    },
  };
}

function fakeNotebook(image: SourceImage): Notebook {
  return {
    id: 'nb-integration',
    name: '集成测试笔记',
    kind: 'stem',
    bookName: '测试教材',
    analysisNote: '',
    subject: 'math',
    customSubject: '',
    sourceImages: [image],
    sections: [],
    questions: [],
    highlights: [],
    mindmap: null,
    mindmapAt: null,
    scope: null,
  } as unknown as Notebook;
}

const MERGED_PARENT_RAW = {
  number: '1.13',
  type: '解答题',
  original:
    '1.13 计算下列极限：\n（1）lim(x→0) sin x / x\n（2）lim(x→∞) (1+1/x)^x\n（3）lim(x→0) (1-cos x)/x²\n（4）lim(x→∞) (x²+1)/(2x²-3)',
  bbox: [0.05, 0.12, 0.9, 0.6],
  selected: true,
  mark_type: 'circle',
  answer: '（1）1（2）e（3）1/2（4）1/2',
  steps: [
    { title: '步骤1', explanation: '代入重要极限' },
    { title: '步骤2', explanation: '等价无穷小替换' },
    { title: '步骤3', explanation: '化简' },
    { title: '步骤4', explanation: '得结果' },
  ],
  knowledge_points: [{ name: '重要极限', explanation: 'lim sin x/x = 1' }],
  formulas: [],
};

const SIBLING_RAW = {
  number: '1.14',
  type: '解答题',
  original: '1.14 求函数 f(x)=x³-3x 的极值。',
  bbox: [0.05, 0.74, 0.9, 0.2],
  selected: false,
  answer: '极大值 f(-1)=2，极小值 f(1)=-2',
  steps: [{ title: '步骤1', explanation: '求导' }],
};

/** 用 normalizeAnalysis 造出与线上识别同构的分析结果。 */
function normalizeFake(raw: Record<string, unknown>) {
  return normalizeAnalysis(raw, {
    notebook: stemNotebook(),
    sourceImageId: 'image-1',
    suggestedPage: 12,
  });
}

export default async function run(t: {
  section(title: string): void;
  ok(value: unknown, message?: string): boolean;
  eq(actual: unknown, expected: unknown, message?: string): boolean;
  near(actual: number, expected: number, tolerance?: number, message?: string): boolean;
  note(message: string): void;
  fail(message: string): void;
}): Promise<void> {
  /* ================================================================ */
  /* 1. 4 小题父题 + 部分标记：manifest 只允许被标记的小题，其余丢弃   */
  /* ================================================================ */
  t.section('scope→manifest：4 小题父题只保留选中子题');
  const analysis = normalizeFake({
    page_number: 12,
    question_filter: 'marked_only',
    image_orientation: 'upright',
    marks: [
      {
        id: 'mark-1',
        mark_type: 'circle',
        bbox: [0.07, 0.3, 0.32, 0.16],
        target_number: '1.13',
        target_subpart: '2',
        coverage: 'full',
      },
    ],
    questions: [MERGED_PARENT_RAW, SIBLING_RAW],
  });
  t.eq(analysis.questions.length, 2, 'normalize 应解析出 2 道题');
  const parent = analysis.questions[0];
  t.eq(parent.number, '1.13', '父题题号');
  t.ok(Array.isArray(parent.bbox) && parent.bbox!.length === 4, '父题 bbox 应存在');

  const inputs = hierarchyInputs(analysis.questions, 'image-1');
  const hierarchy = buildHierarchy(inputs);
  const resolution = resolveScope({
    questions: inputs,
    hierarchy,
    marks: analysis.marks,
    markedLabels: analysis.markedLabels,
    questionFilter: analysis.questionFilter,
  });
  const summary = summarizeManifest(resolution.manifest);
  t.note(`manifest 统计：selected=${summary.selected} uncertain=${summary.uncertain} notSelected=${summary.notSelected} pendingGroups=${summary.pendingGroups}`);

  const parentGroup = resolution.groups.find((group) => group.parentQuestionId === parent.id) ?? null;
  t.ok(parentGroup !== null, '父题应生成题组（合并识别的大题）');
  if (!parentGroup) return;
  t.eq(parentGroup.subparts.length, 4, '题组应有 4 个小题');
  // 允许执行的小题只能来自 SELECTED / INHERITED_SELECTED
  const allowedLabels = parentGroup.subparts
    .filter((subpart) => isExecutableState(subpart.state))
    .map((subpart) => subpart.label);
  t.eq(allowedLabels.length, 1, `只应允许 1 个被标记小题，实际：${allowedLabels.join(' / ')}`);
  t.ok(allowedLabels[0].includes('(2)') || allowedLabels[0].includes('（2）'), `允许的小题应是 (2)：${allowedLabels[0]}`);

  const applied = applyScopeToQuestions(analysis.questions, resolution);
  const keptNumbers = applied.kept.map((question) => question.number).sort();
  const droppedNumbers = applied.dropped.map((question) => question.number).sort();
  t.eq(keptNumbers, ['1.13'], '只保留被标记的父题');
  t.eq(droppedNumbers, ['1.14'], '未标记的兄弟题被丢弃');
  t.eq(applied.kept[0]?.selection, 'SELECTED', '父题状态应为 SELECTED');

  // 模拟 splitSelectedParents：只对被允许的小题生成子题，其余（模型多输出）必须被 manifest 丢弃。
  const splitChildren: QuestionItem[] = ['1', '2', '3', '4'].map((subpart, index) => ({
    ...parent,
    id: `split-${subpart}-${index}`,
    number: `1.13 (${subpart})`,
    subpart,
    parentNumber: '1.13',
    parentQuestionId: parent.id,
    selection: 'SELECTED' as const,
    selectionReason: 'parent-mark',
    selectedByMark: true,
    scopePending: false,
  }));
  // 按 Track F 的 registerSplitChildren 逻辑：父题移除，只有 allowed 子题登记进 manifest。
  const manifest = resolution.manifest;
  manifest.entries = manifest.entries.filter((entry) => entry.questionId !== parent.id);
  for (const child of splitChildren) {
    if (allowedLabels.some((label) => label.includes(`(${child.subpart})`) || label.includes(`（${child.subpart}）`))) {
      manifest.entries.push({ questionId: child.id, number: child.number, state: 'SELECTED', reason: 'parent-mark' });
    }
  }
  const validated = validateAgainstManifest(splitChildren, manifest);
  t.eq(validated.questions.length, 1, '拆分后只允许 1 道小题入库');
  t.eq(validated.questions[0]?.subpart, '2', '保留的小题应为 (2)');
  t.eq(validated.dropped.length, 3, '模型多输出的 3 道未选子题必须丢弃');

  /* ================================================================ */
  /* 2. 模糊标记 → pending 题组，不自动扩成全部小题                    */
  /* ================================================================ */
  t.section('模糊标记：pending 题组 + 不自动拆全部小题');
  const fuzzyAnalysis = normalizeFake({
    page_number: 13,
    question_filter: 'marked_only',
    marks: [
      {
        id: 'mark-fuzzy',
        mark_type: 'circle',
        // 部分压在 (1)(2) 子题上、也压住父题边缘 → 标记范围模糊
        bbox: [0.02, 0.18, 0.55, 0.5],
        target_number: '1.13',
        coverage: 'partial',
      },
    ],
    questions: [MERGED_PARENT_RAW],
  });
  const fuzzyInputs = hierarchyInputs(fuzzyAnalysis.questions, 'image-1');
  const fuzzy = resolveScope({
    questions: fuzzyInputs,
    marks: fuzzyAnalysis.marks,
    markedLabels: fuzzyAnalysis.markedLabels,
    questionFilter: fuzzyAnalysis.questionFilter,
  });
  const fuzzySummary = summarizeManifest(fuzzy.manifest);
  t.note(`模糊场景：uncertain=${fuzzySummary.uncertain} pendingGroups=${fuzzySummary.pendingGroups} selected=${fuzzySummary.selected}`);
  const fuzzyGroup = fuzzy.groups.find((group) => group.parentQuestionId === fuzzyAnalysis.questions[0].id) ?? null;
  t.ok(fuzzyGroup !== null, '模糊标记也应生成题组');
  t.eq(fuzzyGroup?.resolution, 'pending', '模糊标记题组必须是 pending，不能自动确认');
  const fuzzyKept = applyScopeToQuestions(fuzzyAnalysis.questions, fuzzy);
  const pendingParents = fuzzyKept.dropped.filter((question) => question.scopePending === true);
  t.ok(pendingParents.length >= 1, 'UNCERTAIN 父题应标记 scopePending=true 供 UI 展示');
  t.eq(pendingParents[0]?.selection, 'UNCERTAIN', 'pending 父题状态必须是 UNCERTAIN');
  t.eq(
    fuzzyGroup?.subparts.filter((subpart) => isExecutableState(subpart.state)).length,
    0,
    'pending 题组不得自动选中任何小题',
  );

  /* ================================================================ */
  /* 3. 180° / 90° 坐标转置一致性与幂等性                             */
  /* ================================================================ */
  t.section('坐标转置：180/90 四连转回到原值');
  const image = fakeSourceImage();
  const notebook = fakeNotebook(image);
  const baseBBox: BBox = [0.1, 0.2, 0.3, 0.4];
  const baseRegion = { id: 'r1', x: 0.11, y: 0.21, w: 0.31, h: 0.41, createdAt: 1 };
  const baseMarking = { id: 'm1', x1: 0.12, x2: 0.52, y: 0.3, note: '划线', createdAt: 1 };
  image.regions = [{ ...baseRegion }];
  image.markings = [{ ...baseMarking }];
  const question: QuestionItem = {
    ...MERGED_PARENT_RAW,
    id: 'q-1',
    page: 12,
    options: [],
    source: '',
    analysis: '',
    image: 'crops/q-1.jpg',
    sourceImageId: image.id,
    sourceBbox: [0.15, 0.25, 0.2, 0.1],
    confidence: 'medium',
    subjectKind: 'stem',
    createdAt: 1,
    bbox: [...baseBBox],
    steps: [],
    knowledgePoints: [],
    formulas: [],
    markBBox: [0.2, 0.22, 0.1, 0.05],
    trace: undefined,
  } as QuestionItem;
  question.trace = {
    questionId: question.id,
    sourceImageId: image.id,
    sourcePageId: buildSourcePageId(image.id, 12),
    sourcePage: 12,
    originalWidth: 1200,
    originalHeight: 1600,
    standardWidth: 1200,
    standardHeight: 1600,
    orientation: 0,
    coordSpace: 'standard',
    bbox: [...baseBBox],
    recognitionConfidence: 'medium',
    screenshot: {
      status: 'MATCHED',
      path: 'crops/q-1.jpg',
      bbox: [0.12, 0.22, 0.28, 0.36],
      validated: true,
      recovered: false,
      pageFallback: false,
      attempts: [],
      checkedAt: 1,
    },
  };
  notebook.questions = [question];
  notebook.highlights = [
    {
      id: 'h-1',
      text: '重点',
      note: '',
      page: 12,
      book: '测试教材',
      image: 'crops/h-1.jpg',
      sourceImageId: image.id,
      bbox: [0.2, 0.3, 0.15, 0.05],
      createdAt: 1,
    },
  ];
  notebook.scope = {
    createdAt: 1,
    questionFilter: 'marked_only',
    groups: [
      {
        id: `group:${question.id}`,
        parentQuestionId: question.id,
        parentNumber: '1.13',
        page: 12,
        sourceImageId: image.id,
        bbox: [0.05, 0.12, 0.9, 0.6],
        subparts: [
          { label: '1.13 (1)', state: 'SELECTED', questionId: null, bbox: [0.06, 0.14, 0.8, 0.1] },
        ],
        resolution: 'auto',
      },
    ],
    entries: [{ questionId: question.id, number: '1.13', state: 'SELECTED', reason: 'sub-mark' }],
    unresolvedCount: 0,
    source: 'auto',
  };
  // 浮点旋转不能要求 bitwise 相等：统一用 1e-6 容差断言。
  const bboxClose = (actual: BBox | null | undefined, expected: BBox, label: string): void => {
    if (!actual) {
      t.fail(`${label}：bbox 缺失`);
      return;
    }
    for (let index = 0; index < 4; index += 1) {
      t.near(actual[index], expected[index], 1e-6, `${label}[${index}]`);
    }
  };

  // 期望值：180° 旋转后的精确结果（原点在左上、归一化坐标）
  bboxClose(rotateRect([0.1, 0.2, 0.3, 0.4] as BBox, 180), [0.6, 0.4, 0.3, 0.4], 'rotateRect 180° 基准');
  bboxClose(rotateRect([0.1, 0.2, 0.3, 0.4] as BBox, 90), [0.4, 0.1, 0.4, 0.3], 'rotateRect 90° 基准');

  const originalSnapshot = {
    bbox: [...(question.bbox as BBox)] as BBox,
    sourceBbox: [...(question.sourceBbox as BBox)] as BBox,
    markBBox: [...(question.markBBox as BBox)] as BBox,
    traceBbox: [...(question.trace!.bbox as BBox)] as BBox,
    screenshotBbox: [...(question.trace!.screenshot.bbox as BBox)] as BBox,
    highlightBbox: [...(notebook.highlights[0]!.bbox as BBox)] as BBox,
    region: { ...image.regions[0]! },
    marking: { ...image.markings[0]! },
    groupBbox: [...(notebook.scope!.groups[0]!.bbox as BBox)] as BBox,
    subpartBbox: [...(notebook.scope!.groups[0]!.subparts[0]!.bbox as BBox)] as BBox,
  };
  for (let index = 0; index < 4; index += 1) {
    transposeNotebookCoordinates(notebook, image.id, 180);
  }
  bboxClose(question.bbox, originalSnapshot.bbox, '180° x4 后 question.bbox');
  bboxClose(question.sourceBbox, originalSnapshot.sourceBbox, '180° x4 后 question.sourceBbox');
  bboxClose(question.markBBox, originalSnapshot.markBBox, '180° x4 后 question.markBBox');
  bboxClose(question.trace?.bbox, originalSnapshot.traceBbox, '180° x4 后 trace.bbox');
  bboxClose(
    question.trace?.screenshot.bbox,
    originalSnapshot.screenshotBbox,
    '180° x4 后 trace.screenshot.bbox',
  );
  bboxClose(notebook.highlights[0]?.bbox, originalSnapshot.highlightBbox, '180° x4 后 highlight.bbox');
  t.near(image.regions[0]!.x, originalSnapshot.region.x, 1e-6, '180° x4 后 region.x');
  t.near(image.regions[0]!.y, originalSnapshot.region.y, 1e-6, '180° x4 后 region.y');
  t.near(image.regions[0]!.w, originalSnapshot.region.w, 1e-6, '180° x4 后 region.w');
  t.near(image.regions[0]!.h, originalSnapshot.region.h, 1e-6, '180° x4 后 region.h');
  t.near(image.markings[0]!.x1, originalSnapshot.marking.x1, 1e-6, '180° x4 后 marking.x1');
  t.near(image.markings[0]!.x2, originalSnapshot.marking.x2, 1e-6, '180° x4 后 marking.x2');
  t.near(image.markings[0]!.y, originalSnapshot.marking.y, 1e-6, '180° x4 后 marking.y');
  bboxClose(notebook.scope?.groups[0]?.bbox, originalSnapshot.groupBbox, '180° x4 后 scope group.bbox');
  bboxClose(
    notebook.scope?.groups[0]?.subparts[0]?.bbox,
    originalSnapshot.subpartBbox,
    '180° x4 后 scope subpart.bbox',
  );
  t.eq(question.trace?.orientation, 0, '180° x4 后 trace.orientation 应回到 0');

  // 90° x4 幂等（含 region/marking 的近似处理）
  const ninetyBBox = [...(question.bbox as BBox)] as BBox;
  const ninetyRegion = { ...image.regions[0]! };
  for (let index = 0; index < 4; index += 1) {
    transposeNotebookCoordinates(notebook, image.id, 90);
  }
  bboxClose(question.bbox, ninetyBBox, '90° x4 后 bbox 回到原值');
  t.near(image.regions[0]?.x ?? -1, baseRegion.x, 1e-6, '90° x4 后 region.x 回到原值');
  t.near(image.regions[0]?.y ?? -1, ninetyRegion.y, 1e-6, '90° x4 后 region.y 回到原值');
  t.near(image.regions[0]?.w ?? -1, baseRegion.w, 1e-6, '90° x4 后 region.w 回到原值');
  t.near(image.regions[0]?.h ?? -1, baseRegion.h, 1e-6, '90° x4 后 region.h 回到原值');
  t.near(question.trace?.orientation ?? -1, 0, 1e-6, '90° x4 后 trace.orientation 回到 0');

  /* ================================================================ */
  /* 4. trace 字段完整性与状态映射                                    */
  /* ================================================================ */
  t.section('trace 完整性 + 截图状态映射');
  const pageImage: TracePageImage = {
    id: image.id,
    relPath: image.relPath,
    page: 12,
    standardWidth: 1200,
    standardHeight: 1600,
    originalWidth: 1200,
    originalHeight: 1600,
    orientation: 0,
  };
  const legacyTrace = deriveLegacyTrace(
    {
      ...question,
      cropStatus: 'corrected',
      image: 'crops/q-1.jpg',
      bbox: [...baseBBox],
    } as QuestionItem,
    pageImage,
  );
  t.ok(legacyTrace !== null, '旧数据应能推导 trace');
  if (legacyTrace) {
    t.eq(legacyTrace.questionId, question.id, 'trace.questionId');
    t.eq(legacyTrace.sourceImageId, image.id, 'trace.sourceImageId');
    t.eq(legacyTrace.sourcePageId, `${image.id}:12`, 'trace.sourcePageId = <imageId>:<page>');
    t.eq(legacyTrace.coordSpace, 'standard', '坐标空间必须是 standard');
    t.eq(legacyTrace.standardWidth, 1200, 'trace.standardWidth');
    t.eq(legacyTrace.originalHeight, 1600, 'trace.originalHeight');
    t.eq(legacyTrace.orientation, 0, 'trace.orientation');
    t.eq(legacyTrace.screenshot.status, 'RECOVERED', '旧 corrected → RECOVERED');
    t.ok(legacyTrace.screenshot.path === 'crops/q-1.jpg', 'trace.screenshot.path 应指向题目截图');
  }
  t.eq(buildSourcePageId('img-9', 7), 'img-9:7', 'buildSourcePageId');
  t.eq(buildSourcePageId('img-9', null), 'img-9:unknown', 'buildSourcePageId 未知页码');
  t.eq(screenshotStatusFromCropStatus('verified'), 'MATCHED', '旧 verified → MATCHED');
  t.eq(screenshotStatusFromCropStatus('unverified'), 'PENDING_REVIEW', '旧 unverified → PENDING_REVIEW');
  t.eq(screenshotStatusFromCropStatus('failed'), 'NOT_FOUND', '旧 failed → NOT_FOUND');
  t.eq(cropStatusFromScreenshotStatus('MATCHED'), 'verified', 'MATCHED → verified');
  t.eq(cropStatusFromScreenshotStatus('RECOVERED'), 'corrected', 'RECOVERED → corrected');
  t.eq(cropStatusFromScreenshotStatus('PAGE_FALLBACK'), 'unverified', 'PAGE_FALLBACK → unverified');
  t.eq(cropStatusFromScreenshotStatus('PENDING_REVIEW'), 'unverified', 'PENDING_REVIEW → unverified');
  t.eq(cropStatusFromScreenshotStatus('NOT_FOUND'), 'failed', 'NOT_FOUND → failed');

  /* ================================================================ */
  /* 5. normalize：image_orientation / marks / parent_number          */
  /* ================================================================ */
  t.section('normalize v1.4 字段解析');
  const upsideDown = normalizeFake({
    page_number: 3,
    image_orientation: 'upside_down',
    marks: [
      { id: 'm', mark_type: 'highlighter', bbox: [0.1, 0.2, 0.5, 0.1], target_number: '2.1', coverage: 'partial' },
    ],
    questions: [
      {
        number: '2.1 (1)',
        original: '2.1 （1）求导数',
        bbox: [0.1, 0.2, 0.8, 0.3],
        parent_number: '2.1',
        subpart: '1',
        mark_bbox: [0.1, 0.2, 0.8, 0.3],
      },
    ],
  });
  t.eq(upsideDown.imageOrientation, 'upside_down', '主识别 upside_down 必须被解析');
  t.eq(upsideDown.marks.length, 1, 'marks 应被解析');
  t.eq(upsideDown.marks[0]?.targetSubpart ?? null, null, '没有 target_subpart 时为 null');
  const sub = upsideDown.questions[0];
  t.eq(sub?.parentNumber, '2.1', 'parent_number 解析');
  t.eq(sub?.subpart, '1', 'subpart 解析');
  t.ok(Array.isArray(sub?.markBBox), 'mark_bbox 解析');
  const upright = normalizeFake({ page_number: 3, questions: [SIBLING_RAW] });
  t.eq(upright.imageOrientation, 'upright', '缺省/正立时 imageOrientation = upright');
  t.eq(upright.marks.length, 0, '没有 marks 时为空数组');

  /* ================================================================ */
  /* 6. Word 导出：截图状态如实展示 + 溯源附录 + screenshots 统计       */
  /* ================================================================ */
  t.section('Word 导出：截图状态/溯源附录/统计');
  const fallbackQuestion = {
    id: 'q-export-fallback',
    number: '3.1',
    page: 21,
    type: '解答题',
    original: '3.1 求极限。',
    options: [],
    answer: '1',
    steps: [{ id: 's1', title: '步骤1', explanation: '计算' }],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: null,
    sourceImageId: 'image-21',
    bbox: [0.1, 0.2, 0.8, 0.3],
    confidence: 'medium',
    subjectKind: 'stem',
    createdAt: 1,
    cropStatus: 'unverified',
    cropWarning: '整页兜底截图（非精准裁剪），请核对原题。',
    screenshotStatus: 'PAGE_FALLBACK',
    trace: {
      questionId: 'q-export-fallback',
      sourceImageId: 'image-21',
      sourcePageId: 'image-21:21',
      sourcePage: 21,
      originalWidth: 1200,
      originalHeight: 1600,
      standardWidth: 1200,
      standardHeight: 1600,
      orientation: 0,
      coordSpace: 'standard',
      bbox: [0.1, 0.2, 0.8, 0.3],
      recognitionConfidence: 'medium',
      screenshot: {
        status: 'PAGE_FALLBACK',
        path: null,
        bbox: [0.1, 0.2, 0.8, 0.3],
        validated: false,
        recovered: true,
        pageFallback: true,
        attempts: [{ stage: 6, method: 'page-fallback', ok: false, at: 2 }],
        checkedAt: 2,
      },
    },
  } as unknown as QuestionItem;
  const matchedQuestion = {
    id: 'q-export-matched',
    number: '3.2',
    page: 21,
    type: '解答题',
    original: '3.2 求导数。',
    options: [],
    answer: '2x',
    steps: [{ id: 's2', title: '步骤1', explanation: '求导' }],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: null,
    sourceImageId: 'image-21',
    bbox: [0.1, 0.55, 0.8, 0.3],
    confidence: 'high',
    subjectKind: 'stem',
    createdAt: 1,
    cropStatus: 'verified',
    screenshotStatus: 'MATCHED',
    trace: {
      questionId: 'q-export-matched',
      sourceImageId: 'image-21',
      sourcePageId: 'image-21:21',
      sourcePage: 21,
      originalWidth: 1200,
      originalHeight: 1600,
      standardWidth: 1200,
      standardHeight: 1600,
      orientation: 0,
      coordSpace: 'standard',
      bbox: [0.1, 0.55, 0.8, 0.3],
      recognitionConfidence: 'high',
      screenshot: {
        status: 'MATCHED',
        path: null,
        bbox: [0.1, 0.55, 0.8, 0.3],
        validated: true,
        recovered: false,
        pageFallback: false,
        attempts: [],
        checkedAt: 3,
      },
    },
  } as unknown as QuestionItem;
  const exportNotebook = {
    id: 'nb-export-integration',
    name: '集成导出测试',
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '测试教材',
    accent: '0A84FF',
    questions: [fallbackQuestion, matchedQuestion],
    highlights: [],
    sections: [],
    sourceImages: [],
  } as unknown as Notebook;
  const exportDir = helpers.makeTempDir('atlas-integration-export-');
  try {
    const exported = await exportNotebookWord(exportNotebook, {
      dataRoot: exportDir,
      outDir: exportDir,
    });
    t.ok(exported.bytes > 1000, 'Word 导出应生成非空 docx');
    t.ok(Boolean(exported.math), '导出结果应包含 math 摘要（D 的字段保持）');
    t.eq(exported.screenshots?.total, 2, 'screenshots.total 统计 2 道题');
    t.eq(exported.screenshots?.matched, 1, 'screenshots.matched = 1');
    t.eq(exported.screenshots?.pageFallback, 1, 'screenshots.pageFallback = 1');
    t.eq(exported.screenshots?.notFound, 0, 'screenshots.notFound = 0');
    const documentXml = helpers.readDocxXml(fs.readFileSync(exported.path));
    t.ok(
      documentXml.includes('整页兜底截图（非精准裁剪）'),
      'PAGE_FALLBACK 题目必须明确标注“整页兜底截图（非精准裁剪）”，不得伪装精准',
    );
    t.ok(!documentXml.includes('题目与原图溯源'), 'v1.6.3 起不再输出「题目与原图溯源」附录');
  } finally {
    helpers.removeTempDir(exportDir);
  }
}
