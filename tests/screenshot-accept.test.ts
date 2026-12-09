/**
 * v1.5.3 · 截图判定优化单元测试
 *
 * 真实 20 页跑批里 69/80 截图是 PENDING_REVIEW，绝大多数是
 * 「题号命中、题干相似度 1，只是读回疑似截断 / 贴边墨迹略高」。
 * 这里验证自动扩边修复的准入条件与几何扩展，避免人工确认淹没用户。
 */

import type { TestContext } from './helpers';
import {
  expandNormalizedBBox,
  shouldAttemptTruncationRepair,
} from '../electron/lib/trace-validate';
import { applyBulkLowRiskConfirmation } from '../electron/lib/manual-crop';
import { screenshotLowRiskConfirmable } from '../shared/screenshot';
import type { ScreenshotValidation } from '../shared/types';
import type { Notebook, QuestionItem } from '../shared/types';

function validation(overrides: Record<string, unknown>, passed = true): ScreenshotValidation {
  return {
    passed,
    score: 1,
    checkedAt: Date.now(),
    note: '通过：题号命中，题干相似度 1；提示：读回检测到疑似截断（半个公式 / 半行字）',
    checks: {
      file: true,
      blank: true,
      number: true,
      stem: true,
      stemScore: 1,
      truncated: false,
      borderTruncated: false,
      crossQuestion: true,
      bbox: true,
      orientation: true,
      ...overrides,
    },
  } as unknown as ScreenshotValidation;
}

export default async function run(t: TestContext): Promise<void> {
  t.section('截图疑似截断：自动扩边修复准入');
  t.ok(
    shouldAttemptTruncationRepair(validation({ borderTruncated: true, truncated: false })),
    '题号+题干命中、本地贴边截断 → 允许扩边修复',
  );
  t.ok(
    !shouldAttemptTruncationRepair(validation({ readback: true, truncated: false })),
    '只有读回声称截断、本地无贴边墨迹 → 不静默接受（走人工批量确认）',
  );
  t.ok(
    shouldAttemptTruncationRepair(validation({ borderTruncated: true, truncated: false }), {
      numberUnreliable: true,
    }),
    '英语题号不可靠时由题干承担，也允许',
  );
  t.ok(
    !shouldAttemptTruncationRepair(validation({ truncated: true })),
    '没有截断提示时不扩边',
  );
  t.ok(
    !shouldAttemptTruncationRepair(validation({ stem: false, stemScore: 0.4 })),
    '题干不达标时不扩边',
  );
  t.ok(
    !shouldAttemptTruncationRepair(validation({ passed: false }, false)),
    '有硬失败时不扩边',
  );
  t.ok(
    !shouldAttemptTruncationRepair(validation({ borderTruncated: true, stemScore: 0.74 })),
    '题干相似度低于 0.75 时不冒险扩边',
  );

  t.section('bbox 扩边几何');
  const bbox: [number, number, number, number] = [0.2, 0.3, 0.4, 0.3];
  const padded = expandNormalizedBBox(bbox, 0.02);
  t.near(padded[0], 0.18);
  t.near(padded[1], 0.28);
  t.near(padded[2], 0.44);
  t.near(padded[3], 0.34);
  const clamped = expandNormalizedBBox([0.01, 0.01, 0.2, 0.2], 0.05);
  t.ok(clamped[0] === 0 && clamped[1] === 0, '扩展后夹紧到页面内');
  t.ok(clamped[0] + clamped[2] <= 1.0001 && clamped[1] + clamped[3] <= 1.0001, '扩展后不越界');
  const tiny = expandNormalizedBBox([0.9, 0.9, 0.05, 0.05], 0.1);
  t.ok(tiny[2] > 0 && tiny[3] > 0, '极端 bbox 也不会出现负尺寸');

  t.section('低风险截图批量确认');
  const lowRisk = questionWith(validation({ stemScore: 1, borderTruncated: false }));
  const notLow = questionWith(validation({ stemScore: 0.4, stem: false }));
  const hardFailed = questionWith(validation({ passed: false }, false));
  t.ok(screenshotLowRiskConfirmable(lowRisk), '题号+题干匹配的低风险截图可批量确认');
  t.ok(!screenshotLowRiskConfirmable(notLow), '题干不达标的截图不能批量确认');
  t.ok(!screenshotLowRiskConfirmable(hardFailed), '有硬失败的截图不能批量确认');
  const borderRisk = questionWith(
    validation({ borderTruncated: true, borderInk: 4.8, stemScore: 0.79 }),
  );
  t.ok(
    screenshotLowRiskConfirmable(borderRisk),
    '贴边墨迹略高但题号+题干匹配（≥0.75）可列入一次性确认',
  );
  const borderTooMuch = questionWith(
    validation({ borderTruncated: true, borderInk: 8, stemScore: 0.9 }),
  );
  t.ok(!screenshotLowRiskConfirmable(borderTooMuch), '墨迹密度过高时不列入低风险');
  const notebook = {
    id: 'learn-nb',
    name: '学习测试',
    subject: 'math',
    kind: 'stem',
    questions: [lowRisk, notLow],
    updatedAt: 0,
  } as unknown as Notebook;
  const bulk = applyBulkLowRiskConfirmation(notebook);
  t.eq(bulk.confirmedIds.length, 1, '只确认低风险题');
  const confirmed = bulk.notebook.questions.find((row) => row.id === lowRisk.id)!;
  t.eq(confirmed.screenshotStatus, 'RECOVERED', '批量确认后标记为 RECOVERED');
  t.eq(confirmed.trace?.screenshot.validated, true, '批量确认后截图视为可用');
  t.ok(Boolean(confirmed.screenshotConfirmedAt), '记录人工确认时间');
  t.ok(!confirmed.cropWarning, '清除待确认警告');
  const untouched = bulk.notebook.questions.find((row) => row.id === notLow.id)!;
  t.eq(untouched.screenshotStatus, 'PENDING_REVIEW', '非低风险题保持原状态');
}

function questionWith(validation: ScreenshotValidation): QuestionItem {
  return {
    id: `q-${Math.random().toString(36).slice(2, 8)}`,
    number: '1.1',
    page: 1,
    original: '求函数的最小值',
    options: [],
    screenshotStatus: 'PENDING_REVIEW',
    cropWarning: '读回检测到疑似截断',
    bbox: [0.1, 0.2, 0.3, 0.1],
    trace: {
      screenshot: {
        status: 'PENDING_REVIEW',
        path: 'crop.jpg',
        bbox: [0.1, 0.2, 0.3, 0.1],
        validated: false,
        recovered: false,
        pageFallback: false,
        attempts: [],
        validation,
      },
      bbox: [0.1, 0.2, 0.3, 0.1],
    },
  } as unknown as QuestionItem;
}
