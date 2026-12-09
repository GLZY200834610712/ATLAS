/**
 * ATLAS v1.4 · Track B 截图审计（生产接线层）
 *
 * 1.3.0 的 auditAndAttachCrops 在这里保留导出签名与返回结构，内部改走
 * `question-trace.ts` 的六阶段恢复引擎：
 *   - 生产 VisionAdapter = llm.chat + getApiSettings（视觉模型、jsonMode、低温度、reasoningEffort:none）；
 *   - 生产 ImageOps = images.ts + nativeImage（裁剪/灰度解码/整页画框）；
 *   - OCR 块按页缓存到 03-数据/notebooks/<id>/cache/ocr-blocks-<imageId>.json；
 *   - 每道题结果写回 question.trace / screenshotStatus / cropAttempts / cropValidation / image / bbox，
 *     并同步旧字段 cropStatus / cropWarning；
 *   - 保持 1.3.0 的调试报告与 SVG：validation/crop-audit-*.{json,svg}；
 *   - 新增恢复报告：validation/recovery-<imageId>-<ts>.json（由引擎写）。
 *
 * 有效策略全部保留：上下文截图带（阶段1）、整页横向扫描（阶段4b）、视觉读回（各阶段）、
 * 整页兜底（阶段6）；单题页面也执行校验，不再有“<2 题就跳过”。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { nativeImage } from 'electron';
import type {
  ApiSettings,
  HighlightItem,
  Notebook,
  QuestionItem,
  ScreenshotStatus,
  SourceImage,
} from '../../shared/types';
import { bgraToGray, drawRectOnRgba, grayToRgba } from './pagevision-core';
import type { GrayImage } from './pagevision-core';
import { chat } from './llm';
import { log } from './logger';
import { getApiSettings } from './settings';
import { isManualScreenshotProtected } from './manual-crop';
import { PROMPT_VERSION } from '../../shared/versions';
import {
  cropRegion,
  cropRegionBuffer,
  readImageBuffer,
  readImageDimensions,
  readImageForModel,
} from './images';
import { extractJson } from './normalize';
import { dataPaths } from './paths';
import {
  computeCropCalibration,
  getActivatedCropCalibration,
  type CropCalibration,
} from './learning-store';
import { renderValidationSvg } from './crop-audit-svg';
import {
  coerceBBox,
  cropStatusFromScreenshotStatus,
  recoverPageCrops,
  type AnchorResult,
  type ImageOps,
  type LayoutResult,
  type OcrBlock,
  type OcrBlockCache,
  type PageRecoveryResult,
  type PageRecoveryStats,
  type QuestionRecovery,
  type TraceImageData,
  type TracePageImage,
  type VisionAdapter,
} from './question-trace';
import type { BBox, QuestionTrace, RotationAngle, ScreenshotAttempt, ScreenshotValidation } from '../../shared/types';
import type { CropReadback } from './trace-validate';

type BBoxTuple = [number, number, number, number];

const MAX_READBACK_TOKENS = 3072;
const MAX_LOCATE_TOKENS = 4096;
/** 整页兜底图最大长边（控制文件体积）。 */
const PAGE_FALLBACK_MAX_SIDE = 1800;

/** 旧版返回结构里的逐题记录（保留向后兼容）。 */
interface Verified {
  questionId: string;
  bbox: BBox;
  status: 'verified' | 'corrected' | 'failed';
  note: string;
}

export interface CropAuditResult {
  /** 旧字段：整体状态（verified = 全部精准或恢复通过）。 */
  status: 'verified' | 'partial' | 'failed';
  note: string;
  /** 旧字段：逐题校验结果（status 映射到 1.3.0 的 verified/corrected/failed）。 */
  verified: Map<string, Verified>;
  previewRel?: string;
  reportRel?: string;
  /** v1.4：完整 trace（questionId → QuestionTrace）。 */
  traces: Map<string, QuestionTrace>;
  /** v1.4：六阶段统计。 */
  stats: PageRecoveryStats;
  /** v1.4：恢复报告相对数据根目录路径（recovery-<imageId>-<ts>.json）。 */
  recoveryReportRel?: string;
  /** v1.4：本页实际使用的 VLM 调用数。 */
  calls: number;
}

/* ------------------------------------------------------------------ */
/* 路径工具                                                              */
/* ------------------------------------------------------------------ */

function absolute(relPath: string): string {
  return path.join(dataPaths().root, relPath);
}

function isInside(relPath: string): boolean {
  try {
    return fs.existsSync(absolute(relPath));
  } catch {
    return false;
  }
}

function ensureValidationDir(notebookId: string): string {
  const dir = path.join(dataPaths().notebooksDir, notebookId, 'validation');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function notebookRel(notebookId: string, file: string): string {
  return path.posix.join('03-数据', 'notebooks', notebookId, 'validation', file);
}

function sha256(value: Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function computeImageInfo(image: SourceImage): TracePageImage {
  const dimensions = readImageDimensions(image.relPath);
  const standardWidth = dimensions?.width ?? image.width ?? 0;
  const standardHeight = dimensions?.height ?? image.height ?? 0;
  const orientation: RotationAngle = image.orientation?.appliedRotation ?? 0;
  const originalSize = image.orientation?.originalSize;
  const legacyOriginal = !image.originalRelPath;
  const originalWidth = originalSize?.width ?? image.originalWidth ?? standardWidth;
  const originalHeight = originalSize?.height ?? image.originalHeight ?? standardHeight;
  return {
    id: image.id,
    relPath: image.relPath,
    page: image.page,
    standardWidth,
    standardHeight,
    originalWidth,
    originalHeight,
    orientation,
    legacyOriginal,
  };
}

/* ------------------------------------------------------------------ */
/* 生产 ImageOps：images.ts + nativeImage                                */
/* ------------------------------------------------------------------ */

function rgbaToBgra(rgba: Uint8Array): Buffer {
  const buffer = Buffer.alloc(rgba.length);
  for (let index = 0; index < rgba.length; index += 4) {
    buffer[index] = rgba[index + 2] ?? 0;
    buffer[index + 1] = rgba[index + 1] ?? 0;
    buffer[index + 2] = rgba[index] ?? 0;
    buffer[index + 3] = rgba[index + 3] ?? 255;
  }
  return buffer;
}

function scaleTo(width: number, height: number, max: number): { width: number; height: number } {
  if (Math.max(width, height) <= max) return { width, height };
  const ratio = max / Math.max(width, height);
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

/**
 * 整页兜底：把整页（缩小）画上题目估计区域框后落盘。
 * pagevision-core 的 drawRectOnRgba 输出 RGBA，nativeImage 需要 BGRA。
 */
function writePageFallbackImage(
  notebookId: string,
  imageRelPath: string,
  bbox: BBox | null,
  cropId: string,
): string | null {
  try {
    const source = nativeImage.createFromPath(absolute(imageRelPath));
    if (source.isEmpty()) return null;
    const size = source.getSize();
    const target = scaleTo(size.width, size.height, PAGE_FALLBACK_MAX_SIDE);
    const resized =
      target.width === size.width && target.height === size.height
        ? source
        : source.resize({ width: target.width, height: target.height, quality: 'best' });
    const bitmap = resized.toBitmap();
    const gray = bgraToGray(resized.getSize().width, resized.getSize().height, bitmap);
    const rgba = grayToRgba(gray);
    if (bbox) {
      // 红色区域框（整页兜底）：提示用户这是估计区域，不是精准裁剪。
      drawRectOnRgba(rgba, bbox, [255, 59, 48], Math.max(3, Math.round(resized.getSize().width * 0.004)), 0);
    }
    const fallback = nativeImage.createFromBitmap(rgbaToBgra(rgba.data), {
      width: rgba.width,
      height: rgba.height,
    });
    if (fallback.isEmpty()) return null;
    const relPath = path.posix.join('03-数据', 'notebooks', notebookId, 'crops', `${cropId}.jpg`);
    fs.mkdirSync(path.dirname(absolute(relPath)), { recursive: true });
    fs.writeFileSync(absolute(relPath), fallback.toJPEG(85));
    return relPath;
  } catch (error) {
    log.warn(`整页兜底图生成失败：${String(error)}`);
    return null;
  }
}

function createProductionImageOps(notebookId: string): ImageOps {
  return {
    exists(relPath: string): boolean {
      return isInside(relPath);
    },
    dimensions(relPath: string): { width: number; height: number } | null {
      return readImageDimensions(relPath);
    },
    pageImage(relPath: string): TraceImageData | null {
      const modelImage = readImageForModel(relPath);
      if (!modelImage) return null;
      return {
        base64: modelImage.base64,
        mime: modelImage.mime,
        width: modelImage.width,
        height: modelImage.height,
      };
    },
    pageGray(relPath: string): GrayImage | null {
      try {
        const image = nativeImage.createFromPath(absolute(relPath));
        if (image.isEmpty()) return null;
        const size = image.getSize();
        const target = scaleTo(size.width, size.height, 900);
        const resized =
          target.width === size.width && target.height === size.height
            ? image
            : image.resize({ width: target.width, height: target.height, quality: 'good' });
        const actual = resized.getSize();
        return bgraToGray(actual.width, actual.height, resized.toBitmap());
      } catch {
        return null;
      }
    },
    cropBuffer(relPath: string, bbox: BBox): { base64: string; width: number; height: number } | null {
      return cropRegionBuffer(relPath, bbox as [number, number, number, number]);
    },
    cropGray(relPath: string, bbox: BBox): { width: number; height: number; gray: GrayImage } | null {
      try {
        const image = nativeImage.createFromPath(absolute(relPath));
        if (image.isEmpty()) return null;
        const { width, height } = image.getSize();
        const [rawX, rawY, rawW, rawH] = bbox;
        const x = Math.max(0, Math.min(1, rawX));
        const y = Math.max(0, Math.min(1, rawY));
        const w = Math.max(0.01, Math.min(1 - x, rawW));
        const h = Math.max(0.01, Math.min(1 - y, rawH));
        const left = Math.round(x * width);
        const top = Math.round(y * height);
        const cropWidth = Math.max(8, Math.min(width - left, Math.round(w * width)));
        const cropHeight = Math.max(8, Math.min(height - top, Math.round(h * height)));
        const cropped = image.crop({ x: left, y: top, width: cropWidth, height: cropHeight });
        if (cropped.isEmpty()) return null;
        const actual = cropped.getSize();
        return {
          width: actual.width,
          height: actual.height,
          gray: bgraToGray(actual.width, actual.height, cropped.toBitmap()),
        };
      } catch {
        return null;
      }
    },
    cropFile(relPath: string, bbox: BBox, cropId: string): string | null {
      return cropRegion(notebookId, relPath, bbox as [number, number, number, number], cropId);
    },
    pageFallback(relPath: string, bbox: BBox | null, cropId: string): string | null {
      return writePageFallbackImage(notebookId, relPath, bbox, cropId);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 生产 OCR 块缓存（文件）                                                */
/* ------------------------------------------------------------------ */

function createFileOcrCache(notebookId: string, model: string): OcrBlockCache {
  const dir = path.join(dataPaths().notebooksDir, notebookId, 'cache');
  /** v1.5：缓存结构/提示词/模型版本，不匹配时视为未命中（避免错误复用旧结果）。 */
  const OCR_CACHE_SCHEMA = 2;
  return {
    read(imageId: string) {
      try {
        const file = path.join(dir, `ocr-blocks-${imageId}.json`);
        if (!fs.existsSync(file)) return null;
        const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as {
          schema?: unknown;
          model?: unknown;
          promptVersion?: unknown;
          blocks?: unknown;
          createdAt?: unknown;
        };
        if (
          raw.schema !== OCR_CACHE_SCHEMA ||
          raw.model !== model ||
          raw.promptVersion !== PROMPT_VERSION
        ) {
          return null;
        }
        const blocks = Array.isArray(raw.blocks)
          ? (raw.blocks as OcrBlock[]).filter((block) => block && Array.isArray(block.bbox))
          : [];
        return { blocks, createdAt: Number(raw.createdAt) || 0 };
      } catch (error) {
        log.warn(`读取 OCR 块缓存失败：${String(error)}`);
        return null;
      }
    },
    write(imageId: string, record) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `ocr-blocks-${imageId}.json`);
        fs.writeFileSync(
          file,
          JSON.stringify(
            {
              schema: OCR_CACHE_SCHEMA,
              model,
              promptVersion: PROMPT_VERSION,
              ...record,
            },
            null,
            2,
          ),
          'utf8',
        );
      } catch (error) {
        log.warn(`写入 OCR 块缓存失败：${String(error)}`);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 生产 VisionAdapter：llm.chat + 现有 settings                          */
/* ------------------------------------------------------------------ */

function parseBoxes(value: unknown, width: number, height: number): BBox | null {
  return coerceBBox(value, width, height);
}

function readConfidence(value: unknown): 'high' | 'medium' | 'low' | undefined {
  return value === 'high' || value === 'medium' || value === 'low' ? value : undefined;
}

function createProductionVisionAdapter(
  notebook: Notebook,
  settings: ApiSettings,
  apiKey: string,
  image: TracePageImage,
): VisionAdapter {
  const model = settings.visionModel || settings.model;

  const call = async (
    system: string,
    user: string,
    images: TraceImageData[],
    maxTokens: number,
  ): Promise<string> => {
    const response = await chat(
      {
        settings,
        apiKey,
        model,
        messages: {
          system,
          user,
          images: images.map((item) => ({
            base64: item.base64,
            mime: 'image/jpeg' as const,
            width: item.width,
            height: item.height,
          })),
        },
        jsonMode: true,
        temperature: 0,
        maxTokens,
        reasoningEffort: 'none',
      },
      apiKey,
    );
    notebook.usage.promptTokens += response.usage.promptTokens;
    notebook.usage.completionTokens += response.usage.completionTokens;
    notebook.usage.calls += 1;
    return response.text;
  };

  return {
    async locateBlocks(page): Promise<{ blocks: OcrBlock[] }> {
      const prompt = [
        '这是教材/试卷的一整页。请只做版面切块，不要解题、不要翻译。',
        '把页面上的文字区域切成块，重点识别印刷题号（如 1.09、1.09 (1)、21）以及每道题的题干、选项、公式区域。',
        '要求：',
        '1) 题号块必须单独返回，is_number=true，并在 number 字段写原样题号；',
        '2) 题干/选项/公式块 is_number=false，text 写图中原文（公式用 LaTeX/Unicode 均可）；',
        '3) bbox 用归一化坐标 [x,y,w,h]（0~1，相对整页左上角）；',
        '4) 按从上到下、先左栏后右栏的顺序输出。',
        '严格只输出 JSON：',
        '{"blocks":[{"text":"1.09 (1)","bbox":[0.06,0.08,0.1,0.03],"is_number":true,"number":"1.09 (1)"},{"text":"求函数 f(x) 的最小值","bbox":[0.16,0.08,0.78,0.12],"is_number":false}]}',
      ].join('\n');
      const text = await call('你是教材版面切块助手，只输出 JSON。', prompt, [page], MAX_LOCATE_TOKENS);
      const parsed = extractJson(text) as { blocks?: unknown };
      const rows = Array.isArray(parsed.blocks) ? parsed.blocks : [];
      const blocks: OcrBlock[] = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const entry = row as { text?: unknown; bbox?: unknown; is_number?: unknown; number?: unknown };
        const bbox = parseBoxes(entry.bbox, image.standardWidth, image.standardHeight);
        if (!bbox) continue;
        const isNumber = entry.is_number === true || typeof entry.number === 'string';
        blocks.push({
          text: String(entry.text ?? '').slice(0, 400),
          bbox,
          isNumber,
          number: isNumber && typeof entry.number === 'string' ? entry.number.slice(0, 60) : null,
        });
      }
      return { blocks };
    },

    async locateAnchors(page, targets): Promise<{ anchors: AnchorResult[] }> {
      const list = targets
        .map((target, index) => `${index + 1}) 题号 ${target.number}，题干开头：${target.stem}`)
        .join('\n');
      const prompt = [
        '这是教材/试卷的一整页。请只定位题号，不要解题。',
        '下面每一道题，请找出它在页面上的印刷题号位置（只要题号本身，不要整道题区域）。',
        '要求：',
        '1) 按列表里的题号逐一定位；如果找不到某题，不要编造坐标，直接不返回该题；',
        '2) bbox 用归一化坐标 [x,y,w,h]，框住题号文字；',
        '3) confidence 只能是 high / medium / low；相似题请仔细核对题号，避免张冠李戴。',
        '严格只输出 JSON：',
        '{"anchors":[{"number":"1.09 (1)","bbox":[0.06,0.08,0.1,0.03],"confidence":"high"}]}',
        list,
      ].join('\n');
      const text = await call('你是教材题号定位助手，只输出 JSON。', prompt, [page], MAX_LOCATE_TOKENS);
      const parsed = extractJson(text) as { anchors?: unknown };
      const rows = Array.isArray(parsed.anchors) ? parsed.anchors : [];
      const anchors: AnchorResult[] = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const entry = row as { number?: unknown; bbox?: unknown; confidence?: unknown };
        const bbox = parseBoxes(entry.bbox, image.standardWidth, image.standardHeight);
        if (!bbox) continue;
        anchors.push({
          number: String(entry.number ?? '').slice(0, 60),
          bbox,
          confidence: readConfidence(entry.confidence),
        });
      }
      return { anchors };
    },

    async analyzeLayout(page): Promise<LayoutResult> {
      const prompt = [
        '这是教材/试卷的一整页。请分析页面布局，不要解题。',
        '输出：',
        '1) columns：页面分栏（单栏也返回一栏），归一化 bbox [x,y,w,h]；',
        '2) entries：按阅读顺序列出的题目条目，number 是印刷题号（读不到可填 null），bbox 是题号/题头所在位置，order 是 0 起阅读顺序。',
        '严格只输出 JSON：',
        '{"columns":[[0,0,1,1]],"entries":[{"number":"1.09","bbox":[0.06,0.08,0.3,0.05],"order":0}]}',
      ].join('\n');
      const text = await call('你是教材版面分析助手，只输出 JSON。', prompt, [page], MAX_LOCATE_TOKENS);
      const parsed = extractJson(text) as { columns?: unknown; entries?: unknown };
      const columns: BBox[] = Array.isArray(parsed.columns)
        ? parsed.columns
            .map((column) => parseBoxes(column, image.standardWidth, image.standardHeight))
            .filter((column): column is BBox => Boolean(column))
        : [];
      const entries = Array.isArray(parsed.entries)
        ? parsed.entries
            .map((row, index) => {
              if (!row || typeof row !== 'object') return null;
              const entry = row as { number?: unknown; bbox?: unknown; order?: unknown };
              const bbox = parseBoxes(entry.bbox, image.standardWidth, image.standardHeight);
              if (!bbox) return null;
              return {
                number: typeof entry.number === 'string' ? entry.number.slice(0, 60) : null,
                bbox,
                order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : index,
              };
            })
            .filter((entry): entry is { number: string | null; bbox: BBox; order: number } => Boolean(entry))
        : [];
      return { columns, entries };
    },

    async detectRegion(page, target): Promise<{ bbox: BBox | null; confidence?: 'high' | 'medium' | 'low'; evidence?: string }> {
      const prompt = [
        '这是教材/试卷的一整页。请只定位一道题的完整区域，不要解题。',
        `题号：${target.number}`,
        `题干开头：${target.stem}`,
        `选项数量：${target.options}`,
        '要求：区域必须包含题号、完整题干、公式与全部选项；不要把相邻题包含进来；也不要只框住题号或公式。',
        '如果无法可靠定位，bbox 返回 null，不要编造。',
        '严格只输出 JSON：',
        '{"bbox":[0.06,0.08,0.88,0.12],"confidence":"high","evidence":"包含题号 1.09 与四个选项"}',
      ].join('\n');
      const text = await call('你是教材题目定位助手，只输出 JSON。', prompt, [page], MAX_LOCATE_TOKENS);
      const parsed = extractJson(text) as { bbox?: unknown; confidence?: unknown; evidence?: unknown };
      return {
        bbox: parseBoxes(parsed.bbox, image.standardWidth, image.standardHeight),
        confidence: readConfidence(parsed.confidence),
        evidence: typeof parsed.evidence === 'string' ? parsed.evidence.slice(0, 200) : undefined,
      };
    },

    async readbackCandidates(candidates) {
      const result = new Map<string, CropReadback>();
      for (let start = 0; start < candidates.length; start += 4) {
        const batch = candidates.slice(start, start + 4);
        const list = batch.map((candidate, index) => `${index + 1}. 候选 ${candidate.key}`).join('\n');
        const prompt = [
          '下面是从同一页教材裁出的候选截图，按顺序编号。请只做视觉核对，不解题、不翻译：',
          '1) numbers：读出图中出现的所有印刷题号（例如 1.08、1.09 (1)、1.12 (2)、21）；不要把公式里的数字当题号；',
          '   如果画面里出现大题号下的 (1)(2)(3) 等小题，必须逐个写成 "2.06 (1)" 这种带大题号的形式，不要只写大题号，也不要漏掉小题；',
          '2) text：把图中能看清的题干文字原样摘录（不要总结、不要翻译）；',
          '3) option_count：图中出现的选项数量（没有选项填 0）；',
          '4) truncated：图中是否有明显被裁断的内容（半个公式、半行字、被切开的图形）；只判断画面边缘被切断的内容；',
          '5) complete：这张图是否包含一个完整题干；',
          '6) formula_visible / figure_visible：是否能看到公式 / 图形表格（没有该题型则填 false）。',
          '严格只输出 JSON：',
          '{"items":[{"index":1,"numbers":["1.09 (1)"],"text":"求函数 f(x) 的最小值。","option_count":0,"truncated":false,"complete":true,"formula_visible":true,"figure_visible":false}]}',
          list,
        ].join('\n');
        const text = await call(
          '你是截图核对助手，只做视觉核对，不解题，只输出 JSON。',
          prompt,
          batch.map((candidate) => ({
            base64: candidate.base64,
            mime: 'image/jpeg' as const,
            width: candidate.width,
            height: candidate.height,
          })),
          MAX_READBACK_TOKENS,
        ).catch((error: unknown) => {
          log.warn(`截图读回校验失败（候选 ${start + 1}-${start + batch.length}）：${String(error)}`);
          return '';
        });
        if (!text) continue;
        try {
          const parsed = extractJson(text) as { items?: unknown };
          const items = Array.isArray(parsed.items) ? parsed.items : [];
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const entry = item as Record<string, unknown>;
            const index = Number(entry.index);
            const candidate = batch[index - 1];
            if (!candidate) continue;
            const numbers = Array.isArray(entry.numbers)
              ? entry.numbers.map((value) => String(value).slice(0, 60)).filter(Boolean)
              : [];
            const optionCount = Number(entry.option_count ?? entry.optionCount);
            result.set(candidate.key, {
              numbers,
              text: typeof entry.text === 'string' ? entry.text.slice(0, 1200) : '',
              optionCount: Number.isFinite(optionCount) && optionCount >= 0 ? Math.round(optionCount) : null,
              truncated: typeof entry.truncated === 'boolean' ? entry.truncated : null,
              formulaVisible: typeof entry.formula_visible === 'boolean' ? entry.formula_visible : null,
              figureVisible: typeof entry.figure_visible === 'boolean' ? entry.figure_visible : null,
              complete: typeof entry.complete === 'boolean' ? entry.complete : null,
              raw: text.slice(0, 4000),
            });
          }
        } catch (error) {
          log.warn(`截图读回 JSON 解析失败：${String(error)}`);
        }
      }
      return result;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 结果写回 question / 报告                                              */
/* ------------------------------------------------------------------ */

function warningForStatus(status: ScreenshotStatus, number: string): string {
  switch (status) {
    case 'PAGE_FALLBACK':
      return `题号 ${number}：无法可靠定位，已附整页兜底截图（含估计区域框，非精准裁剪），请核对原题。`;
    case 'PENDING_REVIEW':
      return `题号 ${number}：已附截图，但题号/题干一致性无法完全确认，请核对原题。`;
    case 'NOT_FOUND':
      return `题号 ${number}：源图缺失或无法生成任何截图，请检查原图。`;
    default:
      return '';
  }
}

function applyRecovery(
  question: QuestionItem,
  record: QuestionRecovery,
  image: SourceImage,
  sourceExists: boolean,
  notebookId: string,
  calibration: CropCalibration | null,
): void {
  // v1.5：人工框选/确认过的截图优先级最高，自动恢复绝不静默覆盖。
  if (isManualScreenshotProtected(question)) return;
  question.trace = record.trace;
  question.screenshotStatus = record.status;
  question.cropAttempts = record.attempts;
  question.cropValidation = record.validation;
  if (record.cropRel) {
    question.image = record.cropRel;
  } else if (!question.image && sourceExists) {
    // 源图存在时绝不让 image 为 null（阶段 6 已保证兜底，这里是最后保险）。
    question.image = image.relPath;
  }
  if (record.bbox) question.bbox = record.bbox;
  question.cropStatus = cropStatusFromScreenshotStatus(record.status);
  if (record.status === 'MATCHED' || record.status === 'RECOVERED') {
    delete question.cropWarning;
  } else {
    question.cropWarning = warningForStatus(record.status, question.number);
  }
  if (!question.sourceImageId) question.sourceImageId = image.id;
  if (question.page === null || question.page === undefined) question.page = image.page;

  // v1.5.3：把本机人工修正学习到的截图框偏移应用到自动精准截图上。
  // 只在样本足够（>=3）且偏移非零时执行；人工截图/兜底截图永不改动。
  if (
    calibration &&
    record.bbox &&
    (record.status === 'MATCHED' || record.status === 'RECOVERED')
  ) {
    const [x, y, w, h] = record.bbox;
    const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
    const adjusted: BBox = [
      clamp01(x + calibration.dx),
      clamp01(y + calibration.dy),
      Math.max(0.02, Math.min(1 - clamp01(x + calibration.dx), w + calibration.dw)),
      Math.max(0.02, Math.min(1 - clamp01(y + calibration.dy), h + calibration.dh)),
    ];
    const changed =
      Math.abs(adjusted[0] - x) +
        Math.abs(adjusted[1] - y) +
        Math.abs(adjusted[2] - w) +
        Math.abs(adjusted[3] - h) >
      0.002;
    if (changed) {
      const calibratedRel = cropRegion(notebookId, image.relPath, adjusted, `q-${question.id}`);
      if (calibratedRel) {
        question.image = calibratedRel;
        question.bbox = adjusted;
        record.bbox = adjusted;
        const trace = record.trace;
        if (trace?.screenshot) {
          trace.screenshot = {
            ...trace.screenshot,
            path: calibratedRel,
            bbox: adjusted,
            note: `${trace.screenshot.note ?? ''}（已应用本机学习校准 dx=${calibration.dx.toFixed(3)}, dy=${calibration.dy.toFixed(3)}, dw=${calibration.dw.toFixed(3)}, dh=${calibration.dh.toFixed(3)}）`,
          } as QuestionTrace['screenshot'];
        }
      }
    }
  }
}

function legacyVerifiedMap(records: QuestionRecovery[]): Map<string, Verified> {
  const map = new Map<string, Verified>();
  for (const record of records) {
    const bbox =
      record.bbox ?? record.trace.bbox ?? (record.trace.screenshot.bbox as BBoxTuple | null) ?? [0, 0, 1, 1];
    if (record.status === 'MATCHED') {
      map.set(record.questionId, {
        questionId: record.questionId,
        bbox: bbox as BBox,
        status: 'verified',
        note: record.validation?.note ?? '通过校验',
      });
    } else if (record.status === 'RECOVERED') {
      map.set(record.questionId, {
        questionId: record.questionId,
        bbox: bbox as BBox,
        status: 'corrected',
        note: record.validation?.note ?? '六阶段恢复通过',
      });
    } else {
      map.set(record.questionId, {
        questionId: record.questionId,
        bbox: bbox as BBox,
        status: 'failed',
        note: record.warning ?? record.validation?.note ?? '未能确认截图与题目一致',
      });
    }
  }
  return map;
}

interface LegacyQuestionSnapshot {
  bbox: BBox | null;
  cropStatus: QuestionItem['cropStatus'];
  image: string | null;
  screenshotStatus: ScreenshotStatus | undefined;
}

function snapshotQuestions(questions: QuestionItem[]): Map<string, LegacyQuestionSnapshot> {
  const map = new Map<string, LegacyQuestionSnapshot>();
  for (const question of questions) {
    map.set(question.id, {
      bbox: Array.isArray(question.bbox) ? ([...question.bbox] as BBox) : null,
      cropStatus: question.cropStatus,
      image: question.image,
      screenshotStatus: question.screenshotStatus,
    });
  }
  return map;
}

/* ------------------------------------------------------------------ */
/* 主入口                                                                */
/* ------------------------------------------------------------------ */

/**
 * 对一页题目执行截图溯源与恢复：
 *  1) 六阶段恢复（原始坐标 → OCR 重组 → 文本锚点 → 布局/横带扫描 → 视觉重检测 → 整页兜底）；
 *  2) 每阶段截图独立校验（trace-validate），失败进入下一阶段；
 *  3) 写回 question.trace / screenshotStatus / image / bbox / 旧字段；
 *  4) 输出 recovery-*.json、crop-audit-*.json、crop-audit-*.svg 报告。
 *
 * 返回结构兼容 1.3.0（status/note/verified/previewRel/reportRel），新增 traces/stats/calls。
 */
export async function auditAndAttachCrops(
  notebook: Notebook,
  image: SourceImage,
  questions: QuestionItem[],
  apiKey: string,
  analysisHighlights: HighlightItem[] = [],
): Promise<CropAuditResult> {
  const result: CropAuditResult = {
    status: 'failed',
    note: '',
    verified: new Map(),
    traces: new Map(),
    stats: {
      total: questions.length,
      matched: 0,
      recovered: 0,
      pageFallback: 0,
      pendingReview: 0,
      notFound: 0,
      successRate: 0,
      recoveryRate: 0,
      pageFallbackRate: 0,
      imageAttachRate: 0,
      completenessRate: 0,
    },
    calls: 0,
  };
  const snapshots = snapshotQuestions(questions);
  const sourceExists = Boolean(image.relPath && isInside(image.relPath));
  if (!questions.length) {
    result.note = '本页没有题目，跳过截图校验';
    image.cropAudit = { status: 'failed', note: result.note, checkedAt: Date.now() };
    return result;
  }

  const settings = getApiSettings();
  let calibration: CropCalibration | null = null;
  try {
    // 用户点击“立即学习”激活的校准优先；否则按默认阈值自动计算。
    calibration =
      getActivatedCropCalibration(notebook.id) ??
      computeCropCalibration(notebook.id, {
        subject: notebook.subject ?? null,
      });
    if (calibration) {
      log.info(
        `截图学习校准：${notebook.name} 将应用 ${calibration.scope === 'notebook' ? '本笔记' : '同科目'} ` +
          `${calibration.samples} 条人工修正（dx=${calibration.dx}, dy=${calibration.dy}, dw=${calibration.dw}, dh=${calibration.dh}）`,
      );
    }
  } catch (error) {
    log.warn(`读取学习校准失败（忽略）：${String(error)}`);
  }
  const pageInfo = computeImageInfo(image);
  const deps = {
    vision: createProductionVisionAdapter(notebook, settings, apiKey, pageInfo),
    imageOps: createProductionImageOps(notebook.id),
    ocrCache: createFileOcrCache(notebook.id, settings.visionModel || settings.model),
    log: (level: 'info' | 'warn' | 'error', message: string): void => {
      if (level === 'info') log.info(message);
      else if (level === 'warn') log.warn(message);
      else log.error(message);
    },
    dirs: {
      cacheDir: path.join(dataPaths().notebooksDir, notebook.id, 'cache'),
      validationDir: ensureValidationDir(notebook.id),
    },
  };

  let recovery: PageRecoveryResult;
  try {
    recovery = await recoverPageCrops({
      notebook: { id: notebook.id, kind: notebook.kind },
      image: pageInfo,
      questions,
      deps,
      options: {
        numberUnreliable: notebook.kind === 'english',
        includeReadbackText: true,
      },
    });
  } catch (error) {
    // 引擎异常不能吞掉截图：回退到“整页兜底 + 明确警告”，绝不静默成空。
    log.warn(`截图恢复引擎异常，回退整页兜底：${String(error)}`);
    recovery = await fallbackRecovery(notebook, image, questions, pageInfo, sourceExists, error);
  }

  for (const record of recovery.questions) {
    const question = questions.find((item) => item.id === record.questionId);
    if (!question) continue;
    applyRecovery(question, record, image, sourceExists, notebook.id, calibration);
    result.traces.set(question.id, record.trace);
  }
  result.verified = legacyVerifiedMap(recovery.questions);
  result.stats = recovery.stats;
  result.calls = recovery.calls;

  const matched = recovery.stats.matched + recovery.stats.recovered;
  result.status =
    matched === questions.length ? 'verified' : matched > 0 ? 'partial' : 'failed';
  result.note = buildAuditNote(recovery);

  // 恢复报告相对路径（引擎写入的 recovery-<imageId>-<ts>.json）。
  if (recovery.reportPath) {
    try {
      const rel = path.relative(dataPaths().root, recovery.reportPath).split(path.sep).join('/');
      result.recoveryReportRel = rel;
    } catch {
      result.recoveryReportRel = undefined;
    }
  }

  // 旧版调试报告 JSON（字段保留 + 新增 trace 明细）。
  const validationDir = ensureValidationDir(notebook.id);
  const stamp = `${image.id}-${Date.now()}`;
  const reportName = `crop-audit-${stamp}.json`;
  const previewName = `crop-audit-${stamp}.svg`;
  const report = {
    generatedAt: new Date().toISOString(),
    notebookId: notebook.id,
    notebookName: notebook.name,
    imageId: image.id,
    imageRel: image.relPath,
    dimensions: readImageDimensions(image.relPath),
    imageSha256: sha256(readImageBuffer(image.relPath) ?? Buffer.alloc(0)),
    sourcePageId: recovery.report.questions[0]?.sourcePageId ?? null,
    sourceExists,
    engine: {
      sixStages: true,
      calls: recovery.calls,
      maxCalls: recovery.maxCalls,
      ocrCacheHit: recovery.ocrCacheHit,
      recoveryReportRel: result.recoveryReportRel,
    },
    stats: recovery.stats,
    questions: questions.map((question) => {
      const snapshot = snapshots.get(question.id);
      const trace = result.traces.get(question.id);
      const record = recovery.questions.find((item) => item.questionId === question.id);
      return {
        id: question.id,
        number: question.number,
        page: question.page,
        originalBbox: snapshot?.bbox ?? null,
        finalBbox: trace?.bbox ?? question.bbox ?? null,
        image: question.image,
        cropStatus: question.cropStatus,
        cropWarning: question.cropWarning,
        screenshotStatus: question.screenshotStatus,
        verification: result.verified.get(question.id) ?? null,
        stage: record?.stage ?? null,
        attempts: record?.attempts ?? [],
        validation: record?.validation ?? null,
        trace,
      };
    }),
    status: result.status,
    note: result.note,
  };
  try {
    fs.writeFileSync(path.join(validationDir, reportName), JSON.stringify(report, null, 2), 'utf8');
    result.reportRel = notebookRel(notebook.id, reportName);
  } catch (error) {
    log.warn(`crop-audit 报告写入失败：${String(error)}`);
  }

  // 旧版调试 SVG（扩展：原始 bbox / 最终框 / 状态颜色 / question_id 短码 / 失败阶段）。
  const sourceBuffer = readImageBuffer(image.relPath);
  const size = readImageDimensions(image.relPath);
  if (sourceBuffer && size) {
    try {
      const svg = renderValidationSvg({
        width: size.width,
        height: size.height,
        imageBase64: sourceBuffer.toString('base64'),
        questions,
        verified: result.verified,
        located: new Map(),
        highlights: analysisHighlights.length
          ? analysisHighlights
          : notebook.highlights.filter((highlight) => highlight.sourceImageId === image.id),
        status: result.status,
        traces: result.traces,
        originalBboxes: new Map(
          [...snapshots].map(([questionId, snapshot]) => [questionId, snapshot.bbox]),
        ),
        beforeAfter: true,
        recoveryReportRel: result.recoveryReportRel,
      });
      fs.writeFileSync(path.join(validationDir, previewName), svg, 'utf8');
      result.previewRel = notebookRel(notebook.id, previewName);
    } catch (error) {
      log.warn(`crop-audit SVG 生成失败：${String(error)}`);
    }
  }

  image.cropAudit = {
    status: result.status,
    note: result.note,
    checkedAt: Date.now(),
    previewRel: result.previewRel,
    reportRel: result.reportRel,
  };
  log.info(`截图校验（六阶段）：${result.note}`);
  return result;
}

function buildAuditNote(recovery: PageRecoveryResult): string {
  const stats = recovery.stats;
  const parts: string[] = [
    `${stats.total} 道题：MATCHED ${stats.matched} / RECOVERED ${stats.recovered} / PAGE_FALLBACK ${stats.pageFallback} / PENDING_REVIEW ${stats.pendingReview} / NOT_FOUND ${stats.notFound}`,
    `原题截图成功率 ${(stats.successRate * 100).toFixed(1)}%，整页兜底率 ${(stats.pageFallbackRate * 100).toFixed(1)}%`,
    `VLM 调用 ${recovery.calls}/${recovery.maxCalls}${recovery.ocrCacheHit ? '（OCR 块命中缓存）' : ''}`,
  ];
  if (stats.pageFallback > 0 || stats.pendingReview > 0) {
    parts.push('未精准定位的题目已附整页/上下文截图并给出核对提示，没有伪装成精准截图');
  }
  return parts.join('；');
}

/** 引擎异常时的最后保险：整页兜底 + NOT_FOUND（源图缺失），绝不写 null。 */
async function fallbackRecovery(
  notebook: Notebook,
  image: SourceImage,
  questions: QuestionItem[],
  pageInfo: TracePageImage,
  sourceExists: boolean,
  error: unknown,
): Promise<PageRecoveryResult> {
  const now = Date.now();
  const reason = `截图恢复引擎异常：${error instanceof Error ? error.message : String(error)}`;
  const records: QuestionRecovery[] = questions.map((question) => {
    const status: ScreenshotStatus = sourceExists ? 'PAGE_FALLBACK' : 'NOT_FOUND';
    const path = sourceExists ? image.relPath : null;
    const attempts: ScreenshotAttempt[] = [
      { stage: 6, method: 'engine-fallback', bbox: question.bbox ?? undefined, ok: sourceExists, reason, at: now },
    ];
    const screenshot: QuestionTrace['screenshot'] = {
      status,
      path,
      bbox: question.bbox ?? null,
      validated: false,
      recovered: sourceExists,
      pageFallback: sourceExists,
      attempts,
      note: sourceExists ? '截图恢复引擎异常，已附整页原图兜底，请核对原题。' : '源图缺失，无法生成截图。',
      checkedAt: now,
    };
    return {
      questionId: question.id,
      number: question.number,
      status,
      stage: 6,
      trace: {
        questionId: question.id,
        sourceImageId: image.id,
        sourcePageId: `${image.id}:${image.page ?? question.page ?? 'unknown'}`,
        sourcePage: image.page ?? question.page ?? null,
        originalWidth: pageInfo.originalWidth,
        originalHeight: pageInfo.originalHeight,
        standardWidth: pageInfo.standardWidth,
        standardHeight: pageInfo.standardHeight,
        orientation: pageInfo.orientation,
        coordSpace: 'standard',
        bbox: question.bbox ?? null,
        recognitionConfidence: question.confidence ?? 'low',
        screenshot,
      },
      cropRel: path,
      bbox: question.bbox ?? null,
      attempts,
      warning: screenshot.note,
    };
  });
  const stats = {
    total: records.length,
    matched: 0,
    recovered: 0,
    pageFallback: records.filter((record) => record.status === 'PAGE_FALLBACK').length,
    pendingReview: 0,
    notFound: records.filter((record) => record.status === 'NOT_FOUND').length,
    successRate: 0,
    recoveryRate: 0,
    pageFallbackRate: records.length
      ? Number((records.filter((record) => record.status === 'PAGE_FALLBACK').length / records.length).toFixed(4))
      : 0,
    imageAttachRate: records.length
      ? Number((records.filter((record) => record.status !== 'NOT_FOUND').length / records.length).toFixed(4))
      : 0,
    completenessRate: records.length
      ? Number(
          (records.filter((record) => Boolean(record.trace.bbox && record.trace.screenshot.path)).length /
            records.length).toFixed(4),
        )
      : 0,
  };
  const report = {
    generatedAt: new Date(now).toISOString(),
    notebookId: notebook.id,
    imageId: image.id,
    imageRel: image.relPath,
    page: image.page,
    standardSize: { width: pageInfo.standardWidth, height: pageInfo.standardHeight },
    originalSize: { width: pageInfo.originalWidth, height: pageInfo.originalHeight },
    orientation: pageInfo.orientation,
    numberUnreliable: notebook.kind === 'english',
    calls: 0,
    maxCalls: 0,
    ocrCacheHit: false,
    stats,
    questions: records.map((record) => ({
      questionId: record.questionId,
      number: record.number,
      status: record.status,
      stage: record.stage,
      sourcePageId: record.trace.sourcePageId,
      bbox: record.bbox,
      cropRel: record.cropRel,
      attempts: record.attempts,
      validation: record.validation,
      warning: record.warning,
    })),
  };
  return {
    imageId: image.id,
    questions: records,
    stats,
    calls: 0,
    maxCalls: 0,
    ocrCacheHit: false,
    report,
    reportPath: null,
  };
}
