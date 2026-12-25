#!/usr/bin/env node
// 打商店上传包：复制 extension/ → 删掉 manifest.json 的 key 字段 → zip。
//
//   node scripts/pack-store.mjs   →  dist/agent-in-chrome-store.zip
//
// 为什么必须走脚本而不是手打 zip：商店**首次上传**时 manifest 里带 `key`
// 会被直接拒收（"key field not allowed in manifest"）。`key` 是给「加载已解压」
// 固定开发版 ID 用的，商店不接受你自带身份——它首次上传时用自己的密钥重新
// 签名并分配 ID。靠人手动记得删 key 迟早会漏，所以固化成脚本。
//
// 注意：**不要**反过来把商店的 key 抄回 extension/manifest.json——
// pack-crx.mjs 用 ext-key.pem 签 CRX，CRX 的 ID 由签名密钥决定，manifest 里
// 声明另一个 key 会和 CRX 签名冲突，--with-crx 那条路会直接废掉。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zipDir } from "./zip.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = path.join(ROOT, "extension");
const OUT_DIR = path.join(ROOT, "dist");
const OUT = path.join(OUT_DIR, "agent-in-chrome-store.zip");

// 1) 复制到临时目录（不动源码树）
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "aic-store-"));
fs.cpSync(EXT_DIR, stage, { recursive: true });

// 2) 删 key
const manifestPath = path.join(stage, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (!manifest.key) {
  console.log("提示：manifest.json 本来就没有 key 字段");
} else {
  delete manifest.key;
}
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

// 3) zip（-X 去掉 macOS 扩展属性，保持干净可复现，和 pack-crx.mjs 同款）
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.rmSync(OUT, { force: true });
zipDir(OUT, { cwd: stage });
fs.rmSync(stage, { recursive: true, force: true });

console.log(`商店上传包：${OUT}（版本 ${manifest.version}，已去除 key）`);
