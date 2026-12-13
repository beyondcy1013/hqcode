import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const activity = require("../static/terminal-session-activity.js");

const terminalJs = readFileSync(
  new URL("../static/terminal-session-activity.js", import.meta.url),
  "utf8",
);
const renderJs = readFileSync(
  new URL("../static/terminal-session-render.js", import.meta.url),
  "utf8",
);
const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const appHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");

assert.match(
  terminalJs,
  /const TERMINAL_MODEL_PEAK_WINDOWS = Object\.freeze\(\{[\s\S]*glm: "14:00-18:00"[\s\S]*deepseek_weekday: \["09:00-12:00", "14:00-18:00"\][\s\S]*\}\)/,
  "model peak windows should default GLM to 14-18 and DeepSeek to weekday 9-12 and 14-18",
);

assert.match(
  terminalJs,
  /function terminalSessionInModelPeakWindow\(session[\s\S]*terminalModelPeakFamily\(session\)[\s\S]*return false/,
  "terminal peak detection should use the backend model family and never mark unknown models",
);

assert.match(
  terminalJs,
  /function terminalModelPeakTransitionKey\(sessions\)[\s\S]*terminalModelPeakFamily\(session\)/,
  "peak-entry toast state should be keyed by terminal and current model family",
);

assert.match(
  renderJs,
  /peak: sharedTerminalSessionInModelPeakWindow\(session\)/,
  "terminal dropdown entries should carry backend-detected peak metadata",
);

assert.match(
  renderJs,
  /option\.classList\.toggle\("session-option-peak", Boolean\(entry\.peak\)\)/,
  "terminal dropdown options should turn red when the terminal model is in its peak window",
);

assert.match(
  renderJs,
  /syncTerminalModelPeakToasts\(sessions\)/,
  "terminal session rendering should evaluate model-peak toast transitions",
);

assert.match(
  terminalHtml,
  /terminal-session-activity\.js\?v=[a-zA-Z0-9._-]+/,
  "terminal peak helper should get a fresh cache-busting version",
);
assert.match(
  terminalHtml,
  /terminal-session-render\.js\?v=[a-zA-Z0-9._-]+/,
  "terminal peak renderer should get a fresh cache-busting version",
);

assert.match(
  appHtml,
  /terminal-session-activity\.js\?v=[a-zA-Z0-9._-]+/,
  "home peak helper should get a fresh cache-busting version",
);
assert.match(
  appHtml,
  /terminal-session-render\.js\?v=[a-zA-Z0-9._-]+/,
  "home peak renderer should get a fresh cache-busting version",
);

const glmSession = { model_family: "glm" };
const deepseekSession = { model_family: "deepseek" };
const unknownSession = { model_family: "codex" };

// 周一北京时间 10:00 (2026-12-14T02:00:00Z): DeepSeek 高峰、GLM 非高峰
assert.equal(activity.terminalSessionInModelPeakWindow(deepseekSession, new Date("2026-12-14T02:00:00Z")), true);
assert.equal(activity.terminalSessionInModelPeakWindow(glmSession, new Date("2026-12-14T02:00:00Z")), false);

// 周一北京时间 14:00 (2026-12-14T06:00:00Z): DeepSeek 与 GLM 均处于高峰
assert.equal(activity.terminalSessionInModelPeakWindow(deepseekSession, new Date("2026-12-14T06:00:00Z")), true);
assert.equal(activity.terminalSessionInModelPeakWindow(glmSession, new Date("2026-12-14T06:00:00Z")), true);

// 周一北京时间 18:00 (2026-12-14T10:00:00Z): 半开区间结束即离开高峰
assert.equal(activity.terminalSessionInModelPeakWindow(deepseekSession, new Date("2026-12-14T10:00:00Z")), false);
assert.equal(activity.terminalSessionInModelPeakWindow(glmSession, new Date("2026-12-14T10:00:00Z")), false);

// 周日 UTC 18:00 = 北京时间周一 02:00 (2026-12-13T18:00:00Z): 跨 UTC 零点按北京时间判定非高峰
assert.equal(activity.terminalSessionInModelPeakWindow(deepseekSession, new Date("2026-12-13T18:00:00Z")), false);
assert.equal(activity.terminalSessionInModelPeakWindow(glmSession, new Date("2026-12-13T18:00:00Z")), false);

// 周六北京时间 15:00 (2026-12-12T07:00:00Z) 与周五夜间 UTC 17:00 = 北京周六 01:00: 周末全天均为非高峰
assert.equal(activity.terminalSessionInModelPeakWindow(deepseekSession, new Date("2026-12-12T07:00:00Z")), false);
assert.equal(activity.terminalSessionInModelPeakWindow(glmSession, new Date("2026-12-12T07:00:00Z")), false);
assert.equal(activity.terminalSessionInModelPeakWindow(deepseekSession, new Date("2026-12-11T17:00:00Z")), false);
assert.equal(activity.terminalSessionInModelPeakWindow(glmSession, new Date("2026-12-11T17:00:00Z")), false);

// 未知模型始终返回 false
assert.equal(activity.terminalSessionInModelPeakWindow(unknownSession, new Date("2026-12-14T06:00:00Z")), false);
