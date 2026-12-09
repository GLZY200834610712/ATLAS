import type { HighlightItem, Notebook } from '../../shared/types';
import { LIMITS } from '../../shared/limits';
import { getApiKey, getApiSettings } from './settings';
import { loadNotebook, saveNotebook } from './notebooks';
import { readImageForModel } from './images';
import { chat } from './llm';
import { extractJson } from './normalize';
import { log } from './logger';

/**
 * 用户手动画线后，用视觉模型读出横线覆盖的文字，补成真正的画书摘录。
 *
 * v1.5：取消“最多 12 条、一次请求全带上”的硬限制，改为分批（默认 6 张/批）：
 * - 每批独立请求、独立容错，一批失败不影响其它批；
 * - 全部批次完成后统一 saveNotebook，避免中途写盘；
 * - 单批返回数量不匹配只记录并跳过该批，不再让整次保存失败。
 */
export async function readMarkingTexts(notebookId: string, imageId: string): Promise<Notebook> {
  const notebook = loadNotebook(notebookId);
  if (!notebook) throw new Error('笔记不存在');
  const targets = notebook.highlights.filter(
    (row) => row.sourceImageId === imageId && row.manual && row.image,
  );
  if (!targets.length) return notebook;

  const apiKey = getApiKey();
  if (!apiKey) throw new Error('尚未配置 API Key，无法自动读取划线文字');
  const settings = getApiSettings();
  const model = settings.visionModel || settings.model;
  const batchSize = Math.max(1, LIMITS.markingOcrBatch);
  let succeededBatches = 0;
  let failedBatches = 0;
  let updatedCount = 0;
  let lastError: Error | null = null;

  for (let start = 0; start < targets.length; start += batchSize) {
    const batch = targets.slice(start, start + batchSize);
    const images = [];
    const usable: HighlightItem[] = [];
    for (const target of batch) {
      const image = readImageForModel(target.image!);
      if (!image) continue;
      images.push(image);
      usable.push(target);
    }
    if (!images.length) {
      failedBatches += 1;
      continue;
    }
    const prompt = [
      `这是一页学习资料上的 ${images.length} 处手动画线标记。`,
      '图片顺序与划线顺序一致：每一张图片都只包含一条横线附近的文字。',
      '请逐条读出横线所在位置对应的完整原文（读不懂的字用 □，保留数学符号，LaTeX 写成 $...$ 也可以）。',
      '只返回 JSON：{"texts":["第一条划线上的原文","第二条划线上的原文", ...]}，texts 的数量必须等于图片数量。',
    ].join('\n');
    try {
      const result = await chat(
        {
          settings,
          apiKey,
          model,
          messages: {
            system: '你是精确的 OCR 助手，只输出约定 JSON。',
            user: prompt,
            images,
          },
          jsonMode: settings.jsonMode,
          temperature: 0.05,
          maxTokens: Math.min(settings.maxTokens, 4096),
        },
        apiKey,
      );
      notebook.usage.promptTokens += result.usage.promptTokens;
      notebook.usage.completionTokens += result.usage.completionTokens;
      notebook.usage.calls += 1;
      const parsed = extractJson(result.text) as { texts?: unknown };
      const texts = Array.isArray(parsed?.texts) ? parsed.texts : [];
      if (texts.length !== usable.length) {
        failedBatches += 1;
        log.warn(
          `划线 OCR 第 ${Math.floor(start / batchSize) + 1} 批数量不匹配（期望 ${usable.length}，返回 ${texts.length}），跳过该批`,
        );
        continue;
      }
      usable.forEach((target, index) => {
        const text = typeof texts[index] === 'string' ? texts[index].trim() : '';
        if (!text) return;
        target.text = text.slice(0, 800);
        target.note = '手动划线标注 · 已自动读取文字';
        updatedCount += 1;
      });
      succeededBatches += 1;
    } catch (error) {
      failedBatches += 1;
      lastError = error instanceof Error ? error : new Error(String(error));
      log.warn(
        `划线 OCR 第 ${Math.floor(start / batchSize) + 1} 批失败（其它批继续）：${String(error)}`,
      );
    }
  }

  if (!succeededBatches && failedBatches > 0) {
    throw lastError ?? new Error('划线文字读取失败');
  }
  log.info(
    `手动划线 OCR 完成：${notebookId} / ${updatedCount}/${targets.length} 条（${succeededBatches} 成功批，${failedBatches} 失败批）`,
  );
  return saveNotebook(notebook);
}
