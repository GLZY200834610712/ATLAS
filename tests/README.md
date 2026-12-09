# ATLAS 测试基础设施（v1.4 · Track E）

> 统一入口：`node scripts/test-all.mjs`。所有 track 的 `tests/*.test.ts` 自动加入运行，不需要登记。
> 环境里 PATH 没有 node，请用绝对路径：
> `C:\Users\zhang\.dsh-beta\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe`

---

## 1. 测试文件约定（固定契约）

每个测试文件（`tests/**/*.test.ts`）默认导出一个异步函数：

```ts
import type { TestContext } from './helpers';

export default async function run(t: TestContext): Promise<void> {
  t.section('基础断言');
  t.ok(1 + 1 === 2, '一加一');
  t.eq({ a: 1 }, { a: 1 }, '深比较');
  t.near(0.1 + 0.2, 0.3, 1e-9, '浮点近似');
  t.contains('lim(x→∞)', '→', '字符串包含');
}
```

- **失败只记录、不抛错**：断言失败后本文件后续用例继续执行；文件里未捕获的异常会记为 1 条失败。
- 断言 API（`t` 与 `tests/helpers.ts` 导出的 `t` 是同一个对象）：

  | API | 说明 |
  | --- | --- |
  | `t.ok(value, msg?)` | 真值断言 |
  | `t.eq(actual, expected, msg?)` | 深比较（数组/对象按结构；失败信息带首个差异路径） |
  | `t.neq(actual, expected, msg?)` | 不相等 |
  | `t.near(actual, expected, eps?, msg?)` | 数值近似，默认 `eps=1e-9` |
  | `t.contains(haystack, needle, msg?)` | 字符串 includes / 数组深比较查找 |
  | `t.throws(fn, expected?, msg?)` | 同步函数必须抛错；`expected` 可为信息子串或正则 |
  | `t.throwsAsync(fn, expected?, msg?)` | 异步函数必须 reject |
  | `t.section(title)` | 设置当前用例分组名（进入失败信息） |
  | `t.note(msg)` | 非失败备注，会写入报告 `notes`（适合打印准确率） |
  | `t.fail(msg)` | 主动记失败 |

- 另保留注册式写法 `runTest(name, fn)`（顺序执行，兼容旧脚本）；**默认导出是首选**，两者可共存。
- 测试文件里可以直接 `console.log`，输出会照常显示。
- 测试文件应可在纯 Node 下运行：**不要 import `src/` 里的 React 组件/CSS**。

---

## 2. 运行器 `scripts/test-all.mjs`

```powershell
$node = 'C:\Users\zhang\.dsh-beta\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
cd E:\ATLAS\02-源码\atlas

& $node scripts/test-all.mjs                       # 跑全部 tests/**/*.test.ts
& $node scripts/test-all.mjs --filter=orientation  # 只跑路径包含子串的文件（大小写不敏感）
& $node scripts/test-all.mjs --filter=math,trace   # 多个子串命中任意一个
& $node scripts/test-all.mjs scope                  # 位置参数 = --filter
& $node scripts/test-all.mjs --update-baseline      # 允许基线测试重写 tests/fixtures/baseline/*.json
& $node scripts/test-all.mjs --help
```

**行为**

1. 递归发现 `tests/**/*.test.ts`（跳过 `tests/fixtures/`、`tests/reports/`、`node_modules`、`.tmp`）。
2. 用项目内 `node_modules/esbuild` 把每个测试文件 + 入口包装打包成 CJS 到 `.test-build/`：
   - `platform: node`、`format: cjs`、`target: node20`、`bundle`、`sourcemap: inline`、`logLevel: silent`；
   - alias：`electron` → `tests/stubs/electron.ts`；`@shared/*` → `<root>/shared/*`；`@/*` → `<root>/src/*`。
3. 每个 bundle 用当前 node 进程顺序运行（`stdio: inherit`，cwd=项目根）。
4. 断言结果通过 `tests/helpers.ts` 钩子写到 `.test-build/results/*.json`，运行器汇总为
   `tests/reports/test-report.json`。
5. **有失败时退出码 1**；没有匹配文件也退出码 1。

**报告 JSON（`tests/reports/test-report.json`）**

```jsonc
{
  "schema": 1, "ok": false,
  "generatedAt": "...", "durationMs": 1234, "node": "v24.22.3", "platform": "win32-x64",
  "filters": [],
  "totals": { "files": 2, "passed": 553, "failed": 0, "skipped": 0, "failedFiles": 0 },
  "files": [
    { "file": "tests/baseline.test.ts", "passed": 68, "failed": 0, "skipped": 0,
      "durationMs": 130, "sections": ["..."], "notes": ["..."],
      "failures": [ { "section": "...", "message": "...", "expected": "...", "actual": "..." } ] }
  ]
}
```

**运行器注入的环境变量**

| 变量 | 含义 |
| --- | --- |
| `ATLAS_TEST_ROOT` | 项目根目录 |
| `ATLAS_FIXTURES` | fixture 根目录（默认 `<root>/tests/fixtures`） |
| `ATLAS_TEST_FILE` | 当前测试文件相对路径（如 `tests/infra.test.ts`） |
| `ATLAS_TEST_RESULT_FILE` | 当前文件结果 JSON 输出路径 |
| `ATLAS_UPDATE_BASELINE` | `=1` 时基线测试重写冻结基线 |

---

## 3. `tests/helpers.ts` 工具

### 断言 / 结果

`t`、`runTest`、`TestContext`、`TestFailure`、`TestFileResult`、`show`、`diffValues`。

### fixture 定位

```ts
fixturesRoot(): string                 // tests/fixtures（可用 ATLAS_FIXTURES 覆盖）
fixturePath('gray', 'manifest.json')   // 拼绝对路径
fixtureExists(...)、readFixtureText(...)、readFixtureBuffer(...)、readFixtureJson(...)
fixtureDataRoot()                      // tests/fixtures/data（最小 dataRoot）
loadNotebookFixture('math-fixture')    // tests/fixtures/notebooks/math-fixture.json
orientationManifest() / grayManifest() / exifManifest()  // 读对应 manifest.json
loadGrayFixture(entry)                 // 读 .gray；校验 length == width*height，返回 Uint8Array
readOrientationJpg(entry)              // 读方向集 JPG Buffer
readImageHeaderSize(buffer)            // 纯 Node 解析 JPEG/PNG 尺寸（{width,height,type} | null）
```

### 临时目录 / 文件 / 哈希

`makeTempDir(prefix?)`（系统临时目录）、`removeTempDir(dir)`、`writeJsonFile(file, value)`、
`sha256Buffer(buffer)`、`directorySize(dir)`。

### DOCX / ZIP / XML

`readZipEntries(docxBuffer)` → `Map<part, Buffer>`（纯 Node：zlib 中央目录解析，不新增依赖）；
`readDocxXml(docxBuffer, 'word/document.xml')`、`decodeXmlEntities`、`docxVisibleText(xml)`、
`countMatches(source, /<m:oMath[\s>]/g)`。

`tests/baseline-suite.ts`（非测试文件）是基线采集逻辑：`collectAll(mods, {fixturesRoot}, meta)`、
`semanticCounts(notebook)`、`projectNormalized(result)`、`readPackageVersion(root)`。
采集/复核工具：`node tests/tools/collect-baseline.mjs [--verify | --compare-frozen [--strict]]`。

---

## 4. fixture 清单（`tests/fixtures/`）

生成器：`<python> scripts/make-fixtures.py`（Python 3 + Pillow；numpy 可选，仅用于低光噪声）。
使用系统字体 `msyh.ttc / msyhbd.ttc / simkai.ttf / simsun.ttc`，找不到自动退化为几何图形。
全部随机数固定 seed，可复现；总量约 **10.7 MiB（限制 15 MiB）**。
索引：`tests/fixtures/manifest.json`。

> 注意：`make-fixtures.py` 会先清空并重建下列生成目录，但**不会**动 `baseline/`（基线是冻结产物）。

### 4.1 `orientation/` —— 方向 JPEG 测试集（Track A）

`orientation/manifest.json`：4 个合成页面 + 32 个变体 + 3 个真实示例页引用。

| 页面 | 说明 |
| --- | --- |
| `page-cn-01` | 竖版中文练习页：标题、段落、题号 `1.`、`1.13 (1)(2)(3)(4)`、表格、公式近似图形、页边距、页码 |
| `page-table-landscape` | **横版原生宽表格页**（`landscapeContent: true`，用于「不要强制横转竖」） |
| `page-book-spread` | 双页书照片：左右两页 + 书脊阴影 + 轻微倾斜 |
| `page-handwritten` | 手写风格线条页：横线、波浪线、圈画、箭头、笔迹 |

每个页面 8 个变体（`orientation/pages/<pageId>__*.jpg`）：
`rot000/rot090/rot180/rot270`（真实顺时针旋转角）、`lowres`（长边 500）、`lowlight`（压暗+噪声）、`tilt_p3`/`tilt_n3`（±3°）。

`entries[]` 字段：`file, pageId, kind, category('rotation'|'lowres'|'lowlight'|'tilt'), trueRotation,
expectedAppliedRotation, width, height, landscapeContent, uprightFile, tiltDegrees?`。

语义（manifest 的 `semantics` 也写了）：
- `trueRotation`：把**正立**页面顺时针旋转多少度得到该文件；
- `expectedAppliedRotation = (360 - trueRotation) % 360`：把它转回正立需要的顺时针角度，
  即方向算法应输出的 `appliedRotation`；
- `landscapeContent=true` 表示版面本身横排（宽表），**即使文件恰好是横向也不应为了竖排而旋转**；
- 低清/低光/倾斜条目 `trueRotation=0`（不需要方向旋转，只是难度条件）。

`realPages[]`：`math-01/math-02/english-01` 三个真实示例页（缩放长边 900）的 `colorFile` 与 `grayFiles`。

### 4.2 `gray/` —— `.gray` 原始灰度（Track A）

`gray/manifest.json`：**23 条**。格式：`uint8`、单通道、行优先、文件字节数 == `width*height`（0=黑，255=白）。

| 类别 | 内容 |
| --- | --- |
| `synthetic-rotation` | `page-cn-01` / `page-table-landscape` 各 0/90/180/270，450 长边（应用本地检测会再缩到 ≤320，兼作低清场景） |
| `synthetic-lowlight` / `synthetic-tilt` | `page-cn-01` 低光、±3° 倾斜，450 长边 |
| `real-rotation` | `math-01/math-02/english-01` 各 0/90/180/270，长边 900（真实页面测试集） |

`entry` 字段：`file, pageId, kind, category, rotation, expectedAppliedRotation, width, height,
longEdge, landscapeContent, tiltDegrees?, source?`。

读取：

```ts
import { grayManifest, loadGrayFixture } from './helpers';
for (const entry of grayManifest().entries) {
  const gray: Uint8Array = loadGrayFixture(entry); // row-major, length = width*height
  // detectLocalOrientation(gray) 的 best 期望 == entry.expectedAppliedRotation
}
```

### 4.3 `exif/` —— EXIF Orientation 测试图（Track A）

`exif/manifest.json`：`exif-orientation-01.jpg` … `08.jpg`（tag=1..8，360×270，画面有 F/TOP/四角色块），
`entries[]` 含 `exifOrientation, description, mirror, displayRotationClockwise, width, height`。
异常样本 3 个（`extras[]`）：`exif-no-orientation.jpg`、`exif-invalid-tag.jpg`(tag=99)、
`exif-truncated.jpg`(680B，解析必须返回 null 且不抛错)。

> `displayRotationClockwise` 按标准 EXIF 语义：把存储像素顺时针旋转多少度后视觉为正（6/8 → 90/270）。

### 4.4 `real/` —— 真实示例页彩色基准

`real/math-01__color.jpg` 等 3 张（长边 900）。原始来源：`E:\ATLAS\08-示例\示例图片\...`。

### 4.5 `data/` —— 最小 dataRoot

`tests/fixtures/data/03-数据/notebooks/<notebookId>/{images,originals}/...`，即「数据根目录」布局。
供 notebook fixture 里的 `relPath`（形如 `03-数据/notebooks/fixture-math/images/crop-1.jpg`）解析。
页面图 300×400，裁剪图 280×220 等真实尺寸；`fixture-trace/images/crop-missing.jpg` **故意不存在**。

### 4.6 `notebooks/math-fixture.json` —— 20 类公式（Track D / 基线）

完整 `Notebook` JSON，20 道题一一对应 20 类公式：
四则、上下标、分式、根号嵌套、一元二次、多项式、不等式、指数对数、三角、极限、导数微分、
积分（不定+定）、求和连乘、矩阵行列式、方程组、分段函数、多行推导、希腊字母、中英混排、表格公式。

- 每道题 `original` **同时包含** `$...$` LaTeX 与旧式纯文本公式（例：`… $x^{2}+2x+1=0$；旧式写法：x^2 + 2x + 1 = 0。`）；
- `answer/steps/knowledgePoints/formulas` 同时提供 latex 与 plain；
- 12 题 image 指向存在的裁剪图、2 题指向不存在的文件、2 题 image=null（导出时按 `sourceImageId/page` 回退整页图）；
- 3 个笔记小节、3 条画书（2 条带图）；
- `_fixture.formulaClasses` 列出 20 类 id；`_fixture.imageRefs` 说明图片引用构成。

导出示例：

```ts
import { exportNotebookWord } from '../electron/lib/export-word';
import { fixturePath, loadNotebookFixture, makeTempDir } from './helpers';

const notebook = loadNotebookFixture('math-fixture');
const out = await exportNotebookWord(notebook, { dataRoot: fixturePath('data'), outDir: makeTempDir() });
```

### 4.7 `notebooks/trace-fixture.json` —— 6 题 / 13 类截图场景（Track B）

完整 `Notebook` JSON：

- `sourceImages[2]`：300×400 页面 11（标准方向）、原图 300×400 旋转 90° 后标准图 400×300 页面 12；
  含 `originalRelPath/originalWidth/originalHeight/orientation`（v1.4 `OrientationRecord`）。
- `questions[6]`：正常 bbox、缺 bbox、bbox 越界、crop 文件不存在、题号/题干分离、方向快照不一致；
  含 `trace`（完整 `QuestionTrace`）/`cropAttempts`/`screenshotStatus`/`cropStatus`/`cropWarning`。
- `_fixture.pageDefinitions[2]`：每页印刷块 `{id, type:'number'|'stem'|'options'|'formula'|'figure'|'table'|'footer',
  bbox, text, optionCount?}` —— fake VisionAdapter 直接用。
- `_fixture.scenarios[13]`：`normal / missing_bbox / bbox_out_of_range / crop_file_missing /
  number_stem_separated / orientation_mismatch / options_case / complex_formula / figure_table /
  two_column / cross_page / similar_questions / first_miss`，每条给 `questionIds + description`。

### 4.8 `notebooks/scope-fixture.json` —— 标记范围（Track C）

完整 `Notebook` JSON，另有便于直接读取的兼容字段：

- `notebookId`、`questions[6]`：父题 `1.13`、4 个子题 `1.13 (1)..(4)`、相邻题 `1.14`；
  子题含 `parentQuestionId/questionLevel:2/subpart/parentNumber`，bbox 全部归一化 0~1 且子题被父题包含。
- `marks`：1 条示例标记（圈 `(1)`）。
- `markSets[10]`：`{id, description, questionFilter, marks[], expected}`：
  `only-first / only-second / first-two / all-four / parent-label-only / parent-whole /
  parent-exclude-fourth / partial-second-half / boundary-adjacent / no-marks-all`。
  `expected` 是按 `PLAN-v1.4.md §4.2` 推导的参考值（`SELECTED/NOT_SELECTED/INHERITED_SELECTED/UNCERTAIN`），
  阈值实现以 PLAN 为准，可在测试里细化。
- `_fixture.groups`：parent/subparts/adjacent 几何索引。

标记对象字段：`{id, mark_type, bbox, target_number, target_subpart, coverage:'full'|'partial'|'label'}`。

### 4.9 `math/expressions.json` —— 数学转换基线输入

`{schema, expressions:[{id, category, input}]}`，72 条：裸公式、已 `$...$`、中文句子混排、英文句子、
日期/版本号/电话/URL、幂/根号/积分/极限/矩阵 LaTeX 等。`wrapBareMath` / `plainMathToLatex` 基线用。

### 4.10 `models/analysis-raw.json` —— normalize 基线输入

`{schema, raw:{page_number, question_filter, marked_labels, notes[], questions[], highlights[]}}`：
百分数 bbox、非法 bbox、越界 bbox、`mark_type`、`answer_missing`、脏 notes/highlights 等模型真实输出形态。

### 4.11 `baseline/` —— 回归基线（1.3.0 冻结源，v1.4 已按规则升级数字）

| 文件 | 内容 |
| --- | --- |
| `source-1.3.0/` | **1.3.0 未改动源码快照**（export-word.ts / normalize.ts / shared/math.ts / subjects.ts / types.ts）+ `snapshot.json`（sha256），仅用于审计，**不要重新冻结/修改** |
| `word-baseline.json` | Word 导出的 `docx` 统计、fieldLabels、语义 counts、文本残留、`readImageSize` 结果 |
| `math-baseline.json` | 72 条表达式的 `wrapBareMath` / `plainMathToLatex` 快照 + summary |
| `normalize-baseline.json` | `normalizeAnalysis` 投影快照 + `extractJson` 用例结果 |

**当前基线数字 = v1.4 有意识升级后的数字**（2026-12-07：Track D 通过 `--update-baseline` 首次升级，
Track F 集成追加截图状态段落后再次更新；`_meta.baselineKind = "updated-v1.4"`，
`_meta.updateReason` 记录原因与旧→新，`_meta.frozenSource` 指向 1.3.0 冻结源）：

- Word（`math-fixture`，20 题）：`<m:oMath>` **303**、`<m:oMathPara>` 0、`<a:blip>` 图片引用 **22**、
  `word/media` 文件 **5**、`$`/LaTeX/Unicode/`lim(` 文本残留均为 **0**、`bytes≈63488`、
  `documentXmlBytes` 243081、段落 **480**、`Heading2` 标题段落 **21**（20 题 + 1 个「公式转换异常」附录标题）；
  【原题】/【解题步骤】/【答案】/【知识点】/【运用公式】/【解析】标签各 20；
- Track F 集成追加：5 道 unverified 题各新增 1 段「截图状态提示」（paragraphs 475→480、documentXml 240902→243081），
  不影响章节与公式（oMath 303 不变）；
- 数学转换：72 条表达式，`wrapBareMath` 生效 **41** 条，`plainMathToLatex` 返回 null **38** 条；
- normalize：5 题 / 2 小节 / 2 画书（数量与 1.3.0 相同）；1 处 `∫_0^1` 旧 wrap bug
  （`\int_{0^{1}}`）修复为 `\int_{0}^{1}`；
- 其余 1.3.0 硬断言（percent bbox→0~1、越界 clamp、非法 bbox→null、
  `mark_type=circle/highlighter→selectedByMark=true`、stem 字段 `wrapBareMath`）全部保留。

> 1.3.0 旧数字留档（审计用，**不要再冻结回旧值**）：oMath 294、bytes≈63232、headingParagraphs 20、
> wrapChanged 29、plainToLatexNull 39、unicodeMathGlyphs 8、limText 2。
> 升级原因：Track D 统一 OMML 渲染 + 修复旧纯文本数学转换 bug（嵌套 √、定积分上下标、
> 矩阵/分段/方程组、`lim` 英文误判）；Track F 在题目图下追加截图状态提示（v1.4 溯源展示）。

**规则**：`tests/baseline.test.ts` 硬断言 1.3.0 行为。后续 track 有意识改变行为（例如 Track D 统一 OMML 后
OMML 数会变）时：

1. 确认变化符合 `PLAN-v1.4.md` 设计；
2. `& $node scripts/test-all.mjs --update-baseline` 重写基线；
3. 在最终报告注明「基线变更原因 + 旧值 → 新值」。

少量「硬断言」按 v1.4 兼容写法设计（例如独立公式允许出现 `<m:oMathPara>`、附录标题允许追加），
若这些语义也要变，请同步修改 `tests/baseline.test.ts` 对应注释并说明原因。

**复核工具语义（避免误报）**

| 命令 | 行为 |
| --- | --- |
| `node tests/tools/collect-baseline.mjs --verify` | 只校验「冻结源码 sha256」+「基线文件 `_meta` 完整性」；v1.4 升级后仍退出码 0，不会误报数字不一致 |
| `node tests/tools/collect-baseline.mjs --compare-frozen` | 从 1.3.0 冻结源**重算**并与当前基线比较；v1.4 升级后不一致属预期，只警告、退出码 0 |
| `… --compare-frozen --strict` | 同上，但不一致时退出码 1（仅在审计“基线数字是否仍为 1.3.0”时使用） |
| `node scripts/test-all.mjs` | **最终回归以这里为准**：`baseline.test.ts` 比对当前源码与当前基线数字 |

---

## 5. `tests/stubs/electron.ts`

所有测试里的 `import ... from 'electron'` 都会被 esbuild 重定向到该 stub：

- `app`：`getVersion()/getName()/getPath()/getAppPath()/isPackaged=false/whenReady()`；
- `nativeImage`：`createFromPath/createFromBuffer/createFromDataURL/createEmpty` 一律抛
  `ElectronUnavailableError`（信息含「测试环境不可用」）；
- `ipcMain/ipcRenderer/dialog/shell/BrowserWindow`：no-op 或抛错。

因此依赖 `nativeImage` 的模块（`electron/lib/images.ts`、`orientation.ts` 的 Electron 运行时部分等）
**不能**在纯 Node 测试里直接调用；请注入纯函数实现，或使用 `.gray`/合成数据。

---

## 6. 典型用法（按 track）

```ts
// Track A：灰度方向检测
import { grayManifest, loadGrayFixture } from './helpers';
const gray = grayManifest().entries.find((entry) => entry.category === 'real-rotation' && entry.rotation === 90)!;
const { best } = detectLocalOrientation(loadGrayFixture(gray));
t.eq(best, gray.expectedAppliedRotation, '90° 页面应被转回 0°');

// Track B：fake VisionAdapter 用印刷块定义
const doc = loadNotebookFixture('trace-fixture');
const blocks = doc._fixture.pageDefinitions[0].blocks;

// Track C：标记范围用例
const scope = loadNotebookFixture('scope-fixture');
for (const markSet of scope.markSets) {
  // resolveScope(scope.questions, markSet.marks, markSet.questionFilter)
}

// Track D：整份导出 + 解析 DOCX
import { exportNotebookWord } from '../electron/lib/export-word';
import { readDocxXml, countMatches } from './helpers';
const result = await exportNotebookWord(loadNotebookFixture('math-fixture'), {
  dataRoot: fixturePath('data'), outDir: makeTempDir(),
});
const documentXml = readDocxXml(fs.readFileSync(result.path));
t.ok(countMatches(documentXml, /<m:oMath[\s>]/g) > 0, '应输出 OMML');
```

---

## 7. 目录结构

```
tests/
├─ helpers.ts                 # 断言 + fixture/DOCX 工具（TestContext 在这里导出）
├─ baseline-suite.ts          # 基线采集逻辑（当前源码 / 冻结源码共用）
├─ baseline.test.ts           # 回归基线（1.3.0 冻结源 → v1.4 已升级；硬断言 + 快照比对）
├─ infra.test.ts              # 测试基础设施自检（fixture/stub/helpers）
├─ stubs/electron.ts          # electron stub
├─ fixtures/                  # 见第 4 节；由 scripts/make-fixtures.py 生成
├─ tools/collect-baseline.mjs # 从 1.3.0 冻结快照采集/复核基线
└─ reports/test-report.json   # 运行器产物（gitignore）
```

---

## 8. 已知限制

- Windows 专用路径（`E:\ATLAS`）与系统字体；非 Windows 环境可跑测试，但 fixture 需重新生成且字体退化。
- 纯 Node 测试没有 JPEG/PNG 解码器（`readImageHeaderSize` 只解析文件头）；方向算法测试请用 `.gray`。
- `.gray` 是**未压缩**原始数据（规范要求），体积占比最大；增加变体时注意 15MiB 上限（`infra.test.ts` 会失败）。
- 基线中的 `bytes` 记录为 256 字节对齐的近似值：docx 的 `docProps/core.xml` 含当前时间，压缩后字节数可能 ±几字节。
- 并行开发期间 `export-word.ts`/`shared/math.ts` 被修改后，`baseline.test.ts` 会失败（这是设计目的）；
  等对应 track 完成并确认是有意识变更后，用 `--update-baseline` 更新并在报告注明。
