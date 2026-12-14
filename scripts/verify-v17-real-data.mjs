/**
 * ATLAS v1.7.0 · 真实数学数据端到端验收（runner）
 *
 * 用法：
 *   $node scripts/verify-v17-real-data.mjs
 *
 * 用 esbuild 把 `scripts/verify-v17-real-data-entry.ts` 打包成 CJS 后运行：
 * - 读取真实 notebook.json（只读）；
 * - 生成递进报告 / 题型分类报告（3 种组合）/ 自主练习试卷（2 种组合）；
 * - 解析生成的 docx（zip + XML），逐项验证分类、信息完整性、答案隔离、识别码互通；
 * - 输出证据 JSON 到 `09-技术文档/验收v1.7/real-data-evidence.json`。
 *
 * 环境变量（可选）：
 *   V17_NOTEBOOK_JSON / V17_DATA_ROOT / V17_OUT_DIR / V17_EVIDENCE
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUILD_DIR = path.join(ROOT, '.test-build', 'verify-v17');
const ENTRY = path.join(HERE, 'verify-v17-real-data-entry.ts');
const BUNDLE = path.join(BUILD_DIR, 'verify-v17-real-data.cjs');

const notebookJson =
  process.env.V17_NOTEBOOK_JSON ||
  'E:\\ATLAS\\03-数据\\notebooks\\c0a9c44b-c15d-4124-ab50-cec527a96a70\\notebook.json';
const dataRoot = process.env.V17_DATA_ROOT || 'E:\\ATLAS';
const outDir = process.env.V17_OUT_DIR || 'E:\\ATLAS\\04-输出\\Word\\v1.7验收';
const evidence =
  process.env.V17_EVIDENCE || 'E:\\ATLAS\\09-技术文档\\验收v1.7\\real-data-evidence.json';

if (!fs.existsSync(notebookJson)) {
  console.error(`[verify-v17] 找不到真实数据：${notebookJson}`);
  process.exit(2);
}

fs.mkdirSync(BUILD_DIR, { recursive: true });
await esbuild.build({
  entryPoints: [ENTRY],
  outfile: BUNDLE,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: 'inline',
  logLevel: 'warning',
  absWorkingDir: ROOT,
  define: { 'process.env.NODE_ENV': '"test"' },
});

const child = spawnSync(process.execPath, [BUNDLE], {
  cwd: ROOT,
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '',
    ATLAS_HOME: '',
    V17_NOTEBOOK_JSON: notebookJson,
    V17_DATA_ROOT: dataRoot,
    V17_OUT_DIR: outDir,
    V17_EVIDENCE: evidence,
  },
});

if (child.error) {
  console.error('[verify-v17] 运行失败：', child.error);
  process.exit(1);
}
process.exitCode = typeof child.status === 'number' ? child.status : 1;
