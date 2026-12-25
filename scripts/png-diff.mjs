// 零依赖 PNG 解码 + 像素级比对。
//
// 为什么仓库里要有这个：交接简报里那条方法论——**别停在「字节数不一样」，
// 解码成像素看包围盒**。「差 4~144 字节」看不出任何东西；解出来是
// 「右边缘一条 14px 宽的竖条」（overlay 滚动条淡出）还是「四个圆角上各两个像素」
// （caret 闪烁引起的局部重绘），是谁一目了然。
//
// 用途是**给断言失败时自动留现场**，不是用来放宽判据：截图那几条断言仍然是
// 字节相等，而且 0.25.1 起它是可达的（截图时会关掉焦点模拟，页面里根本没有
// 文本光标，也就没有它闪烁引起的噪声——见 extension/sw.js 里 cdpPrepareScreenshot
// 上方那段结案注释）。下次它再红，报错里就直接带着「差几个像素、在哪个包围盒」，
// 不用再从头搭一套工具去量。

import zlib from "node:zlib";

/** 解 8bit 灰度/RGB/RGBA 的 PNG（Chrome 的 Page.captureScreenshot 出的就是这种） */
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("不是 PNG");
  let off = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`只支持 8bit，这张是 ${bitDepth}bit`);
  if (interlace) throw new Error("不支持隔行扫描的 PNG");
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`不支持的颜色类型 ${colorType}（调色板 PNG 没做）`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(h * stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[pos++];
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= channels ? prev[i - channels] : 0;
      const x = line[i];
      switch (filter) {
        case 0: cur[i] = x; break;
        case 1: cur[i] = (x + a) & 255; break;
        case 2: cur[i] = (x + b) & 255; break;
        case 3: cur[i] = (x + ((a + b) >> 1)) & 255; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          cur[i] = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
          break;
        }
        default: throw new Error(`未知的 PNG filter ${filter}`);
      }
    }
  }
  return { w, h, channels, data: out };
}

/**
 * 逐像素比两张图。
 * @returns {{same, pixels, maxDelta, box, hotRows, note}} pixels=有差异的像素个数，
 *          maxDelta=单通道最大差值，box=差异包围盒，hotRows=差异最集中的几行
 */
export function diffPng(bufA, bufB) {
  const A = decodePng(bufA), B = decodePng(bufB);
  if (A.w !== B.w || A.h !== B.h)
    return { same: false, note: `尺寸都不一样：${A.w}×${A.h} vs ${B.w}×${B.h}`, pixels: Infinity, maxDelta: 255, box: null, hotRows: [] };
  const ch = Math.min(A.channels, B.channels);
  let pixels = 0, maxDelta = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  const rows = new Map();
  for (let y = 0; y < A.h; y++) {
    for (let x = 0; x < A.w; x++) {
      const ia = (y * A.w + x) * A.channels;
      const ib = (y * B.w + x) * B.channels;
      let d = 0;
      for (let c = 0; c < ch; c++) d = Math.max(d, Math.abs(A.data[ia + c] - B.data[ib + c]));
      if (!d) continue;
      pixels++;
      if (d > maxDelta) maxDelta = d;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
      rows.set(y, (rows.get(y) || 0) + 1);
    }
  }
  return {
    same: pixels === 0,
    pixels,
    maxDelta,
    box: pixels ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null,
    hotRows: [...rows.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([y, c]) => `y=${y}(${c}px)`),
    note: `${A.w}×${A.h}`,
  };
}

/** 给断言失败时用的一行现场描述 */
export function diffNote(bufA, bufB) {
  try {
    const d = diffPng(bufA, bufB);
    if (d.same) return "像素级完全一致（那就是别的地方不一样，比如 PNG 编码）";
    return `差 ${d.pixels} 个像素、单通道最大差 ${d.maxDelta}，包围盒 ${JSON.stringify(d.box)}，最集中的行 ${d.hotRows.join(" ")}`;
  } catch (e) {
    return `解码失败：${e.message}`;
  }
}
