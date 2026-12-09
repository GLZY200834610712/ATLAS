/**
 * v1.5 · 父子题目层级联合评分（joint）单元测试
 *
 * 覆盖：旧版 legacy 默认不变、缩进/垂直相邻线索、题号被遮挡的保守策略、
 * 环引用保护、同页重复题号歧义、跨栏无编号不误挂、子题数量上限。
 */

import type { TestContext } from './helpers';
import { buildHierarchy } from '../shared/hierarchy';

function node(
  id: string,
  number: string,
  bbox: [number, number, number, number],
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    number,
    original: `题目 ${id}`,
    bbox,
    page: 1,
    sourceImageId: 'img-1',
    ...extra,
  };
}

export default async function run(t: TestContext): Promise<void> {
  t.section('legacy 默认行为不变');
  const legacy = buildHierarchy([
    node('parent', '1.13', [0.06, 0.1, 0.88, 0.5], {
      parentNumber: '1.13',
      subpart: null,
    }),
    node('child-1', '1.13 (1)', [0.1, 0.2, 0.8, 0.09], { parentNumber: '1.13', subpart: '1' }),
    node('child-2', '1.13 (2)', [0.1, 0.3, 0.8, 0.09], { parentNumber: '1.13', subpart: '2' }),
  ]);
  t.eq(legacy.byId['child-1'].parentQuestionId, 'parent', 'legacy 一级小题挂父题');
  t.eq(legacy.byId['child-2'].parentQuestionId, 'parent', 'legacy 第二个小题挂父题');
  t.eq(legacy.byId['parent'].childrenIds.length, 2, '父题子题数量');

  t.section('joint：缩进/垂直相邻增强（同父题）');
  const joint = buildHierarchy(
    [
      node('parent', '1.14', [0.06, 0.62, 0.88, 0.3], { parentNumber: '1.14', subpart: null }),
      node('child', '1.14 (1)', [0.07, 0.7, 0.84, 0.08], {
        parentNumber: '1.14',
        subpart: '1',
      }),
    ],
    { parentScoring: 'joint' },
  );
  t.eq(joint.byId['child'].parentQuestionId, 'parent', '左缘对齐 + 垂直相邻正常挂接');
  t.ok(
    (joint.byId['child'].reason ?? '').includes('left-edge'),
    '挂接原因包含缩进线索（可追溯）',
  );

  t.section('joint：题号被遮挡且布局证据不足 → 不强行归入上一题');
  const occluded = buildHierarchy(
    [
      node('parent', '1.13', [0.05, 0.05, 0.4, 0.2], { parentNumber: '1.13', subpart: null }),
      // 题号缺失、无 parentNumber 提示、空间上远离父题：不能因为“看不清题号”就并入上一题。
      node('orphan', '10', [0.55, 0.95, 0.4, 0.04], { numberMissing: true }),
    ],
    { parentScoring: 'joint', orphanPolicy: 'conservative' },
  );
  t.eq(occluded.byId['orphan'].parentQuestionId, null, '缺号 + 布局不符时不挂接');
  t.eq(occluded.byId['orphan'].hierarchyPending, true, '标记为待处理，交给人工确认');

  t.section('joint：题号被遮挡但有明确模型父题号 → 正常挂接');
  const hinted = buildHierarchy(
    [
      node('parent', '1.13', [0.06, 0.1, 0.88, 0.5], { parentNumber: '1.13', subpart: null }),
      node('missing-child', '2', [0.1, 0.3, 0.8, 0.08], {
        numberMissing: true,
        parentNumber: '1.13',
        subpart: '2',
      }),
    ],
    { parentScoring: 'joint' },
  );
  t.eq(hinted.byId['missing-child'].parentQuestionId, 'parent', '缺号但有父题号提示时挂接');

  t.section('joint：跨栏无编号不误挂');
  const crossColumn = buildHierarchy(
    [
      node('left-parent', '1.13', [0.04, 0.1, 0.42, 0.3], {
        parentNumber: '1.13',
        subpart: null,
      }),
      // 右栏内容、题号缺失：不应因语义/距离被强行挂到左栏父题。
      node('right-orphan', '20', [0.55, 0.42, 0.4, 0.2], { numberMissing: true }),
    ],
    { parentScoring: 'joint', orphanPolicy: 'conservative', columns: 2 },
  );
  t.eq(crossColumn.byId['right-orphan'].parentQuestionId, null, '跨栏且无编号证据时不挂接');

  t.section('环引用保护：显式父题 ID 成环');
  const cyclic = buildHierarchy([
    node('a', '1', [0.1, 0.1, 0.4, 0.1], { parentQuestionId: 'b' }),
    node('b', '2', [0.1, 0.3, 0.4, 0.1], { parentQuestionId: 'a' }),
  ]);
  t.eq(cyclic.roots.length >= 1, true, '成环时仍有根节点');
  t.eq(cyclic.order.length, 2, '所有节点都能进入阅读顺序');
  t.ok(
    cyclic.nodes.every((row) => row.level >= 0 && Number.isFinite(row.level)),
    '层级不会因环变成异常值',
  );

  t.section('同页重复题号：无法唯一判断时不强行挂接');
  const ambiguous = buildHierarchy(
    [
      node('p1', '1.13', [0.05, 0.1, 0.4, 0.2], { parentNumber: '1.13', subpart: null }),
      node('p2', '1.13', [0.55, 0.1, 0.4, 0.2], { parentNumber: '1.13', subpart: null }),
      // 子题 bbox 与两个同号父题等距/等重叠，空间线索无法区分。
      node('child', '1.13 (2)', [0.25, 0.32, 0.5, 0.1], {
        parentNumber: '1.13',
        subpart: '2',
      }),
    ],
    { parentScoring: 'joint', margin: 3 },
  );
  const child = ambiguous.byId['child'];
  t.eq(child.parentQuestionId, null, '两个同号父题时保持未归属');
  t.eq(child.ambiguousParent, true, '记录歧义，便于人工确认');

  t.section('子题数量上限：防止极端输入失控');
  const many = buildHierarchy(
    [
      node('parent', '2.1', [0.05, 0.05, 0.9, 0.9], { parentNumber: '2.1', subpart: null }),
      ...Array.from({ length: 5 }, (_, index) =>
        node(`c${index}`, `2.1 (${index + 1})`, [0.1, 0.2 + index * 0.12, 0.8, 0.1], {
          parentNumber: '2.1',
          subpart: String(index + 1),
        }),
      ),
    ],
    { parentScoring: 'joint', maxChildrenPerParent: 3 },
  );
  t.eq(many.byId['parent'].childrenIds.length, 3, '父题最多挂 3 个子题（配置生效）');
  const unparented = Object.values(many.byId).filter(
    (row) => row.questionId.startsWith('c') && !row.parentQuestionId,
  );
  t.eq(unparented.length, 2, '超出的子题不会被静默丢失（仍在节点列表中）');
}
