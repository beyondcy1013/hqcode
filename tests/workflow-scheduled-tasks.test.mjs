import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const unifiedTasksJs = readFileSync(
  new URL("../static/app-unified-tasks.js", import.meta.url),
  "utf8",
);
const routesModRs = readFileSync(new URL("../src/routes/mod.rs", import.meta.url), "utf8");
const workflowSchedulerRs = readFileSync(
  new URL("../src/workflow_scheduler.rs", import.meta.url),
  "utf8",
);

test("both index.html and terminal.html expose workflow and codex-exec scheduled task options and inputs", () => {
  for (const html of [indexHtml, terminalHtml]) {
    assert.match(html, /<option value="workflow">工作流<\/option>/);
    assert.match(html, /<option value="codex-exec">Codex 无终端任务<\/option>/);
    for (const id of [
      "unified-task-workflow-name",
      "unified-task-workflow-id",
      "unified-task-workflow-schedule-type",
      "unified-task-workflow-time",
      "unified-task-workflow-weekdays",
      "unified-task-workflow-interval",
      "unified-task-workflow-enabled",
      "unified-task-codex-name",
      "unified-task-codex-preset-id",
      "unified-task-codex-prompt",
      "unified-task-codex-schedule-type",
      "unified-task-codex-time",
      "unified-task-codex-weekdays",
      "unified-task-codex-interval",
      "unified-task-codex-enabled",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
    }
  }
});

test("app-unified-tasks.js loads, normalizes, creates, edits, toggles, runs, and deletes workflow and codex-exec tasks", () => {
  assert.match(unifiedTasksJs, /requestJson\("\/api\/workflow-schedules"\)/);
  assert.match(unifiedTasksJs, /function normalizeUnifiedWorkflowTask\(task\)/);
  assert.match(
    unifiedTasksJs,
    /taskType === "workflow"[\s\S]*?createUnifiedWorkflowTask\(createBtn\)/,
  );
  assert.match(
    unifiedTasksJs,
    /taskType === "codex-exec"[\s\S]*?createUnifiedCodexExecTask\(createBtn\)/,
  );
  assert.match(unifiedTasksJs, /task_kind:\s*"codex_exec"/);
  assert.match(unifiedTasksJs, /\/api\/workflow-schedules\/\$\{encodeURIComponent\(taskId\)\}/);
  assert.match(
    unifiedTasksJs,
    /\/api\/workflow-schedules\/\$\{encodeURIComponent\(taskId\)\}\/run/,
  );
});

test("backend registers and exposes workflow schedule endpoints and lossless DTO fields", () => {
  assert.match(routesModRs, /\.merge\(crate::workflow_scheduler::routes\(\)\)/);
  assert.match(workflowSchedulerRs, /"\/api\/workflow-schedules"/);
  assert.match(workflowSchedulerRs, /"\/api\/workflow-schedules\/\{schedule_id\}"/);
  assert.match(workflowSchedulerRs, /"\/api\/workflow-schedules\/\{schedule_id\}\/run"/);
  for (const field of ["task_kind", "workflow_id", "preset_id", "agy_account_id", "agy_account_name", "auto_managed", "prompt", "time", "weekdays", "interval_minutes", "fire_at_millis"]) {
    assert.match(workflowSchedulerRs, new RegExp(`pub ${field}:`));
  }
});

test("app-unified-tasks.js and workflow_scheduler.rs support agy_activate_account weekly reset tasks", () => {
  assert.match(unifiedTasksJs, /"agy-activate":\s*"AGY 定时激活"/);
  assert.match(unifiedTasksJs, /task\.task_kind === "agy_activate_account"/);
  assert.match(unifiedTasksJs, /editable:\s*!isAgyActivate/);
  assert.match(workflowSchedulerRs, /pub fn sync_agy_weekly_activation\(/);
  assert.match(workflowSchedulerRs, /pub struct AgyWeeklyActivationSyncResult/);
  assert.match(workflowSchedulerRs, /AgyActivateAccount/);
});

test("AGY quota refresh surfaces weekly activation toast notifications", () => {
  const agyManagerJs = readFileSync(
    new URL("../static/app-agy-manager.js", import.meta.url),
    "utf8",
  );
  const specifiedTaskJs = readFileSync(
    new URL("../static/terminal-specified-task.js", import.meta.url),
    "utf8",
  );
  const agyRs = readFileSync(new URL("../src/agy.rs", import.meta.url), "utf8");
  assert.match(agyRs, /result\["weeklyActivation"\]/);
  assert.match(agyRs, /weekly_activations:/);
  assert.match(agyManagerJs, /const notifyAgyWeeklyActivations = \(input\) =>/);
  assert.match(agyManagerJs, /notifyAgyWeeklyActivations\(result\.weeklyActivation\)/);
  assert.match(agyManagerJs, /notifyAgyWeeklyActivations\(task\.weekly_activations\)/);
  assert.match(specifiedTaskJs, /function notifyTerminalAgyWeeklyActivations\(input\)/);
  assert.match(specifiedTaskJs, /notifyTerminalAgyWeeklyActivations\(weeklyActivation\)/);
  assert.match(specifiedTaskJs, /notifyTerminalAgyWeeklyActivations\(task\?\.weekly_activations\)/);
});

test("index.html, terminal.html, app-unified-tasks.js, and workflow_scheduler.rs unify account warmup schedules", () => {
  for (const html of [indexHtml, terminalHtml]) {
    assert.match(html, /<option value="account-warmup">账号定时预热<\/option>/);
    for (const id of [
      "unified-task-warmup-name",
      "unified-task-warmup-kind",
      "unified-task-warmup-scope",
      "unified-task-warmup-accounts-box",
      "unified-task-warmup-prompt",
      "unified-task-warmup-schedule-type",
      "unified-task-warmup-time",
      "unified-task-warmup-weekdays",
      "unified-task-warmup-interval",
      "unified-task-warmup-enabled",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
    }
  }
  assert.match(indexHtml, /id="account-warmup-schedule-btn"/);
  assert.match(unifiedTasksJs, /"account-warmup":\s*"账号预热"/);
  assert.match(unifiedTasksJs, /task\.task_kind === "account_warmup"/);
  assert.match(unifiedTasksJs, /task_kind:\s*"account_warmup"/);
  assert.match(unifiedTasksJs, /openUnifiedAccountWarmupFromToolbar/);
  assert.match(workflowSchedulerRs, /AccountWarmup/);
  assert.match(workflowSchedulerRs, /pub warmup_kind:\s*String/);
  assert.match(workflowSchedulerRs, /pub warmup_account_ids:\s*Vec<String>/);
  assert.match(workflowSchedulerRs, /run_codex_oauth_warmup_step/);
  assert.match(workflowSchedulerRs, /run_agy_warmup_step/);
});
