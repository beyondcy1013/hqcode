import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const iconsJs = readFileSync(new URL("../static/workspace-project-icons.js", import.meta.url), "utf8");
const appHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const browserJs = readFileSync(new URL("../static/app-workspace-browser.js", import.meta.url), "utf8");
const terminalRenderJs = readFileSync(new URL("../static/terminal-session-render.js", import.meta.url), "utf8");
const workspaceRoutesRs = readFileSync(new URL("../src/routes/workspace.rs", import.meta.url), "utf8");
const settingsLoadSaveJs = readFileSync(new URL("../static/app-settings-load-save.js", import.meta.url), "utf8");
const stylesBaseCss = readFileSync(new URL("../static/styles-base.css", import.meta.url), "utf8");
const terminalCommonJs = readFileSync(new URL("../static/terminal-common.js", import.meta.url), "utf8");

const context = vm.createContext({
  URLSearchParams,
  module: { exports: {} },
  exports: {},
});
vm.runInContext(iconsJs, context);
const helpers = context.module.exports;

assert.equal(helpers.normalizeProjectIconPath(" assets\\icon.png ", "icon.ico"), "assets/icon.png");
assert.equal(helpers.normalizeProjectIconPath("../escape.ico", "icon.ico"), "icon.ico");
assert.equal(helpers.normalizeProjectIconPath("/absolute/icon.ico", "icon.ico"), "icon.ico");
assert.equal(helpers.workspaceProjectKey("webClx/src"), "webClx");
assert.equal(
  helpers.workspaceProjectKey("third_party/zcodeOfficial/src"),
  "third_party/zcodeOfficial",
);
assert.equal(
  helpers.workspaceProjectKey("../third_party/sub2api/frontend/src"),
  "../third_party/sub2api",
);
assert.equal(helpers.workspaceProjectTextIcon("webClx"), "WC");
assert.equal(helpers.workspaceProjectTextIcon("webClx/src"), "WC");
assert.equal(helpers.workspaceProjectTextIcon("third_party/zcodeOfficial"), "ZO");
assert.equal(helpers.workspaceProjectTextIcon("../third_party/sub2api"), "S2");
const colorSlots = helpers.workspaceProjectColorSlots(["beta", "alpha/src", "alpha"]);
assert.equal(colorSlots.get("alpha"), 0);
assert.equal(colorSlots.get("beta"), 1);
assert.equal(helpers.workspaceProjectHue("alpha", colorSlots), 210);
assert.equal(helpers.workspaceProjectHue("alpha/src", colorSlots), 210);
assert.equal(helpers.workspaceProjectHue("beta", colorSlots), 347.508);
assert.notEqual(
  helpers.workspaceProjectHue("third_party/zcodeOfficial"),
  helpers.workspaceProjectHue("third_party/sub2api"),
);
assert.equal(
  helpers.workspaceProjectHue("webClx"),
  helpers.workspaceProjectHue("webClx/src"),
);
assert.equal(
  helpers.workspaceProjectIconUrl("demo/src", "static/favicon.svg", true),
  "/api/workspace-icon?path=demo%2Fsrc&icon_path=static%2Ffavicon.svg&search=nearest",
);

// Reviewers are a distinct role: they must not reuse the executor emoji
// (random-by-project or the fixed override), otherwise both roles render the
// same icon in the terminal dropdown.
const reviewerOption = { value: "s1", dataset: { groupRole: "reviewer", workspacePath: "demo" } };
const executorOption = { value: "s2", dataset: { groupRole: "executor", workspacePath: "demo" } };
const managerOption = { value: "s3", dataset: { groupRole: "manager", workspacePath: "demo" } };
assert.equal(helpers.terminalRoleEmoji({ value: "", dataset: {} }), "");
assert.equal(helpers.terminalRoleEmoji(managerOption), "🔱");
assert.notEqual(helpers.terminalRoleEmoji(managerOption), "👑");
assert.equal(helpers.terminalRoleEmoji({ dataset: { groupRole: "super_admin" } }), "👑");
context.localStorage = { getItem: (key) => key.includes("manager") ? "⚔️" : "🛡️" };
assert.equal(helpers.terminalRoleEmoji(managerOption), "🔱");
context.localStorage = { getItem: () => "🧭" };
assert.equal(helpers.terminalRoleEmoji(managerOption), "🧭");
delete context.localStorage;
assert.equal(helpers.terminalRoleEmoji(reviewerOption), "🔍");
assert.notEqual(helpers.terminalRoleEmoji(reviewerOption), helpers.terminalRoleEmoji(executorOption));
// A missing/invalid preference uses the fixed rocket; explicit custom choices
// and the opt-in project-stable random scheme remain supported.
assert.equal(helpers.terminalRoleEmoji(executorOption), "🚀");
assert.equal(helpers.terminalRoleEmoji({ value: "s4", dataset: { groupRole: "executor", workspacePath: "other" } }), "🚀");
const emojiPreferences = new Map();
context.localStorage = { getItem: (key) => emojiPreferences.get(key) ?? null };
emojiPreferences.set("webclx:terminal-group-executor-emoji-mode", "invalid");
assert.equal(helpers.terminalRoleEmoji(executorOption), "🚀");
emojiPreferences.set("webclx:terminal-group-executor-emoji-mode", "fixed");
assert.equal(helpers.terminalRoleEmoji(executorOption), "🚀");
emojiPreferences.set("webclx:terminal-group-executor-emoji", "🛠️");
assert.equal(helpers.terminalRoleEmoji(executorOption), "🛠️");
assert.equal(helpers.terminalRoleEmoji(reviewerOption), "🔍");
emojiPreferences.set("webclx:terminal-group-executor-emoji-mode", "random");
const randomEmoji = helpers.terminalRoleEmoji(executorOption);
assert.equal(helpers.terminalRoleEmoji({ ...executorOption, value: "s5" }), randomEmoji);
assert.notEqual(randomEmoji, "🔍");
delete context.localStorage;

assert.match(appHtml, /workspace-project-icons\.js\?v=/);
assert.match(terminalHtml, /workspace-project-icons\.js\?v=/);
assert.match(appHtml, /<th[^>]*>图标<\/th>/);
assert.match(browserJs, /createWorkspaceProjectIcon\(\s*entry\.path,\s*state\.workspaceBrowserIconPath/);
assert.match(terminalRenderJs, /option\.dataset\.workspacePath\s*=/);
assert.match(iconsJs, /trigger\.setAttribute\("aria-label"/);
assert.match(iconsJs, /menu\.addEventListener\("keydown"/);
assert.match(iconsJs, /event\.key === "Escape"/);
assert.match(workspaceRoutesRs, /"\/api\/workspace-icon",\s*get\(filesystem::read_workspace_icon\)/);
assert.match(settingsLoadSaveJs, /workspace_browser_icon_path:/);
assert.match(settingsLoadSaveJs, /terminal_workspace_icon_path:/);
assert.match(iconsJs, /const groupBadge = `\[\$\{groupName\}\]`;/);
assert.match(iconsJs, /manager: "普通管理员"/);
assert.match(iconsJs, /marker\.hidden = true;\s*marker\.style\.display = "none";/);
assert.match(stylesBaseCss, /\.workspace-icon-select-group-marker\s*\{[^}]*display:\s*none/);
assert.match(terminalCommonJs, /const groupBadge = groupName \? `\[\$\{groupName\}\] ` : "";/);
assert.match(settingsLoadSaveJs, /state\.webUserRole === "super_admin" \? "👑 " : ""/);
assert.match(settingsLoadSaveJs, /超级管理员 \| 终端用户/);
assert.match(settingsLoadSaveJs, /state\.webUserRole = state\.webUserRole \|\| settings\.web_user_role \|\| "";/);
assert.match(appHtml, /workspace-project-icons\.js\?v=20261204b-select-height-ratio/);
assert.match(terminalHtml, /workspace-project-icons\.js\?v=20261204b-select-height-ratio/);
assert.match(appHtml, /皇冠仅表示超级管理员/);
assert.match(stylesBaseCss, /\.workspace-icon-select-text \{[^}]*padding-left: 4px;/);

// The menu height is tied to the visible page height instead of a fixed pixel
// cap: at most 80% of the page, natural height when the list is shorter, and
// the roomier side of the trigger once it no longer fits below.
const placement = helpers.computeSelectPlacement;
// The module runs in a vm realm, so strip its cross-realm prototype before comparing.
const plain = (value) => ({ ...value });
const page = { top: 0, bottom: 1000 };
// The cap is 80% of the page; a short list still renders at its natural height.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 60, bottom: 90 }, viewport: page, naturalHeight: 120 })),
  { openAbove: false, maxHeight: 800, top: 95 },
);
// A long list gets 80% of the page height (800px here); the old code capped it at 460.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 60, bottom: 90 }, viewport: page, naturalHeight: 2400 })),
  { openAbove: false, maxHeight: 800, top: 95 },
);
// The share scales with the page: 80% of a 1600px page is 1280px.
assert.deepEqual(
  plain(placement({
    triggerRect: { top: 60, bottom: 90 },
    viewport: { top: 0, bottom: 1600 },
    naturalHeight: 5000,
  })),
  { openAbove: false, maxHeight: 1280, top: 95 },
);
// A short list near the bottom still opens below when it fits there; the cap
// keeps the 80px floor, but the list itself renders at its natural 60px.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 880, bottom: 910 }, viewport: page, naturalHeight: 60 })),
  { openAbove: false, maxHeight: 80, top: 915 },
);
// The same long list near the bottom flips to the roomier side above.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 880, bottom: 910 }, viewport: page, naturalHeight: 2400 })),
  { openAbove: true, maxHeight: 800, top: 75 },
);
// A list that only fits above moves up even though the space below is not tiny.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 700, bottom: 730 }, viewport: page, naturalHeight: 500 })),
  { openAbove: true, maxHeight: 687, top: 195 },
);
// A marginal gain above is not worth flipping the menu while the page scrolls.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 430, bottom: 460 }, viewport: page, naturalHeight: 2400 })),
  { openAbove: false, maxHeight: 527, top: 465 },
);
// A clear gain above moves the long list up.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 560, bottom: 590 }, viewport: page, naturalHeight: 2400 })),
  { openAbove: true, maxHeight: 547, top: 8 },
);
// When neither side can hold 80% of the page, the menu keeps the larger side.
assert.deepEqual(
  plain(placement({ triggerRect: { top: 190, bottom: 220 }, viewport: page, naturalHeight: 2400 })),
  { openAbove: false, maxHeight: 767, top: 225 },
);
// The visible viewport, not the layout viewport, bounds the menu while the
// Android soft keyboard covers the lower part of the page.
assert.deepEqual(
  plain(placement({
    triggerRect: { top: 300, bottom: 330 },
    viewport: { top: 0, bottom: 420 },
    naturalHeight: 2400,
  })),
  { openAbove: true, maxHeight: 287, top: 8 },
);
// A zoomed visual viewport offset is honoured on both sides.
assert.deepEqual(
  plain(placement({
    triggerRect: { top: 250, bottom: 280 },
    viewport: { top: 200, bottom: 700 },
    naturalHeight: 100,
  })),
  { openAbove: false, maxHeight: 400, top: 285 },
);
// Degenerate space keeps a usable 80px menu and keeps it inside the viewport.
assert.deepEqual(
  plain(placement({
    triggerRect: { top: 80, bottom: 100 },
    viewport: { top: 0, bottom: 190 },
    naturalHeight: 2400,
  })),
  { openAbove: false, maxHeight: 80, top: 102 },
);
assert.doesNotMatch(iconsJs, /Math\.min\(\s*460/);
assert.match(
  stylesBaseCss,
  /\.workspace-icon-select-menu\s*\{[^}]*max-height:\s*80dvh/,
);
