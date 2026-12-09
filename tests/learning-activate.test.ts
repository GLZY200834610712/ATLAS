/**
 * v1.5.4 · 学习库“立即学习/激活校准”单元测试
 *
 * 用户已有 2 对“自动框 → 人工框”修正时，允许手动立即学习；
 * 默认 3 对才自动生效。激活结果写入 05-配置/学习数据/激活校准.json，
 * 后续截图校验优先读取。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from './helpers';

const TEST_ROOT = path.join(os.tmpdir(), `atlas-learning-activate-${process.pid}-${Date.now()}`);
fs.rmSync(TEST_ROOT, { recursive: true, force: true });
fs.mkdirSync(TEST_ROOT, { recursive: true });
process.env.ATLAS_HOME = TEST_ROOT;

import {
  activateCropCalibration,
  deactivateCropCalibration,
  getActivatedCropCalibration,
  learningActivationFile,
  listCalibrationCandidates,
  recordLearningSample,
} from '../electron/lib/learning-store';

export default async function run(t: TestContext): Promise<void> {
  const notebookId = 'nb-learn';
  const notebookName = '学习校准测试';
  const subject = 'math';

  const addPair = (from: [number, number, number, number], to: [number, number, number, number]) => {
    recordLearningSample({
      action: 'manual-crop',
      notebookId,
      notebookName,
      subject,
      imageId: 'img-1',
      questionId: `q-${from.join('-')}`,
      questionNumber: '1.1',
      fromBbox: from,
      toBbox: to,
      detail: '测试人工截图修正',
    });
  };
  addPair([0.1, 0.2, 0.3, 0.1], [0.11, 0.22, 0.32, 0.12]);
  addPair([0.2, 0.3, 0.4, 0.2], [0.21, 0.32, 0.42, 0.22]);
  // 没有 fromBbox 的样本不能参与校准
  recordLearningSample({
    action: 'manual-crop',
    notebookId,
    notebookName,
    subject,
    toBbox: [0.3, 0.3, 0.4, 0.2],
  });

  t.section('学习就绪状态');
  const candidates = listCalibrationCandidates();
  t.eq(candidates.length, 1, '只列出有 from/to 对的笔记');
  t.eq(candidates[0]?.pairs, 2, '统计到 2 对可用于校准的样本');
  t.eq(candidates[0]?.required, 3, '默认需要 3 对自动生效');
  t.eq(candidates[0]?.active, false, '未激活');
  t.ok(!candidates[0]?.automatic, '2 对不足默认阈值，自动校准为空');

  t.section('立即学习并激活');
  const missing = activateCropCalibration(notebookId, { subject, minSamples: 3 });
  t.eq(missing, null, '不足 3 对时按 3 对阈值不允许激活');
  const calibration = activateCropCalibration(notebookId, {
    subject,
    notebookName,
    minSamples: 2,
  });
  t.ok(Boolean(calibration), '2 对时允许用户立即学习');
  t.near(calibration?.dx ?? 0, 0.01, 1e-6, 'dx 取两对样本中位数（0.01/0.01→0.01）');
  t.near(calibration?.dy ?? 0, 0.02, 1e-6, 'dy 中位数正确');
  t.near(calibration?.dw ?? 0, 0.02, 1e-6, 'dw 中位数正确');
  t.near(calibration?.dh ?? 0, 0.02, 1e-6, 'dh 中位数正确');
  t.eq(calibration?.samples, 2, '记录实际使用的样本数');
  t.eq(calibration?.scope, 'notebook', '优先本笔记作用域');

  const activated = getActivatedCropCalibration(notebookId);
  t.ok(Boolean(activated), '激活结果可读回');
  t.near(activated?.dx ?? 0, 0.01, 1e-6, '读回的 dx 一致');
  t.ok(fs.existsSync(learningActivationFile()), '激活记录写入 05-配置/学习数据/激活校准.json');

  const refreshed = listCalibrationCandidates();
  t.eq(refreshed[0]?.active, true, '候选状态变为已激活');
  t.ok(Boolean(refreshed[0]?.activated), '候选带上已激活校准');
  t.ok(deactivateCropCalibration(notebookId), '支持停用手动激活校准');
  t.eq(getActivatedCropCalibration(notebookId), null, '停用后读不到校准');
  t.eq(listCalibrationCandidates()[0]?.active, false, '停用后候选状态恢复未激活');
  // 恢复激活，后续同科目回退语义不受影响
  activateCropCalibration(notebookId, { subject, notebookName, minSamples: 2 });

  t.section('同科目回退');
  const other = activateCropCalibration('nb-other', { subject: 'math', minSamples: 2 });
  t.eq(other?.scope, 'subject', '本笔记样本不足时回退到同科目样本');
  t.eq(other?.samples, 2, '使用同科目 2 对样本');
  t.ok(Boolean(getActivatedCropCalibration('nb-other')), '回退校准也可单独激活');
}
