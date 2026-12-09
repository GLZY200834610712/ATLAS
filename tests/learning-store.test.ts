/**
 * v1.5 · 本地人工修正学习库单元测试
 *
 * 覆盖：
 * - 存储位置固定为 <数据根>/05-配置/学习数据/corrections.jsonl（测试全程隔离到临时根，
 *   绝不写真实 E:\ATLAS 数据目录，更不碰 03-数据）；
 * - 追加写入与按写入顺序读回、完整上下文（笔记/科目/图片/题号/人工框）保留；
 * - 空行 / 损坏 JSON / 缺关键字段 / 版本不符 / 半行 被忽略；
 * - 按 notebookId / action 过滤、limit 取最新 N 条、重复写入不丢历史；
 * - learningStats 的 total / byAction / notebooks / lastAt；
 * - computeCropCalibration：4 差值中位数（奇/偶）、先按笔记再按科目回退、
 *   单条差值 clamp ±0.05、样本不足返回 null、minSamples 可配置。
 */

import fs from 'node:fs';
import path from 'node:path';

import type { TestContext } from './helpers';
import { makeTempDir, removeTempDir } from './helpers';

// 学习库所有路径都懒解析 paths.dataPaths()；静态 import 本身不会触发路径解析，
// 因此在模块体里设置 ATLAS_HOME 后，第一次调用数据 API 时才会锁定隔离根。
const TEST_ROOT = makeTempDir('atlas-learning-store-');
process.env.ATLAS_HOME = TEST_ROOT;

import { dataPaths } from '../electron/lib/paths';
import {
  CALIBRATION_DELTA_LIMIT,
  DEFAULT_READ_LIMIT,
  LEARNING_ACTIONS,
  LEARNING_DIR_NAME,
  LEARNING_FILE_NAME,
  MIN_CALIBRATION_SAMPLES,
  computeCropCalibration,
  learningDataDir,
  learningDataFile,
  learningStats,
  readLearningSamples,
  recordLearningSample,
  type LearningAction,
  type LearningBBox,
  type LearningInput,
} from '../electron/lib/learning-store';

/* ================================================================== */
/* 测试辅助                                                             */
/* ================================================================== */

function baseInput(overrides: Partial<LearningInput> = {}): LearningInput {
  return {
    action: 'manual-regions',
    notebookId: 'nb-learning-a',
    notebookName: '学习库测试笔记 A',
    subject: 'math',
    kind: 'stem',
    bookName: '必修一',
    imageId: 'img-1',
    page: 3,
    questionId: 'q-1',
    questionNumber: '1.3',
    regions: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.25 }],
    detail: '用户手动框选',
    ...overrides,
  };
}

function appendRaw(raw: string): void {
  fs.mkdirSync(learningDataDir(), { recursive: true });
  fs.appendFileSync(learningDataFile(), raw, 'utf8');
}

function readFileLines(): string[] {
  return fs
    .readFileSync(learningDataFile(), 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0);
}

/** 去掉文件末尾没有换行符的半行（模拟写入中断，便于后续追加不被污染）。 */
function dropTrailingPartialLine(): void {
  const text = fs.readFileSync(learningDataFile(), 'utf8');
  const index = text.lastIndexOf('\n');
  if (index >= 0) fs.writeFileSync(learningDataFile(), text.slice(0, index + 1), 'utf8');
}

/** 记录一条 manual-crop 校准样本。 */
function recordCrop(
  notebookId: string,
  from: LearningBBox,
  to: LearningBBox,
  extra: Partial<LearningInput> = {},
): void {
  recordLearningSample({
    action: 'manual-crop',
    notebookId,
    fromBbox: from,
    toBbox: to,
    ...extra,
  });
}

/** 在 fromBbox 上叠加偏移得到 toBbox。 */
function shifted(from: LearningBBox, dx: number, dy: number, dw: number, dh: number): LearningBBox {
  return [from[0] + dx, from[1] + dy, from[2] + dw, from[3] + dh];
}

function idsOf(samples: Array<{ id: string }>): string[] {
  return samples.map((sample) => sample.id);
}

/* ================================================================== */
/* 测试                                                                 */
/* ================================================================== */

export default async function run(t: TestContext): Promise<void> {
  try {
    /* -------------------------------------------------------------- */
    t.section('存储位置：05-配置/学习数据，隔离在临时数据根内');
    {
      t.eq(
        path.resolve(dataPaths().root).toLowerCase(),
        path.resolve(TEST_ROOT).toLowerCase(),
        '数据根被隔离到临时目录（不读写真实 E:\\ATLAS）',
      );
      t.eq(
        learningDataDir(),
        path.join(dataPaths().configDir, LEARNING_DIR_NAME),
        '学习数据目录 = <数据根>/05-配置/学习数据',
      );
      t.eq(LEARNING_DIR_NAME, '学习数据', '学习数据目录名');
      t.eq(LEARNING_FILE_NAME, 'corrections.jsonl', '学习数据主文件名');
      t.eq(
        learningDataFile(),
        path.join(learningDataDir(), 'corrections.jsonl'),
        '主文件路径 = 学习数据目录/corrections.jsonl',
      );
      const file = path.resolve(learningDataFile()).toLowerCase();
      t.ok(file.startsWith(path.resolve(TEST_ROOT).toLowerCase()), '学习文件位于隔离的临时数据根内');
      t.ok(!file.includes('03-数据'), '学习数据绝不写入 03-数据');
      t.ok(!file.includes('03-数据\\notebooks'), '学习数据与笔记数据目录分离');
      t.eq(DEFAULT_READ_LIMIT, 5000, '默认读取窗口为最近 5000 行');
      t.eq(CALIBRATION_DELTA_LIMIT, 0.05, '单条校准差值上限 ±0.05');
      t.eq(MIN_CALIBRATION_SAMPLES, 3, '默认最少校准样本数为 3');
    }

    /* -------------------------------------------------------------- */
    t.section('空库：文件不存在时读取/统计/校准都安全返回');
    {
      t.eq(fs.existsSync(learningDataFile()), false, '尚未写入时主文件不存在');
      t.eq(readLearningSamples(), [], '空库读取返回空数组');
      t.eq(readLearningSamples({ notebookId: 'nb-learning-a' }), [], '空库按笔记过滤返回空');
      t.eq(
        learningStats(),
        {
          total: 0,
          byAction: {
            'manual-regions': 0,
            'manual-crop': 0,
            'scope-confirmed': 0,
            'orientation-confirmed': 0,
          },
          lastAt: null,
          notebooks: 0,
        },
        '空库统计全为 0',
      );
      t.eq(computeCropCalibration('nb-learning-a', { subject: 'math' }), null, '空库校准返回 null');
      t.eq(fs.existsSync(learningDataDir()), false, '只读操作不会创建学习数据目录');
      t.eq(LEARNING_ACTIONS.length, 4, '四种学习动作');
      t.ok(LEARNING_ACTIONS.includes('manual-crop'), '包含 manual-crop 动作');
    }

    /* -------------------------------------------------------------- */
    t.section('追加写入 + 按写入顺序读回（含完整上下文）');
    const s1 = recordLearningSample(baseInput());
    const s2 = recordLearningSample({
      action: 'manual-crop',
      notebookId: 'nb-learning-a',
      subject: 'math',
      imageId: 'img-2',
      page: 5,
      questionId: 'q-2',
      questionNumber: '2.1',
      fromBbox: [0.1, 0.2, 0.3, 0.1],
      toBbox: [0.12, 0.21, 0.31, 0.11],
      detail: '自动框偏上，人工下移',
    });
    {
      t.ok(fs.existsSync(learningDataFile()), '写入后主文件存在');
      t.ok(fs.readFileSync(learningDataFile(), 'utf8').endsWith('\n'), '每行样本以换行结尾（追加写）');
      t.eq(typeof s1.id, 'string', '样本 id 为字符串');
      t.ok(s1.id.length >= 8, '样本 id 非空');
      t.eq(s1.version, 1, '样本版本为 1');
      t.ok(Number.isFinite(s1.at) && s1.at > 0, '样本时间戳有效');
      t.eq(s1.action, 'manual-regions', '写入返回动作');
      t.eq(s1.notebookId, 'nb-learning-a', '写入返回笔记 id');

      const lines = readFileLines();
      t.eq(lines.length, 2, '两行 JSONL');
      t.eq((JSON.parse(lines[0]) as { id: string }).id, s1.id, '第一行对应第一条样本');
      t.eq((JSON.parse(lines[1]) as { id: string }).id, s2.id, '第二行对应第二条样本');

      const all = readLearningSamples();
      t.eq(all.length, 2, '读回两条样本');
      t.eq(idsOf(all), [s1.id, s2.id], '读回顺序与写入顺序一致（旧→新）');
      t.ok(all[0].at <= all[1].at, '时间戳不倒退');

      const first = all[0];
      t.eq(first.action, 'manual-regions', '上下文：动作');
      t.eq(first.notebookName, '学习库测试笔记 A', '上下文：笔记名');
      t.eq(first.subject, 'math', '上下文：科目');
      t.eq(first.kind, 'stem', '上下文：类型');
      t.eq(first.bookName, '必修一', '上下文：书名列');
      t.eq(first.imageId, 'img-1', '上下文：来源图片');
      t.eq(first.page, 3, '上下文：页码');
      t.eq(first.questionId, 'q-1', '上下文：题目 id');
      t.eq(first.questionNumber, '1.3', '上下文：题号');
      t.eq(first.detail, '用户手动框选', '上下文：修正说明');
      t.eq(first.regions, [{ x: 0.1, y: 0.2, w: 0.3, h: 0.25 }], '上下文：人工框列表');

      t.eq(all[1].fromBbox, [0.1, 0.2, 0.3, 0.1], '修正前自动框被保存');
      t.eq(all[1].toBbox, [0.12, 0.21, 0.31, 0.11], '修正后人工框被保存');
    }

    /* -------------------------------------------------------------- */
    t.section('损坏数据：空行/坏 JSON/缺字段/版本不符/半行全部忽略');
    {
      appendRaw('\n');
      appendRaw('   \r\n');
      appendRaw('{这不是 JSON}\n');
      appendRaw('{"id":"bad-line"}\n');
      appendRaw('{"version":1,"action":"manual-crop","notebookId":"nb-learning-a"}\n');
      appendRaw('{"version":2,"id":"v2","at":1,"action":"manual-crop","notebookId":"nb-learning-a"}\n');
      appendRaw('null\n');
      appendRaw('[]\n');
      appendRaw('"just a string"\n');
      t.eq(readLearningSamples().length, 2, '损坏行不产生样本，也不影响已有样本');

      appendRaw(
        `${JSON.stringify({ version: 1, id: 'hand-written', at: 123, action: 'scope-confirmed', notebookId: 'nb-learning-a' })}\n`,
      );
      const afterAppend = readLearningSamples();
      t.eq(afterAppend.length, 3, '损坏行之后的有效行仍能读回');
      t.eq(afterAppend[2].id, 'hand-written', '手写有效行在末尾');

      const s3 = recordLearningSample(baseInput({ questionId: 'q-3', questionNumber: '1.4' }));
      t.eq(readLearningSamples().length, 4, '损坏行之后继续追加不丢数据');
      t.eq(readLearningSamples()[3].id, s3.id, '新样本追加在末尾');

      // 模拟进程在写最后一行的中途退出：半行 JSON 不应破坏读取。
      appendRaw('{"version":1,"id":"partial","at"');
      t.eq(readLearningSamples().length, 4, '末尾半行被忽略');
      dropTrailingPartialLine();
      const s4 = recordLearningSample({
        action: 'scope-confirmed',
        notebookId: 'nb-learning-a',
        questionId: 'q-4',
      });
      const afterPartial = readLearningSamples();
      t.eq(afterPartial.length, 5, '清掉半行后继续写入正常');
      t.eq(afterPartial[4].id, s4.id, '半行没有吞掉后续样本');
      t.ok(fs.readFileSync(learningDataFile(), 'utf8').endsWith('\n'), '修复后文件仍以换行结尾');
    }

    /* -------------------------------------------------------------- */
    t.section('按 notebookId / action 过滤 + limit 取最新 N 条');
    const b1 = recordLearningSample(baseInput({ notebookId: 'nb-learning-b', notebookName: '笔记 B' }));
    const b2 = recordLearningSample(baseInput({ notebookId: 'nb-learning-b', notebookName: '笔记 B' }));
    const b3 = recordLearningSample({
      action: 'scope-confirmed',
      notebookId: 'nb-learning-b',
      notebookName: '笔记 B',
      page: 7,
      detail: '用户确认整页范围',
    });
    const b4 = recordLearningSample({
      action: 'manual-crop',
      notebookId: 'nb-learning-b',
      notebookName: '笔记 B',
      fromBbox: [0.2, 0.2, 0.4, 0.2],
      toBbox: [0.21, 0.21, 0.41, 0.21],
    });
    const b5 = recordLearningSample(baseInput({ notebookId: 'nb-learning-b', notebookName: '笔记 B' }));
    const c1 = recordLearningSample({
      action: 'orientation-confirmed',
      notebookId: 'nb-learning-c',
      notebookName: '笔记 C',
      imageId: 'img-c',
      detail: '用户纠正方向 180°',
    });
    {
      const all = readLearningSamples();
      const notebookB = readLearningSamples({ notebookId: 'nb-learning-b' });
      t.eq(notebookB.length, 5, '按笔记过滤只返回该笔记样本');
      t.ok(notebookB.every((sample) => sample.notebookId === 'nb-learning-b'), '过滤结果的 notebookId 全部匹配');
      t.eq(idsOf(notebookB), [b1.id, b2.id, b3.id, b4.id, b5.id], '过滤结果保持写入顺序');

      const regions = readLearningSamples({ action: 'manual-regions' });
      const expectedRegions = all.filter((sample) => sample.action === 'manual-regions');
      t.eq(regions.length, expectedRegions.length, '按动作过滤数量正确');
      t.ok(regions.every((sample) => sample.action === 'manual-regions'), '动作过滤结果全部匹配');

      const combined = readLearningSamples({ notebookId: 'nb-learning-b', action: 'manual-regions' });
      t.eq(idsOf(combined), [b1.id, b2.id, b5.id], '笔记 + 动作组合过滤');

      const latest2 = readLearningSamples({ notebookId: 'nb-learning-b', limit: 2 });
      t.eq(idsOf(latest2), [b4.id, b5.id], 'limit 取窗口内最新 N 条，结果仍按旧→新');
      t.eq(readLearningSamples({ notebookId: 'nb-learning-b', limit: 99 }).length, 5, 'limit 大于数量时返回全部');
      t.eq(readLearningSamples({ notebookId: 'nb-learning-b', limit: 0 }).length, 5, 'limit=0 视为不限制');
      t.eq(readLearningSamples({ notebookId: 'nb-learning-c' }).length, 1, '单条笔记过滤');
      t.eq(readLearningSamples({ notebookId: 'nb-learning-c' })[0].id, c1.id, '单条笔记 id');
      t.eq(readLearningSamples({ action: 'orientation-confirmed' })[0].id, c1.id, '方向确认样本可过滤');
      t.eq(readLearningSamples({ notebookId: 'nb-不存在' }), [], '无匹配笔记返回空数组');
    }

    /* -------------------------------------------------------------- */
    t.section('learningStats：total / byAction / notebooks / lastAt');
    {
      const all = readLearningSamples();
      const stats = learningStats();
      t.eq(stats.total, all.length, 'total 等于窗口内有效样本数');
      t.eq(Object.keys(stats.byAction).length, 4, 'byAction 固定包含四种动作');
      const expectedByAction: Record<string, number> = {
        'manual-regions': 0,
        'manual-crop': 0,
        'scope-confirmed': 0,
        'orientation-confirmed': 0,
      };
      for (const sample of all) expectedByAction[sample.action] += 1;
      t.eq(stats.byAction, expectedByAction, 'byAction 计数正确');
      t.eq(
        Object.values(stats.byAction).reduce((sum, count) => sum + count, 0),
        stats.total,
        'byAction 之和等于 total',
      );
      t.eq(stats.notebooks, new Set(all.map((sample) => sample.notebookId)).size, 'notebooks 为去重笔记数');
      t.eq(stats.notebooks, 3, '当前窗口共 3 个笔记');
      t.eq(stats.lastAt, Math.max(...all.map((sample) => sample.at)), 'lastAt 为最近样本时间');
      t.ok(stats.lastAt !== null && stats.lastAt > 0, 'lastAt 非空');
    }

    /* -------------------------------------------------------------- */
    t.section('校准：默认样本不足返回 null，minSamples 可下调');
    {
      t.eq(computeCropCalibration('nb-learning-a'), null, '只有 1 条带前后框的 manual-crop，默认 3 条时返回 null');
      t.eq(
        computeCropCalibration('nb-learning-new', { subject: 'math' }),
        null,
        '本笔记无样本且同科目也只有 1 条时返回 null',
      );
      t.eq(computeCropCalibration('nb-learning-new'), null, '无样本且未给科目时返回 null');

      const single = computeCropCalibration('nb-learning-a', { minSamples: 1 });
      t.ok(single !== null, 'minSamples=1 时单条样本即可返回校准');
      if (single) {
        t.eq(single.scope, 'notebook', '单条样本来自本笔记');
        t.eq(single.samples, 1, '使用 1 条样本');
        t.near(single.dx, 0.02, 1e-9, '单条样本 dx = 0.12-0.10');
        t.near(single.dy, 0.01, 1e-9, '单条样本 dy = 0.21-0.20');
        t.near(single.dw, 0.01, 1e-9, '单条样本 dw = 0.31-0.30');
        t.near(single.dh, 0.01, 1e-9, '单条样本 dh = 0.11-0.10');
      }
      const zeroMin = computeCropCalibration('nb-learning-a', { minSamples: 0 });
      t.ok(zeroMin !== null, 'minSamples<=0 归一为 1，不崩溃');
    }

    /* -------------------------------------------------------------- */
    t.section('校准：本笔记 4 条样本取中位数（偶数中位数）');
    {
      const notebookId = 'nb-calib-median';
      const subject = 'calib-median-subject';
      const from: LearningBBox = [0.1, 0.1, 0.2, 0.2];
      const offsets: Array<[number, number, number, number]> = [
        [0.01, -0.04, 0.01, 0.04],
        [0.02, -0.02, 0.01, 0.0],
        [0.03, 0.02, 0.02, 0.0],
        [0.04, 0.04, 0.02, 0.01],
      ];
      for (const [dx, dy, dw, dh] of offsets) {
        recordCrop(notebookId, from, shifted(from, dx, dy, dw, dh), { subject });
      }
      const calibration = computeCropCalibration(notebookId, { subject });
      t.ok(calibration !== null, '4 条样本可计算校准');
      if (calibration) {
        t.eq(calibration.scope, 'notebook', '本笔记样本足够时使用 notebook 作用域');
        t.eq(calibration.samples, 4, '使用 4 条样本');
        t.near(calibration.dx, 0.025, 1e-9, 'dx 偶数中位数 = (0.02+0.03)/2');
        t.near(calibration.dy, 0, 1e-9, 'dy 偶数中位数 = 0');
        t.near(calibration.dw, 0.015, 1e-9, 'dw 偶数中位数 = (0.01+0.02)/2');
        t.near(calibration.dh, 0.005, 1e-9, 'dh 偶数中位数 = (0+0.01)/2');
      }
      // manual-regions / scope-confirmed 即使带 fromBbox/toBbox 也不参与截图框校准。
      recordLearningSample({
        action: 'manual-regions',
        notebookId,
        fromBbox: from,
        toBbox: shifted(from, 0.04, 0.04, 0.04, 0.04),
      });
      const stillFour = computeCropCalibration(notebookId, { subject });
      t.eq(stillFour?.samples, 4, '非 manual-crop 样本不参与校准');
    }

    /* -------------------------------------------------------------- */
    t.section('校准：本笔记不足时回退同科目（跨笔记），本笔记够数则优先');
    {
      const subject = 'calib-subject';
      const from: LearningBBox = [0.1, 0.1, 0.2, 0.2];
      // 笔记 A 只有 2 条，笔记 B 有 3 条；A/B 同科目。
      recordCrop('nb-calib-sub-a', from, shifted(from, 0.01, 0.01, 0.01, 0.01), { subject });
      recordCrop('nb-calib-sub-a', from, shifted(from, 0.03, 0.01, 0.01, 0.01), { subject });
      for (let index = 0; index < 3; index += 1) {
        recordCrop('nb-calib-sub-b', from, shifted(from, 0.02, 0.01, 0.01, 0.01), { subject });
      }

      const fallback = computeCropCalibration('nb-calib-sub-a', { subject });
      t.ok(fallback !== null, '笔记样本不足时用同科目样本回退');
      if (fallback) {
        t.eq(fallback.scope, 'subject', '回退作用域为 subject');
        t.eq(fallback.samples, 5, '同科目跨笔记共 5 条样本（2 + 3）');
        t.near(fallback.dx, 0.02, 1e-9, '同科目 dx 5 条中位数 = 0.02');
        t.near(fallback.dy, 0.01, 1e-9, '同科目 dy 中位数 = 0.01');
        t.near(fallback.dw, 0.01, 1e-9, '同科目 dw 中位数 = 0.01');
        t.near(fallback.dh, 0.01, 1e-9, '同科目 dh 中位数 = 0.01');
      }
      t.eq(
        computeCropCalibration('nb-calib-sub-a'),
        null,
        '不提供科目时无法回退，样本不足返回 null',
      );

      const ownEnough = computeCropCalibration('nb-calib-sub-b', { subject });
      t.eq(ownEnough?.scope, 'notebook', '本笔记样本够数时优先 notebook（即使科目池更大）');
      t.eq(ownEnough?.samples, 3, '本笔记 3 条样本');
      t.near(ownEnough?.dx ?? Number.NaN, 0.02, 1e-9, '本笔记 dx 中位数');

      const unknownNotebook = computeCropCalibration('nb-calib-sub-never-seen', { subject });
      t.eq(unknownNotebook?.scope, 'subject', '陌生笔记也可按科目回退');
      t.eq(unknownNotebook?.samples, 5, '陌生笔记使用同科目全部样本');

      t.eq(
        computeCropCalibration('nb-calib-sub-a', { subject, minSamples: 6 }),
        null,
        '科目样本也不足 minSamples 时返回 null',
      );
    }

    /* -------------------------------------------------------------- */
    t.section('校准：单条差值 clamp ±0.05，缺前后框的样本被忽略');
    {
      const notebookId = 'nb-calib-clamp';
      const from: LearningBBox = [0.1, 0.1, 0.2, 0.2];
      const bigJump: LearningBBox = [1.0, 0.0, 0.5, 0.1]; // 差值 +0.9 / -0.1 / +0.3 / -0.1
      for (let index = 0; index < 3; index += 1) recordCrop(notebookId, from, bigJump);

      // 只有 toBbox（没有自动框）→ 不能参与校准。
      recordLearningSample({
        action: 'manual-crop',
        notebookId,
        toBbox: [0.3, 0.3, 0.2, 0.2],
      });
      const calibration = computeCropCalibration(notebookId);
      t.ok(calibration !== null, '3 条有效样本可计算校准');
      if (calibration) {
        t.eq(calibration.scope, 'notebook', 'clamp 样本来自本笔记');
        t.eq(calibration.samples, 3, '缺 fromBbox 的样本被忽略');
        t.near(calibration.dx, 0.05, 1e-9, 'dx 差值 +0.9 被 clamp 到 +0.05');
        t.near(calibration.dy, -0.05, 1e-9, 'dy 差值 -0.1 被 clamp 到 -0.05');
        t.near(calibration.dw, 0.05, 1e-9, 'dw 差值 +0.3 被 clamp 到 +0.05');
        t.near(calibration.dh, -0.05, 1e-9, 'dh 差值 -0.1 被 clamp 到 -0.05');
        t.ok(
          Math.abs(calibration.dx) <= CALIBRATION_DELTA_LIMIT &&
            Math.abs(calibration.dy) <= CALIBRATION_DELTA_LIMIT &&
            Math.abs(calibration.dw) <= CALIBRATION_DELTA_LIMIT &&
            Math.abs(calibration.dh) <= CALIBRATION_DELTA_LIMIT,
          '校准结果不超过 ±0.05',
        );
      }
      t.eq(
        computeCropCalibration(notebookId, { minSamples: 5 }),
        null,
        'minSamples 大于有效样本数时返回 null',
      );
      t.eq(
        computeCropCalibration(notebookId, { minSamples: 2 })?.samples,
        3,
        'minSamples 可调低，返回全部有效样本',
      );
    }

    /* -------------------------------------------------------------- */
    t.section('重复调用：连续追加 12 条不丢历史、id 唯一、顺序稳定');
    {
      const before = readLearningSamples().length;
      const recorded: string[] = [];
      for (let index = 0; index < 12; index += 1) {
        const sample = recordLearningSample(
          baseInput({
            notebookId: 'nb-learning-repeat',
            notebookName: '重复写入测试',
            action: index % 2 === 0 ? 'manual-regions' : 'scope-confirmed',
            questionId: `q-repeat-${index}`,
          }),
        );
        recorded.push(sample.id);
      }
      const repeatSamples = readLearningSamples({ notebookId: 'nb-learning-repeat' });
      t.eq(readLearningSamples().length, before + 12, '追加 12 条后总样本数增加 12');
      t.eq(repeatSamples.length, 12, '该笔记读回 12 条');
      t.eq(idsOf(repeatSamples), recorded, '读回顺序与写入顺序一致');
      t.eq(new Set(idsOf(repeatSamples)).size, 12, '每次写入生成唯一 id');
      t.eq(learningStats().total, readLearningSamples().length, '统计 total 与读取窗口一致');
    }

    /* -------------------------------------------------------------- */
    t.section('健壮性：非法输入抛可捕获错误，落盘失败不向调用方抛错');
    {
      const bogusAction = 'bogus-action' as unknown as LearningAction;
      t.throws(
        () => recordLearningSample({ ...baseInput(), action: bogusAction }),
        'action',
        '未知动作抛出可捕获错误',
      );
      t.throws(
        () => recordLearningSample({ ...baseInput(), notebookId: '   ' }),
        'notebookId',
        '缺少笔记 id 抛出可捕获错误',
      );

      // 把学习数据目录换成同名文件，模拟磁盘/权限异常：写入只告警、不崩溃。
      fs.rmSync(learningDataDir(), { recursive: true, force: true });
      fs.writeFileSync(learningDataDir(), 'blocked-by-file', 'utf8');
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]): void => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
      };
      let thrown: unknown = null;
      try {
        recordLearningSample(baseInput({ notebookId: 'nb-learning-broken' }));
      } catch (error) {
        thrown = error;
      } finally {
        console.warn = originalWarn;
      }
      t.eq(thrown, null, '落盘失败时不向调用方抛错');
      t.ok(
        warnings.some((line) => line.includes('写入学习样本失败')),
        '落盘失败时输出可排查的 console.warn（不污染用户流程）',
      );
      t.eq(readLearningSamples(), [], '存储损坏时读取按空库处理');
      t.eq(learningStats().total, 0, '存储损坏时统计按空库处理');
    }
  } finally {
    // 恢复环境变量并删除隔离根，保证不留下任何测试数据。
    if (process.env.ATLAS_HOME === TEST_ROOT) delete process.env.ATLAS_HOME;
    try {
      removeTempDir(TEST_ROOT);
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
}
