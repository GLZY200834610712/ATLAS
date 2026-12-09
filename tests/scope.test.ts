/**
 * Track C · 视觉标记范围解析测试（PLAN 4.2 / 4.3）
 *
 * 12 类用例：
 *   1. 只圈第一个   2. 只圈第二个   3. 圈前两个     4. 圈全部四个
 *   5. 只圈父题号   6. 圈父题但排除一个            7. 父子不同标记
 *   8. 边界压相邻小题  9. 题号识别错误            10. 多栏
 *   11. 断裂不规则标记 12. 同页多题组
 *
 * 统计并断言：子题选择准确率、未选题误执行率（必须 0）、已选题漏执行率（必须 0）、
 * 模糊标记识别率（模糊场景必须 UNCERTAIN 且不扩成全部子题）。
 * 数据主要来自 tests/fixtures/notebooks/scope-fixture.json（1.13 父题 + 4 小题）。
 */

import type { TestContext } from './helpers';
import { loadNotebookFixture } from './helpers';
import {
  applyScopeToQuestions,
  normalizeScopeMarks,
  resolveScope,
  scopeStateOf,
  summarizeManifest,
  validateAgainstManifest,
  type ScopeMark,
  type ScopeQuestionInput,
  type ScopeResolution,
} from '../electron/lib/annotation-scope';
import { buildHierarchy } from '../shared/hierarchy';
import { parseQuestionNumber } from '../shared/question-number';
import type { BBox, QuestionItem, SelectionState } from '../shared/types';

/* ------------------------------------------------------------------ */
/* 数据与工具                                                          */
/* ------------------------------------------------------------------ */

type FixtureQuestionRaw = Record<string, unknown>;
type QuestionLike = ScopeQuestionInput & { original?: string };

interface ScopeCase {
  id: string;
  title: string;
  questions: QuestionLike[];
  marks: ScopeMark[];
  markedLabels?: string[];
  questionFilter?: 'marked_only' | 'all';
  /** 归一化题号 → 期望状态。 */
  expected: Record<string, SelectionState>;
}

interface Metrics {
  cases: number;
  entries: number;
  truthSelected: number;
  truthNotSelected: number;
  truthUncertain: number;
  executed: number;
  misExecuted: string[];
  missed: string[];
  exactMismatch: string[];
  subpartTotal: number;
  subpartCorrect: number;
  fuzzyExpected: number;
  fuzzyDetected: number;
  pendingCases: number;
}

function createMetrics(): Metrics {
  return {
    cases: 0,
    entries: 0,
    truthSelected: 0,
    truthNotSelected: 0,
    truthUncertain: 0,
    executed: 0,
    misExecuted: [],
    missed: [],
    exactMismatch: [],
    subpartTotal: 0,
    subpartCorrect: 0,
    fuzzyExpected: 0,
    fuzzyDetected: 0,
    pendingCases: 0,
  };
}

function isSelectedState(state: string | null | undefined): boolean {
  return state === 'SELECTED' || state === 'INHERITED_SELECTED';
}

function isNotSelectedState(state: string | null | undefined): boolean {
  return state === 'NOT_SELECTED' || state === 'INHERITED_NOT_SELECTED';
}

function stateKey(number: string): string {
  return parseQuestionNumber(number).normalized;
}

function fromFixtureQuestion(question: FixtureQuestionRaw): QuestionLike {
  return {
    id: String(question.id),
    number: String(question.number),
    original: typeof question.original === 'string' ? question.original : undefined,
    bbox: (question.bbox as BBox | null) ?? null,
    page: (question.page as number | null) ?? null,
    sourceImageId: (question.sourceImageId as string | null) ?? null,
    parentNumber: (question.parentNumber as string | null) ?? null,
    subpart: (question.subpart as string | null) ?? null,
    parentQuestionId: (question.parentQuestionId as string | null) ?? null,
  };
}

function statesOf(resolution: ScopeResolution): Map<string, SelectionState> {
  const map = new Map<string, SelectionState>();
  for (const entry of resolution.entries) map.set(stateKey(entry.number), entry.state);
  return map;
}

function runCase(t: TestContext, metrics: Metrics, testCase: ScopeCase): ScopeResolution {
  metrics.cases += 1;
  const resolution = resolveScope({
    questions: testCase.questions,
    marks: testCase.marks,
    markedLabels: testCase.markedLabels,
    questionFilter: testCase.questionFilter ?? 'marked_only',
  });
  const states = statesOf(resolution);
  const questionByKey = new Map<string, QuestionLike>();
  for (const question of testCase.questions) questionByKey.set(stateKey(question.number), question);

  for (const [key, expected] of Object.entries(testCase.expected)) {
    const actual = states.get(key) ?? null;
    metrics.entries += 1;
    t.eq(actual, expected, `[${testCase.id}] ${key} 期望 ${expected}`);
    if (actual !== expected) metrics.exactMismatch.push(`${testCase.id}:${key} 期望=${expected} 实际=${actual}`);
    const question = questionByKey.get(key);
    const truthClass = isSelectedState(expected)
      ? 'selected'
      : isNotSelectedState(expected)
        ? 'not-selected'
        : 'uncertain';
    if (truthClass === 'selected') metrics.truthSelected += 1;
    else if (truthClass === 'not-selected') metrics.truthNotSelected += 1;
    else metrics.truthUncertain += 1;
    if (isSelectedState(actual)) metrics.executed += 1;
    if (truthClass === 'not-selected' && isSelectedState(actual)) {
      metrics.misExecuted.push(`${testCase.id}:${key}`);
    }
    if (truthClass === 'selected' && !isSelectedState(actual)) {
      metrics.missed.push(`${testCase.id}:${key}`);
    }
    if (truthClass === 'uncertain') {
      metrics.fuzzyExpected += 1;
      if (actual === 'UNCERTAIN') metrics.fuzzyDetected += 1;
    }
    if (question && question.subpart != null) {
      metrics.subpartTotal += 1;
      const correct =
        truthClass === 'selected'
          ? isSelectedState(actual)
          : truthClass === 'not-selected'
            ? !isSelectedState(actual)
            : actual === 'UNCERTAIN';
      if (correct) metrics.subpartCorrect += 1;
    }
  }

  const expectedUncertain = Object.values(testCase.expected).filter(
    (state) => state === 'UNCERTAIN',
  ).length;
  t.eq(
    resolution.unresolvedCount,
    expectedUncertain,
    `[${testCase.id}] unresolvedCount 应等于 UNCERTAIN 题数`,
  );
  if (expectedUncertain > 0) {
    metrics.pendingCases += 1;
    t.ok(
      resolution.groups.some((group) => group.resolution === 'pending'),
      `[${testCase.id}] 存在 UNCERTAIN 时必须有 pending 题组（UI 待确认）`,
    );
  }
  return resolution;
}

/* ------------------------------------------------------------------ */
/* 主测试                                                              */
/* ------------------------------------------------------------------ */

export default async function run(t: TestContext): Promise<void> {
  const doc = loadNotebookFixture<{
    questions: FixtureQuestionRaw[];
    markSets: Array<{
      id: string;
      description: string;
      questionFilter: 'marked_only' | 'all';
      marks: ScopeMark[];
      expected: Record<string, SelectionState>;
    }>;
  }>('scope-fixture');
  const fixtureQuestions = doc.questions.map(fromFixtureQuestion);
  const markSetOf = (id: string) => {
    const found = doc.markSets.find((item) => item.id === id);
    if (!found) throw new Error(`fixture 缺少 markSet: ${id}`);
    return found;
  };
  const fromMarkSet = (id: string): ScopeCase => {
    const set = markSetOf(id);
    return {
      id: set.id,
      title: set.description,
      questions: fixtureQuestions,
      marks: set.marks,
      questionFilter: set.questionFilter,
      expected: set.expected,
    };
  };

  /* ================================================================ */
  t.section('PLAN 4.3 · 12 类范围用例');
  /* ================================================================ */
  const metrics = createMetrics();
  const cases: ScopeCase[] = [];

  // 1~6：fixture 提供的标记集合（父题 1.13 + (1)(2)(3)(4) + 相邻 1.14）
  cases.push(fromMarkSet('only-first'));
  cases.push(fromMarkSet('only-second'));
  cases.push(fromMarkSet('first-two'));
  cases.push(fromMarkSet('all-four'));
  cases.push(fromMarkSet('parent-label-only'));
  // 父级只覆盖部分子题：被覆盖子题 SELECTED（可执行、但不属于整组继承），未覆盖子题 NOT_SELECTED。
  cases.push(fromMarkSet('parent-exclude-fourth'));

  // 7. 父子不同标记：父题题号被圈（label，不传播）+ (3) 独立被圈。
  cases.push({
    id: 'parent-and-child-marks',
    title: '父子不同标记：父题题号 label + 子题 (3) 独立圈选',
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-parent-label',
        markType: 'circle',
        bbox: [0.06, 0.1, 0.16, 0.045],
        targetNumber: '1.13',
        coverage: 'label',
      },
      {
        id: 'm-child-3',
        markType: 'circle',
        bbox: [0.065, 0.39, 0.87, 0.11],
        targetNumber: '1.13',
        targetSubpart: '3',
        coverage: 'full',
      },
    ],
    expected: {
      '1.13': 'SELECTED',
      '1.13(1)': 'NOT_SELECTED',
      '1.13(2)': 'NOT_SELECTED',
      '1.13(3)': 'SELECTED',
      '1.13(4)': 'NOT_SELECTED',
      '1.14': 'NOT_SELECTED',
    },
  });

  // 8. 边界压住相邻小题：(1) 被明确圈中，标记下沿压进 (2) 约 1/3 → (2) 只能 UNCERTAIN，不能选中。
  cases.push({
    id: 'boundary-overlap-next',
    title: '边界压住相邻小题：(1) 选中，(2) 部分相交 → UNCERTAIN',
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-boundary',
        markType: 'circle',
        bbox: [0.08, 0.195, 0.84, 0.135],
        targetNumber: '1.13',
        targetSubpart: '1',
        coverage: 'full',
      },
    ],
    expected: {
      '1.13': 'UNCERTAIN',
      '1.13(1)': 'SELECTED',
      '1.13(2)': 'UNCERTAIN',
      '1.13(3)': 'NOT_SELECTED',
      '1.13(4)': 'NOT_SELECTED',
      '1.14': 'NOT_SELECTED',
    },
  });

  // 9. 题号识别错误：模型把题号读成不存在的 1.12 (2)，但几何上明确圈的是 1.13 (2)。
  cases.push({
    id: 'wrong-target-number',
    title: '题号识别错误：target 1.12 (2) 不存在，按几何选中 1.13 (2)',
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-wrong-number',
        markType: 'circle',
        bbox: [0.07, 0.295, 0.86, 0.11],
        targetNumber: '1.12 (2)',
        coverage: 'full',
      },
    ],
    expected: {
      '1.13': 'UNCERTAIN',
      '1.13(1)': 'NOT_SELECTED',
      '1.13(2)': 'SELECTED',
      '1.13(3)': 'NOT_SELECTED',
      '1.13(4)': 'NOT_SELECTED',
      '1.14': 'NOT_SELECTED',
    },
  });

  // 10. 多栏：左栏 2.2 被圈，右栏 2.3/2.4 与左栏 2.1 不受影响。
  const twoColumnQuestions: QuestionLike[] = [
    { id: 'col-l1', number: '2.1', bbox: [0.03, 0.08, 0.45, 0.18], page: 30, sourceImageId: 'img-col' },
    { id: 'col-l2', number: '2.2', bbox: [0.03, 0.3, 0.45, 0.18], page: 30, sourceImageId: 'img-col' },
    { id: 'col-r1', number: '2.3', bbox: [0.52, 0.08, 0.45, 0.18], page: 30, sourceImageId: 'img-col' },
    { id: 'col-r2', number: '2.4', bbox: [0.52, 0.3, 0.45, 0.18], page: 30, sourceImageId: 'img-col' },
  ];
  cases.push({
    id: 'two-column',
    title: '多栏：只圈左栏 2.2，右栏题目不得被选中',
    questions: twoColumnQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-left-2',
        markType: 'circle',
        bbox: [0.02, 0.29, 0.47, 0.2],
        targetNumber: '2.2',
        coverage: 'full',
      },
    ],
    expected: {
      '2.1': 'NOT_SELECTED',
      '2.2': 'SELECTED',
      '2.3': 'NOT_SELECTED',
      '2.4': 'NOT_SELECTED',
    },
  });

  // 11. 断裂不规则标记：不规则圈（bbox 包住 (1)(2)(3)，没碰到 (4)）→ 覆盖到的子题选中，不扩到 (4)。
  cases.push({
    id: 'broken-irregular-mark',
    title: '断裂不规则标记：包住 (1)(2)(3) 但不含 (4)',
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-irregular',
        markType: 'irregular_circle',
        bbox: [0.075, 0.195, 0.85, 0.3],
        targetNumber: '1.13',
        coverage: 'full',
      },
    ],
    expected: {
      '1.13': 'UNCERTAIN',
      '1.13(1)': 'SELECTED',
      '1.13(2)': 'SELECTED',
      '1.13(3)': 'SELECTED',
      '1.13(4)': 'NOT_SELECTED',
      '1.14': 'NOT_SELECTED',
    },
  });

  // 12. 同页多题组：同页有 1.13 题组、1.14、1.15 三组；只圈 1.14。
  const samePageQuestions: QuestionLike[] = [
    ...fixtureQuestions,
    { id: 'fixture-scope-q-115', number: '1.15', bbox: [0.06, 0.9, 0.88, 0.08], page: 21, sourceImageId: 'fixture-scope-img-1' },
  ];
  cases.push({
    id: 'same-page-multi-groups',
    title: '同页多题组：只圈 1.14，1.13 题组与 1.15 不得被选中',
    questions: samePageQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-q114',
        markType: 'circle',
        bbox: [0.05, 0.65, 0.9, 0.26],
        targetNumber: '1.14',
        coverage: 'full',
      },
    ],
    expected: {
      '1.13': 'INHERITED_NOT_SELECTED',
      '1.13(1)': 'NOT_SELECTED',
      '1.13(2)': 'NOT_SELECTED',
      '1.13(3)': 'NOT_SELECTED',
      '1.13(4)': 'NOT_SELECTED',
      '1.14': 'SELECTED',
      '1.15': 'NOT_SELECTED',
    },
  });

  t.eq(cases.length, 12, '必须覆盖 PLAN 4.3 的 12 类用例');
  const resolutions: Record<string, ScopeResolution> = {};
  for (const testCase of cases) {
    resolutions[testCase.id] = runCase(t, metrics, testCase);
  }

  /* ================================================================ */
  t.section('验收指标：未选题误执行率 = 0 / 漏执行率 = 0 / 模糊识别');
  /* ================================================================ */
  const misRate = metrics.truthNotSelected ? metrics.misExecuted.length / metrics.truthNotSelected : 0;
  const missedRate = metrics.truthSelected ? metrics.missed.length / metrics.truthSelected : 0;
  const subpartAccuracy = metrics.subpartTotal ? metrics.subpartCorrect / metrics.subpartTotal : 0;
  const fuzzyRate = metrics.fuzzyExpected ? metrics.fuzzyDetected / metrics.fuzzyExpected : 1;

  t.eq(misRate, 0, `未选题误执行率必须为 0（${metrics.misExecuted.join('、') || '无'}）`);
  t.eq(missedRate, 0, `已选题漏执行率必须为 0（${metrics.missed.join('、') || '无'}）`);
  t.near(subpartAccuracy, 1, 1e-9, '子题选择准确率应为 100%');
  t.near(fuzzyRate, 1, 1e-9, '模糊标记识别率应为 100%（模糊场景必须识别为 UNCERTAIN）');
  t.eq(metrics.exactMismatch.length, 0, `12 类用例状态逐题精确匹配（差异：${metrics.exactMismatch.slice(0, 6).join('、')}）`);
  t.ok(metrics.pendingCases >= 5, `存在模糊范围的用例应有 pending 组（实际 ${metrics.pendingCases} 个）`);
  t.ok(metrics.executed > 0 && metrics.executed < metrics.entries, '执行集合应是部分题目，不是全选');

  t.note(
    `范围解析 12 类用例：题数=${metrics.entries}，真值选中=${metrics.truthSelected}，真值未选=${metrics.truthNotSelected}，真值模糊=${metrics.truthUncertain}；` +
      `未选题误执行率=${(misRate * 100).toFixed(2)}% (${metrics.misExecuted.length}/${metrics.truthNotSelected})；` +
      `已选题漏执行率=${(missedRate * 100).toFixed(2)}% (${metrics.missed.length}/${metrics.truthSelected})；` +
      `子题选择准确率=${(subpartAccuracy * 100).toFixed(2)}% (${metrics.subpartCorrect}/${metrics.subpartTotal})；` +
      `模糊标记识别率=${(fuzzyRate * 100).toFixed(2)}% (${metrics.fuzzyDetected}/${metrics.fuzzyExpected})；` +
      `pending 用例=${metrics.pendingCases}/${metrics.cases}`,
  );

  /* ================================================================ */
  t.section('模糊场景不得自动扩成全部子题');
  /* ================================================================ */
  const partialResolution = resolveScope({
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-partial-parent',
        markType: 'circle',
        bbox: [0.06, 0.15, 0.5, 0.2],
        targetNumber: '1.13',
        coverage: 'partial',
      },
    ],
  });
  const partialStates = statesOf(partialResolution);
  t.eq(partialStates.get('1.13'), 'UNCERTAIN', '父题只被部分覆盖 → UNCERTAIN');
  const partialExecuted = [...partialStates.values()].filter((state) => isSelectedState(state));
  t.eq(partialExecuted.length, 0, '父题范围模糊时不得自动选中任何子题（禁止扩成全部）');
  t.ok(
    ['1.13(1)', '1.13(2)', '1.13(3)', '1.13(4)'].every(
      (key) => partialStates.get(key) === 'UNCERTAIN' || partialStates.get(key) === 'NOT_SELECTED',
    ),
    '模糊场景下子题只能是 UNCERTAIN / NOT_SELECTED，不能 SELECTED',
  );
  t.eq(partialResolution.unresolvedCount, 3, '部分覆盖父题：父题 + 被切到的两个子题 UNCERTAIN');
  t.ok(
    partialResolution.groups.some((group) => group.resolution === 'pending'),
    '范围模糊的题组必须标记 pending，交 UI 弹窗确认',
  );

  // INHERITED_SELECTED 只用于“父级标记明确覆盖整组”；部分覆盖时被覆盖子题是 SELECTED。
  const wholeGroupResolution = resolveScope({
    questions: fixtureQuestions,
    marks: markSetOf('parent-whole').marks,
    questionFilter: 'marked_only',
  });
  const wholeStates = statesOf(wholeGroupResolution);
  t.ok(
    ['1.13(1)', '1.13(2)', '1.13(3)', '1.13(4)'].every(
      (key) => wholeStates.get(key) === 'INHERITED_SELECTED',
    ),
    '父级标记覆盖整组时子题才是 INHERITED_SELECTED',
  );
  const excludeStates = statesOf(resolutions['parent-exclude-fourth']);
  t.ok(
    ['1.13(1)', '1.13(2)', '1.13(3)'].every(
      (key) => excludeStates.get(key) === 'SELECTED',
    ),
    '父级只覆盖部分子题时，被覆盖子题是 SELECTED（不是整组继承）',
  );

  // 模型 target 与几何冲突（target 是 (3)，几何圈的是 (2)）：几何选中 (2)，target 只能 UNCERTAIN。
  const conflictResolution = resolveScope({
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-conflict',
        markType: 'circle',
        bbox: [0.07, 0.295, 0.86, 0.11],
        targetNumber: '1.13',
        targetSubpart: '3',
        coverage: 'full',
      },
    ],
  });
  const conflictStates = statesOf(conflictResolution);
  t.eq(conflictStates.get('1.13(2)'), 'SELECTED', '模型题号错误时按几何选中真正被圈的小题');
  t.eq(conflictStates.get('1.13(3)'), 'UNCERTAIN', '模型 target 与几何冲突的题只能 UNCERTAIN，不得误执行');
  t.eq(
    [...conflictStates.values()].filter((state) => isSelectedState(state)).length,
    1,
    '冲突场景只允许执行几何上明确覆盖的那一道题',
  );

  /* ================================================================ */
  t.section('fixture 其余标记集合（partial / boundary）');
  /* ================================================================ */
  for (const setId of ['partial-second-half', 'boundary-adjacent']) {
    const set = markSetOf(setId);
    const resolution = resolveScope({
      questions: fixtureQuestions,
      marks: set.marks,
      questionFilter: set.questionFilter,
    });
    const states = statesOf(resolution);
    for (const [key, expected] of Object.entries(set.expected)) {
      t.eq(states.get(key) ?? null, expected, `[${setId}] ${key} 期望 ${expected}`);
    }
    t.ok(
      [...states.values()].filter((state) => isSelectedState(state)).length === 0,
      `[${setId}] partially 覆盖不得选中任何题`,
    );
  }

  /* ================================================================ */
  t.section('退出状态：无标记整页全选 / 旧模型兼容');
  /* ================================================================ */
  const allResolution = resolveScope({
    questions: fixtureQuestions,
    marks: [],
    questionFilter: 'all',
  });
  const allStates = statesOf(allResolution);
  t.eq(allStates.get('1.13'), 'SELECTED', '无标记 + question_filter=all → 父题选中');
  t.eq(allStates.get('1.13(2)'), 'INHERITED_SELECTED', '无标记整页全选时子题继承选中');
  t.eq(allStates.get('1.14'), 'SELECTED', '无标记 + all → 独立题选中');
  t.eq(allResolution.manifest.questionFilter, 'all', 'manifest.questionFilter=all');
  t.eq(allResolution.unresolvedCount, 0, '整页全选无待确认项');

  const legacyQuestions: QuestionLike[] = fixtureQuestions.map((question) => ({
    ...question,
    selectedByMark: question.id === 'fixture-scope-q-113',
  }));
  const legacyResolution = resolveScope({
    questions: legacyQuestions,
    marks: [],
    markedLabels: ['1.13 (1)', '1.13 (4)'],
    questionFilter: 'marked_only',
  });
  const legacyStates = statesOf(legacyResolution);
  t.eq(legacyStates.get('1.13'), 'SELECTED', '旧模型 selected=true → 父题选中');
  t.eq(legacyStates.get('1.13(1)'), 'SELECTED', '旧模型 marked_labels 中显式小题 (1) 选中');
  t.eq(legacyStates.get('1.13(4)'), 'SELECTED', '旧模型 marked_labels 中显式小题 (4) 选中');
  t.eq(legacyStates.get('1.13(2)'), 'NOT_SELECTED', '旧模型未标记小题 (2) 不得被选中');
  t.eq(legacyStates.get('1.13(3)'), 'NOT_SELECTED', '旧模型未标记小题 (3) 不得被选中');
  t.eq(legacyStates.get('1.14'), 'NOT_SELECTED', '旧模型未标记的 1.14 不得被选中');

  // 模型声明 marked_only 但没有任何标记证据：保持 1.3.0 的“回退整页”行为。
  const fallbackResolution = resolveScope({
    questions: fixtureQuestions,
    marks: [],
    questionFilter: 'marked_only',
  });
  const fallbackStates = statesOf(fallbackResolution);
  t.ok(
    [...fallbackStates.values()].every((state) => isSelectedState(state)),
    'marked_only 但无任何标记证据时回退为整页解析（保持 1.3.0 行为）',
  );

  // 模型把“只圈了父题号”写成 coverage=full 但 bbox 很小：仍按题号标签处理，不传播给子题。
  const tinyLabelResolution = resolveScope({
    questions: fixtureQuestions,
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-tiny-full',
        markType: 'circle',
        bbox: [0.06, 0.1, 0.1, 0.04],
        targetNumber: '1.13',
        coverage: 'full',
      },
    ],
  });
  const tinyLabelStates = statesOf(tinyLabelResolution);
  t.eq(tinyLabelStates.get('1.13'), 'SELECTED', '只圈父题题号（cov=full 但 bbox 很小）→ 父题选中');
  t.eq(tinyLabelStates.get('1.13(1)'), 'NOT_SELECTED', '题号标签标记不传播给 (1)');
  t.eq(tinyLabelStates.get('1.13(2)'), 'NOT_SELECTED', '题号标签标记不传播给 (2)');
  t.eq(tinyLabelStates.get('1.14'), 'NOT_SELECTED', '题号标签标记不影响相邻题');

  /* ================================================================ */
  t.section('用户框选 regions：框选本身是显式范围');
  /* ================================================================ */
  const regionResolution = resolveScope({
    questions: fixtureQuestions,
    marks: [],
    regions: [{ bbox: [0.05, 0.65, 0.9, 0.26] }],
    questionFilter: 'all',
  });
  const regionStates = statesOf(regionResolution);
  t.eq(regionStates.get('1.14'), 'SELECTED', '框选区域内的 1.14 选中');
  t.eq(regionStates.get('1.13'), 'NOT_SELECTED', '框选区域外的父题不处理');
  t.eq(regionStates.get('1.13(1)'), 'NOT_SELECTED', '框选区域外的子题不处理');

  /* ================================================================ */
  t.section('用户确认 allowed 列表：manifest 唯一执行依据');
  /* ================================================================ */
  const confirmedResolution = resolveScope({
    questions: fixtureQuestions,
    marks: [],
    source: 'user-confirmed',
    options: { allowedQuestionIds: ['fixture-scope-q-113-2'] },
  });
  const confirmedStates = statesOf(confirmedResolution);
  t.eq(confirmedStates.get('1.13(2)'), 'SELECTED', '用户确认列表中的小题选中');
  t.eq(confirmedStates.get('1.13(1)'), 'NOT_SELECTED', '用户确认列表外的小题不选中');
  t.eq(confirmedResolution.manifest.source, 'user-confirmed', 'manifest.source=user-confirmed');
  t.ok(
    confirmedResolution.groups.every((group) => group.resolution === 'confirmed'),
    '用户确认后题组全部 confirmed',
  );

  /* ================================================================ */
  t.section('manifest / applyScopeToQuestions / validateAgainstManifest');
  /* ================================================================ */
  const onlyFirst = resolutions['only-first'];
  const onlyFirstStates = statesOf(onlyFirst);
  t.eq(onlyFirst.manifest.entries.length, 6, 'manifest 覆盖全部 6 道题');
  t.eq(onlyFirst.unresolvedCount, 1, 'only-first 有 1 个待确认项（父题）');
  t.eq(onlyFirst.manifest.questionFilter, 'marked_only', 'manifest.questionFilter 正确');
  t.eq(onlyFirst.manifest.source, 'auto', '自动解析 manifest.source=auto');
  const summary = summarizeManifest(onlyFirst.manifest);
  t.eq(summary.selected, 1, 'manifest 统计：1 题 SELECTED');
  t.eq(summary.uncertain, 1, 'manifest 统计：1 题 UNCERTAIN');
  t.eq(summary.notSelected, 4, 'manifest 统计：4 题 NOT_SELECTED');
  t.eq(onlyFirst.manifest.groups.length, 1, 'only-first 产生 1 个题组');
  t.eq(onlyFirst.manifest.groups[0].subparts.length, 4, '题组包含 4 个子题状态');
  t.eq(onlyFirst.manifest.groups[0].resolution, 'pending', '父题范围模糊 → 题组 pending');
  t.ok(
    onlyFirst.manifest.groups[0].subparts.some(
      (subpart) => subpart.state === 'SELECTED' && subpart.questionId === 'fixture-scope-q-113-1',
    ),
    '题组 subparts 记录 (1) SELECTED 及 questionId',
  );
  t.ok(
    typeof onlyFirstStates.get('1.13') === 'string',
    'states 中保留父题状态供 UI 展示',
  );

  // 构造 QuestionItem 做 applyScopeToQuestions（保留 resolveScope 需要的输入字段之外的最小字段）。
  const asQuestionItems = (questions: QuestionLike[]): QuestionItem[] =>
    questions.map(
      (question) =>
        ({
          ...question,
          type: '解答题',
          options: [],
          answer: '',
          steps: [],
          knowledgePoints: [],
          formulas: [],
          source: '',
          analysis: '',
          image: null,
          confidence: 'high',
          subjectKind: 'stem',
          createdAt: 0,
        }) as unknown as QuestionItem,
    );
  const questionItems = asQuestionItems(fixtureQuestions);
  const applied = applyScopeToQuestions(questionItems, onlyFirst);
  t.eq(applied.kept.length, 1, 'applyScopeToQuestions 只保留 1 道可执行题');
  t.eq(applied.kept[0].number, '1.13 (1)', '可执行题是 1.13 (1)');
  t.eq(applied.kept[0].selection, 'SELECTED', 'kept 题 selection=SELECTED');
  t.eq(applied.kept[0].selectionReason, 'sub-mark', 'kept 题 selectionReason 记录标记来源');
  t.eq(applied.dropped.length, 5, 'applyScopeToQuestions 丢弃 5 道未选/模糊题');
  const pendingInDropped = applied.dropped.find((question) => question.selection === 'UNCERTAIN');
  t.ok(pendingInDropped, '模糊题进入 dropped 并标记 UNCERTAIN');
  t.eq(pendingInDropped?.scopePending, true, '模糊题 scopePending=true（UI 需弹窗确认）');
  t.ok(applied.pendingGroups.length >= 1, 'applyScopeToQuestions 返回待确认题组');
  t.eq(
    questionItems.filter((question) => question.scopePending === true).length,
    1,
    '只有模糊题被标记 scopePending',
  );

  // Track F 最后校验：模型多输出的未选子题必须丢弃。
  // 模拟模型把父题和未被选中的 (2) 也一起输出，但 manifest 只允许 (1)。
  const overOutputQuestions: QuestionLike[] = [
    { id: 'fixture-scope-q-113', number: '1.13', bbox: [0.06, 0.1, 0.88, 0.52], page: 21, sourceImageId: 'fixture-scope-img-1' },
    { id: 'fixture-scope-q-113-1', number: '1.13 (1)', bbox: [0.08, 0.2, 0.84, 0.09], page: 21, sourceImageId: 'fixture-scope-img-1' },
    { id: 'fixture-scope-q-113-2', number: '1.13 (2)', bbox: [0.08, 0.3, 0.84, 0.09], page: 21, sourceImageId: 'fixture-scope-img-1' },
  ];
  const modelOverOutput = asQuestionItems(overOutputQuestions);
  const validated = validateAgainstManifest(modelOverOutput, onlyFirst.manifest);
  t.eq(validated.questions.length, 1, 'validateAgainstManifest 只放行 manifest 白名单中的题');
  t.eq(validated.questions[0].id, 'fixture-scope-q-113-1', '放行的是 (1)');
  t.eq(validated.dropped.length, 2, '模型多输出的父题与 (2) 被丢弃');
  t.eq(validated.missing.length, 0, 'manifest 允许的题都在模型输出中');
  t.eq(validated.allowed, ['fixture-scope-q-113-1'], 'allowed 列表来自 manifest SELECTED 条目');

  const legacyValidate = validateAgainstManifest(modelOverOutput, null);
  t.eq(legacyValidate.questions.length, 3, '没有 manifest 时保持旧行为（不丢弃）');

  /* ================================================================ */
  t.section('父子层级准确率');
  /* ================================================================ */
  const hierarchy = buildHierarchy(fixtureQuestions);
  let parentTotal = 0;
  let parentCorrect = 0;
  for (const question of fixtureQuestions) {
    const node = hierarchy.byId[question.id];
    parentTotal += 1;
    if (question.id === 'fixture-scope-q-113') {
      if (node && node.childrenIds.length === 4 && node.level === 0) parentCorrect += 1;
    } else if (question.id === 'fixture-scope-q-114') {
      if (node && node.parentQuestionId == null && node.level === 0) parentCorrect += 1;
    } else if (node && node.parentQuestionId === 'fixture-scope-q-113') {
      parentCorrect += 1;
    }
  }
  t.near(parentCorrect / parentTotal, 1, 1e-9, '父子层级准确率应为 100%');
  t.note(`父子层级准确率=${((parentCorrect / parentTotal) * 100).toFixed(2)}% (${parentCorrect}/${parentTotal})`);

  /* ================================================================ */
  t.section('输入归一化：snake_case marks 兼容');
  /* ================================================================ */
  const snakeMarks = normalizeScopeMarks([
    {
      id: 'snake-1',
      mark_type: 'circle',
      bbox: [10, 20, 30, 5],
      target_number: '1.13',
      target_subpart: '1',
      coverage: 'full',
    },
    { mark_type: 'label', bbox: null, target_number: '1.13 (2)' },
  ]);
  t.eq(snakeMarks.length, 2, 'normalizeScopeMarks 解析 snake_case marks');
  t.eq(snakeMarks[0].targetNumber, '1.13', 'target_number → targetNumber');
  t.eq(snakeMarks[0].targetSubpart, '1', 'target_subpart → targetSubpart');
  t.eq(snakeMarks[0].coverage, 'full', 'coverage 保留');
  t.ok(
    snakeMarks[0].bbox != null && Math.abs(snakeMarks[0].bbox[0] - 0.1) < 1e-9,
    '百分数 bbox 归一化到 0~1',
  );
  const snakeResolution = resolveScope({
    questions: fixtureQuestions,
    marks: snakeMarks,
    questionFilter: 'marked_only',
  });
  t.eq(scopeStateOf(snakeResolution, 'fixture-scope-q-113-1'), 'SELECTED', 'snake_case marks 也能正确解析选中');

  /* ================================================================ */
  t.section('合并识别的大题（1 道题 original 含 (1)(2)(3)(4)）：仍要生成 ScopeGroup');
  /* ================================================================ */
  // 1.3.0 最常见形态：模型把整道 1.13 当成一个 question 输出。Track F 的
  // splitSelectedParents 只能从 manifest.groups[].subparts 取 allowed，所以必须有组。
  const mergedParent: QuestionLike = {
    id: 'merged-113',
    number: '1.13',
    original:
      '1.13 已知函数 f(x)=x^2-2x+3，完成下列各小题：\n（1）求 f(x) 的最小值。\n（2）求对称轴方程。\n（3）求 f(0) 与 f(2) 的值。\n（4）画出 f(x) 的图像并说明单调性。',
    bbox: [0.05, 0.12, 0.9, 0.6],
    page: 21,
    sourceImageId: 'fixture-scope-img-1',
    parentNumber: '1.13',
  };
  const mergedGroupOf = (resolution: ScopeResolution) =>
    resolution.groups.find((group) => group.parentQuestionId === 'merged-113') ?? null;
  const subpartStateOf = (group: { subparts: Array<{ label: string; state: string }> } | null, label: string) =>
    group?.subparts.find((subpart) => subpart.label.replace(/\s+/g, '') === `1.13(${label})`)?.state ?? null;
  const subpartLabelsOf = (group: { subparts: Array<{ label: string; state: string }> } | null, state: string) =>
    (group?.subparts ?? [])
      .filter((subpart) => subpart.state === state)
      .map((subpart) => subpart.label.replace(/\s+/g, ''));

  // a) 模型明确只标了合并大题的 (2)：父题保留可拆分，group 里只允许 (2)。
  const mergedSubpartResolution = resolveScope({
    questions: [mergedParent],
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-merged-2',
        markType: 'circle',
        bbox: [0.07, 0.31, 0.86, 0.1],
        targetNumber: '1.13',
        targetSubpart: '2',
        coverage: 'full',
      },
    ],
  });
  const mergedSubpartGroup = mergedGroupOf(mergedSubpartResolution);
  t.ok(mergedSubpartGroup != null, '合并大题的 mark 指向小题时也必须生成 ScopeGroup');
  t.eq(mergedSubpartGroup?.parentQuestionId, 'merged-113', 'group.parentQuestionId 指向真实父题');
  t.eq(
    mergedSubpartGroup?.subparts.length,
    4,
    'group.subparts 从 original 提取出 (1)(2)(3)(4)（f(0)/f(2) 函数调用不算小题）',
  );
  t.eq(subpartStateOf(mergedSubpartGroup, '2'), 'SELECTED', 'target_subpart=2 → group 中 (2) SELECTED');
  t.eq(subpartStateOf(mergedSubpartGroup, '1'), 'NOT_SELECTED', '未标记的 (1) 不得被父题带进来');
  t.eq(subpartStateOf(mergedSubpartGroup, '3'), 'NOT_SELECTED', '未标记的 (3) 不得被父题带进来');
  t.eq(subpartStateOf(mergedSubpartGroup, '4'), 'NOT_SELECTED', '未标记的 (4) 不得被父题带进来');
  t.eq(scopeStateOf(mergedSubpartResolution, 'merged-113'), 'SELECTED', '合并父题保留在 kept 里供 F 拆分');
  t.eq(mergedSubpartResolution.unresolvedCount, 0, '明确小题标记无待确认项');
  t.eq(mergedSubpartGroup?.resolution, 'auto', '合并父题明确时 group resolution=auto');
  t.eq(subpartLabelsOf(mergedSubpartGroup, 'SELECTED'), ['1.13(2)'], 'allowed 列表只有 1.13(2)');

  // b) 只圈父题号（label）：父题选中、子题全部 NOT_SELECTED（F 保留整题解）。
  const mergedLabelResolution = resolveScope({
    questions: [mergedParent],
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-merged-label',
        markType: 'circle',
        bbox: [0.06, 0.13, 0.1, 0.04],
        targetNumber: '1.13',
        coverage: 'label',
      },
    ],
  });
  const mergedLabelGroup = mergedGroupOf(mergedLabelResolution);
  t.eq(scopeStateOf(mergedLabelResolution, 'merged-113'), 'SELECTED', '只圈父题号 → 父题 SELECTED');
  t.eq(mergedLabelGroup?.subparts.length, 4, 'label 场景也生成 4 个小题状态');
  t.eq(subpartLabelsOf(mergedLabelGroup, 'SELECTED'), [], '只圈父题号时不得把任何小题标成 SELECTED');
  t.eq(subpartStateOf(mergedLabelGroup, '1'), 'NOT_SELECTED', 'label 标记不传播给 (1)');
  t.eq(mergedLabelGroup?.resolution, 'auto', 'label 场景 group 无需用户确认');

  // c) 标记包住整道合并大题：子题全部 INHERITED_SELECTED，允许整组拆分。
  const mergedWholeResolution = resolveScope({
    questions: [mergedParent],
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-merged-whole',
        markType: 'circle',
        bbox: [0.04, 0.11, 0.92, 0.62],
        targetNumber: '1.13',
        coverage: 'full',
      },
    ],
  });
  const mergedWholeGroup = mergedGroupOf(mergedWholeResolution);
  t.eq(subpartLabelsOf(mergedWholeGroup, 'INHERITED_SELECTED').length, 4, '整组覆盖 → 4 个小题 INHERITED_SELECTED');

  // d) 模型只说 partial 且没包住整题：子题只能 UNCERTAIN，group pending。
  const mergedPartialResolution = resolveScope({
    questions: [mergedParent],
    questionFilter: 'marked_only',
    marks: [
      {
        id: 'm-merged-partial',
        markType: 'circle',
        bbox: [0.06, 0.3, 0.88, 0.2],
        targetNumber: '1.13',
        coverage: 'full',
      },
    ],
  });
  const mergedPartialGroup = mergedGroupOf(mergedPartialResolution);
  t.eq(scopeStateOf(mergedPartialResolution, 'merged-113'), 'UNCERTAIN', '标记没包住合并大题 → 父题 UNCERTAIN');
  t.eq(subpartLabelsOf(mergedPartialGroup, 'UNCERTAIN').length, 4, '合并父题模糊时子题全部 UNCERTAIN');
  t.eq(subpartLabelsOf(mergedPartialGroup, 'SELECTED'), [], '合并父题模糊时不得自动选中子题');
  t.eq(mergedPartialGroup?.resolution, 'pending', '合并父题模糊 → group pending（UI 弹窗确认）');

  // e) 旧模型路径：合并父题 selected=true + marked_labels 里只有 (1)(4) → allowed 仅 1.13(1)/1.13(4)。
  const mergedLegacyResolution = resolveScope({
    questions: [{ ...mergedParent, selectedByMark: true, markType: 'circle' }],
    marks: [],
    markedLabels: ['1.13 (1)', '1.13 (4)'],
    questionFilter: 'marked_only',
  });
  const mergedLegacyGroup = mergedGroupOf(mergedLegacyResolution);
  t.ok(mergedLegacyGroup != null, '旧模型路径（selected + marked_labels）也要生成合并父题组');
  t.eq(subpartLabelsOf(mergedLegacyGroup, 'SELECTED'), ['1.13(1)', '1.13(4)'], '旧模型 marked_labels 决定 allowed');
  t.eq(subpartStateOf(mergedLegacyGroup, '2'), 'NOT_SELECTED', '旧模型未标的小题不得被扩大选中');
  t.eq(subpartStateOf(mergedLegacyGroup, '3'), 'NOT_SELECTED', '旧模型未标的小题不得被扩大选中');
}
