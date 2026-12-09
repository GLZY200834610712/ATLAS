/**
 * v1.5 · 视觉标记容量单元测试
 *
 * 验证真实限制来自后端而非只改前端：
 * 框选顺序数、手动划线数、视觉 marks 数、单页题目/画书数都按统一 LIMITS 扩容，
 * 且超出上限时是明确截断（有统计）而不是静默丢数据。
 */

import type { TestContext } from './helpers';
import { LIMITS, limitWithReport } from '../shared/limits';
import { normalizeMarkings, normalizeRegions } from '../electron/lib/images';
import { normalizeAnalysis } from '../electron/lib/normalize';
import { normalizeScopeMarks } from '../electron/lib/annotation-scope';

function context() {
  return {
    notebook: { kind: 'stem', name: '容量测试', subject: 'math', bookName: '', analysisNote: '' } as any,
    sourceImageId: 'img-1',
    suggestedPage: 1,
  };
}

export default async function run(t: TestContext): Promise<void> {
  t.section('统一上限常量确实高于旧限制');
  t.ok(LIMITS.regionsPerImage > 8, `框选区域 ${LIMITS.regionsPerImage} > 旧后端 8`);
  t.ok(LIMITS.markingsPerImage > 20, `手动划线 ${LIMITS.markingsPerImage} > 旧后端 20`);
  t.ok(LIMITS.marksPerPage > 200, `视觉标记 ${LIMITS.marksPerPage} > 旧 200`);
  t.ok(LIMITS.questionsPerPage > 30, `单页题目 ${LIMITS.questionsPerPage} > 旧 30`);
  t.ok(LIMITS.highlightsPerPage > 40, `单页画书 ${LIMITS.highlightsPerPage} > 旧 40`);
  t.ok(LIMITS.subpartsPerGroup > 12, `题组小题 ${LIMITS.subpartsPerGroup} > 旧 12`);
  t.ok(LIMITS.manualCropRegions >= 24, '人工截图框选容量充足');

  t.section('带统计的截断（不静默丢数据）');
  const limited = limitWithReport([1, 2, 3, 4, 5], 3);
  t.eq(limited.items.length, 3, '只保留前 3 条');
  t.eq(limited.truncated, 2, '返回被截断数量');
  t.eq(limited.total, 5, '返回原始总数');
  const untouched = limitWithReport([1, 2], 10);
  t.eq(untouched.truncated, 0, '未超限时 truncated=0');
  const invalid = limitWithReport('not-an-array', 5);
  t.eq(invalid.items.length, 0, '非法输入安全返回空数组');

  t.section('后端框选区域容量');
  const regions = normalizeRegions(
    Array.from({ length: LIMITS.regionsPerImage + 6 }, (_, index) => ({
      id: `r${index}`,
      x: 0.01 + (index % 10) * 0.05,
      y: 0.01 + Math.floor(index / 10) * 0.05,
      w: 0.2,
      h: 0.1,
      createdAt: index,
    })),
  );
  t.eq(regions.length, LIMITS.regionsPerImage, `框选区域保存 ${LIMITS.regionsPerImage} 个（不再只存 8 个）`);
  t.eq(regions[regions.length - 1].id, `r${LIMITS.regionsPerImage - 1}`, '顺序保持不变，不丢序');
  const singleRegion = normalizeRegions([{ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }]);
  t.eq(singleRegion.length, 1, '少量框选保持兼容');
  t.eq(normalizeRegions(null), [], 'null 安全');

  t.section('后端手动划线容量');
  const markings = normalizeMarkings(
    Array.from({ length: LIMITS.markingsPerImage + 10 }, (_, index) => ({
      id: `m${index}`,
      x1: 0.1,
      x2: 0.5,
      y: 0.01 + (index % 40) * 0.02,
      note: `划线 ${index}`,
      createdAt: index,
    })),
  );
  t.eq(markings.length, LIMITS.markingsPerImage, `手动划线保存 ${LIMITS.markingsPerImage} 条（不再只存 20 条）`);
  t.eq(markings[markings.length - 1].note, `划线 ${LIMITS.markingsPerImage - 1}`, '顺序保持');
  t.eq(normalizeMarkings([{ x1: 0.1, x2: 0.1, y: 0.2 }]).length, 0, '过短划线仍被过滤');

  t.section('单页视觉标记容量（marks）');
  const marks = normalizeScopeMarks(
    Array.from({ length: LIMITS.marksPerPage + 20 }, (_, index) => ({
      id: `mark-${index}`,
      mark_type: 'circle',
      bbox: [0.1, 0.1 + (index % 80) * 0.01, 0.2, 0.05],
      target_number: String(index + 1),
      target_subpart: null,
      coverage: 'full',
    })),
  );
  t.eq(marks.length, LIMITS.marksPerPage, `视觉标记解析 ${LIMITS.marksPerPage} 条（旧上限 200）`);
  t.eq(marks[0].id, 'mark-0', '标记顺序保持');
  t.ok(
    normalizeScopeMarks([
      { id: 'no-bbox', mark_type: 'circle', bbox: null, target_number: null },
      { id: 'ok', mark_type: 'circle', bbox: [0.1, 0.1, 0.2, 0.2] },
    ]).length === 1,
    '无 bbox 且无 target 的无效标记仍被过滤',
  );

  t.section('单页题目 / 画书容量');
  const rawQuestions = Array.from({ length: LIMITS.questionsPerPage + 8 }, (_, index) => ({
    number: String(index + 1),
    original: `第 ${index + 1} 题题干`,
    options: [],
    bbox: [0.1, Math.min(0.9, 0.02 + index * 0.01), 0.8, 0.02],
    selected: false,
    mark_type: 'none',
  }));
  const questions = normalizeAnalysis({ questions: rawQuestions }, context() as any).questions;
  t.eq(questions.length, LIMITS.questionsPerPage, `单页题目 ${LIMITS.questionsPerPage} 道（旧 30）`);
  const highlights = normalizeAnalysis(
    {
      highlights: Array.from({ length: LIMITS.highlightsPerPage + 5 }, (_, index) => ({
        text: `画书 ${index}`,
        bbox: [0.1, 0.1, 0.8, 0.05],
      })),
    },
    context() as any,
  ).highlights;
  t.eq(highlights.length, LIMITS.highlightsPerPage, `单页画书 ${LIMITS.highlightsPerPage} 条（旧 40）`);

  t.section('旧数据 / 旧模型输出兼容');
  const legacy = normalizeAnalysis(
    {
      questions: [{ number: '1', original: '旧模型题目', selected: true, mark_type: 'circle' }],
      highlights: [{ text: '旧模型画书' }],
    },
    context() as any,
  );
  t.eq(legacy.questions.length, 1, '旧模型题目正常解析');
  t.eq(legacy.questions[0].number, '1', '题号保持');
  t.eq(legacy.highlights.length, 1, '旧模型画书正常解析');
  t.eq(normalizeScopeMarks(undefined).length, 0, '没有 marks 字段时为空数组');
}
