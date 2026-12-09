/**
 * ATLAS v1.5.5 · 从“人工框选修正”历史中补学截图框对照
 *
 * 用户手动画框纠正题目区域时，虽然不像“人工截图”那样直接记录自动框，
 * 但当时该题在笔记本里的旧 bbox 仍然存在；只要一个修正框恰好只覆盖一道题，
 * 就可以把「旧自动 bbox → 人工修正框」当作一对校准样本。
 *
 * 这样所有人工纠正都会进入学习库；能推导出前后对照的样本会参与截图框校准，
 * 推导不出来的仍然保留在 corrections.jsonl 里（用于导出/后续训练）。
 */

import type { BBox, ImageRegion, Notebook, QuestionItem } from '../../shared/types';
import { readLearningSamples, recordLearningSample } from './learning-store';
import { loadNotebook } from './notebooks';

export interface DerivedRegionPair {
  questionId: string;
  questionNumber: string;
  fromBbox: BBox;
  toBbox: BBox;
}

function area(bbox: BBox): number {
  return Math.max(0, bbox[2]) * Math.max(0, bbox[3]);
}

function centerInside(bbox: BBox, region: ImageRegion): boolean {
  const cx = bbox[0] + bbox[2] / 2;
  const cy = bbox[1] + bbox[3] / 2;
  return cx >= region.x && cx <= region.x + region.w && cy >= region.y && cy <= region.y + region.h;
}

/**
 * 纯函数：从一个修正框最多匹配一道题，且面积差不能太离谱（避免整页框覆盖多题时误学）。
 * 返回可用的「旧 bbox → 修正框」对。
 */
export function deriveRegionCorrectionPairs(
  regions: ImageRegion[],
  questions: Pick<QuestionItem, 'id' | 'number' | 'bbox'>[],
): DerivedRegionPair[] {
  const usableQuestions = questions.filter(
    (question) => Array.isArray(question.bbox) && area(question.bbox as BBox) > 0,
  );
  const pairs: DerivedRegionPair[] = [];
  for (const region of regions) {
    const inside = usableQuestions.filter((question) => centerInside(question.bbox as BBox, region));
    if (inside.length !== 1) continue;
    const question = inside[0]!;
    const fromBbox = question.bbox as BBox;
    const toBbox: BBox = [region.x, region.y, region.w, region.h];
    const questionArea = area(fromBbox);
    const regionArea = area(toBbox);
    // 修正框应大致包住这道题（0.4x~2.5x），过小/过大都不当校准样本。
    if (regionArea < questionArea * 0.4 || regionArea > questionArea * 2.5) continue;
    pairs.push({
      questionId: question.id,
      questionNumber: String(question.number ?? ''),
      fromBbox: [...fromBbox] as BBox,
      toBbox,
    });
  }
  return pairs;
}

function signature(input: {
  notebookId: string;
  imageId: string;
  questionId: string;
  fromBbox: BBox;
  toBbox: BBox;
}): string {
  const round = (value: number): number => Math.round(value * 10000) / 10000;
  return [
    input.notebookId,
    input.imageId,
    input.questionId,
    ...input.fromBbox.map(round),
    ...input.toBbox.map(round),
  ].join('|');
}

/** 把推导出的修正对写入学习库；已存在同签名样本则跳过。 */
export function recordRegionCorrectionSamples(
  notebook: Notebook,
  imageId: string,
  regions: ImageRegion[],
  detail: string,
): number {
  const image = notebook.sourceImages.find((row) => row.id === imageId);
  if (!image || !regions.length) return 0;
  const questions = notebook.questions.filter((question) => question.sourceImageId === imageId);
  const pairs = deriveRegionCorrectionPairs(regions, questions);
  if (!pairs.length) return 0;
  const existing = new Set(
    readLearningSamples({ action: 'manual-crop' }).map((sample) =>
      signature({
        notebookId: sample.notebookId,
        imageId: String(sample.imageId ?? ''),
        questionId: String(sample.questionId ?? ''),
        fromBbox: (sample.fromBbox ?? [0, 0, 0, 0]) as BBox,
        toBbox: (sample.toBbox ?? [0, 0, 0, 0]) as BBox,
      }),
    ),
  );
  let created = 0;
  for (const pair of pairs) {
    const key = signature({
      notebookId: notebook.id,
      imageId,
      questionId: pair.questionId,
      fromBbox: pair.fromBbox,
      toBbox: pair.toBbox,
    });
    if (existing.has(key)) continue;
    recordLearningSample({
      action: 'manual-crop',
      notebookId: notebook.id,
      notebookName: notebook.name,
      subject: notebook.subject ?? null,
      kind: notebook.kind ?? null,
      bookName: notebook.bookName ?? null,
      imageId,
      page: image.page ?? null,
      questionId: pair.questionId,
      questionNumber: pair.questionNumber,
      regions: [{ x: pair.toBbox[0], y: pair.toBbox[1], w: pair.toBbox[2], h: pair.toBbox[3] }],
      fromBbox: pair.fromBbox,
      toBbox: pair.toBbox,
      detail,
    });
    existing.add(key);
    created += 1;
  }
  return created;
}

/**
 * 一次性补学：扫描历史 manual-regions 样本，推导出当时可用的配对。
 * 幂等（同 notebook/image/question/from/to 只写一次），可安全重复调用。
 */
export function backfillRegionCorrections(): { scanned: number; created: number } {
  const samples = readLearningSamples({ action: 'manual-regions', limit: 5000 });
  const notebooks = new Map<string, Notebook | null>();
  let scanned = 0;
  let created = 0;
  for (const sample of samples) {
    if (!sample.notebookId || !sample.imageId || !Array.isArray(sample.regions)) continue;
    scanned += 1;
    if (!notebooks.has(sample.notebookId)) {
      notebooks.set(sample.notebookId, loadNotebook(sample.notebookId));
    }
    const notebook = notebooks.get(sample.notebookId);
    if (!notebook) continue;
    created += recordRegionCorrectionSamples(
      notebook,
      sample.imageId,
      sample.regions.map((region) => ({
        id: `derived-${sample.id}`,
        x: region.x,
        y: region.y,
        w: region.w,
        h: region.h,
        createdAt: sample.at,
      })),
      '从人工框选修正历史自动推导（v1.5.5 补学）',
    );
  }
  return { scanned, created };
}
