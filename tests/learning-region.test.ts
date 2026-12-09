/**
 * v1.5.5 · 从人工框选修正推导截图框校准对
 *
 * 用户认为“只要是人工纠正都应算学习数据”；这里验证：
 *  - 一个修正框只覆盖一道题时，旧自动 bbox → 人工修正框 可以成为校准对；
 *  - 覆盖多题、面积差异过大的框不硬凑校准对；
 *  - 推导出的样本写入 manual-crop，且重复保存不会产生重复样本；
 *  - 推导样本会让学习候选的“可用于截图框校准的修正对”增加。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from './helpers';

const TEST_ROOT = path.join(os.tmpdir(), `atlas-learning-region-${process.pid}-${Date.now()}`);
fs.rmSync(TEST_ROOT, { recursive: true, force: true });
fs.mkdirSync(TEST_ROOT, { recursive: true });
process.env.ATLAS_HOME = TEST_ROOT;

import type { ImageRegion, Notebook, QuestionItem } from '../shared/types';
import {
  deriveRegionCorrectionPairs,
  recordRegionCorrectionSamples,
} from '../electron/lib/learning-backfill';
import { listCalibrationCandidates, readLearningSamples } from '../electron/lib/learning-store';

function region(id: string, x: number, y: number, w: number, h: number): ImageRegion {
  return { id, x, y, w, h, createdAt: 1 };
}

function question(id: string, number: string, bbox: [number, number, number, number]): QuestionItem {
  return {
    id,
    number,
    page: 1,
    bbox,
    sourceImageId: 'img-1',
    original: '',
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
    createdAt: 1,
  } as unknown as QuestionItem;
}

function notebook(): Notebook {
  return {
    id: 'nb-region',
    name: '框选学习测试',
    subject: 'math',
    kind: 'stem',
    bookName: '测试教材',
    sourceImages: [
      {
        id: 'img-1',
        fileName: 'p1.jpg',
        relPath: '03-数据/notebooks/nb-region/images/p1.jpg',
        thumbRelPath: null,
        width: 1000,
        height: 1400,
        page: 1,
        status: 'done',
        error: null,
        regions: [],
        markings: [],
        addedAt: 1,
        analyzedAt: 1,
      },
    ],
    questions: [
      question('q1', '1.1', [0.1, 0.2, 0.5, 0.15]),
      question('q2', '1.2', [0.1, 0.5, 0.5, 0.15]),
    ],
    sections: [],
    highlights: [],
    status: 'ready',
    createdAt: 1,
    updatedAt: 1,
  } as unknown as Notebook;
}

export default async function run(t: TestContext): Promise<void> {
  const questions = notebook().questions;

  t.section('修正框 → 题目匹配');
  {
    const pairs = deriveRegionCorrectionPairs(
      [region('r1', 0.08, 0.18, 0.55, 0.22)],
      questions,
    );
    t.eq(pairs.length, 1, '只覆盖一道题的修正框可推导一对');
    t.eq(pairs[0]?.questionId, 'q1', '匹配到正确题目');
    t.eq(pairs[0]?.fromBbox, [0.1, 0.2, 0.5, 0.15], 'fromBbox 为旧自动框');
    t.eq(pairs[0]?.toBbox, [0.08, 0.18, 0.55, 0.22], 'toBbox 为人工修正框');

    const multi = deriveRegionCorrectionPairs(
      [region('r-all', 0.05, 0.1, 0.9, 0.7)],
      questions,
    );
    t.eq(multi.length, 0, '一个框覆盖多题时不硬凑校准对');
    const tooBig = deriveRegionCorrectionPairs(
      [region('r-big', 0.0, 0.0, 1, 1)],
      questions,
    );
    t.eq(tooBig.length, 0, '面积差异过大的整页框不算校准对');
    const empty = deriveRegionCorrectionPairs([], questions);
    t.eq(empty.length, 0, '没有框时返回空');
  }

  t.section('写入学习库与去重');
  {
    const book = notebook();
    const created = recordRegionCorrectionSamples(
      book,
      'img-1',
      [region('r1', 0.08, 0.18, 0.55, 0.22)],
      '测试：从框选修正推导',
    );
    t.eq(created, 1, '首次写入 1 对');
    const samples = readLearningSamples({ action: 'manual-crop' });
    t.eq(samples.length, 1, '推导样本写入 manual-crop');
    t.eq(samples[0]?.fromBbox, [0.1, 0.2, 0.5, 0.15], '保存修正前自动框');
    t.eq(samples[0]?.toBbox, [0.08, 0.18, 0.55, 0.22], '保存修正后人工框');
    t.ok(String(samples[0]?.detail ?? '').includes('框选修正'), 'detail 标明来源');
    const again = recordRegionCorrectionSamples(
      book,
      'img-1',
      [region('r1', 0.08, 0.18, 0.55, 0.22)],
      '重复保存',
    );
    t.eq(again, 0, '重复保存不重复计入');
    t.eq(readLearningSamples({ action: 'manual-crop' }).length, 1, '学习库仍只有 1 条');

    // 用户看到的是“全部人工修正”；推导对应增加可校准候选
    const candidates = listCalibrationCandidates();
    t.eq(candidates[0]?.pairs, 1, '候选显示可校准修正对 1');
    t.eq(candidates[0]?.required, 3, '自动学习阈值仍为 3 对');
    t.ok(!candidates[0]?.active && !candidates[0]?.automatic, '1 对不足自动阈值，需继续积累或手动学习');
  }
}
