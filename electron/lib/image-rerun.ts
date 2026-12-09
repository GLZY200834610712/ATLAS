/**
 * ATLAS v1.4.1 · 单张图片重新识别前的数据准备（纯函数，便于离线测试）
 *
 * 使用场景：用户在「标记范围待确认」里点进某道题，打开原图手动框选后，
 * 要求只重新识别这一张照片。重新识别前必须先把这张图上旧的、会被覆盖的结果清掉，
 * 否则会出现：
 *  - 旧的「范围待确认」占位题仍然挂在 notebook 里；
 *  - 框选区域内的旧题目/旧画书与新识别结果重复；
 *  - notebook.scope 里残留已删除题目的 entry/group，UI 横幅永远消不掉。
 *
 * 本模块只做纯数据变换，不写文件、不调用模型。
 */

import type { BBox, HighlightItem, Notebook, ScopeGroup } from '../../shared/types';
import { intersectRect, rectArea, rectCenter, rectIoU } from '../../shared/coords';
import { isManualScreenshotProtected } from './manual-crop';

export interface ImageReanalysisPlan {
  notebook: Notebook;
  imageId: string;
  /** 本次重新识别会使用的框选区域（0~1，标准图坐标）；空数组表示整页。 */
  regions: BBox[];
  removedQuestionIds: string[];
  removedHighlightIds: string[];
  removedGroupIds: string[];
  /** 保留的、不属于本次重新识别范围的其它题目数量（用于日志/调试）。 */
  keptQuestionCount: number;
}

function regionContainsRect(region: BBox, bbox: BBox): boolean {
  const center = rectCenter(bbox);
  const insideCenter =
    center.x >= region[0] &&
    center.x <= region[0] + region[2] &&
    center.y >= region[1] &&
    center.y <= region[1] + region[3];
  if (insideCenter) return true;
  const intersection = intersectRect(bbox, region);
  if (!intersection) return false;
  const area = rectArea(bbox);
  const coverage = area > 0 ? rectArea(intersection) / area : 0;
  return coverage >= 0.2 || rectIoU(bbox, region) >= 0.15;
}

/**
 * 生成「重新识别这一张」的数据准备结果。
 *
 * 规则：
 * 1. 该页所有 `scopePending` 的占位题都会被删除（它们本来就是待确认、没有解析内容）；
 * 2. 若用户画了框，则删除该页与任一框有实质重叠的题目（框内内容会被重新识别）；
 * 3. 删除上述题目的子题；删除框内由模型生成的画书（保留用户手动划线生成的画书）；
 * 4. 从 `notebook.scope` 中移除该页 pending 题组、已删除题目相关 entry/subpart，
 *    并重新计算 unresolvedCount；
 * 5. 目标图片状态置回 pending，笔记状态置 partial/empty，等待任务队列识别。
 *
 * 不修改原始对象（structuredClone）。
 */
export function prepareImageReanalysis(notebook: Notebook, imageId: string): ImageReanalysisPlan {
  const source = structuredClone(notebook);
  const image = source.sourceImages.find((row) => row.id === imageId);
  if (!image) throw new Error('图片不存在');

  const regions: BBox[] = (image.regions ?? []).map(
    (region) => [region.x, region.y, region.w, region.h] as BBox,
  );
  const inAnyRegion = (bbox: BBox | null | undefined): boolean => {
    if (!bbox || !regions.length) return false;
    return regions.some((region) => regionContainsRect(region, bbox));
  };

  const removed = new Set<string>();
  source.questions = source.questions.filter((question) => {
    if (question.sourceImageId !== imageId) return true;
    // v1.5：人工框选/确认过的题目必须保留；重新识别结果入库后由
    // carryOverManualScreenshots 按「来源图+题号+小题+页码」把人工截图接回新题，
    // 再删除旧题对象，避免用户的人工成果被重识别覆盖。
    if (isManualScreenshotProtected(question)) return true;
    if (question.scopePending) {
      removed.add(question.id);
      return false;
    }
    if (inAnyRegion(question.bbox)) {
      removed.add(question.id);
      return false;
    }
    return true;
  });
  // 父题被删除时，子题一并删除（避免出现没有父题的孤儿小题）
  source.questions = source.questions.filter((question) => {
    if (question.parentQuestionId && removed.has(question.parentQuestionId)) {
      removed.add(question.id);
      return false;
    }
    return true;
  });

  const removedHighlightIds: string[] = [];
  if (regions.length) {
    const keptHighlights: HighlightItem[] = [];
    for (const highlight of source.highlights) {
      const shouldRemove =
        highlight.sourceImageId === imageId &&
        !highlight.manual &&
        Boolean(highlight.bbox) &&
        inAnyRegion(highlight.bbox);
      if (shouldRemove) {
        removedHighlightIds.push(highlight.id);
        continue;
      }
      keptHighlights.push(highlight);
    }
    source.highlights = keptHighlights;
  }

  const removedGroupIds: string[] = [];
  if (source.scope) {
    const groups: ScopeGroup[] = [];
    for (const group of source.scope.groups) {
      const sameImagePending = group.sourceImageId === imageId && group.resolution === 'pending';
      const parentRemoved = Boolean(group.parentQuestionId && removed.has(group.parentQuestionId));
      const subparts = group.subparts.filter(
        (subpart) => !subpart.questionId || !removed.has(subpart.questionId),
      );
      if (sameImagePending || parentRemoved || subparts.length === 0) {
        removedGroupIds.push(group.id);
        continue;
      }
      groups.push({ ...group, subparts });
    }
    const entries = source.scope.entries.filter((entry) => !removed.has(entry.questionId));
    source.scope = {
      ...source.scope,
      groups,
      entries,
      unresolvedCount: entries.filter((entry) => entry.state === 'UNCERTAIN').length,
    };
  }

  image.status = 'pending';
  image.error = null;
  image.analyzedAt = null;
  source.status = source.questions.length || source.sections.length ? 'partial' : 'empty';

  return {
    notebook: source,
    imageId,
    regions,
    removedQuestionIds: [...removed],
    removedHighlightIds,
    removedGroupIds,
    keptQuestionCount: source.questions.length,
  };
}
