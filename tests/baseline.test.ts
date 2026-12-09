/**
 * ATLAS 1.3.0 行为基线（v1.4 回归护栏）。
 *
 * 目的：在 v1.4 四项升级改动源码之前，固定 1.3.0 的 Word 导出 / 纯文本数学转换 /
 * normalize 行为；后续任何无意识的回归都会让本文件失败。
 *
 * 基线来源：`tests/fixtures/baseline/source-1.3.0/` 冻结源码快照，由
 * `node tests/tools/collect-baseline.mjs` 采集（采集逻辑见 tests/baseline-suite.ts）。
 *
 * 有意识地改变行为时（例如 Track D 把公式渲染统一到 OMML，OMML 数会变化）：
 *   1. 确认变化符合设计（PLAN-v1.4.md 对应 track）；
 *   2. 运行 `node scripts/test-all.mjs --update-baseline` 更新冻结数字；
 *   3. 在 track 最终报告里注明「基线变更原因 + 旧值 → 新值」。
 * 禁止为了「让测试变绿」而调整阈值/跳过断言。
 *
 * 可在纯 Node 下运行：export-word / normalize / shared/math 都不依赖 Electron。
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  diffValues,
  fixturePath,
  readFixtureJson,
  show,
  t,
  testRoot,
  writeJsonFile,
} from './helpers';
import {
  collectAll,
  readPackageVersion,
  semanticCounts,
  type BaselineModules,
  type MetaInfo,
} from './baseline-suite';
import { exportNotebookWord, readImageSize } from '../electron/lib/export-word';
import { plainMathToLatex, wrapBareMath } from '../shared/math';
import { normalizeAnalysis, extractJson } from '../electron/lib/normalize';

const UPDATE_BASELINE = process.env.ATLAS_UPDATE_BASELINE === '1';
const BASELINE_DIR = path.join(fixturePath('baseline'));
const BASELINE_FILES = {
  word: 'word-baseline.json',
  math: 'math-baseline.json',
  normalize: 'normalize-baseline.json',
} as const;

type BaselineKey = keyof typeof BASELINE_FILES;

function loadFrozenBaseline(key: BaselineKey): any | null {
  const filePath = path.join(BASELINE_DIR, BASELINE_FILES[key]);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function saveFrozenBaseline(key: BaselineKey, value: unknown): void {
  writeJsonFile(path.join(BASELINE_DIR, BASELINE_FILES[key]), value);
}

/**
 * 给基线 JSON 的 `_meta` 打上「这是哪次有意识升级产生的」标记，
 * 方便后续审计（数字比对会忽略 _meta）。
 */
function annotateBaselineMeta(value: any, kind: 'initial' | 'updated-v1.4' | 'updated'): any {
  return {
    ...value,
    _meta: {
      ...(value?._meta ?? {}),
      baselineKind: kind,
      frozenSource: 'tests/fixtures/baseline/source-1.3.0（1.3.0 未改源码快照，仅用于审计）',
      updatedAt: new Date().toISOString(),
      updatedBy: process.env.ATLAS_BASELINE_UPDATED_BY ?? 'ATLAS 测试基线更新器',
      updateReason:
        process.env.ATLAS_BASELINE_REASON ??
        '(未填写；有意识升级请设置 ATLAS_BASELINE_REASON 说明原因，并在 track 报告注明旧值→新值)',
    },
  };
}

/**
 * 比对「非 _meta 部分」。_meta 记录采集时间/来源，每次运行自然不同，不参与比对。
 */
function compareBaseline(
  label: string,
  actual: unknown,
  expected: unknown,
  sections: string[],
): void {
  for (const section of sections) {
    const actualSlice = (actual as Record<string, unknown> | undefined)?.[section];
    const expectedSlice = (expected as Record<string, unknown> | undefined)?.[section];
    const diffs = diffValues(actualSlice, expectedSlice);
    t.eq(
      diffs.length,
      0,
      `${label}.${section} 与 1.3.0 冻结基线不一致（有意识升级请用 --update-baseline 更新并在报告注明原因）`,
    );
    for (const diff of diffs.slice(0, 8)) {
      console.log(`    基线差异 ${diff.path}：期望 ${show(diff.expected, 240)}，实际 ${show(diff.actual, 240)}`);
    }
    if (diffs.length > 8) console.log(`    ... 另有 ${diffs.length - 8} 处差异（完整差异见 test-report.json 的失败信息）`);
  }
}

/** 从数据本身推导「哪些图片应该出现在 Word 里」，避免基线只靠硬编码数字。 */
function expectedImageRefs(notebook: any, dataRoot: string): { questionImages: number; highlightImages: number; total: number } {
  const imageExists = (relPath: unknown): boolean => {
    if (typeof relPath !== 'string' || !relPath.trim()) return false;
    const absolute = path.join(dataRoot, ...relPath.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.'));
    return fs.existsSync(absolute);
  };
  const sourceById = new Map<string, string>(
    (notebook.sourceImages ?? []).map((image: any) => [String(image?.id ?? ''), String(image?.relPath ?? '')]),
  );
  const sourceByPage = new Map<string, string>(
    (notebook.sourceImages ?? [])
      .filter((image: any) => image?.page !== null && image?.page !== undefined)
      .map((image: any) => [String(image.page), String(image?.relPath ?? '')]),
  );
  const questions = notebook.questions ?? [];
  const questionImages = questions.filter((question: any) => {
    if (imageExists(question?.image)) return true;
    const byId = question?.sourceImageId ? sourceById.get(String(question.sourceImageId)) : undefined;
    if (imageExists(byId)) return true;
    const byPage = question?.page !== null && question?.page !== undefined ? sourceByPage.get(String(question.page)) : undefined;
    return imageExists(byPage);
  }).length;
  const highlights = notebook.highlights ?? [];
  const highlightImages = highlights.filter((highlight: any) => imageExists(highlight?.image)).length;
  return { questionImages, highlightImages, total: questionImages + highlightImages };
}

export default async function run(context: typeof t): Promise<void> {
  const dataRoot = fixturePath('data');
  const notebook = readFixtureJson<any>('notebooks', 'math-fixture.json');
  const expressions = readFixtureJson<any>('math', 'expressions.json');
  const modelRaw = readFixtureJson<any>('models', 'analysis-raw.json');

  const meta: MetaInfo = {
    version: readPackageVersion(testRoot()),
    collectedAt: new Date().toISOString(),
    fixture: 'tests/fixtures/notebooks/math-fixture.json',
    dataRoot: 'tests/fixtures/data',
    source: 'current working tree（正常运行时）；1.3.0 冻结值由 tests/tools/collect-baseline.mjs 采集',
    node: process.version,
  };

  const modules: BaselineModules = {
    exportNotebookWord: exportNotebookWord as unknown as BaselineModules['exportNotebookWord'],
    readImageSize,
    wrapBareMath,
    plainMathToLatex,
    normalizeAnalysis: normalizeAnalysis as unknown as BaselineModules['normalizeAnalysis'],
    extractJson,
  };

  /* ---------------- 1. 采集当前源码输出 ---------------- */
  context.section('采集当前源码基线输出');
  const collected = await (async () => {
    try {
      return await collectAll(modules, { fixturesRoot: fixturePath() }, meta);
    } catch (error) {
      context.fail(`基线采集失败（导出/转换/normalize 抛错）：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      return null;
    }
  })();
  context.ok(collected !== null, '基线采集应成功（exportNotebookWord / wrapBareMath / normalizeAnalysis 均可在纯 Node 下运行）');
  if (!collected) return;

  const frozen = {
    word: loadFrozenBaseline('word'),
    math: loadFrozenBaseline('math'),
    normalize: loadFrozenBaseline('normalize'),
  };
  const baselineSource = frozen.word?._meta?.source ?? '(缺失)';
  console.log(`  冻结基线来源：${baselineSource}`);
  console.log(`  冻结基线版本：${frozen.word?._meta?.version ?? '(缺失)'}，采集时间：${frozen.word?._meta?.collectedAt ?? '(缺失)'}`);

  /* ---------------- 2. Word 导出：关键语义硬断言 ---------------- */
  context.section('Word 导出：1.3.0 关键行为硬断言');
  const docx = collected.word.docx;
  context.ok(docx.ok, 'exportNotebookWord 应生成非空 docx');
  context.ok(docx.bytesApprox > 10_000, `docx 应有合理大小（实际约 ${docx.bytesApprox} 字节）`);
  context.ok(docx.zipEntries > 5, 'docx 应是合法 zip（包含多个 part）');
  context.ok(docx.hasContentTypes, 'docx 应包含 [Content_Types].xml');
  context.ok(docx.hasStyles, 'docx 应包含 word/styles.xml');
  context.ok(docx.oMath > 0, `Word 里应有原生 OMML 公式（<m:oMath>），实际 ${docx.oMath}`);
  context.ok(docx.blipRefs > 0, 'Word 里应有图片引用（<a:blip>）');
  context.ok(docx.mediaFiles > 0, 'docx 的 word/media 下应有嵌入图片');

  const counts = semanticCounts(notebook);
  context.ok(
    docx.headingParagraphs >= counts.questions,
    `Heading2 标题段落数应至少覆盖全部题目（${counts.questions}）；v1.4 起可能追加“公式转换异常”等附录标题`,
  );
  context.ok(
    docx.headings >= counts.questions,
    `正文出现“第 N 题”的次数应至少等于题目数（实际 ${docx.headings}；v1.4 公式异常附录也可能引用题号）`,
  );
  context.eq(collected.word.fieldLabels.original, counts.questions, '【原题】标签数应等于题目数');
  context.eq(collected.word.fieldLabels.steps, counts.questions, '【解题步骤】标签数应等于有步骤的题目数');
  context.eq(collected.word.fieldLabels.answer, counts.questions, '【答案】标签数应等于有答案的题目数');
  context.eq(collected.word.fieldLabels.knowledge, counts.questions, '【知识点】标签数应等于有知识点的题目数');
  context.eq(collected.word.fieldLabels.formulas, counts.questions, '【运用公式】标签数应等于有公式的题目数');

  const imageRefs = expectedImageRefs(notebook, dataRoot);
  context.eq(
    docx.blipRefs,
    imageRefs.questionImages + 1,
    `正文图片引用数应等于题目回退后的可读图 + 封面 Logo（${imageRefs.questionImages} + 1；页眉 Logo 在 header；不再导出画书图）`,
  );
  context.eq(collected.word.counts.questions, 20, 'math-fixture 应包含 20 道题（20 类公式）');
  context.eq(collected.word.counts.sections, 3, 'math-fixture 应包含 3 个笔记小节');
  context.eq(collected.word.counts.highlights, 3, 'math-fixture 应包含 3 条画书');

  context.eq(collected.word.residue.dollar, 0, 'Word 正文不应残留 $ 数学分隔符');
  context.ok(
    docx.oMathPara <= docx.oMath,
    `独立公式段数不应超过 OMML 总数（1.3.0 为 0；v1.4 Track D 起独立公式可出现 oMathPara，具体数字由冻结基线记录）`,
  );

  // 图片尺寸解析：纯 Node 文件头解析，1.3.0 行为
  const imageSizeCases = collected.word.readImageSize;
  context.eq(imageSizeCases[0]?.size, { width: 300, height: 400 }, 'readImageSize 应能解析 JPEG 300×400');
  context.eq(imageSizeCases[1]?.size, { width: 320, height: 200 }, 'readImageSize 应能解析 JPEG 320×200 裁剪图');
  context.eq(imageSizeCases[2]?.size, null, 'readImageSize 对非法数据应返回 null');

  /* ---------------- 3. 纯文本数学：硬断言 + 快照 ---------------- */
  context.section('数学转换：1.3.0 关键行为硬断言');
  const allExpressions = expressions.expressions ?? [];
  let wrapIdempotent = true;
  const wrapIdempotentFailures: string[] = [];
  for (const entry of allExpressions) {
    const once = wrapBareMath(String(entry.input));
    const twice = wrapBareMath(once);
    if (once !== twice) {
      wrapIdempotent = false;
      if (wrapIdempotentFailures.length < 5) wrapIdempotentFailures.push(String(entry.id));
    }
  }
  context.ok(wrapIdempotent, `wrapBareMath 必须幂等；不幂等的表达式：${wrapIdempotentFailures.join(', ')}`);

  context.ok(plainMathToLatex('x^2 + 2x + 1 = 0') !== null, "plainMathToLatex('x^2 + 2x + 1 = 0') 应能转换");
  context.ok(plainMathToLatex('∫f(x)dx') !== null, "plainMathToLatex('∫f(x)dx') 应能转换");
  // 1.3.0 分工：plainMathToLatex 只负责“纯文本数学”；裸 LaTeX（\frac…）由 looksLikeRawLatex 分支处理。
  context.eq(plainMathToLatex('\\frac{a}{b}'), null, '纯 LaTeX 片段不应由 plainMathToLatex 处理（走 looksLikeRawLatex 分支）');
  context.eq(wrapBareMath('\\frac{a}{b}'), '$\\frac{a}{b}$', '裸 LaTeX 片段应被 wrapBareMath 包成 $...$');
  context.eq(plainMathToLatex('The quick brown fox jumps over the lazy dog.'), null, '英文句子不应被当作公式转换');
  context.eq(wrapBareMath('2026-12-07'), '2026-12-07', '日期不应被 wrapBareMath 包裹');
  context.eq(wrapBareMath('v1.4.0'), 'v1.4.0', '版本号不应被 wrapBareMath 包裹');
  context.eq(wrapBareMath('已知 $x^{2}+2x+1=0$，求 $x$。'), '已知 $x^{2}+2x+1=0$，求 $x$。', '已是 $...$ 的文本不应被二次包裹');
  const wrappedCn = wrapBareMath('已知 x^2 + 2x + 1 = 0，求 x。');
  context.contains(wrappedCn, '$x^{2}+2x+1=0$', '中文句子中的裸公式应被包成标准 LaTeX 形式的 $...$');

  /* ---------------- 4. normalize：硬断言 + 快照 ---------------- */
  context.section('normalizeAnalysis：1.3.0 关键行为硬断言');
  const contextNotebook = { ...notebook };
  const normalized = normalizeAnalysis(modelRaw.raw, {
    notebook: contextNotebook as never,
    sourceImageId: 'fixture-math-img-1',
    suggestedPage: 7,
  });
  context.eq(normalized.questions.length, 5, 'normalizeAnalysis 应解析出 5 道题');
  context.eq(normalized.page, 7, '页面号应取模型返回的 page_number=7');
  context.eq(normalized.questionFilter, 'marked_only', 'question_filter=marked_only 应被保留');
  context.eq(normalized.markedLabels, ['1.13', '(2)', '1.14'], 'marked_labels 应被归一化保留');

  const q1 = normalized.questions[0];
  const q2 = normalized.questions[1];
  const q3 = normalized.questions[2];
  const q4 = normalized.questions[3];
  context.eq(q1.bbox, [0.12, 0.15, 0.76, 0.1], '百分数 bbox [12,15,76,10] 应归一化为 0~1');
  context.eq(q2.page, 8, '字符串页码 "8" 应转成数字 8');
  context.eq(q2.bbox, [0.08, 0.22, 0.84, 0.09], '普通 bbox 应四舍五入到 4 位');
  context.eq(q3.bbox, null, '非法 bbox（字符串）应归一化为 null');
  context.eq(q4.bbox, [0.9, 0.95, 0.1, 0.05], '越界 bbox 应 clamp 到 0~1 内');
  context.eq(q1.selectedByMark, true, 'mark_type=circle 应把 selectedByMark 置 true');
  context.eq(q2.selectedByMark, true, 'mark_type=highlighter 应把 selectedByMark 置 true');
  context.eq(q4.selectedByMark, false, 'mark_type=none 且 selected 缺失时 selectedByMark 应为 false');
  context.eq(q1.confidence, 'high', '合法 confidence 应保留');
  context.eq(q3.confidence, 'medium', '不认识的 confidence 应回退 medium');
  context.eq(q4.confidence, 'low', 'confidence=low 应保留');
  context.eq(q1.subjectKind, 'stem', 'subjectKind 应取 notebook.kind');
  context.contains(q1.original, '$', 'stem 题目的 original 应经过 wrapBareMath（出现 $ 包裹）');
  context.ok(normalized.sections.length === 2, '应解析出 2 个笔记小节');
  context.ok(normalized.highlights.length === 2, '空文本画书应被过滤（3 条输入 → 2 条）');
  context.eq(normalized.questions[4].page, 7, '1.3.0 只读取顶层 page_number；题目对象内的 page_number 不生效，回退 suggestedPage');
  context.ok(
    (normalized.questions[0].steps as unknown[]).length === 2,
    '步骤支持字符串与对象两种模型输出；q1 应有 2 条步骤',
  );

  const extracted = extractJson('```json\n{"page_number": 4}\n```');
  context.eq(extracted, { page_number: 4 }, 'extractJson 应能解析 ```json 代码块');
  context.throws(() => extractJson('完全没有 JSON 的一段话'), undefined, 'extractJson 对非 JSON 文本应抛错');

  /* ---------------- 5. 与冻结基线逐项比对 ---------------- */
  context.section('与 1.3.0 冻结基线比对');
  const baselinePresent = frozen.word && frozen.math && frozen.normalize;
  if (!baselinePresent) {
    // 基线文件缺失：允许生成一次（并明确提示），不静默通过。
    saveFrozenBaseline('word', annotateBaselineMeta(collected.word, 'initial'));
    saveFrozenBaseline('math', annotateBaselineMeta(collected.math, 'initial'));
    saveFrozenBaseline('normalize', annotateBaselineMeta(collected.normalize, 'initial'));
    context.note('冻结基线文件缺失，已用当前源码生成；请在无并行改动时用 tests/tools/collect-baseline.mjs 复核');
  } else if (UPDATE_BASELINE) {
    saveFrozenBaseline('word', annotateBaselineMeta(collected.word, 'updated-v1.4'));
    saveFrozenBaseline('math', annotateBaselineMeta(collected.math, 'updated-v1.4'));
    saveFrozenBaseline('normalize', annotateBaselineMeta(collected.normalize, 'updated-v1.4'));
    context.note('ATLAS_UPDATE_BASELINE=1：已按当前源码重写 word/math/normalize 基线（需在最终报告注明原因）');
  } else {
    compareBaseline('word-baseline', collected.word, frozen.word, ['docx', 'fieldLabels', 'counts', 'residue', 'readImageSize']);
    compareBaseline('math-baseline', collected.math, frozen.math, ['expressions', 'summary']);
    compareBaseline('normalize-baseline', collected.normalize, frozen.normalize, ['context', 'summary', 'normalized', 'extractJson']);
  }

  context.note(
    `Word 基线：oMath=${docx.oMath} blipRefs=${docx.blipRefs} mediaFiles=${docx.mediaFiles} bytes≈${docx.bytesApprox} $残留=${collected.word.residue.dollar}；` +
      `math 表达式=${collected.math.summary.total} wrapChanged=${collected.math.summary.wrapChanged}；` +
      `normalize questions=${collected.normalize.summary.questionCount}`,
  );
}
