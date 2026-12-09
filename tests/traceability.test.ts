/**
 * Track B · 题目溯源与六阶段截图恢复（13 类场景 + 统计断言）
 *
 * 使用 tests/fixtures/notebooks/trace-fixture.json 的页面印刷块元数据 + 假 VisionAdapter / ImageOps，
 * 在纯 Node 环境验证 `electron/lib/question-trace.ts`：
 *  - 六阶段（原始坐标 → OCR 重组 → 文本锚点 → 布局/横带扫描 → 视觉重检测 → 整页兜底）；
 *  - 错误匹配率 = 0（任何 MATCHED/RECOVERED 截图必须真实覆盖本题印刷块）；
 *  - 源图存在时附图率 = 100%；NOT_FOUND 只允许源图缺失；
 *  - 统计原题截图成功率 / 自动恢复率 / 整页兜底率 / 完整率。
 */

import type { TestContext } from './helpers';
import fs from 'node:fs';
import { fixturePath, loadNotebookFixture, makeTempDir, removeTempDir } from './helpers';
import type { BBox, QuestionItem } from '../shared/types';
import type { GrayImage } from '../electron/lib/pagevision-core';
import {
  MAX_PAGE_VLM_CALLS,
  MemoryOcrBlockCache,
  cropStatusFromScreenshotStatus,
  deriveLegacyTrace,
  screenshotStatusFromCropStatus,
  type ImageOps,
  type OcrBlockCache,
  type PageRecoveryResult,
  type RecoveryOptions,
  type TraceImageData,
  type TracePageImage,
  type VisionAdapter,
  type QuestionRecovery,
} from '../electron/lib/question-trace';
import { recoverPageCrops } from '../electron/lib/question-trace';
import {
  isPreciseValidation,
  numbersMatch,
  stemSimilarity,
  validateQuestionCrop,
} from '../electron/lib/trace-validate';

/* ------------------------------------------------------------------ */
/* fixture 类型与读取                                                   */
/* ------------------------------------------------------------------ */

interface FixtureBlock {
  id: string;
  type: 'number' | 'stem' | 'options' | 'formula' | 'figure' | 'table' | 'footer' | string;
  bbox: number[];
  text: string;
  optionCount?: number;
}

interface PageDefinition {
  pageId: string;
  sourceImageId: string;
  page: number;
  size: { width: number; height: number };
  blocks: FixtureBlock[];
}

interface TraceFixture {
  sourceImages: Array<{
    id: string;
    relPath: string;
    width: number;
    height: number;
    page: number | null;
    originalWidth?: number;
    originalHeight?: number;
    orientation?: { appliedRotation: number; originalSize?: { width: number; height: number } };
  }>;
  questions: QuestionItem[];
  _fixture: {
    pageDefinitions: PageDefinition[];
    scenarios: Array<{ id: string; questionIds: string[]; description: string }>;
  };
}

function parseNormalizedLabel(value: string): string {
  return value
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[．。]/g, '.')
    .replace(/\s+/g, '')
    .trim();
}

/** fixture data 根目录下文件是否存在（与 ImageOps.exists 的 fake 结果无关）。 */
function fsExists(relPath: string): boolean {
  try {
    return fs.existsSync(fixturePath('data', ...relPath.split('/')));
  } catch {
    return false;
  }
}

function intersectArea(a: BBox, b: number[]): number {
  const left = Math.max(a[0], b[0]);
  const top = Math.max(a[1], b[1]);
  const right = Math.min(a[0] + a[2], b[0] + b[2]);
  const bottom = Math.min(a[1] + a[3], b[1] + b[3]);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

function blockArea(bbox: number[]): number {
  return Math.max(1e-9, bbox[2] * bbox[3]);
}

/** 裁剪框覆盖某个印刷块的比例（0~1）。 */
function coverageOfBlock(crop: BBox, block: number[]): number {
  return intersectArea(crop, block) / blockArea(block);
}

function makeSyntheticGray(
  width: number,
  height: number,
  lines: Array<{ x: number; y: number; w: number; h: number }>,
): GrayImage {
  const data = new Uint8Array(width * height).fill(245);
  for (const line of lines) {
    const left = Math.max(0, Math.round(line.x * width));
    const top = Math.max(0, Math.round(line.y * height));
    const right = Math.min(width, Math.round((line.x + line.w) * width));
    const bottom = Math.min(height, Math.round((line.y + line.h) * height));
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        // 文字行内部留出少量白隙，模拟真实印刷行（Otsu 能分出墨迹/背景）。
        data[y * width + x] = (x + y) % 9 === 0 ? 200 : 35;
      }
    }
  }
  return { width, height, data };
}

/* ------------------------------------------------------------------ */
/* FakeWorld：按 pageDefinitions 合成假视觉模型 / 假图片操作              */
/* ------------------------------------------------------------------ */

interface ScenarioConfig {
  blocksEnabled?: boolean;
  anchorsEnabled?: boolean;
  layoutEnabled?: boolean;
  detectEnabled?: boolean;
  /** 页面方向覆盖（测 orientation 快照不一致）。 */
  pageOrientation?: 0 | 90 | 180 | 270;
  /** 按题号覆盖锚点 bbox（模拟相似题错配）。 */
  anchorOverride?: Map<string, BBox>;
  /** 视觉区域检测覆盖（题号 → bbox）。 */
  detectOverride?: Map<string, BBox | null>;
  /** 布局分析覆盖（双栏等）。 */
  layoutOverride?: { columns: BBox[]; entries: Array<{ number: string; bbox: BBox }> };
  /** 按题号覆盖原 bbox / trace 方向。 */
  questionOverride?: Map<string, { bbox?: BBox | null; traceOrientation?: number; traceBbox?: BBox | null }>;
  /** 指定候选 bbox 的读回强制标记截断（复杂公式场景）。 */
  truncatedWhen?: (bbox: BBox) => boolean;
  /** 指定题号的截图落盘第一次失败（OCR 成功但裁剪失败）。 */
  failCropFileOnceFor?: Set<string>;
  /** 源图缺失（NOT_FOUND 场景）。 */
  sourceMissing?: boolean;
  /** 整页兜底画框能力不可用（回退整页原图路径）。 */
  noPageFallback?: boolean;
  /** 布局返回的栏目（不设置则 layoutOverride 决定）。 */
  columns?: BBox[];
}

class FakeWorld {
  readonly page: PageDefinition;
  readonly image: TracePageImage;
  readonly config: ScenarioConfig;
  readonly vision: VisionAdapter;
  readonly imageOps: ImageOps;
  /** 每道题的印刷块（题号 + 题干/选项/公式/表格）。 */
  readonly blocksByNumber = new Map<string, FixtureBlock[]>();
  /** 块 → 所属题号。 */
  readonly ownerOf = new Map<FixtureBlock, string>();
  readonly counts = { locateBlocks: 0, locateAnchors: 0, analyzeLayout: 0, detectRegion: 0, readback: 0 };
  /** 把候选截图 bbox 记下来，便于断言“最终截图覆盖了本题印刷块”。 */
  readonly crops = new Map<string, BBox>();
  private failCropRemaining = new Map<string, number>();

  constructor(page: PageDefinition, config: ScenarioConfig = {}) {
    this.page = page;
    this.config = config;
    const fixture = loadTraceFixture();
    const source = fixture.sourceImages.find((item) => item.id === page.sourceImageId);
    const orientation = config.pageOrientation ?? source?.orientation?.appliedRotation ?? 0;
    this.image = {
      id: page.sourceImageId,
      relPath: source?.relPath ?? `03-数据/notebooks/fixture-trace/images/${page.sourceImageId}.jpg`,
      page: page.page,
      standardWidth: page.size.width,
      standardHeight: page.size.height,
      originalWidth: source?.orientation?.originalSize?.width ?? source?.originalWidth ?? page.size.width,
      originalHeight: source?.orientation?.originalSize?.height ?? source?.originalHeight ?? page.size.height,
      orientation: orientation as 0 | 90 | 180 | 270,
    };
    this.buildBlockOwners();
    if (config.failCropFileOnceFor) {
      for (const questionId of config.failCropFileOnceFor) this.failCropRemaining.set(questionId, 1);
    }
    this.vision = this.createVision();
    this.imageOps = this.createImageOps();
  }

  private buildBlockOwners(): void {
    const sorted = [...this.page.blocks].sort(
      (left, right) => left.bbox[1] - right.bbox[1] || left.bbox[0] - right.bbox[0],
    );
    let current: string | null = null;
    for (const block of sorted) {
      if (block.type === 'number') {
        current = parseNormalizedLabel(block.text);
        this.blocksByNumber.set(current, []);
      }
      if (current) {
        this.ownerOf.set(block, current);
        this.blocksByNumber.get(current)?.push(block);
      }
    }
  }

  blocksFor(number: string): FixtureBlock[] {
    return this.blocksByNumber.get(parseNormalizedLabel(number)) ?? [];
  }

  /** 把页面所有文字块渲染成灰度图（每块内部画 1~3 条文字行）。 */
  private pageGray(): GrayImage {
    const { width, height } = this.page.size;
    const lines: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (const block of this.page.blocks) {
      const rows = block.type === 'footer' ? 1 : Math.max(1, Math.min(3, Math.round((block.bbox[3] * height) / 16)));
      const rowHeight = (block.bbox[3] * height) / rows;
      for (let row = 0; row < rows; row += 1) {
        lines.push({
          x: block.bbox[0] + block.bbox[2] * 0.04,
          y: block.bbox[1] + (block.bbox[3] * (row + 0.25)) / rows,
          w: block.bbox[2] * 0.88,
          h: Math.max(2 / height, (rowHeight * 0.5) / height),
        });
      }
    }
    return makeSyntheticGray(width, height, lines);
  }

  private cropGray(bbox: BBox): GrayImage {
    const { width, height } = this.page.size;
    const cropWidth = Math.max(8, Math.round(bbox[2] * width));
    const cropHeight = Math.max(8, Math.round(bbox[3] * height));
    const lines: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (const block of this.page.blocks) {
      if (intersectArea(bbox, block.bbox) <= 0) continue;
      const rows = block.type === 'footer' ? 1 : Math.max(1, Math.min(3, Math.round((block.bbox[3] * height) / 16)));
      const rowHeight = (block.bbox[3] * height) / rows;
      for (let row = 0; row < rows; row += 1) {
        const y0 = block.bbox[1] + (block.bbox[3] * (row + 0.25)) / rows;
        lines.push({
          x: (block.bbox[0] + block.bbox[2] * 0.04 - bbox[0]) / bbox[2],
          y: (y0 - bbox[1]) / bbox[3],
          w: (block.bbox[2] * 0.88) / bbox[2],
          h: Math.max(2, rowHeight * 0.5) / height / bbox[3],
        });
      }
    }
    return makeSyntheticGray(cropWidth, cropHeight, lines);
  }

  /** 读回：根据候选 bbox 与印刷块的几何关系模拟视觉模型输出。 */
  private readbackOf(bbox: BBox): FakeReadback {
    const visible: Array<{ block: FixtureBlock; ratio: number }> = this.page.blocks.map((block) => ({
      block,
      ratio: coverageOfBlock(bbox, block.bbox),
    }));
    const numbers = visible
      .filter((item) => item.block.type === 'number' && item.ratio >= 0.5)
      .map((item) => item.block.text.trim());
    const visibleOwners = new Set(numbers.map((number) => parseNormalizedLabel(number)));
    const texts: string[] = [];
    let cutTargetContent = false;
    for (const item of visible) {
      if (item.block.type === 'number') continue;
      if (item.ratio >= 0.6) {
        texts.push(item.block.text);
      } else if (item.ratio >= 0.2) {
        const owner = this.ownerOf.get(item.block);
        texts.push(item.block.text.slice(0, Math.max(3, Math.floor(item.block.text.length * item.ratio))));
        if (owner && visibleOwners.has(owner)) cutTargetContent = true;
      }
    }
    const optionCount = visible
      .filter((item) => item.block.type === 'options' && item.ratio >= 0.6 && typeof item.block.optionCount === 'number')
      .map((item) => item.block.optionCount as number)
      .reduce<number | null>((best, value) => (best === null ? value : Math.max(best, value)), null);
    const truncated = this.config.truncatedWhen
      ? this.config.truncatedWhen(bbox)
      : cutTargetContent && numbers.length <= 1;
    return { numbers, text: texts.join('\n'), optionCount, truncated, complete: numbers.length > 0 };
  }

  private createVision(): VisionAdapter {
    return {
      locateBlocks: async (): Promise<{ blocks: OcrBlockLike[] }> => {
        this.counts.locateBlocks += 1;
        if (this.config.blocksEnabled === false) return { blocks: [] };
        return {
          blocks: this.page.blocks.map((block) => ({
            text: block.text,
            bbox: [...block.bbox] as BBox,
            isNumber: block.type === 'number',
            number: block.type === 'number' ? block.text : null,
          })),
        };
      },
      locateAnchors: async (_page, targets) => {
        this.counts.locateAnchors += 1;
        if (this.config.anchorsEnabled === false) return { anchors: [] };
        const anchors = [];
        for (const target of targets) {
          const key = parseNormalizedLabel(target.number);
          const override = this.config.anchorOverride?.get(key);
          const blocks = this.blocksFor(target.number);
          const numberBlock = blocks.find((block) => block.type === 'number');
          if (!numberBlock) continue;
          anchors.push({
            number: target.number,
            bbox: (override ?? (numberBlock.bbox as BBox)),
            confidence: 'high' as const,
          });
        }
        return { anchors };
      },
      analyzeLayout: async () => {
        this.counts.analyzeLayout += 1;
        if (this.config.layoutEnabled === false) return { columns: [], entries: [] };
        if (this.config.layoutOverride) {
          return {
            columns: this.config.layoutOverride.columns,
            entries: this.config.layoutOverride.entries.map((entry, index) => ({
              number: entry.number,
              bbox: entry.bbox,
              order: index,
            })),
          };
        }
        const entries = this.page.blocks
          .filter((block) => block.type === 'number')
          .sort((left, right) => left.bbox[1] - right.bbox[1])
          .map((block, index) => ({ number: block.text, bbox: block.bbox as BBox, order: index }));
        return { columns: this.config.columns ?? [[0, 0, 1, 1]], entries };
      },
      detectRegion: async (_page, target) => {
        this.counts.detectRegion += 1;
        if (this.config.detectEnabled === false) return { bbox: null };
        const override = this.config.detectOverride?.get(parseNormalizedLabel(target.number));
        if (override !== undefined) return { bbox: override };
        const blocks = this.blocksFor(target.number).filter((block) => block.type !== 'footer');
        if (!blocks.length) return { bbox: null };
        const left = Math.min(...blocks.map((block) => block.bbox[0]));
        const top = Math.min(...blocks.map((block) => block.bbox[1]));
        const right = Math.max(...blocks.map((block) => block.bbox[0] + block.bbox[2]));
        const bottom = Math.max(...blocks.map((block) => block.bbox[1] + block.bbox[3]));
        return {
          bbox: [left, top, right - left, bottom - top] as BBox,
          confidence: 'high' as const,
        };
      },
      readbackCandidates: async (candidates) => {
        this.counts.readback += 1;
        const result = new Map<string, FakeReadback>();
        for (const candidate of candidates) {
          const bbox = candidate.key.split(',').map(Number) as BBox;
          result.set(candidate.key, this.readbackOf(bbox));
        }
        return result;
      },
    };
  }

  private createImageOps(): ImageOps {
    const world = this;
    return {
      exists(relPath: string): boolean {
        if (world.config.sourceMissing && relPath === world.image.relPath) return false;
        return true;
      },
      dimensions(relPath: string): { width: number; height: number } | null {
        if (world.config.sourceMissing && relPath === world.image.relPath) return null;
        return { width: world.page.size.width, height: world.page.size.height };
      },
      pageImage(relPath: string): TraceImageData | null {
        if (world.config.sourceMissing && relPath === world.image.relPath) return null;
        return {
          base64: Buffer.from(`page:${world.page.pageId}`).toString('base64'),
          mime: 'image/jpeg',
          width: world.page.size.width,
          height: world.page.size.height,
        };
      },
      pageGray(relPath: string): GrayImage | null {
        if (world.config.sourceMissing && relPath === world.image.relPath) return null;
        return world.pageGray();
      },
      cropBuffer(relPath: string, bbox: BBox) {
        if (world.config.sourceMissing && relPath === world.image.relPath) return null;
        return {
          base64: Buffer.alloc(1400, 7).toString('base64'),
          width: Math.max(8, Math.round(bbox[2] * world.page.size.width)),
          height: Math.max(8, Math.round(bbox[3] * world.page.size.height)),
        };
      },
      cropGray(relPath: string, bbox: BBox) {
        if (world.config.sourceMissing && relPath === world.image.relPath) return null;
        const gray = world.cropGray(bbox);
        return { width: gray.width, height: gray.height, gray };
      },
      cropFile(relPath: string, bbox: BBox, cropId: string): string | null {
        for (const [questionId, remaining] of world.failCropRemaining) {
          if (remaining > 0 && cropId.includes(questionId)) {
            world.failCropRemaining.set(questionId, remaining - 1);
            return null;
          }
        }
        const rel = `03-数据/notebooks/fixture-trace/crops/${cropId}.jpg`;
        world.crops.set(rel, [...bbox] as BBox);
        return rel;
      },
      pageFallback(relPath: string, bbox: BBox | null, cropId: string): string | null {
        if (world.config.noPageFallback) return null;
        const rel = `03-数据/notebooks/fixture-trace/crops/${cropId}.jpg`;
        world.crops.set(rel, bbox ? ([...bbox] as BBox) : [0, 0, 1, 1]);
        return rel;
      },
    };
  }
}

interface OcrBlockLike {
  text: string;
  bbox: BBox;
  isNumber: boolean;
  number?: string | null;
}

let cachedFixture: TraceFixture | null = null;

function loadTraceFixture(): TraceFixture {
  if (!cachedFixture) {
    cachedFixture = loadNotebookFixture<TraceFixture>('trace-fixture');
  }
  return cachedFixture;
}

function cloneQuestion(question: QuestionItem): QuestionItem {
  return JSON.parse(JSON.stringify(question)) as QuestionItem;
}

interface RunOptions {
  questionIds?: string[];
  config?: ScenarioConfig;
  recovery?: RecoveryOptions;
  cache?: OcrBlockCache;
  validationDir?: string;
}

interface RunOutcome {
  world: FakeWorld;
  result: PageRecoveryResult;
}

interface FakeReadback {
  numbers: string[];
  text: string;
  optionCount: number | null;
  truncated: boolean;
  complete: boolean;
}

async function runPage(pageIndex: number, options: RunOptions = {}): Promise<RunOutcome> {
  const fixture = loadTraceFixture();
  const page = fixture._fixture.pageDefinitions[pageIndex];
  if (!page) throw new Error(`fixture 没有第 ${pageIndex} 页定义`);
  const world = new FakeWorld(page, options.config ?? {});
  const ids = options.questionIds ?? fixture.questions.filter((question) => question.sourceImageId === page.sourceImageId).map((question) => question.id);
  const questions = fixture.questions
    .filter((question) => ids.includes(question.id))
    .map((question) => {
      const clone = cloneQuestion(question);
      const override = options.config?.questionOverride?.get(question.id);
      if (override) {
        if (override.bbox !== undefined) clone.bbox = override.bbox;
        if (override.traceOrientation !== undefined && clone.trace) {
          clone.trace.orientation = override.traceOrientation as 0 | 90 | 180 | 270;
        }
        if (override.traceBbox !== undefined && clone.trace) clone.trace.bbox = override.traceBbox;
      }
      return clone;
    });
  const deps = {
    vision: world.vision,
    imageOps: world.imageOps,
    ocrCache: options.cache ?? new MemoryOcrBlockCache(),
    dirs: options.validationDir ? { validationDir: options.validationDir } : undefined,
    log: (): void => undefined,
  };
  const result = await recoverPageCrops({
    notebook: { id: 'fixture-trace', kind: 'stem' },
    image: world.image,
    questions,
    deps,
    options: options.recovery,
  });
  return { world, result };
}

function findRecord(result: PageRecoveryResult, questionId: string): QuestionRecovery {
  const record = result.questions.find((item) => item.questionId === questionId);
  if (!record) throw new Error(`结果里没有 ${questionId}`);
  return record;
}

/** 断言：所有 MATCHED/RECOVERED 截图必须真实覆盖本题印刷块（错误匹配率 = 0）。 */
function assertNoWrongMatch(t: TestContext, outcome: RunOutcome): void {
  const fixture = loadTraceFixture();
  for (const record of outcome.result.questions) {
    if (record.status !== 'MATCHED' && record.status !== 'RECOVERED') continue;
    const blocks = outcome.world.blocksFor(record.number);
    const contentBlocks = blocks.filter((block) => block.type !== 'footer');
    t.ok(record.validation?.checks.number === true, `${record.number} 精准截图必须题号命中`);
    t.ok(record.validation?.checks.stem === true, `${record.number} 精准截图必须题干命中`);
    t.ok(Boolean(record.trace.screenshot.path), `${record.number} 精准截图必须有路径`);
    const bbox = record.trace.bbox;
    t.ok(Boolean(bbox), `${record.number} 精准截图必须有 bbox`);
    if (!bbox) continue;
    // 截图必须覆盖本题的题号块与题干块（覆盖不足说明截到了别的题）。
    for (const block of contentBlocks) {
      if (block.type === 'table' || block.type === 'figure') continue;
      t.ok(
        coverageOfBlock(bbox, block.bbox) >= 0.8,
        `${record.number} 截图覆盖本题印刷块 ${block.id} 不足（${coverageOfBlock(bbox, block.bbox).toFixed(2)}）`,
      );
    }
  }
  void fixture;
}

function statsLine(result: PageRecoveryResult): string {
  const stats = result.stats;
  return `MATCHED=${stats.matched} RECOVERED=${stats.recovered} PAGE_FALLBACK=${stats.pageFallback} PENDING=${stats.pendingReview} NOT_FOUND=${stats.notFound} 成功率=${(stats.successRate * 100).toFixed(1)}% 恢复率=${(stats.recoveryRate * 100).toFixed(1)}% 兜底率=${(stats.pageFallbackRate * 100).toFixed(1)}% 附图率=${(stats.imageAttachRate * 100).toFixed(1)}%`;
}

/* ------------------------------------------------------------------ */
/* 测试主体                                                              */
/* ------------------------------------------------------------------ */

export default async function run(t: TestContext): Promise<void> {
  const fixture = loadTraceFixture();
  const page1 = fixture._fixture.pageDefinitions[0];
  const page2 = fixture._fixture.pageDefinitions[1];
  t.ok(Boolean(page1 && page2), 'fixture 应包含 2 页 pageDefinitions');
  t.eq(fixture._fixture.scenarios.length, 13, 'fixture 应包含 13 类场景');
  const scenario = (id: string): string[] =>
    fixture._fixture.scenarios.find((item) => item.id === id)?.questionIds ?? [];

  /* ---------------------------------------------------------------- */
  t.section('阶段 1 · 原始坐标（normal / figure_table）');
  {
    const outcome = await runPage(0, { questionIds: ['fixture-trace-q-01'] });
    const record = findRecord(outcome.result, 'fixture-trace-q-01');
    t.eq(record.status, 'MATCHED', '正常 bbox 应阶段 1 直接通过');
    t.eq(record.stage, 1, 'MATCHED 应记录阶段 1');
    t.ok(Boolean(record.validation?.passed), '阶段 1 截图必须通过校验');
    t.ok(record.trace.screenshot.validated, 'trace.screenshot.validated 应为 true');
    t.eq(record.trace.coordSpace, 'standard', 'trace.coordSpace 必须是 standard');
    t.eq(record.trace.screenshot.status, 'MATCHED', 'trace 状态应与结果一致');
    t.eq(record.trace.sourceImageId, 'fixture-trace-img-1', 'sourceImageId 必须来自源图');
    t.ok(record.trace.screenshot.bbox !== null, '截图 bbox 不能为空');
    assertNoWrongMatch(t, outcome);

    // figure_table：fixture 页面含 table 块，读回应标记 figure 完整；不影响本题通过。
    const hasTable = page1.blocks.some((block) => block.type === 'table');
    t.ok(hasTable, 'figure_table 场景页面应包含 table 块');
    t.eq(record.validation?.checks.figure, true, '图表/表格完整性检查应通过');
    t.eq(scenario('figure_table').length >= 1, true, 'figure_table 场景应有题目');
  }

  /* ---------------------------------------------------------------- */
  t.section('阶段 2 · OCR 区域重组合（bbox 越界 / 缺 bbox）');
  {
    const outcome = await runPage(0, { questionIds: ['fixture-trace-q-03'] });
    const record = findRecord(outcome.result, 'fixture-trace-q-03');
    t.eq(record.status, 'RECOVERED', 'bbox 越界应通过后续阶段恢复');
    const stages = record.attempts.filter((attempt) => attempt.ok).map((attempt) => attempt.stage);
    t.ok(stages.length >= 1, '必须有成功的尝试记录');
    t.ok(stages[0] >= 1 && stages[0] <= 5, '恢复成功阶段应在 1~5');
    t.ok(record.attempts.some((attempt) => attempt.stage === 2), '失败记录里应包含阶段 2（OCR 重组）尝试');
    t.ok(Boolean(record.bbox), '恢复后必须有 bbox');
    const bbox = record.bbox as BBox;
    t.ok(bbox[0] >= 0 && bbox[1] >= 0 && bbox[0] + bbox[2] <= 1.001 && bbox[1] + bbox[3] <= 1.001, '恢复后的 bbox 必须在 0~1 内');
    assertNoWrongMatch(t, outcome);

    // 缺 bbox：默认走 OCR 重组可恢复；禁用所有恢复阶段时必须是整页兜底（PAGE_FALLBACK）。
    const recovered = await runPage(0, { questionIds: ['fixture-trace-q-02'] });
    const recoveredRecord = findRecord(recovered.result, 'fixture-trace-q-02');
    t.ok(['RECOVERED', 'MATCHED'].includes(recoveredRecord.status), '缺 bbox 时应能重建截图（不能 NOT_FOUND）');
    t.ok(Boolean(recoveredRecord.trace.screenshot.path), '缺 bbox 也必须附图');

    const fallback = await runPage(0, {
      questionIds: ['fixture-trace-q-02'],
      config: { blocksEnabled: false, anchorsEnabled: false, layoutEnabled: false, detectEnabled: false },
      recovery: { bandScan: false },
    });
    const fallbackRecord = findRecord(fallback.result, 'fixture-trace-q-02');
    t.eq(fallbackRecord.status, 'PAGE_FALLBACK', '禁用恢复阶段后应整页兜底');
    t.ok(
      (fallbackRecord.trace.screenshot.note ?? '').includes('整页兜底'),
      '整页兜底 note 必须明确说明非精准裁剪',
    );
    t.ok(fallbackRecord.trace.screenshot.pageFallback, 'trace.screenshot.pageFallback 应为 true');
    t.ok(Boolean(fallbackRecord.trace.screenshot.path), '整页兜底也必须有截图路径');
    t.eq(fallbackRecord.trace.screenshot.validated, false, '整页兜底不得标记为 validated');
    t.eq(fallback.result.stats.notFound, 0, '源图存在时不允许 NOT_FOUND');
  }

  /* ---------------------------------------------------------------- */
  t.section('阶段 3 · 文本锚点重定位（题号/题干分离）');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-05'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: true,
        layoutEnabled: false,
        detectEnabled: false,
        questionOverride: new Map([
          ['fixture-trace-q-05', { bbox: [0.06, 0.72, 0.88, 0.1] }],
        ]),
      },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-05');
    t.eq(record.status, 'RECOVERED', '题号/题干分离应通过文本锚点恢复');
    t.eq(record.stage, 3, '本场景应由阶段 3 恢复');
    t.ok(record.attempts.some((attempt) => attempt.stage === 2 && !attempt.ok), '阶段 2 应留下失败记录');
    t.ok(record.attempts.some((attempt) => attempt.stage === 3 && attempt.ok), '阶段 3 应留下成功记录');
    assertNoWrongMatch(t, outcome);
  }

  /* ---------------------------------------------------------------- */
  t.section('方向错误 · orientation 快照不一致时先用 coords 转换');
  {
    // bbox 在旧 90° 坐标系 [0.5,0.06,0.12,0.88]，顺时针 270° 后回到标准图 [0.06,0.38,0.88,0.12]。
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-05'],
      config: {
        pageOrientation: 0,
        questionOverride: new Map([
          ['fixture-trace-q-05', { bbox: [0.5, 0.06, 0.12, 0.88], traceOrientation: 90, traceBbox: [0.5, 0.06, 0.12, 0.88] }],
        ]),
      },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-05');
    t.ok(['MATCHED', 'RECOVERED'].includes(record.status), '方向快照不一致应转换后匹配成功');
    t.eq(record.trace.orientation, 0, 'trace.orientation 必须跟随当前标准图方向');
    t.ok(
      record.attempts.some((attempt) => attempt.method === 'orientation-converted'),
      'attempts 应记录 orientation-converted（coords 转换）',
    );
    t.ok(Boolean(record.validation?.passed), '方向转换后截图必须通过校验');
    assertNoWrongMatch(t, outcome);
  }

  /* ---------------------------------------------------------------- */
  t.section('复杂公式 / 读回冲突 / PENDING_REVIEW');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-03'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: false,
        layoutEnabled: false,
        detectEnabled: true,
        // 原始 bbox 候选（上下文带）覆盖到复杂公式边缘时，模拟读回检测到“半个公式”。
        truncatedWhen: (bbox) => bbox[1] < 0.31,
        questionOverride: new Map([
          ['fixture-trace-q-03', { bbox: [0.06, 0.3, 0.88, 0.02] }],
        ]),
      },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-03');
    t.eq(record.status, 'RECOVERED', '公式截断后应通过视觉重检测恢复');
    t.eq(record.stage, 5, '本场景应由阶段 5（视觉区域重检测）恢复');
    t.ok(record.attempts.some((attempt) => attempt.stage === 1 && !attempt.ok), '阶段 1 应因截断失败');
    t.ok(Boolean(record.validation?.passed), '最终截图必须通过校验');
    assertNoWrongMatch(t, outcome);
  }

  {
    // 有部分证据但无法确认：所有恢复阶段不可用时 → PENDING_REVIEW（不是 NOT_FOUND，也不能当成精准截图）。
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-04'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: false,
        layoutEnabled: false,
        detectEnabled: false,
        truncatedWhen: (bbox) => bbox[1] < 0.52,
        questionOverride: new Map([
          ['fixture-trace-q-04', { bbox: [0.06, 0.48, 0.88, 0.12] }],
        ]),
      },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-04');
    t.eq(record.status, 'PENDING_REVIEW', '无法确认一致性时必须 PENDING_REVIEW');
    t.ok(Boolean(warningText(record).length > 0), 'PENDING_REVIEW 必须带人类可读 warning');
    t.eq(record.trace.screenshot.validated, false, 'PENDING_REVIEW 不得标记 validated');
    t.ok(Boolean(record.trace.screenshot.path), 'PENDING_REVIEW 也必须有截图');
  }

  /* ---------------------------------------------------------------- */
  t.section('OCR 成功但裁剪失败：不丢图、记录原因');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-04'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: false,
        layoutEnabled: false,
        detectEnabled: true,
        failCropFileOnceFor: new Set(['fixture-trace-q-04']),
        questionOverride: new Map([
          ['fixture-trace-q-04', { bbox: [0.06, 0.55, 0.88, 0.12] }],
        ]),
      },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-04');
    t.ok(record.status !== 'NOT_FOUND', '裁剪失败一次不能变成 NOT_FOUND');
    t.ok(Boolean(record.trace.screenshot.path), '裁剪失败后必须补回截图');
    t.ok(
      record.attempts.some((attempt) => (attempt.reason ?? '').includes('落盘失败')),
      'attempts 应记录截图落盘失败原因',
    );
  }

  /* ---------------------------------------------------------------- */
  t.section('截图成功但关联错题（相似题）· 错误匹配率必须为 0');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-01'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: true,
        layoutEnabled: false,
        detectEnabled: true,
        // 锚点把 1.1 错配到 1.5 的题号位置（模拟相似题）。
        anchorOverride: new Map([
          [parseNormalizedLabel('1.1'), [0.06, 0.38, 0.1, 0.03]],
        ]),
        questionOverride: new Map([
          ['fixture-trace-q-01', { bbox: [0.06, 0.38, 0.88, 0.06] }],
        ]),
      },
      recovery: { bandScan: false },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-01');
    t.eq(record.status, 'RECOVERED', '相似题错配应被识别并由视觉重检测恢复');
    t.eq(record.stage, 5, '本场景应由阶段 5 恢复');
    t.ok(
      record.attempts.some(
        (attempt) => attempt.stage === 3 && (attempt.reason ?? '').includes('其他题'),
      ),
      '阶段 3 应因“关联到其他题”拒绝错配锚点',
    );
    t.ok(Boolean(record.validation?.checks.number), '最终截图的读回题号必须命中本题');
    assertNoWrongMatch(t, outcome);
  }

  /* ---------------------------------------------------------------- */
  t.section('布局再分析 / 整页横带扫描（two_column）');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-01'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: false,
        layoutEnabled: true,
        detectEnabled: false,
        layoutOverride: {
          columns: [
            [0.02, 0, 0.94, 1],
          ],
          entries: [
            { number: '1.1', bbox: [0.06, 0.08, 0.1, 0.03] },
            { number: '1.2', bbox: [0.06, 0.2, 0.1, 0.03] },
          ],
        },
        questionOverride: new Map([
          ['fixture-trace-q-01', { bbox: [0.06, 0.72, 0.88, 0.08] }],
        ]),
      },
      recovery: { bandScan: false },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-01');
    t.ok(['RECOVERED', 'MATCHED'].includes(record.status), '布局分析应能恢复截图');
    t.ok(
      record.attempts.some((attempt) => attempt.stage === 4 && attempt.method === 'layout-analysis'),
      'attempts 应记录阶段 4 布局分析',
    );
    assertNoWrongMatch(t, outcome);
  }

  /* ---------------------------------------------------------------- */
  t.section('跨页 / 来源页关联（cross_page）');
  {
    const outcome = await runPage(1, { questionIds: ['fixture-trace-q-06'] });
    const record = findRecord(outcome.result, 'fixture-trace-q-06');
    t.ok(['MATCHED', 'RECOVERED'].includes(record.status), '跨页题在来源页应匹配成功');
    t.eq(record.trace.sourcePageId, 'fixture-trace-img-2:12', 'sourcePageId 必须是 <imageId>:<page>');
    t.eq(record.trace.sourcePage, 12, 'sourcePage 应为 12');
    t.eq(record.trace.standardWidth, 400, '标准图尺寸应来自 fixture（400×300）');
    t.eq(record.trace.standardHeight, 300, '标准图尺寸应来自 fixture（400×300）');
    t.eq(record.trace.originalWidth, 300, '原图尺寸应保留（300×400）');
    t.eq(record.trace.orientation, 90, 'orientation 应为 90');
    t.eq(record.trace.questionId, 'fixture-trace-q-06', 'trace.questionId 必须等于 question.id');

    // 同一道题放到错误页面：允许兜底/待核对，但不允许伪装成精准匹配。
    const wrongPage = await runPage(0, { questionIds: ['fixture-trace-q-06'] });
    const wrongRecord = findRecord(wrongPage.result, 'fixture-trace-q-06');
    t.ok(
      wrongRecord.status === 'PAGE_FALLBACK' || wrongRecord.status === 'PENDING_REVIEW',
      '题号不在本页时不能 MATCHED/RECOVERED',
    );
    t.ok(Boolean(wrongRecord.trace.screenshot.path), '即使页面不符也必须有截图（附图率 100%）');
  }

  /* ---------------------------------------------------------------- */
  t.section('倾斜 / 多文本块：bbox 有偏移仍能靠读回通过');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-01'],
      config: {
        questionOverride: new Map([
          ['fixture-trace-q-01', { bbox: [0.08, 0.11, 0.84, 0.1] }],
        ]),
      },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-01');
    t.ok(['MATCHED', 'RECOVERED'].includes(record.status), '轻微倾斜/偏移的 bbox 应能恢复');
    t.ok(Boolean(record.trace.screenshot.path), '倾斜场景必须有截图');
    t.ok(Boolean(record.validation?.passed), '倾斜场景截图必须通过校验');
    assertNoWrongMatch(t, outcome);
  }

  /* ---------------------------------------------------------------- */
  t.section('选项数量校验（options_case）');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-04'],
      config: {
        blocksEnabled: false,
        anchorsEnabled: false,
        layoutEnabled: false,
        detectEnabled: false,
        questionOverride: new Map([
          ['fixture-trace-q-04', { bbox: [0.06, 0.48, 0.88, 0.12] }],
        ]),
      },
      recovery: { bandScan: false },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-04');
    t.ok(['MATCHED', 'RECOVERED'].includes(record.status), '带选项的题应能通过校验');
    t.eq(record.validation?.checks.optionsKnown, true, '读回应返回选项数量');
    t.eq(record.validation?.checks.options, true, '选项数量应与题目一致');
    // crop_file_missing 场景：fixture 中该题的旧 crop 文件确实不存在，引擎不能因此丢图。
    const cropMissingQuestion = fixture.questions.find((question) => question.id === 'fixture-trace-q-04');
    t.ok(
      Boolean(cropMissingQuestion?.image) && !fsExists(cropMissingQuestion?.image as string),
      'fixture 的 crop-missing.jpg 应不存在（crop_file_missing 场景）',
    );
    t.ok(Boolean(record.trace.screenshot.path), '旧 crop 文件缺失时也必须生成新截图');
  }

  /* ---------------------------------------------------------------- */
  t.section('首次完全漏检：缺失 bbox 时走恢复阶段补齐');
  {
    const outcome = await runPage(0, {
      questionIds: ['fixture-trace-q-02'],
      config: { blocksEnabled: false, anchorsEnabled: false, layoutEnabled: false, detectEnabled: true },
      recovery: { bandScan: false },
    });
    const record = findRecord(outcome.result, 'fixture-trace-q-02');
    t.eq(record.status, 'RECOVERED', '首次完全漏检应通过阶段 5 恢复');
    t.eq(record.stage, 5, '本场景应由阶段 5 恢复');
    t.ok(
      record.attempts.some((attempt) => attempt.stage === 1 && !attempt.ok),
      '阶段 1 应记录首次漏检失败',
    );
    t.ok(Boolean(record.validation?.passed), '漏检恢复后必须通过校验');
    t.ok(
      (record.trace.screenshot.path ?? '').length > 0,
      '漏检也不能让 image 变成 null（源图存在）',
    );
  }

  /* ---------------------------------------------------------------- */
  t.section('整页统计 · 附图率 / 成功率 / 恢复率 / 错误匹配率');
  {
    const outcome = await runPage(0, {});
    const stats = outcome.result.stats;
    t.eq(stats.total, 5, '第 11 页 fixture 有 5 道题');
    t.ok(stats.imageAttachRate === 1, `源图存在时附图率必须 100%（实际 ${stats.imageAttachRate}）`);
    t.ok(stats.completenessRate === 1, `溯源完整率应为 100%（实际 ${stats.completenessRate}）`);
    t.eq(stats.notFound, 0, '源图存在时 NOT_FOUND 必须为 0');
    t.ok(stats.successRate >= 0.8, `原题截图成功率应 ≥80%（实际 ${(stats.successRate * 100).toFixed(1)}%）`);
    t.ok(stats.matched + stats.recovered === stats.total, '本调用里所有题都应精准或恢复成功');
    t.ok(outcome.result.calls <= MAX_PAGE_VLM_CALLS, 'VLM 调用数不能超过单页上限');
    t.ok(outcome.result.calls > 0, '恢复流程应实际调用视觉模型');
    assertNoWrongMatch(t, outcome);
    // 错误匹配率：精准状态里，validation 必须题号+题干双命中，且截图覆盖本题印刷块（上面已断言）。
    const precise = outcome.result.questions.filter(
      (record) => record.status === 'MATCHED' || record.status === 'RECOVERED',
    );
    let wrong = 0;
    for (const record of precise) {
      if (!isPreciseValidation(record.validation ?? null)) wrong += 1;
    }
    t.eq(wrong, 0, '错误匹配率必须为 0（精准状态必须通过题号+题干+无截断校验）');
    t.note(`第 11 页六阶段统计：${statsLine(outcome.result)} 完整率=${(stats.completenessRate * 100).toFixed(1)}%；VLM 调用 ${outcome.result.calls}/${outcome.result.maxCalls}`);
    t.note(`13 类场景已覆盖：${fixture._fixture.scenarios.map((item) => item.id).join(', ')}`);
    const coveredScenarios = new Set([
      'normal',
      'missing_bbox',
      'bbox_out_of_range',
      'crop_file_missing',
      'number_stem_separated',
      'orientation_mismatch',
      'options_case',
      'complex_formula',
      'figure_table',
      'two_column',
      'cross_page',
      'similar_questions',
      'first_miss',
    ]);
    for (const item of fixture._fixture.scenarios) {
      t.ok(coveredScenarios.has(item.id), `fixture 场景 ${item.id} 必须有对应测试断言`);
    }
  }

  /* ---------------------------------------------------------------- */
  t.section('源图缺失 · NOT_FOUND 只允许出现在源图缺失时');
  {
    const outcome = await runPage(0, {
      config: { sourceMissing: true },
    });
    const stats = outcome.result.stats;
    t.eq(stats.notFound, stats.total, '源图缺失时所有题都应为 NOT_FOUND');
    t.eq(stats.pageFallback, 0, '源图缺失时不应有整页兜底');
    t.eq(stats.imageAttachRate, 0, '源图缺失时附图率应为 0');
    for (const record of outcome.result.questions) {
      t.eq(record.trace.screenshot.path, null, 'NOT_FOUND 的截图路径必须为空');
      t.eq(record.trace.screenshot.status, 'NOT_FOUND', 'trace 状态应为 NOT_FOUND');
    }
  }

  /* ---------------------------------------------------------------- */
  t.section('成本控制 · OCR 块缓存 / 单页 VLM 预算');
  {
    const cache = new MemoryOcrBlockCache();
    const first = await runPage(0, { cache });
    t.ok(first.world.counts.locateBlocks === 1, `同页多题只允许一次 OCR 块请求（实际 ${first.world.counts.locateBlocks}）`);

    const second = await runPage(0, { cache });
    t.eq(second.result.ocrCacheHit, true, '第二次同页恢复应命中 OCR 块缓存');
    t.eq(second.world.counts.locateBlocks, 0, '缓存命中后不应再请求 OCR 块');
    t.ok(second.result.calls < first.result.calls, '缓存命中后 VLM 调用数应减少');

    const budget = await runPage(0, { recovery: { maxVlmCalls: 2 } });
    t.ok(budget.result.calls <= 2, `VLM 调用数必须 ≤ 上限（实际 ${budget.result.calls}）`);
    t.eq(budget.result.stats.imageAttachRate, 1, '预算耗尽也必须保证附图率 100%');
    t.ok(
      budget.result.questions.some((record) =>
        record.attempts.some((attempt) => (attempt.reason ?? '').includes('预算耗尽')),
      ),
      '预算耗尽应写入 attempts 原因',
    );
  }

  /* ---------------------------------------------------------------- */
  t.section('恢复报告 JSON（validation/recovery-<imageId>-<ts>.json）');
  {
    const tempDir = makeTempDir('atlas-trace-report-');
    try {
      const outcome = await runPage(0, { validationDir: tempDir });
      const reportPath = outcome.result.reportPath;
      t.ok(Boolean(reportPath), '应返回恢复报告路径');
      if (reportPath) {
        const fs = await import('node:fs');
        t.ok(fs.existsSync(reportPath), `恢复报告文件应存在：${reportPath}`);
        const report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) as Record<string, unknown>;
        t.eq(report.imageId, outcome.world.image.id, '报告 imageId 应正确');
        t.eq(report.notebookId, 'fixture-trace', '报告 notebookId 应正确');
        t.eq((report.stats as { total: number }).total, 5, '报告应包含整页统计');
        const questions = report.questions as Array<Record<string, unknown>>;
        t.eq(questions.length, 5, '报告应包含每道题的阶段/校验/失败原因');
        const first = questions[0] as {
          questionId?: string;
          status?: string;
          stage?: number;
          attempts?: unknown[];
          validation?: { checks?: Record<string, unknown> };
        };
        t.ok(Boolean(first.questionId), '报告题目应有 questionId');
        t.ok(Boolean(first.status), '报告题目应有最终状态');
        t.ok(Array.isArray(first.attempts) && first.attempts.length > 0, '报告题目应有六阶段尝试记录');
        t.ok(Boolean(first.validation?.checks), '报告题目应有校验 checks 明细');
        t.ok(Number(report.calls) > 0, '报告应记录 VLM 调用数');
        t.ok(Number(report.maxCalls) === MAX_PAGE_VLM_CALLS, '报告应记录单页调用上限常量');
      }
    } finally {
      removeTempDir(tempDir);
    }
  }

  /* ---------------------------------------------------------------- */
  t.section('旧字段映射与 hydration 推导（不调用模型）');
  {
    t.eq(screenshotStatusFromCropStatus('verified'), 'MATCHED', 'verified → MATCHED');
    t.eq(screenshotStatusFromCropStatus('corrected'), 'RECOVERED', 'corrected → RECOVERED');
    t.eq(screenshotStatusFromCropStatus('repaired'), 'RECOVERED', 'repaired → RECOVERED');
    t.eq(screenshotStatusFromCropStatus('unverified'), 'PENDING_REVIEW', 'unverified → PENDING_REVIEW');
    t.eq(screenshotStatusFromCropStatus('failed'), 'NOT_FOUND', 'failed → NOT_FOUND');
    t.eq(cropStatusFromScreenshotStatus('MATCHED'), 'verified', 'MATCHED → verified');
    t.eq(cropStatusFromScreenshotStatus('RECOVERED'), 'corrected', 'RECOVERED → corrected');
    t.eq(cropStatusFromScreenshotStatus('PAGE_FALLBACK'), 'unverified', 'PAGE_FALLBACK → unverified');
    t.eq(cropStatusFromScreenshotStatus('NOT_FOUND'), 'failed', 'NOT_FOUND → failed');

    const legacyQuestion = cloneQuestion(fixture.questions[3]);
    delete legacyQuestion.trace;
    legacyQuestion.screenshotStatus = undefined;
    const world = new FakeWorld(page1);
    const trace = deriveLegacyTrace(legacyQuestion, world.image);
    t.ok(Boolean(trace), '旧数据应能从现有字段推导 trace');
    t.eq(trace?.coordSpace, 'standard', '推导出的 trace 坐标系必须是 standard');
    t.eq(trace?.sourceImageId, 'fixture-trace-img-1', '推导 sourceImageId');
    t.eq(trace?.standardWidth, 300, '推导标准图宽度');
    t.eq(trace?.originalWidth, 300, '推导原图宽度');
    t.eq(trace?.screenshot.status, 'NOT_FOUND', 'cropStatus=failed 应映射为 NOT_FOUND');
    t.eq(trace?.screenshot.path, legacyQuestion.image, '推导截图路径应保留 image');
  }

  t.section('校验函数单元（读回题号匹配 / 题干相似度）');
  {
    t.ok(numbersMatch('1.09 (1)', ['1.09 (1)']), '完整题号应匹配');
    t.ok(numbersMatch('1.09 (1)', ['1.09', '(1)']), '读回拆成两个元素也应匹配');
    t.ok(numbersMatch('1.09 (1)', ['1.09']), '只读到大题号时整题截图应接受');
    t.ok(!numbersMatch('1.09 (1)', ['1.09 (2)']), '同大题不同小题不应匹配');
    t.ok(!numbersMatch('1.09', ['1.08']), '不同题号不应匹配');
    t.ok(numbersMatch('1.09', ['１.０９']), '全角数字应归一化匹配');
    const stem = stemSimilarity('求函数 f(x)=x^2+2x+1 的最小值。', '题干：求函数 f(x)=x^2+2x+1 的最小值。');
    t.ok(stem.score >= 0.55, `题干相似度应达标（${stem.score}）`);
    const mismatch = stemSimilarity('求函数 f(x)=x^2 的最小值。', '计算行列式 |1 2; 3 4|');
    t.ok(mismatch.score < 0.55, '不同题干相似度应低于阈值');

    const goldenGray = makeSyntheticGray(264, 48, [{ x: 0.02, y: 0.15, w: 0.9, h: 0.35 }]);
    const goldenCrop = {
      path: 'crop.jpg',
      bbox: [0.06, 0.08, 0.88, 0.12] as BBox,
      width: 264,
      height: 48,
      sourceWidth: 300,
      sourceHeight: 400,
      gray: goldenGray,
      exists: true,
      decodable: true,
    };
    const validation = validateQuestionCrop(
      { number: '1.1', original: '求函数 f(x)=x^2+2x+1 的最小值。', options: [] },
      goldenCrop,
      { numbers: ['1.1'], text: '求函数 f(x)=x^2+2x+1 的最小值。', optionCount: 0, truncated: false },
      { kind: 'stem', expectedOptions: 0 },
    );
    t.ok(validation.passed, '正常截图本地+读回校验应通过');
    t.ok(isPreciseValidation(validation), '正常截图应判定为精准');
  }
}

function warningText(record: QuestionRecovery): string {
  return record.warning ?? record.trace.screenshot.note ?? '';
}
