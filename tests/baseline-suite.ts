/**
 * 基线采集逻辑（Word / 数学转换 / normalize）。
 *
 * 为什么单独一个模块：
 * - `tests/baseline.test.ts` 用「当前源码」调用本模块，和冻结基线 JSON 比对；
 * - `tests/tools/collect-baseline.mjs` 用「1.3.0 冻结源码快照」调用同一个模块，
 *   生成基线 JSON。采集逻辑唯一，避免两边漂移。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  countMatches,
  docxVisibleText,
  readZipEntries,
  sha256Buffer,
} from './helpers';

/* ================================================================== */
/* 模块契约                                                             */
/* ================================================================== */

export interface BaselineModules {
  exportNotebookWord: (notebook: unknown, options: { dataRoot: string; outDir: string }) => Promise<{ path: string; bytes: number }>;
  readImageSize: (buffer: Buffer) => { width: number; height: number } | null;
  wrapBareMath: (text: string) => string;
  plainMathToLatex: (text: string) => string | null;
  normalizeAnalysis: (raw: unknown, context: unknown) => unknown;
  extractJson: (text: string) => unknown;
}

export interface CollectOptions {
  fixturesRoot: string;
  /** 临时输出目录的父目录（默认系统临时目录）。 */
  tmpRoot?: string;
}

export interface MetaInfo {
  version: string;
  collectedAt: string;
  fixture: string;
  dataRoot: string;
  source: string;
  sourceHashes?: Record<string, string>;
  node?: string;
}

/* ================================================================== */
/* 小工具                                                               */
/* ================================================================== */

function readJsonFile(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响基线结果 */
  }
}

/** 从 notebook 数据本身推导「应该出现多少次」的语义计数。 */
export function semanticCounts(notebook: any): Record<string, number> {
  const questions: any[] = Array.isArray(notebook?.questions) ? notebook.questions : [];
  const sections: any[] = Array.isArray(notebook?.sections) ? notebook.sections : [];
  const highlights: any[] = Array.isArray(notebook?.highlights) ? notebook.highlights : [];
  const noteItems = sections.reduce((sum: number, section: any) => sum + (Array.isArray(section?.items) ? section.items.length : 0), 0);
  return {
    questions: questions.length,
    steps: questions.reduce((sum: number, question: any) => sum + (Array.isArray(question?.steps) ? question.steps.length : 0), 0),
    options: questions.reduce((sum: number, question: any) => sum + (Array.isArray(question?.options) ? question.options.length : 0), 0),
    knowledgePoints: questions.reduce(
      (sum: number, question: any) => sum + (Array.isArray(question?.knowledgePoints) ? question.knowledgePoints.length : 0),
      0,
    ),
    formulas: questions.reduce((sum: number, question: any) => sum + (Array.isArray(question?.formulas) ? question.formulas.length : 0), 0),
    sections: sections.length,
    noteItems,
    highlights: highlights.length,
    sourceImages: Array.isArray(notebook?.sourceImages) ? notebook.sourceImages.length : 0,
  };
}

/* ================================================================== */
/* Word 基线                                                            */
/* ================================================================== */

export async function collectWordBaseline(mods: BaselineModules, options: CollectOptions, meta: MetaInfo): Promise<any> {
  const fixturesRoot = options.fixturesRoot;
  const notebook = readJsonFile(path.join(fixturesRoot, 'notebooks', 'math-fixture.json'));
  const dataRoot = path.join(fixturesRoot, 'data');
  const tmpParent = options.tmpRoot ?? os.tmpdir();
  const outDir = fs.mkdtempSync(path.join(tmpParent, 'atlas-baseline-word-'));

  try {
    const result = await mods.exportNotebookWord(notebook, { dataRoot, outDir });
    const bytes = fs.readFileSync(result.path);
    const entries = readZipEntries(bytes);
    const documentXml = entries.get('word/document.xml')?.toString('utf8') ?? '';
    const visibleText = docxVisibleText(documentXml);
    const mediaFiles = [...entries.keys()].filter((name) => name.startsWith('word/media/'));
    const mediaExtensions = mediaFiles
      .map((name) => path.extname(name).toLowerCase() || '(none)')
      .sort()
      .reduce<Record<string, number>>((acc, extension) => {
        acc[extension] = (acc[extension] ?? 0) + 1;
        return acc;
      }, {});

    const counts = semanticCounts(notebook);
    const residue = {
      dollar: (visibleText.match(/\$/g) ?? []).length,
      latexCommand: (visibleText.match(/\\[a-zA-Z]+/g) ?? []).length,
      caretBrace: (visibleText.match(/\^\{|_\{/g) ?? []).length,
      unicodeMathGlyphs: (visibleText.match(/[²³√∫∑∞π≤≥≠≈→α-ωΑ-Ω]/g) ?? []).length,
      limText: (visibleText.match(/(?:^|[^A-Za-z])lim\s*\(/g) ?? []).length,
    };

    const mediaDir = path.dirname(mediaFiles[0] ?? 'word/media');
    const mediaBytes = mediaFiles.reduce((sum, name) => sum + (entries.get(name)?.length ?? 0), 0);

    const imageSizes = [
      { file: '03-数据/notebooks/fixture-math/images/page-1.jpg', size: mods.readImageSize(fs.readFileSync(path.join(dataRoot, '03-数据', 'notebooks', 'fixture-math', 'images', 'page-1.jpg'))) },
      { file: '03-数据/notebooks/fixture-math/images/crop-2.jpg', size: mods.readImageSize(fs.readFileSync(path.join(dataRoot, '03-数据', 'notebooks', 'fixture-math', 'images', 'crop-2.jpg'))) },
      { file: '(not-an-image)', size: mods.readImageSize(Buffer.from('ATLAS fixture, not an image')) },
    ];

    return {
      _meta: meta,
      docx: {
        ok: bytes.length > 0,
        // 精确字节数会因 docProps/core.xml 里的当前时间（压缩后）有 ±几字节波动，
        // 基线记录 256 字节对齐后的近似值；精确大小只做量级断言。
        bytesApprox: Math.round(bytes.length / 256) * 256,
        zipEntries: entries.size,
        documentXmlBytes: Buffer.byteLength(documentXml, 'utf8'),
        documentXmlSha256: sha256Buffer(Buffer.from(documentXml, 'utf8')),
        paragraphs: countMatches(documentXml, /<w:p[\s>]/g),
        headings: countMatches(documentXml, /第 \d+ 题/g),
        headingParagraphs: countMatches(documentXml, /<w:pStyle w:val="Heading2"/g),
        oMath: countMatches(documentXml, /<m:oMath[\s>]/g),
        oMathPara: countMatches(documentXml, /<m:oMathPara[\s>]/g),
        blipRefs: countMatches(documentXml, /<a:blip[\s>]/g),
        mediaFiles: mediaFiles.length,
        mediaExtensions,
        mediaBytes,
        hasContentTypes: entries.has('[Content_Types].xml'),
        hasStyles: entries.has('word/styles.xml'),
        hasFooter: [...entries.keys()].some((name) => /^word\/footer\d*\.xml$/.test(name)),
      },
      fieldLabels: {
        original: (visibleText.match(/【原题】/g) ?? []).length,
        steps: (visibleText.match(/【解题步骤】/g) ?? []).length,
        answer: (visibleText.match(/【答案】/g) ?? []).length,
        knowledge: (visibleText.match(/【知识点】/g) ?? []).length,
        formulas: (visibleText.match(/【运用公式】/g) ?? []).length,
        analysis: (visibleText.match(/【解析】/g) ?? []).length,
      },
      counts,
      residue,
      readImageSize: imageSizes,
      mediaDir,
    };
  } finally {
    cleanup(outDir);
  }
}

/* ================================================================== */
/* 数学转换基线                                                         */
/* ================================================================== */

export function collectMathBaseline(mods: BaselineModules, options: CollectOptions, meta: MetaInfo): any {
  const expressionFile = readJsonFile(path.join(options.fixturesRoot, 'math', 'expressions.json'));
  const expressions: any[] = Array.isArray(expressionFile?.expressions) ? expressionFile.expressions : [];
  return {
    _meta: meta,
    expressions: expressions.map((entry) => ({
      id: String(entry.id ?? ''),
      category: String(entry.category ?? ''),
      input: String(entry.input ?? ''),
      wrap: mods.wrapBareMath(String(entry.input ?? '')),
      latex: mods.plainMathToLatex(String(entry.input ?? '')),
    })),
    summary: {
      total: expressions.length,
      plainToLatexNull: expressions.filter((entry) => mods.plainMathToLatex(String(entry.input ?? '')) === null).length,
      wrapChanged: expressions.filter((entry) => mods.wrapBareMath(String(entry.input ?? '')) !== String(entry.input ?? '')).length,
    },
  };
}

/* ================================================================== */
/* normalize 基线                                                       */
/* ================================================================== */

function stripRandom(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripRandom(item));
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'id' || key === 'createdAt') continue;
      output[key] = stripRandom(child);
    }
    return output;
  }
  return value;
}

/** 把 normalizeAnalysis 结果投影成稳定、可快照的结构（去掉随机 id / createdAt）。 */
export function projectNormalized(result: any): any {
  return {
    page: result?.page ?? null,
    questionFilter: result?.questionFilter ?? null,
    markedLabels: result?.markedLabels ?? [],
    summary: result?.summary ?? '',
    sections: (result?.sections ?? []).map((section: any) => ({
      heading: section.heading,
      level: section.level,
      page: section.page,
      sourceImageId: section.sourceImageId,
      items: (section.items ?? []).map((item: any) => ({
        type: item.type,
        content: item.content,
        latex: item.latex ?? null,
        plain: item.plain ?? null,
      })),
    })),
    questions: (result?.questions ?? []).map((question: any) => ({
      number: question.number,
      page: question.page,
      type: question.type,
      original: question.original,
      options: question.options,
      answer: question.answer,
      steps: (question.steps ?? []).map((step: any) => ({ title: step.title, explanation: step.explanation })),
      knowledgePoints: (question.knowledgePoints ?? []).map((point: any) => ({
        name: point.name,
        explanation: point.explanation,
        formula: point.formula ?? null,
      })),
      formulas: (question.formulas ?? []).map((formula: any) => ({
        name: formula.name,
        latex: formula.latex,
        plain: formula.plain,
        usage: formula.usage ?? null,
      })),
      source: question.source,
      sourceQuote: question.sourceQuote,
      sourceBbox: question.sourceBbox,
      analysis: question.analysis,
      image: question.image,
      sourceImageId: question.sourceImageId,
      bbox: question.bbox,
      confidence: question.confidence,
      selectedByMark: question.selectedByMark,
      markType: question.markType,
      selectionEvidence: question.selectionEvidence,
      answerMissing: question.answerMissing,
      section: question.section,
      subjectKind: question.subjectKind,
    })),
    highlights: (result?.highlights ?? []).map((highlight: any) => ({
      text: highlight.text,
      note: highlight.note,
      page: highlight.page,
      book: highlight.book,
      image: highlight.image,
      sourceImageId: highlight.sourceImageId,
      bbox: highlight.bbox,
    })),
  };
}

export function collectNormalizeBaseline(mods: BaselineModules, options: CollectOptions, meta: MetaInfo): any {
  const modelFile = readJsonFile(path.join(options.fixturesRoot, 'models', 'analysis-raw.json'));
  const raw = modelFile?.raw ?? modelFile;
  const notebook = readJsonFile(path.join(options.fixturesRoot, 'notebooks', 'math-fixture.json'));

  const context = {
    notebook,
    sourceImageId: 'fixture-math-img-1',
    suggestedPage: 7,
  };
  const normalized = stripRandom(mods.normalizeAnalysis(raw, context)) as any;
  const normalizedForProjection = mods.normalizeAnalysis(raw, context) as any;

  const extractJsonCases = [
    { id: 'plain-object', input: '{"page_number": 3, "summary": "ok"}' },
    { id: 'fenced-json', input: '这是模型输出：\n```json\n{"page_number": 4}\n```\n以上。' },
    { id: 'leading-text', input: '好的，结果如下 {"questions": []} 请查收' },
    { id: 'latex-escapes', input: '{"latex": "\\\\(x^2\\\\)", "plain": "x^2"}' },
    { id: 'invalid', input: '完全没有 JSON 的一段话' },
  ];
  const extractJsonResults = extractJsonCases.map((item) => {
    try {
      return { id: item.id, ok: true, value: mods.extractJson(item.input) };
    } catch (error) {
      return { id: item.id, ok: false, error: String((error as Error).message ?? error).slice(0, 120) };
    }
  });

  return {
    _meta: meta,
    context: { sourceImageId: context.sourceImageId, suggestedPage: context.suggestedPage, kind: notebook.kind },
    summary: {
      page: normalizedForProjection?.page ?? null,
      questionFilter: normalizedForProjection?.questionFilter ?? null,
      markedLabels: normalizedForProjection?.markedLabels ?? [],
      sectionCount: normalizedForProjection?.sections?.length ?? 0,
      questionCount: normalizedForProjection?.questions?.length ?? 0,
      highlightCount: normalizedForProjection?.highlights?.length ?? 0,
    },
    normalized: projectNormalized(normalized),
    extractJson: extractJsonResults,
  };
}

/* ================================================================== */
/* 汇总入口                                                             */
/* ================================================================== */

export async function collectAll(mods: BaselineModules, options: CollectOptions, meta: MetaInfo): Promise<{
  word: any;
  math: any;
  normalize: any;
}> {
  const word = await collectWordBaseline(mods, options, meta);
  const math = collectMathBaseline(mods, options, meta);
  const normalize = collectNormalizeBaseline(mods, options, meta);
  return { word, math, normalize };
}

/** 从 package.json 读取版本号（只读，不修改）。 */
export function readPackageVersion(projectRoot: string): string {
  try {
    const pkg = readJsonFile(path.join(projectRoot, 'package.json'));
    return String(pkg.version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}
