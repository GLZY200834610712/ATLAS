/**
 * v1.5 · 断点恢复 / 识别缓存 / 截图确认判定 单元测试
 *
 * 覆盖：
 * - 应用启动时把遗留 processing 状态复位（不伪造进度、不丢已完成内容）；
 * - 识别缓存按 版本/模型/接口 失效，成功才可复用；
 * - 截图人工确认判定：哪些状态需要询问、人工确认/跳过后不再重复打扰。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from './helpers';

// 必须在任何数据路径调用之前设置隔离根。
const TEST_ROOT = path.join(os.tmpdir(), `atlas-v15-recovery-${process.pid}-${Date.now()}`);
fs.rmSync(TEST_ROOT, { recursive: true, force: true });
fs.mkdirSync(TEST_ROOT, { recursive: true });
process.env.ATLAS_HOME = TEST_ROOT;

import { repairInterruptedNotebooks } from '../electron/lib/notebooks';
import {
  buildCacheKey,
  getCachedChat,
  putCachedChat,
  resetCacheStatsForTest,
  cacheStats,
} from '../electron/lib/analysis-cache';
import {
  collectScreenshotConsults,
  screenshotConsultReason,
  screenshotNeedsConsult,
} from '../shared/screenshot';
import type { QuestionItem } from '../shared/types';

function writeNotebook(id: string, status: string, imageStatus: string): void {
  const dir = path.join(TEST_ROOT, '03-数据', 'notebooks', id);
  fs.mkdirSync(dir, { recursive: true });
  const notebook = {
    id,
    name: `断点恢复 ${id}`,
    subject: 'math',
    customSubject: '',
    kind: 'stem',
    bookName: '',
    startPage: null,
    pageStep: 1,
    questionHint: '',
    analysisNote: '',
    recognizeHandwriting: true,
    includeNotes: true,
    accent: '#0a84ff',
    createdAt: 1,
    updatedAt: 1,
    status,
    stats: { images: 1, analyzed: 0, pages: 1, questions: 0, highlights: 0, sections: 0, tokens: 0 },
    usage: { promptTokens: 0, completionTokens: 0, calls: 0 },
    lastError: null,
    sourceImages: [
      {
        id: `${id}-img`,
        fileName: 'page-1.jpg',
        relPath: `03-数据/notebooks/${id}/images/${id}-img.jpg`,
        thumbRelPath: null,
        width: 1200,
        height: 1600,
        page: 1,
        status: imageStatus,
        error: null,
        regions: [],
        markings: [],
        addedAt: 1,
        analyzedAt: null,
      },
    ],
    sections: [],
    questions: [],
    highlights: [],
    mindmap: null,
    mindmapAt: null,
  };
  fs.writeFileSync(path.join(dir, 'notebook.json'), JSON.stringify(notebook, null, 2), 'utf8');
}

function question(overrides: Partial<QuestionItem> = {}): QuestionItem {
  return {
    id: 'q-1',
    number: '1',
    page: 1,
    type: '解答题',
    original: '题干',
    options: [],
    answer: '',
    steps: [],
    knowledgePoints: [],
    formulas: [],
    source: '',
    analysis: '',
    image: 'crop.jpg',
    sourceImageId: 'img-1',
    bbox: [0.1, 0.1, 0.8, 0.2],
    confidence: 'medium',
    subjectKind: 'stem',
    createdAt: 1,
    ...overrides,
  } as QuestionItem;
}

export default async function run(t: TestContext): Promise<void> {
  t.section('断点恢复：遗留 processing 状态复位');
  writeNotebook('interrupted', 'processing', 'processing');
  writeNotebook('healthy', 'ready', 'done');
  const repaired = repairInterruptedNotebooks();
  t.eq(repaired.length, 1, '只修复 processing 的笔记本');
  t.eq(repaired[0]?.id, 'interrupted', '修复目标正确');
  const repairedJson = JSON.parse(
    fs.readFileSync(path.join(TEST_ROOT, '03-数据', 'notebooks', 'interrupted', 'notebook.json'), 'utf8'),
  );
  t.eq(repairedJson.status, 'empty', '没有已完成内容时复位为 empty');
  t.eq(repairedJson.sourceImages[0].status, 'pending', '图片从 processing 复位为 pending');
  t.ok(/中断/.test(repairedJson.lastError ?? ''), '写入可读的中断提示');
  const healthyJson = JSON.parse(
    fs.readFileSync(path.join(TEST_ROOT, '03-数据', 'notebooks', 'healthy', 'notebook.json'), 'utf8'),
  );
  t.eq(healthyJson.status, 'ready', '正常笔记本不被修改');
  t.eq(repairInterruptedNotebooks().length, 0, '第二次调用没有可修复项（幂等）');

  t.section('识别缓存：写入 / 命中 / 版本失效');
  resetCacheStatsForTest();
  const options = {
    settings: {
      provider: 'deepseek',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
      visionModel: 'deepseek-flash',
      temperature: 0.15,
      maxTokens: 16384,
      jsonMode: true,
      concurrency: 3,
      timeoutSec: 180,
    },
    apiKey: 'test',
    model: 'deepseek-flash',
    messages: {
      system: 'system',
      user: 'user',
      images: [{ base64: 'ZmFrZQ==', mime: 'image/jpeg' as const, width: 10, height: 10 }],
    },
  };
  const key = buildCacheKey(options as any, 'prompt-v1');
  const hitBefore = getCachedChat(key, {
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
    promptVersion: 'prompt-v1',
  });
  t.eq(hitBefore, null, '未写入前不命中');
  putCachedChat(
    key,
    { text: '{"ok":true}', model: 'deepseek-flash', usage: { promptTokens: 10, completionTokens: 5 } },
    { model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/v1', promptVersion: 'prompt-v1' },
  );
  const hit = getCachedChat(key, {
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
    promptVersion: 'prompt-v1',
  });
  t.eq(hit?.text, '{"ok":true}', '缓存命中并复用文本');
  t.eq(hit?.cached, true, '命中结果标记 cached');
  const stale = getCachedChat(key, {
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com/v1',
    promptVersion: 'prompt-v2',
  });
  t.eq(stale, null, '提示词版本变化 → 缓存失效');
  const modelChanged = getCachedChat(key, {
    model: 'other-model',
    baseUrl: 'https://api.deepseek.com/v1',
    promptVersion: 'prompt-v1',
  });
  t.eq(modelChanged, null, '换模型 → 缓存失效');
  const stats = cacheStats();
  t.ok(stats.writes >= 1, '记录缓存写入次数');
  t.ok(stats.hits >= 1, '记录缓存命中次数');
  t.ok(stats.misses >= 2, '记录缓存未命中次数');

  t.section('截图人工确认判定');
  const fallback = question({ screenshotStatus: 'PAGE_FALLBACK' });
  t.eq(screenshotNeedsConsult(fallback), true, '整页兜底需要人工确认');
  t.eq(screenshotNeedsConsult(question({ screenshotStatus: 'PENDING_REVIEW' })), true, '待核对需要确认');
  t.eq(screenshotNeedsConsult(question({ screenshotStatus: 'NOT_FOUND' })), true, '未找到需要确认');
  t.eq(screenshotNeedsConsult(question({ screenshotStatus: 'MATCHED' })), false, '校验通过不打扰用户');
  t.eq(screenshotNeedsConsult(question({ screenshotStatus: 'RECOVERED' })), false, '自动恢复通过不打扰用户');
  const confirmed = question({
    screenshotStatus: 'PAGE_FALLBACK',
    screenshotManual: true,
    trace: {
      questionId: 'q-1',
      sourceImageId: 'img-1',
      sourcePageId: 'img-1:1',
      sourcePage: 1,
      originalWidth: 0,
      originalHeight: 0,
      standardWidth: 0,
      standardHeight: 0,
      orientation: 0,
      coordSpace: 'standard',
      bbox: [0.1, 0.1, 0.8, 0.2],
      recognitionConfidence: 'medium',
      screenshot: {
        status: 'PAGE_FALLBACK',
        path: 'crop.jpg',
        bbox: [0.1, 0.1, 0.8, 0.2],
        validated: false,
        recovered: false,
        pageFallback: true,
        attempts: [],
        checkedAt: 1,
        manual: {
          confirmedAt: 1,
          source: 'confirm',
          regions: [[0.1, 0.1, 0.8, 0.2]],
          imageId: 'img-1',
          sourcePageId: 'img-1:1',
          useOriginal: false,
          layout: 'combined',
          images: ['crop.jpg'],
        },
      },
    },
  });
  t.eq(screenshotNeedsConsult(confirmed), false, '已人工确认的截图不再重复询问');
  const skipped = question({
    screenshotStatus: 'PENDING_REVIEW',
    trace: {
      ...confirmed.trace!,
      screenshot: { ...confirmed.trace!.screenshot, manual: { ...confirmed.trace!.screenshot.manual!, source: 'skip' } },
    },
  });
  t.eq(screenshotNeedsConsult(skipped), false, '暂时跳过的不再重复询问');
  t.ok(screenshotConsultReason(fallback).length > 0, '不确定原因有可读文案');
  const list = collectScreenshotConsults([
    fallback,
    question({ id: 'q-2', screenshotStatus: 'MATCHED' }),
    question({ id: 'q-3', screenshotStatus: 'PENDING_REVIEW', scopePending: true }),
  ]);
  t.eq(list.length, 1, '只收集真正需要确认的题目（跳过待确认范围题）');

  // 清理隔离根
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
}
