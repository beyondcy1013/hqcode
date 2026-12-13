import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const terminalStyles = readFileSync(new URL("../static/styles-terminal.css", import.meta.url), "utf8");
const mobileKeysJs = readFileSync(new URL("../static/terminal-mobile-keys.js", import.meta.url), "utf8");

// 1. CSS 门禁：快捷弹出菜单不能被 360px 或 72vh 硬编码写死，必须允许铺满屏幕可用高度
assert.doesNotMatch(
  terminalStyles,
  /\.terminal-slash-command-menu[\s\S]*?max-height:\s*min\(72vh,\s*360px\)/,
  "terminal-slash-command-menu must not have a hardcoded 360px / 72vh cap",
);

assert.match(
  terminalStyles,
  /\.terminal-slash-command-menu\s*\{[\s\S]*?max-height:\s*calc\(100vh - 16px\);[\s\S]*?max-height:\s*calc\(100dvh - 16px\);[\s\S]*?overflow-y:\s*auto;/,
  "terminal-slash-command-menu should allow up to full viewport height (calc(100dvh - 16px)) with scroll fallback",
);

// 2. JS 逻辑门禁：动态计算屏幕可用高度，只要没有超过屏幕则全部展开；超出时才限制在可用范围内
assert.match(
  mobileKeysJs,
  /function positionTerminalSlashCommandMenu\(\)\s*\{[\s\S]*?availableAbove\s*=\s*Math\.max\(0,\s*triggerRect\.top\s*-\s*14\);[\s\S]*?availableBelow\s*=\s*Math\.max\(0,\s*viewportHeight\s*-\s*triggerRect\.bottom\s*-\s*14\);/,
  "positionTerminalSlashCommandMenu should calculate available height above and below trigger",
);

assert.match(
  mobileKeysJs,
  /if\s*\(!currentMaxHeight\s*\|\|\s*currentMaxHeight\s*>\s*availableHeight\)\s*\{[\s\S]*?terminalSlashCommandMenuEl\.style\.removeProperty\("max-height"\);[\s\S]*?naturalHeight\s*>\s*availableHeight[\s\S]*?terminalSlashCommandMenuEl\.style\.maxHeight\s*=\s*`\$\{Math\.floor\(availableHeight\)\}px`;/,
  "positionTerminalSlashCommandMenu should unconstrain maxHeight when menu fits, and only clamp when exceeding available screen height",
);

assert.match(
  mobileKeysJs,
  /function setTerminalSlashCommandMenuExpanded\(expanded[\s\S]*?terminalSlashCommandMenuEl\.style\.removeProperty\("max-height"\);/,
  "setTerminalSlashCommandMenuExpanded should clean up inline max-height on menu close",
);

// 3. 静态缓存键校验
assert.match(
  terminalHtml,
  /styles-terminal\.css\?v=[a-zA-Z0-9._-]+/,
  "terminal.html should bump styles-terminal.css cache key",
);
assert.match(
  terminalHtml,
  /terminal-mobile-keys\.js\?v=[a-zA-Z0-9._-]+/,
  "terminal.html should bump terminal-mobile-keys.js cache key",
);

// 4. 终端工具菜单宽度校验：降一半至 140px
assert.match(
  terminalStyles,
  /\.terminal-tools-menu-with-tools:has\(#terminal-tool-menu:not\(\[hidden\]\)\)\s*\{[\s\S]*?width:\s*min\(140px,\s*calc\(100vw - 16px\)\);/,
  "terminal-tools-menu width should be reduced by half to 140px",
);

// 4. 纯函数几何推导模拟测试
function simulatePosition({ triggerTop, triggerBottom, viewportHeight, naturalHeight, explicitMaxHeight = "" }) {
  const availableAbove = Math.max(0, triggerTop - 14);
  const availableBelow = Math.max(0, viewportHeight - triggerBottom - 14);
  const placeAbove = availableAbove >= availableBelow;
  const availableHeight = placeAbove ? availableAbove : availableBelow;

  let appliedMaxHeight = explicitMaxHeight;
  const currentMaxHeight = parseFloat(explicitMaxHeight);
  if (!currentMaxHeight || currentMaxHeight > availableHeight) {
    appliedMaxHeight = "";
    if (naturalHeight > availableHeight) {
      appliedMaxHeight = `${Math.floor(availableHeight)}px`;
    }
  }

  const effectiveHeight = appliedMaxHeight ? parseFloat(appliedMaxHeight) : naturalHeight;
  const top = placeAbove
    ? Math.max(8, triggerTop - effectiveHeight - 6)
    : Math.min(viewportHeight - effectiveHeight - 8, triggerBottom + 6);

  return { placeAbove, availableHeight, appliedMaxHeight, effectiveHeight, top };
}

// 场景 A：15个命令（约445px），800px 屏幕，未超出可用高度（746px）
const fitResult = simulatePosition({
  triggerTop: 760,
  triggerBottom: 794,
  viewportHeight: 800,
  naturalHeight: 445,
});
assert.equal(fitResult.appliedMaxHeight, "", "没有超过屏幕时，不限制高度（全部弹出来）");
assert.equal(fitResult.effectiveHeight, 445, "全部命令高度直接展现");
assert.equal(fitResult.top, 760 - 445 - 6, "定位在触发按钮正上方且不超出屏幕");
assert.ok(fitResult.top >= 8, "顶部不超出视口");

// 场景 B：40个命令（约1200px），800px 屏幕，超出可用高度（746px）
const overflowResult = simulatePosition({
  triggerTop: 760,
  triggerBottom: 794,
  viewportHeight: 800,
  naturalHeight: 1200,
});
assert.equal(overflowResult.appliedMaxHeight, "746px", "超过屏幕时，限制在屏幕最大可用高度");
assert.equal(overflowResult.effectiveHeight, 746, "限制为可用高度");
assert.equal(overflowResult.top, 8, "顶部紧贴上边界8px");
assert.ok(overflowResult.top + overflowResult.effectiveHeight <= 760, "底部不遮挡触发按钮");

// 场景 C：小屏幕/横屏模式（高度320px）
const smallResult = simulatePosition({
  triggerTop: 270,
  triggerBottom: 304,
  viewportHeight: 320,
  naturalHeight: 445,
});
assert.equal(smallResult.appliedMaxHeight, "256px", "小屏超限时自适应收缩到可用高度");
assert.equal(smallResult.top, 8, "顶部保持在安全边界");

console.log("All quick-menu height assertions passed successfully!");
