/**
 * 测试基础设施自检（Track E）。
 *
 * 校验 fixture 完整性与测试契约本身：
 * - 方向集 / 灰度 / EXIF / notebook fixture 的 manifest 与文件互相一致；
 * - `.gray` 字节数 == width*height（方向算法可以直接消费）；
 * - Notebook fixture 的 bbox、父子关系、场景数量符合文档；
 * - electron stub 正常工作（nativeImage 必须抛「测试环境不可用」）；
 * - fixture 总体积不超过 15MB。
 *
 * 这个文件是「测试基础设施的测试」：先跑它，再相信其它 track 的 fixture。
 */

import fs from 'node:fs';
import path from 'node:path';

import { app, nativeImage } from 'electron';

import {
  diffValues,
  directorySize,
  exifManifest,
  fixturePath,
  grayManifest,
  loadGrayFixture,
  loadNotebookFixture,
  orientationManifest,
  readFixtureBuffer,
  readFixtureJson,
  readImageHeaderSize,
  show,
  t,
} from './helpers';

const FIXTURE_LIMIT_BYTES = 15 * 1024 * 1024;

function assertFileExists(relativePath: string, label: string): void {
  t.ok(fs.existsSync(fixturePath(relativePath)), `${label} 应存在：tests/fixtures/${relativePath}`);
}

function bboxInUnitRange(bbox: unknown, label: string): void {
  if (!Array.isArray(bbox) || bbox.length !== 4) {
    t.fail(`${label}：bbox 应为长度 4 的数组，实际 ${show(bbox)}`);
    return;
  }
  const [x, y, width, height] = bbox.map(Number);
  t.ok(
    [x, y, width, height].every((value) => Number.isFinite(value) && value >= 0 && value <= 1),
    `${label}：bbox 应在 0~1（${show(bbox)}）`,
  );
  t.ok(x + width <= 1.0001 && y + height <= 1.0001, `${label}：bbox 不应越界（${show(bbox)}）`);
}

export default async function run(context: typeof t): Promise<void> {
  /* ---------------- 1. fixture 根目录与总大小 ---------------- */
  context.section('fixture 根目录与体积');
  const rootManifestPath = fixturePath('manifest.json');
  context.ok(fs.existsSync(rootManifestPath), 'tests/fixtures/manifest.json 应存在（fixture 索引）');
  if (fs.existsSync(rootManifestPath)) {
    const rootManifest = readFixtureJson<any>('manifest.json');
    context.eq(rootManifest.generator, 'scripts/make-fixtures.py', 'manifest.generator 应为 make-fixtures.py');
    context.ok(Array.isArray(rootManifest.fixtures) && rootManifest.fixtures.length >= 9, 'manifest 应列出全部 fixture 组');
    context.eq(rootManifest.dataRoot, 'data', 'manifest.dataRoot 应为 data');
  }
  const totalBytes = directorySize(fixturePath());
  context.ok(totalBytes > 1024 * 1024, `fixture 目录应非空（实际 ${(totalBytes / 1024 / 1024).toFixed(2)} MiB）`);
  context.ok(
    totalBytes <= FIXTURE_LIMIT_BYTES,
    `fixture 总大小必须 < 15MiB，实际 ${(totalBytes / 1024 / 1024).toFixed(2)} MiB`,
  );
  context.note(`fixture 总大小：${(totalBytes / 1024 / 1024).toFixed(2)} MiB / 15 MiB`);

  /* ---------------- 2. 方向测试集 ---------------- */
  context.section('方向测试集 orientation/manifest.json');
  const orientation = orientationManifest();
  context.eq(orientation.schema, 1, 'orientation manifest schema 应为 1');
  context.eq(orientation.entries.length, 32, '方向集应有 32 条（4 页 × (4 旋转 + 低清 + 低光 + ±3° 倾斜)）');
  context.eq(orientation.pages.length, 4, '方向集应有 4 个合成页面');
  context.eq(orientation.realPages?.length, 3, '方向集应引用 3 个真实示例页（math-01/math-02/english-01）');

  const pageIds = new Set(orientation.entries.map((entry) => entry.pageId));
  context.eq(pageIds.size, 4, '方向集 entries 应覆盖 4 个 pageId');
  const categories = new Set(orientation.entries.map((entry) => entry.category));
  for (const category of ['rotation', 'lowres', 'lowlight', 'tilt']) {
    context.ok(categories.has(category), `方向集应包含 category=${category}`);
  }

  for (const entry of orientation.entries) {
    assertFileExists(entry.file, `方向图 ${entry.file}`);
    if (entry.category === 'rotation') {
      context.ok([0, 90, 180, 270].includes(entry.trueRotation), `${entry.file}：rotation 条目 trueRotation 应为 0/90/180/270`);
      context.eq(
        entry.expectedAppliedRotation,
        (360 - entry.trueRotation) % 360,
        `${entry.file}：expectedAppliedRotation 应为 (360-trueRotation)%360`,
      );
    }
    const buffer = readFixtureBuffer(entry.file);
    const size = readImageHeaderSize(buffer);
    if (!size) {
      context.fail(`${entry.file}：无法解析 JPEG 尺寸`);
      continue;
    }
    context.eq({ width: size.width, height: size.height }, { width: entry.width, height: entry.height }, `${entry.file}：manifest 尺寸应与实际 JPEG 一致`);
  }

  const landscapePage = orientation.pages.find((page: any) => page.landscapeContent === true);
  context.ok(Boolean(landscapePage), '方向集应有一个 landscapeContent=true 的横版原生页');
  if (landscapePage) {
    const landscapeEntries = orientation.entries.filter((entry) => entry.pageId === (landscapePage as any).id);
    context.eq(landscapeEntries.length, 8, '横版原生页应有 8 个变体（含 0° 原图）');
    const upright = landscapeEntries.find((entry) => entry.category === 'rotation' && entry.trueRotation === 0);
    context.eq(upright?.expectedAppliedRotation, 0, '横版原生页正立版本不应被旋转');
  }
  const lowresEntries = orientation.entries.filter((entry) => entry.category === 'lowres');
  for (const entry of lowresEntries) {
    context.eq(Math.max(entry.width, entry.height), 500, `${entry.file}：低清版本长边应为 500`);
  }

  /* ---------------- 3. 灰度 .gray ---------------- */
  context.section('灰度方向数据 gray/manifest.json');
  const gray = grayManifest();
  context.eq(gray.schema, 1, 'gray manifest schema 应为 1');
  context.eq(gray.entries.length, 23, '灰度集应有 23 条（8 合成旋转 + 低光 + 2 倾斜 + 12 真实旋转）');
  context.eq(gray.realPages?.length, 3, '灰度集应覆盖 3 个真实页面');

  for (const entry of gray.entries) {
    assertFileExists(entry.file, `灰度文件 ${entry.file}`);
    const bytes = fs.statSync(fixturePath(entry.file)).size;
    context.eq(bytes, entry.width * entry.height, `${entry.file}：.gray 字节数应等于 width*height`);
    context.eq(entry.expectedAppliedRotation, (360 - entry.rotation) % 360, `${entry.file}：expectedAppliedRotation 应为 (360-rotation)%360`);
    if (!fs.existsSync(fixturePath(entry.file))) continue;
    const data = loadGrayFixture(entry);
    context.eq(data.length, entry.width * entry.height, `${entry.file}：loadGrayFixture 返回长度正确`);
    // 灰度图不应全黑/全白（否则方向算法没有信息量）；低光图整体偏暗，只要动态范围足够即可。
    let min = 255;
    let max = 0;
    for (let index = 0; index < data.length; index += 97) {
      const value = data[index];
      if (value < min) min = value;
      if (value > max) max = value;
    }
    context.ok(max - min > 20, `${entry.file}：灰度图应有足够内容/动态范围（采样 min=${min}, max=${max}）`);
  }

  const realGray = gray.entries.filter((entry) => entry.category === 'real-rotation');
  context.eq(realGray.length, 12, '真实页面灰度应有 3 页 × 4 旋转 = 12 条');
  for (const entry of realGray) {
    context.eq(entry.longEdge, 900, `${entry.file}：真实页面灰度长边应为 900`);
    context.ok(typeof entry.source === 'string' && entry.source.includes('08-示例'), `${entry.file}：应记录真实示例图来源路径`);
  }
  const realRotationsByPage = new Map<string, number[]>();
  for (const entry of realGray) {
    const rotations = realRotationsByPage.get(entry.pageId) ?? [];
    rotations.push(entry.rotation);
    realRotationsByPage.set(entry.pageId, rotations);
  }
  for (const [pageId, rotations] of realRotationsByPage) {
    context.eq([...rotations].sort((left, right) => left - right), [0, 90, 180, 270], `真实页面 ${pageId} 应有 0/90/180/270 四个灰度版本`);
  }

  const syntheticGray = gray.entries.filter((entry) => String(entry.category).startsWith('synthetic'));
  context.ok(syntheticGray.length === 11, '合成页灰度应有 11 条（8 旋转 + 低光 + 2 倾斜）');
  const tiltGray = syntheticGray.filter((entry) => entry.category === 'synthetic-tilt');
  context.eq(tiltGray.length, 2, '合成页应有 ±3° 两个倾斜灰度版本');
  context.eq(
    tiltGray.map((entry) => entry.tiltDegrees).sort((left, right) => Number(left) - Number(right)),
    [-3, 3],
    '倾斜灰度条目应记录 tiltDegrees=-3/+3',
  );

  /* ---------------- 4. EXIF ---------------- */
  context.section('EXIF 测试图 exif/manifest.json');
  const exif = exifManifest();
  context.eq(exif.schema, 1, 'exif manifest schema 应为 1');
  context.eq(exif.entries.length, 8, 'EXIF 测试图应有 1..8 共 8 张');
  context.eq(
    exif.entries.map((entry) => entry.exifOrientation),
    [1, 2, 3, 4, 5, 6, 7, 8],
    'EXIF tag 应覆盖 1..8',
  );
  for (const entry of exif.entries) {
    assertFileExists(entry.file, `EXIF 图 ${entry.file}`);
    const size = readImageHeaderSize(readFixtureBuffer(entry.file));
    context.eq({ width: size?.width, height: size?.height }, { width: entry.width, height: entry.height }, `${entry.file}：JPEG 尺寸应与 manifest 一致`);
    context.ok(entry.mirror === true || entry.mirror === false, `${entry.file}：应记录 mirror`);
  }
  context.eq(exif.extras?.length, 3, 'EXIF 异常样本应有 3 个（无 tag / 非法 tag / 截断）');
  for (const extra of exif.extras ?? []) {
    assertFileExists(String((extra as any).file), `EXIF 异常样本 ${(extra as any).file}`);
  }
  const truncated = (exif.extras ?? []).find((extra: any) => String(extra.file).includes('truncated'));
  if (truncated) {
    const bytes = fs.statSync(fixturePath(String((truncated as any).file))).size;
    context.ok(bytes < 1024, `截断 EXIF 样本应小于 1KB（实际 ${bytes}）`);
  }

  /* ---------------- 5. Notebook fixture ---------------- */
  context.section('Notebook fixtures');
  const mathFixture = loadNotebookFixture<any>('math-fixture');
  context.eq(mathFixture.questions.length, 20, 'math-fixture 应有 20 道题');
  context.eq(mathFixture._fixture.formulaClasses.length, 20, 'math-fixture 应覆盖 20 类公式');
  context.eq(mathFixture.sourceImages.length, 2, 'math-fixture 应有 2 张来源页面图');
  context.ok(
    mathFixture.questions.every((question: any) => typeof question.original === 'string' && question.original.length > 0),
    'math-fixture 每道题都应有 original',
  );
  const delimitedCount = mathFixture.questions.filter((question: any) => question.original.includes('$')).length;
  context.eq(delimitedCount, 20, 'math-fixture 每道题 original 都应包含 $...$ LaTeX 写法');
  const bothStylesCount = mathFixture.questions.filter(
    (question: any) =>
      question.original.includes('$') &&
      question.formulas?.[0]?.plain &&
      question.original.includes(question.formulas[0].plain),
  ).length;
  context.eq(bothStylesCount, 20, 'math-fixture 每道题 original 都应同时包含 $...$ LaTeX 与旧式纯文本公式');
  for (const question of mathFixture.questions) {
    if (question.bbox) bboxInUnitRange(question.bbox, `math-fixture 题 ${question.number}`);
  }
  const imageBase = fixturePath('data');
  for (const image of mathFixture.sourceImages) {
    t.ok(fs.existsSync(path.join(imageBase, image.relPath)), `math-fixture 来源图应存在：${image.relPath}`);
    const size = readImageHeaderSize(fs.readFileSync(path.join(imageBase, image.relPath)));
    context.eq([size?.width, size?.height], [image.width, image.height], `math-fixture 来源图 ${image.relPath} 尺寸应为 300×400`);
  }
  const missingImageQuestions = mathFixture.questions.filter((question: any) => question.image && !fs.existsSync(path.join(imageBase, question.image)));
  context.eq(missingImageQuestions.length, 2, 'math-fixture 应有 2 道题的 image 指向不存在的文件（测试整页回退）');

  const traceFixture = loadNotebookFixture<any>('trace-fixture');
  context.eq(traceFixture.questions.length, 6, 'trace-fixture 应有 6 道题');
  context.eq(traceFixture._fixture.pageDefinitions.length, 2, 'trace-fixture 应有 2 页印刷块定义');
  context.eq(traceFixture._fixture.scenarios.length, 13, 'trace-fixture 应覆盖 13 类恢复场景');
  const scenarioIds = new Set(traceFixture._fixture.scenarios.map((scenario: any) => scenario.id));
  for (const required of ['normal', 'missing_bbox', 'bbox_out_of_range', 'crop_file_missing', 'orientation_mismatch', 'first_miss']) {
    context.ok(scenarioIds.has(required), `trace-fixture 应包含场景 ${required}`);
  }
  const bboxScenarios = {
    normal: traceFixture.questions[0].bbox,
    missing: traceFixture.questions[1].bbox,
    outOfRange: traceFixture.questions[2].bbox,
  };
  context.ok(Array.isArray(bboxScenarios.normal), 'trace-fixture 第 1 题应有正常 bbox');
  context.eq(bboxScenarios.missing, null, 'trace-fixture 第 2 题应缺 bbox');
  const outOfRange = bboxScenarios.outOfRange as number[];
  context.ok(outOfRange[0] + outOfRange[2] > 1 || outOfRange[1] + outOfRange[3] > 1, 'trace-fixture 第 3 题 bbox 应越界');
  const missingCrop = traceFixture.questions[3];
  context.ok(String(missingCrop.image).includes('crop-missing'), 'trace-fixture 第 4 题 crop 文件应故意缺失');
  context.ok(!fs.existsSync(path.join(imageBase, missingCrop.image)), 'trace-fixture 第 4 题 crop 文件确实不存在');
  for (const definition of traceFixture._fixture.pageDefinitions) {
    context.ok(Array.isArray(definition.blocks) && definition.blocks.length >= 3, `trace-fixture ${definition.pageId} 应有印刷块定义`);
    for (const block of definition.blocks) bboxInUnitRange(block.bbox, `trace-fixture block ${block.id}`);
  }

  const scopeFixture = loadNotebookFixture<any>('scope-fixture');
  context.eq(scopeFixture.questions.length, 6, 'scope-fixture 应有 6 道题（父题 + 4 小题 + 相邻题）');
  context.eq(scopeFixture.markSets.length, 10, 'scope-fixture 应有 10 组标记集合');
  context.eq(scopeFixture.marks.length, 1, 'scope-fixture.marks 应有 1 条示例标记');
  const parent = scopeFixture.questions.find((question: any) => question.number === '1.13');
  const children = scopeFixture.questions.filter((question: any) => question.parentQuestionId === parent?.id);
  const adjacent = scopeFixture.questions.find((question: any) => question.number === '1.14');
  context.ok(Boolean(parent), 'scope-fixture 应有父题 1.13');
  context.eq(children.length, 4, 'scope-fixture 1.13 应有 4 个小题');
  context.ok(Boolean(adjacent), 'scope-fixture 应有相邻题 1.14');
  if (parent) {
    context.eq(parent.subpart, null, 'scope-fixture 父题 subpart 应为 null');
    bboxInUnitRange(parent.bbox, 'scope-fixture 父题 bbox');
    for (const child of children) {
      context.eq(child.parentNumber, '1.13', 'scope-fixture 小题 parentNumber 应为 1.13');
      context.eq(child.questionLevel, 2, 'scope-fixture 小题 questionLevel 应为 2');
      context.ok(['1', '2', '3', '4'].includes(child.subpart), `scope-fixture 小题 subpart 应合法（${child.subpart}）`);
      bboxInUnitRange(child.bbox, `scope-fixture 小题 ${child.number} bbox`);
      // 子题 bbox 必须被父题 bbox 包含
      const [px, py, pw, ph] = parent.bbox;
      const [cx, cy, cw, ch] = child.bbox;
      t.ok(
        cx >= px - 1e-6 && cy >= py - 1e-6 && cx + cw <= px + pw + 1e-6 && cy + ch <= py + ph + 1e-6,
        `scope-fixture 小题 ${child.number} bbox 应包含在父题 bbox 内`,
      );
    }
  }
  for (const set of scopeFixture.markSets) {
    context.ok(Array.isArray(set.marks), `scope-fixture markSet ${set.id} 的 marks 应为数组`);
    context.ok(set.expected && Object.keys(set.expected).length >= 5, `scope-fixture markSet ${set.id} 应带参考 expected`);
    for (const mark of set.marks) bboxInUnitRange(mark.bbox, `scope-fixture markSet ${set.id} mark ${mark.id}`);
  }

  /* ---------------- 6. electron stub ---------------- */
  context.section('electron stub');
  context.eq(app.isPackaged, false, 'stub 的 app.isPackaged 应为 false');
  context.ok(typeof app.getVersion() === 'string' && app.getVersion().length > 0, 'stub 的 app.getVersion() 应返回版本字符串');
  context.ok(app.getPath('userData').includes('atlas-test-electron'), 'stub 的 app.getPath("userData") 应指向临时测试目录');
  context.throws(() => nativeImage.createFromPath('whatever.jpg'), '测试环境不可用', 'stub 的 nativeImage.createFromPath 应抛「测试环境不可用」');
  context.throws(() => nativeImage.createFromBuffer(Buffer.from('x')), '测试环境不可用', 'stub 的 nativeImage.createFromBuffer 应抛错');
  context.throws(() => nativeImage.createEmpty(), '测试环境不可用', 'stub 的 nativeImage.createEmpty 应抛错');

  /* ---------------- 7. helpers 自检 ---------------- */
  context.section('helpers 自检');
  const differences = diffValues({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] });
  context.eq(differences.length, 1, 'diffValues 应能定位一处差异');
  context.eq(differences[0]?.path, 'b[1]', 'diffValues 应给出差异路径');
  context.eq(diffValues({ a: 1 }, { a: 1 }).length, 0, 'diffValues 相同值应无差异');
  const grayEntry = gray.entries[0];
  context.eq(loadGrayFixture(grayEntry).length, grayEntry.width * grayEntry.height, 'loadGrayFixture 应返回正确长度');
}
