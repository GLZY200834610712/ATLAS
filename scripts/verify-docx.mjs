#!/usr/bin/env node
/**
 * ATLAS · DOCX 公式校验 CLI（v1.4 Track D）
 *
 * 用法：
 *   node scripts/verify-docx.mjs <docx路径>
 *   node scripts/verify-docx.mjs <docx路径> --expected <expectation.json>
 *   node scripts/verify-docx.mjs <docx路径> --json-out <report.json>
 *
 * 输出 JSON 摘要到 stdout；校验失败（残留 / 数量不一致）时退出码为 1。
 *
 * 依赖：electron/lib/docx-verify.ts（纯 Node，直接用当前 Node 的类型擦除加载）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function printHelp() {
  console.log(`ATLAS DOCX 公式校验

用法：
  node scripts/verify-docx.mjs <docx路径> [--expected <expectation.json>] [--json-out <report.json>]

说明：
  - 统计 Word 原生公式（<m:oMath>）、独立段落公式、文本节点里的 $ / LaTeX / Unicode 公式残留；
  - --expected 传入与 Math IR 对齐的 {formulas, rendered, degraded, issues} 期望值；
  - 校验失败退出码 = 1，成功 = 0，参数/读取错误 = 2。`);
}

function parseArgs(argv) {
  const options = { docx: '', expected: '', jsonOut: '', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--expected') {
      options.expected = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (arg === '--json-out') {
      options.jsonOut = argv[index + 1] ?? '';
      index += 1;
      continue;
    }
    if (!options.docx) options.docx = arg;
  }
  return options;
}

async function loadVerifier() {
  const modulePath = path.join(ROOT, 'electron', 'lib', 'docx-verify.ts');
  return import(pathToFileURL(modulePath).href);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.docx) {
    printHelp();
    process.exitCode = options.help ? 0 : 2;
    return;
  }
  const docxPath = path.resolve(options.docx);
  if (!fs.existsSync(docxPath)) {
    console.error(`[verify-docx] 文件不存在：${docxPath}`);
    process.exitCode = 2;
    return;
  }

  let expected;
  if (options.expected) {
    try {
      expected = JSON.parse(fs.readFileSync(path.resolve(options.expected), 'utf8'));
      if (expected && typeof expected === 'object' && expected.math && typeof expected.math === 'object') {
        expected = expected.math;
      }
    } catch (error) {
      console.error(`[verify-docx] 无法读取期望文件 ${options.expected}：${String(error)}`);
      process.exitCode = 2;
      return;
    }
  }

  let verifyDocxFile;
  try {
    ({ verifyDocxFile } = await loadVerifier());
  } catch (error) {
    console.error(`[verify-docx] 无法加载 electron/lib/docx-verify.ts：${String(error)}`);
    console.error('  需要 Node >= 22.18（原生 TypeScript 类型擦除）或先运行 node scripts/build-electron.mjs');
    process.exitCode = 2;
    return;
  }

  const result = verifyDocxFile(docxPath, expected);
  const summary = {
    file: docxPath,
    bytes: fs.statSync(docxPath).size,
    ...result,
  };
  console.log(JSON.stringify(summary, null, 2));

  if (options.jsonOut) {
    try {
      fs.writeFileSync(path.resolve(options.jsonOut), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    } catch (error) {
      console.error(`[verify-docx] 写报告失败：${String(error)}`);
    }
  }
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error) => {
  console.error('[verify-docx] 运行异常：', error);
  process.exitCode = 2;
});
