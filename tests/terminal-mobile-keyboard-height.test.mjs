import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const responsiveCss = readFileSync(new URL("../static/styles-responsive.css", import.meta.url), "utf8");
const navLayoutJs = readFileSync(new URL("../static/terminal-navigation-layout.js", import.meta.url), "utf8");

// 1. CSS 门禁：移动端 .terminal-host 必须优先采用 JS 写入的 --terminal-host-height，
// 不能用 max(var(--terminal-host-height, ...), 60vh) 将 60vh 作为绝对下限强制撑大。
assert.match(
  responsiveCss,
  /\.terminal-host\s*\{[\s\S]*?height:\s*var\(--terminal-host-height,\s*max\(calc\(100dvh\s*-\s*360px\),\s*60vh\)\);/,
  "responsive CSS should use --terminal-host-height directly when set by layout runtime",
);
assert.doesNotMatch(
  responsiveCss,
  /height:\s*max\(var\(--terminal-host-height/,
  "responsive CSS must not wrap --terminal-host-height in max(..., 60vh) which inflates mobile keyboard layout",
);

// 2. JS 逻辑门禁：当键盘激活时，必须取消 60% 视口硬保底，避免在输入法弹出时撑大 6-8 行终端
assert.match(
  navLayoutJs,
  /const keyboardActive =\s*\(typeof terminalNativeKeyboardVisible === "function" && terminalNativeKeyboardVisible\(\)\) \|\|\s*\(Boolean\(window\.visualViewport\) &&\s*Number\.isFinite\(window\.visualViewport\.height\) &&\s*window\.visualViewport\.height > 0 &&\s*window\.visualViewport\.height < window\.innerHeight \* 0\.85\);/,
  "syncTerminalHostHeight should detect active mobile keyboard state from bridge or visualViewport ratio",
);

assert.match(
  navLayoutJs,
  /const minimumHeight = keyboardActive\s*\?\s*0\s*:\s*Math\.round\(Math\.max\(140,\s*window\.innerHeight\s*\*\s*0\.60\)\);/,
  "syncTerminalHostHeight should not enforce 60% viewport floor when the mobile keyboard is up",
);

assert.match(
  navLayoutJs,
  /if\s*\(terminalHost\)\s*\{\s*terminalHost\.style\.minHeight\s*=\s*keyboardActive\s*\?\s*"0px"\s*:\s*"";\s*\}/,
  "syncTerminalHostHeight should clear inline minHeight when keyboard is active to prevent CSS 140px floor overflow",
);

// 3. 静态缓存键校验
assert.match(
  terminalHtml,
  /styles-responsive\.css\?v=[a-zA-Z0-9._-]+/,
  "terminal.html should bump styles-responsive.css cache key",
);
assert.match(
  terminalHtml,
  /terminal-navigation-layout\.js\?v=[a-zA-Z0-9._-]+/,
  "terminal.html should bump terminal-navigation-layout.js cache key",
);

console.log("ok - terminal-mobile-keyboard-height tests passed");
