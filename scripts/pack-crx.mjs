#!/usr/bin/env node
// 用 ext-key.pem 把 extension/ 打成签名的 CRX3。
//   node scripts/pack-crx.mjs   →  dist/agent-in-chrome.crx
//
// 私钥查找顺序：
//   1. 环境变量 STAGEFINCH_EXT_KEY
//   2. ~/.config/stagefinch/ext-key.pem
//   3. 仓库根目录 ext-key.pem
// 私钥缺失直接退出码 1，不产出半成品。
// CRX3 结构：
//   "Cr24" | uint32le(3) | uint32le(headerLen) | CrxFileHeader(protobuf) | zip
// 签名覆盖的字节是：
//   "CRX3 SignedData\0" | uint32le(len(signedHeaderData)) | signedHeaderData | zip
//
// 为什么要这个：macOS 上 Chrome 支持通过 External Extensions 目录里的
// external_crx 直接装本地 CRX（实测有效），
// 于是就不用让人去开发者模式里点「加载已解压」了。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { zipDir } from "./zip.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT_DIR = path.join(ROOT, "extension");
const OUT_DIR = path.join(ROOT, "dist");
const OUT = path.join(OUT_DIR, "agent-in-chrome.crx");

export function extKeyCandidates({ env = process.env, home = os.homedir(), root = ROOT } = {}) {
  const list = [];
  if (env.STAGEFINCH_EXT_KEY && env.STAGEFINCH_EXT_KEY.trim()) {
    list.push(path.resolve(env.STAGEFINCH_EXT_KEY.trim()));
  }
  list.push(path.join(home, ".config", "stagefinch", "ext-key.pem"));
  list.push(path.join(root, "ext-key.pem"));
  return [...new Set(list)];
}

export function resolveExtKey(opts = {}) {
  return extKeyCandidates(opts).find((p) => fs.existsSync(p)) || null;
}

// ---------------------------------------------------------------- protobuf

function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}
/** 长度分隔字段（wire type 2） */
function field(num, payload) {
  return Buffer.concat([varint((num << 3) | 2), varint(payload.length), payload]);
}

// -------------------------------------------------------------------- 打包

function main() {
  const KEY = resolveExtKey();
  if (!KEY) {
    const tried = extKeyCandidates();
    console.error("找不到签名私钥 ext-key.pem，已依次检查：");
    for (const p of tried) console.error(`  - ${p}`);
    console.error("可将私钥放在 ~/.config/stagefinch/ext-key.pem，或设置 STAGEFINCH_EXT_KEY=<私钥路径>。");
    process.exit(1);
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const version = JSON.parse(fs.readFileSync(path.join(EXT_DIR, "manifest.json"), "utf8")).version;

  // 1) 打 zip（-X 去掉 macOS 的扩展属性，保持干净可复现）
  const zipPath = path.join(OUT_DIR, "extension.zip");
  fs.rmSync(zipPath, { force: true });
  zipDir(zipPath, { cwd: EXT_DIR });
  const zip = fs.readFileSync(zipPath);

  // 2) 公钥 DER 与扩展 ID
  const pubDer = crypto.createPublicKey(fs.readFileSync(KEY)).export({ type: "spki", format: "der" });
  const digest = crypto.createHash("sha256").update(pubDer).digest();
  const crxId = digest.subarray(0, 16);
  const extId = [...crxId]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .split("")
    .map((c) => String.fromCharCode(c.charCodeAt(0) + (c >= "0" && c <= "9" ? 49 : 10)))
    .join("");

  // 3) SignedData{ crx_id }
  const signedHeaderData = field(1, crxId);

  // 4) 签名
  const lenLE = Buffer.alloc(4);
  lenLE.writeUInt32LE(signedHeaderData.length, 0);
  const payload = Buffer.concat([Buffer.from("CRX3 SignedData\0", "binary"), lenLE, signedHeaderData, zip]);
  const signature = crypto.sign("sha256", payload, {
    key: fs.readFileSync(KEY),
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });

  // 5) CrxFileHeader{ sha256_with_rsa[0]={public_key,signature}, signed_header_data }
  const proof = Buffer.concat([field(1, pubDer), field(2, signature)]);
  const header = Buffer.concat([field(2, proof), field(10000, signedHeaderData)]);

  // 6) 拼 CRX
  const magic = Buffer.from("Cr24", "binary");
  const ver = Buffer.alloc(4);
  ver.writeUInt32LE(3, 0);
  const hlen = Buffer.alloc(4);
  hlen.writeUInt32LE(header.length, 0);
  fs.writeFileSync(OUT, Buffer.concat([magic, ver, hlen, header, zip]));
  fs.rmSync(zipPath, { force: true });

  console.log(`打包完成  ${OUT}`);
  console.log(`  私钥    ${KEY}`);
  console.log(`  版本    ${version}`);
  console.log(`  扩展 ID ${extId}`);
  console.log(`  大小    ${(fs.statSync(OUT).size / 1024).toFixed(1)} KB`);
}

function isMainModule(metaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) main();
