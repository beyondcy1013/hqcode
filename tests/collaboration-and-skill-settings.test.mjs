import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function readStatic(name) {
  return readFileSync(new URL(`../static/${name}`, import.meta.url), "utf8");
}

function loadScriptExports(fileName) {
  const source = readStatic(fileName);
  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: fileName });
  return sandbox.module.exports;
}

test("collaboration.html restores all 8 primary navigation tabs and shared theme/i18n assets", () => {
  const html = readStatic("collaboration.html");
  const navMatch = html.match(/<nav[^>]+class="[^"]*page-tabs[^"]*"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(navMatch, "collaboration.html must contain top-level .page-tabs navigation");

  const links = [...navMatch[1].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: (m[1].match(/href="([^"]+)"/) || [])[1],
    label: m[2].replace(/<[^>]+>/g, "").trim(),
    attrs: m[1],
  }));

  assert.deepEqual(
    links.map((l) => [l.href, l.label]),
    [
      ["/terminal", "终端管理"],
      ["/workspace", "工作区"],
      ["/workspace_history", "历史对话"],
      ["/codex_api", "LLM_API"],
      ["/settings", "设置"],
      ["/collaboration", "智能体协作"],
      ["/archives", "归档列表"],
      ["/downloads", "编译产物"],
    ],
  );
  assert.match(links[5].attrs, /aria-current="page"/);
  assert.match(html, /class="browser-topbar-spacer"/);
  assert.match(html, /\/assets\/styles-base\.css\?v=/);
  assert.match(html, /\/assets\/styles-settings\.css\?v=/);
  assert.match(html, /\/assets\/styles-terminal\.css\?v=/);
  assert.match(html, /\/assets\/styles-responsive\.css\?v=/);
  assert.match(html, /\/assets\/i18n\.js\?v=/);
  assert.match(html, /id="collab-sync-terminal-groups"/);
  assert.match(html, /id="collab-quick-source"/);
  assert.match(html, /id="collab-active-actor"/);
  assert.match(html, /id="collab-forward-to-terminal"/);
});

test("collaboration.js helpers group terminal sessions and normalize collaboration identifiers", () => {
  const collab = loadScriptExports("collaboration.js");

  assert.equal(collab.sanitizeCollaborationId("stockScreener/85 测性能", "fallback"), "stockScreener-85");
  assert.equal(collab.sanitizeCollaborationId("   ", "fallback"), "fallback");
  assert.equal(collab.normalizeRoleKey("超级管理员"), "super_admin");
  assert.equal(collab.normalizeRoleKey("普通管理员"), "manager");
  assert.equal(collab.normalizeRoleKey("执行者"), "executor");
  assert.equal(collab.normalizeRoleKey("复核者"), "reviewer");
  assert.equal(collab.roleBadgeText("super_admin"), "👑 超级管理员");
  assert.equal(collab.extractRoleFromCapabilities(["skill:foo", "role:manager"]), "manager");

  const groups = collab.groupTerminalSessions([
    { id: "s1", name: "exec-1", path: "tools/webClx", group_token: "group-7", group_name: "核心组", group_role: "执行者", group_order: 2 },
    { id: "s2", name: "admin-1", path: "tools/webClx", group_token: "group-7", group_name: "核心组", group_role: "超级管理员", group_order: 1 },
    { id: "s3", name: "solo", path: "tools/webClx", group_token: "group-solo", group_role: "执行者", group_order: 1 },
  ]);

  assert.equal(groups.length, 1, "only groups with >= 2 sessions should appear");
  assert.equal(groups[0].displayName, "核心组");
  assert.equal(groups[0].projectId, "webClx");
  assert.equal(groups[0].ownerSession.id, "s2");
  assert.deepEqual(Array.from(groups[0].members.map((m) => m.id)), ["s2", "s1"]);

  const jsSource = readStatic("collaboration.js");
  assert.match(jsSource, /\/api\/terminal\/sessions\/message/);
  assert.match(jsSource, /\/api\/collaboration\/groups\/\$\{encodeURIComponent\(.*?\)\}\/join/);
});

test("index.html and app-navigation-tabs.js integrate skill-agent management inside AI -> Agent settings", () => {
  const indexHtml = readStatic("index.html");
  const navJs = readStatic("app-navigation-tabs.js");

  assert.match(indexHtml, /<script defer src="\/assets\/app-skill-agent-manager\.js\?v=[^"]+"><\/script>/);
  assert.match(indexHtml, /id="settings-panel-agent"[\s\S]*id="skill-agent-profiles-section"[\s\S]*id="skill-catalog-management-section"/);
  assert.match(indexHtml, /id="skill-budget-dashboard"[\s\S]*id="skill-stat-total"[\s\S]*id="skill-stat-enabled"[\s\S]*id="skill-stat-desc-chars"[\s\S]*id="skill-stat-over100"/);
  assert.match(indexHtml, /id="skill-agent-profile-dialog"[\s\S]*id="skill-agent-profile-form"/);
  assert.match(indexHtml, /id="skill-markdown-editor-dialog"[\s\S]*id="skill-markdown-editor-textarea"/);
  assert.match(navJs, /tab === "agent"[\s\S]*window\.loadSkillAgentManager/);
});

test("app-skill-agent-manager.js parses frontmatter, toggles Codex [[skills.config]], computes budget stats, and resolves relative paths", () => {
  const mgr = loadScriptExports("app-skill-agent-manager.js");

  assert.equal(
    mgr.parseSkillFrontmatterDescription("---\nname: demo\ndescription: \"Quick check\"\n---\nBody"),
    "Quick check",
  );
  assert.equal(
    mgr.parseSkillFrontmatterDescription("---\nname: demo\ndescription: Unquoted desc\n---\nBody"),
    "Unquoted desc",
  );

  const sampleToml = [
    'model = "gpt-5.4"',
    "",
    "[[skills.config]]",
    'path = "/home/root/.codex/skills/alpha/SKILL.md"',
    "enabled = false",
    "",
    '[projects."/home/codes/tools/webClx"]',
    'trust_level = "trusted"',
    "",
  ].join("\n");

  const disabled = mgr.parseCodexConfigDisabledSkills(sampleToml);
  assert.equal(disabled.has("/home/root/.codex/skills/alpha/SKILL.md"), true);
  assert.equal(disabled.has("/home/root/.codex/skills/alpha"), true);

  // Disable a second skill
  const withBetaDisabled = mgr.toggleCodexConfigSkillEntry(
    sampleToml,
    "/home/root/.codex/skills/beta",
    false,
  );
  const disabledAfterBeta = mgr.parseCodexConfigDisabledSkills(withBetaDisabled);
  assert.equal(disabledAfterBeta.has("/home/root/.codex/skills/beta/SKILL.md"), true);
  assert.match(withBetaDisabled, /\[projects\."\/home\/codes\/tools\/webClx"\]/);

  // Re-enable alpha
  const withAlphaEnabled = mgr.toggleCodexConfigSkillEntry(
    withBetaDisabled,
    "/home/root/.codex/skills/alpha",
    true,
  );
  const disabledAfterReenable = mgr.parseCodexConfigDisabledSkills(withAlphaEnabled);
  assert.equal(disabledAfterReenable.has("/home/root/.codex/skills/alpha"), false);
  assert.equal(disabledAfterReenable.has("/home/root/.codex/skills/beta"), true);

  // Compute budget stats
  const stats = mgr.computeSkillBudgetStats(
    [
      { name: "alpha", path: "/home/root/.codex/skills/alpha", source: "user", description: "short" },
      { name: "beta", path: "/home/root/.codex/skills/beta", source: "user", description: "disabled skill" },
      { name: "gamma", path: "/home/bin/webclx/.webclx-builtin-skills/gamma", source: "builtin", description: "x".repeat(120) },
    ],
    disabledAfterReenable,
  );
  assert.equal(stats.totalCount, 3);
  assert.equal(stats.enabledCount, 2);
  assert.equal(stats.disabledCount, 1);
  assert.equal(stats.totalDescChars, 125);
  assert.equal(stats.over100Count, 1);
  assert.equal(stats.maxSkills, 120);
  assert.equal(stats.maxChars, 13000);

  // Relative path resolution for /api/file
  assert.equal(
    mgr.relativePathFromBase("/home/codes", "/home/root/.codex/skills/alpha/SKILL.md"),
    "../root/.codex/skills/alpha/SKILL.md",
  );
  assert.equal(
    mgr.relativePathFromBase("/home/codes", "/home/codes/tools/webClx/.codex/skills/webclx-ops/SKILL.md"),
    "tools/webClx/.codex/skills/webclx-ops/SKILL.md",
  );
});
