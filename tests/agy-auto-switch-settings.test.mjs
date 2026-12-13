import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const appJs = readFileSync(new URL("../static/app.js", import.meta.url), "utf8");
const terminalSettingsJs = readFileSync(new URL("../static/terminal-settings.js", import.meta.url), "utf8");
const appSettingsLoadSaveJs = readFileSync(
  new URL("../static/app-settings-load-save.js", import.meta.url),
  "utf8",
);
const appSettingsEventBindingsJs = readFileSync(
  new URL("../static/app-settings-event-bindings.js", import.meta.url),
  "utf8",
);
const settingsCoreLib = readFileSync(
  new URL("../crates/settings_core/src/lib.rs", import.meta.url),
  "utf8",
);
const accountRotationRs = readFileSync(
  new URL("../src/terminal/manager/account_rotation.rs", import.meta.url),
  "utf8",
);

test("settings UI exposes AGY auto-switch toggle and wires state/load/save/reset", () => {
  assert.match(
    indexHtml,
    /id="terminal-agy-auto-switch-enabled-input"[^>]*type="checkbox"[^>]*checked/,
    "settings page should expose AGY auto-switch checkbox checked by default",
  );
  assert.match(
    indexHtml,
    /优先自动切换付费 PRO 账号，付费 PRO 用完后再切换免费 PRO 账号；仅当所有候选账号均不可用时，才识别 reset 时间生成定时任务/,
  );
  assert.match(terminalSettingsJs, /DEFAULT_TERMINAL_AGY_AUTO_SWITCH_ENABLED = true/);
  assert.match(appJs, /terminalAgyAutoSwitchEnabled:\s*DEFAULT_TERMINAL_AGY_AUTO_SWITCH_ENABLED/);
  assert.match(appJs, /terminalAgyAutoSwitchEnabledInputEl\s*=\s*document\.getElementById\(\s*"terminal-agy-auto-switch-enabled-input"/);
  assert.match(
    appSettingsLoadSaveJs,
    /state\.terminalAgyAutoSwitchEnabled\s*=\s*settings\.terminal_agy_auto_switch_enabled\s*!==\s*false/,
  );
  assert.match(
    appSettingsLoadSaveJs,
    /terminal_agy_auto_switch_enabled:\s*nextTerminalAgyAutoSwitchEnabled/,
  );
  assert.match(
    appSettingsEventBindingsJs,
    /terminalAgyAutoSwitchEnabledInputEl\?\.checked\s*!==\s*false/,
  );
  assert.match(
    appSettingsEventBindingsJs,
    /terminalAgyAutoSwitchEnabledInputEl\.checked\s*=\s*DEFAULT_TERMINAL_AGY_AUTO_SWITCH_ENABLED/,
  );
});

test("backend settings and AGY rotation suppress reset-time schedule until all accounts fail", () => {
  assert.match(settingsCoreLib, /pub const DEFAULT_TERMINAL_AGY_AUTO_SWITCH_ENABLED: bool = true;/);
  assert.match(accountRotationRs, /!a\["isPaid"\]\.as_bool\(\)\.unwrap_or\(false\)/);
  assert.match(accountRotationRs, /fn suppress_deferred_reset_times/);
  assert.match(accountRotationRs, /fn mark_all_exhausted/);
});
