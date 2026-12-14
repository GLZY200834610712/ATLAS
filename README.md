# ATLAS

> 记录所见，构建所知。

ATLAS 是一个本地优先的 Windows 学习工具：把教材、练习册、试卷和手写笔记的照片，整理成可检索的结构化笔记、题目解析、思维导图与 Word 学习报告。

![ATLAS](docs/screenshots/brand-splash.png)

## 下载即用（Windows x64）

无需安装 Node.js，下载压缩包后解压即可使用：

**[下载 ATLAS v1.7.1 Windows 免安装版](https://github.com/GLZY200834610712/ATLAS/releases/download/v1.7.1/ATLAS-v1.7.1-win-x64.zip)**

1. 解压 ZIP，进入 `ATLAS` 文件夹；
2. 双击 `ATLAS.exe`；
3. 首次启动会在该文件夹内自动创建数据目录，笔记、图片、配置和日志都保存在本地；
4. Word 报告功能需要本机安装 Microsoft Word；
5. API Key 需在 ATLAS「设置」中自行填写，不会随安装包分发。

> ZIP SHA256：`7A23EB65B70D25669F3C28595F0BAE8A1114A921103B5D1A47F4D8C08152D062`

## 功能

- **拍照即笔记**：导入照片，识别笔记精要、题目、答案、公式与画书摘录
- **题目识别码**：每道题生成稳定的 `ATL-XXXXXXXXXXXX`，可在软件内反查原图、题目、公式、截图与时间
- **题型分类**：选择题 / 填空题 / 计算题 / 解答题；复用已有识别结果，不重复 OCR；同一父题的小题成组归类；无法判断时可人工确认
- **题型分类报告**：数学笔记「生成报告」可选递进报告或题型分类报告；按题型分章、同型集中，保留原图、答案、步骤、解析、知识点、公式、页码、题号与识别码
- **自主练习试卷**：独立「试卷模式」入口与独立排版；每题含原图、识别文字、来源页码、原始题号、唯一识别码与自适应答题区；不输出答案、解析、步骤、知识点（白名单构造 + OCR 文本清洗）
- **截图恢复**：定位校验、人工确认、人工框选、重新获取原题截图
- **Word 报告**：品牌化封面、页眉页脚、楷体加粗正文、双列元数据与真实报告页数
- **三种文档封面**：`STUDY REPORT` / `CATEGORIZED REPORT` / `PRACTICE PAPER`，底部宣传语统一为「無限進步」
- **v1.7.1 修复**：递进报告不再显示无效的题型人工确认区；数学笔记不能从笔记库卡片快捷导出绕过报告方式选择（非数学保留）；试卷白名单补充 `questionTypeSource`；`sanitizeExamText` 减少对题干行的误伤
- **公式**：Word 原生 OMML；多段混合公式自动拆分修复
- **学习校准**：根据人工纠正的截图框，学习偏移并应用到后续识别
- **思维导图**：从笔记内容生成可编辑思维导图，导出 PNG/SVG
- **任务中心与调度**：API 并发/重试/断点恢复、任务进度卡片、开屏与全局状态
- **开源品牌资源**：`assets/brand/` 提供 SVG/PNG 资源与同一母版的开屏素材

## 技术栈

- Electron 38 + React 19 + TypeScript
- Vite（渲染层）+ esbuild（主进程）
- `docx`（Word 导出）、`katex`（公式渲染）
- 无云端账号体系；API Key 使用 Electron `safeStorage` 本机保存

## 开发

```bash
pnpm install
pnpm dev:web      # 渲染层开发服务
pnpm start        # 启动 Electron（使用本地构建）
pnpm build        # 构建渲染层与主进程
node scripts/test-all.mjs   # 运行测试
```

主进程构建产物在 `build/`，渲染层在 `dist/`；两者都是生成目录，不提交到 Git。

### 打包

打包脚本默认指向作者本机的 `E:\ATLAS` 路径和本地 Electron 缓存，建议按环境修改：

- `scripts/package-app.mjs` 中的输出目录、Electron 版本/缓存目录
- `scripts/build-electron.mjs`、`scripts/run-electron.mjs`

## 目录

```text
electron/        Electron 主进程、IPC、Word 导出、识别/截图/校准
shared/          前后端共享类型、IPC 协议、数学与层级工具
                 └ shared/question-type.ts：题型分类/题组成组/分类选择计划（报告与试卷共用）
src/             React 渲染层（页面、组件、状态、样式）
assets/          应用图标与品牌资源
tests/           单元/集成测试与 fixture
scripts/         构建、打包、验收/冒烟脚本
assets/brand/    品牌母版与导出资源
```

## 数学题型分类与练习试卷（v1.7.0）

数学笔记提供三种文档生成能力，共享同一套题目数据、题型分类与唯一识别码：

1. **递进报告**：原有按页码/题号递进的完整报告（除封面宣传语改为「無限進步」外行为不变）；
2. **题型分类报告**：选择选择题/填空题/计算题/解答题（可多选/全选），按题型分章集中呈现，保留全部答案侧信息；
3. **自主练习试卷**：独立排版、按题型分章，只含题目本身与答题区，适合打印练习。

分类规则与题组成组逻辑集中在 `shared/question-type.ts`，主进程导出与渲染层计数共用同一函数；旧数据没有 `questionType` 字段也可直接生成三种文档。完整实现与验收见 `E:\ATLAS\09-技术文档\28-题型分类与练习试卷-v1.7.md`。

## 数据与隐私

- 本仓库**不包含**用户的 `03-数据` 笔记目录、识别照片、API Key、日志或本地学习数据；
- API Key 只保存在本机安全存储中；
- 测试 fixture 使用示例/测试页面，不包含用户笔记；
- 仓库中的截图仅展示界面与品牌效果。

## License

MIT，见 [LICENSE](LICENSE)。


