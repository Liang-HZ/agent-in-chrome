// Stagefinch — 终端多选清单（零依赖）
// 交互约定：
//   ↑↓ / kj  移动    空格  勾选/取消    a  全选/全不选
//   回车     确认    Ctrl-C / Esc / q  取消（返回 null，调用方据此中止，不是当成全不选）
// 铁律：非 TTY 一律不进这里。agent 代跑、CI、管道输入时挂在 stdin 上等按键，
// 表现是安装命令永远不返回——比少问一句严重得多。调用方负责判断，这里再兜一层底。
//
// 装的时候本机可能探测到十几家客户端。老做法是逐个 [Y/n] 问一遍——探测到 6 家就
// 卡 6 次，绝大多数人一路回车，中间任何一次手滑就漏装一家还不自知。
// 换成一屏列全、默认全选、回车走人：想全装的人按一次回车，想挑的人上下+空格。
//
// 为什么自己写而不引 inquirer/clack：这个包是 `npx` 拉起来装东西的，多一个依赖就多
// 一份「装之前先下载别人的代码」。而它要的功能只有光标、空格、回车三件事。

import readline from "node:readline";
import { t } from "../mcp/i18n.mjs";

/** 旧版 Windows 终端画不出 ◉/◯，退回纯 ASCII —— 豁牙的方框比朴素的方括号糟 */
function glyphs(platform) {
  return platform === "win32" ? { on: "[x]", off: "[ ]", cur: ">", pad: " " } : { on: "◉", off: "◯", cur: "❯", pad: " " };
}

const ESC = "\x1b";
const DIM = `${ESC}[2m`;
const BOLD = `${ESC}[1m`;
const CYAN = `${ESC}[36m`;
const RESET = `${ESC}[0m`;

/*
 * items: [{ label, note }]，note 是右侧的灰色补充（这里放要改的配置文件路径）
 * 返回被选中项的下标数组；用户主动取消时返回 null。
 */
export async function pickMulti(items, opts = {}) {
  const {
    title = "",
    hint = t("↑↓ 移动　空格 选/不选　a 全选　回车 确认", "↑↓ move  space toggle  a toggle all  enter confirm", opts.lang),
    input = process.stdin,
    output = process.stdout,
    platform = process.platform,
    // 默认全选：多数人跑安装就是想「都给我配上」，让他们按一次回车就完事
    selected = items.map(() => true),
  } = opts;

  if (!items.length) return [];
  // 兜底：非 TTY 不进交互，直接把默认值当作用户的选择
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return items.map((_, i) => i).filter((i) => selected[i]);
  }

  const g = glyphs(platform);
  // 右边那列（配置文件路径）要对齐，否则十几行长短不一的路径看着像一堆碎纸。
  // 宽度按显示宽算：CJK 和全角标点在终端里占两格，用 length 会把中文行算窄一半。
  const width = (s) => [...s].reduce((n, c) => n + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(c) ? 2 : 1), 0);
  const labelW = Math.max(...items.map((it) => width(it.label)));
  const padLabel = (s) => s + " ".repeat(Math.max(0, labelW - width(s)));
  const marks = selected.slice();
  let cur = 0;
  let drawn = 0; // 上一次画了几行，用于覆写

  const render = () => {
    const lines = [];
    if (title) lines.push(title);
    for (let i = 0; i < items.length; i++) {
      const pointer = i === cur ? `${CYAN}${g.cur}${RESET}` : g.pad;
      const box = marks[i] ? `${CYAN}${g.on}${RESET}` : `${DIM}${g.off}${RESET}`;
      const text = items[i].note ? padLabel(items[i].label) : items[i].label;
      const label = i === cur ? `${BOLD}${text}${RESET}` : text;
      const note = items[i].note ? `  ${DIM}${items[i].note}${RESET}` : "";
      lines.push(`  ${pointer} ${box} ${label}${note}`);
    }
    lines.push(`  ${DIM}${hint}${RESET}`);

    // 第一次直接画；之后回到起点原地覆写，不刷屏
    let out = "";
    if (drawn) out += `${ESC}[${drawn}A`;
    for (const l of lines) out += `${ESC}[2K${l}\n`;
    output.write(out);
    drawn = lines.length;
  };

  readline.emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  output.write(`${ESC}[?25l`); // 藏光标：不藏的话它会在覆写时到处乱跳
  const wasPaused = input.isPaused();
  input.resume();

  const cleanup = () => {
    input.removeListener("keypress", onKey);
    try {
      input.setRawMode(!!wasRaw);
    } catch {}
    if (wasPaused) input.pause();
    output.write(`${ESC}[?25h`);
  };

  let done;
  const result = new Promise((r) => (done = r));

  function onKey(str, key = {}) {
    const name = key.name || "";
    if ((key.ctrl && name === "c") || name === "escape" || name === "q") {
      render();
      cleanup();
      done(null);
      return;
    }
    if (name === "up" || name === "k") cur = (cur - 1 + items.length) % items.length;
    else if (name === "down" || name === "j") cur = (cur + 1) % items.length;
    else if (name === "space") marks[cur] = !marks[cur];
    else if (name === "a") {
      const allOn = marks.every(Boolean);
      for (let i = 0; i < marks.length; i++) marks[i] = !allOn;
    } else if (name === "return" || name === "enter") {
      render(); // 把最终勾选状态留在屏幕上，作为「我选了什么」的凭据
      cleanup();
      done(marks.map((m, i) => (m ? i : -1)).filter((i) => i >= 0));
      return;
    } else if (str === " ") {
      // 有些终端不给 key.name，只给字符
      marks[cur] = !marks[cur];
    } else return; // 无关按键：不重绘，免得闪
    render();
  }

  input.on("keypress", onKey);
  render();
  return result;
}
