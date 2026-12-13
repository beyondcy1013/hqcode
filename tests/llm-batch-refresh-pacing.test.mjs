import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const agySource = readFileSync(new URL("../static/app-agy-manager.js", import.meta.url), "utf8");
const codebuddySource = readFileSync(new URL("../static/app-codebuddy-manager.js", import.meta.url), "utf8");
const accountSource = readFileSync(new URL("../static/app-codex-account-manager.js", import.meta.url), "utf8");

// 1. AGY 批量操作防封与节流检验
assert.doesNotMatch(
  agySource,
  /await Promise\.all\(items\.map\(\(item\) => quota\(item\.id\)\)\)/,
  "AGY 刷新全部额度不得使用 Promise.all 同时并发全部请求，避免触发封号",
);
assert.doesNotMatch(
  agySource,
  /await Promise\.all\(items\.map\(\(item\) => action\(item\.id, "test"\)\)\)/,
  "AGY 测试所有账号不得使用 Promise.all 同时并发全部请求，避免触发封号",
);
assert.match(
  agySource,
  /agyQuotaAllBtn\.disabled = true;[\s\S]*?for \(let i = 0; i < items\.length; i\+\+\)[\s\S]*?await quota\(item\.id\);[\s\S]*?pacing > 0 && typeof setTimeout === "function"/,
  "AGY 刷新全部额度必须顺序执行、禁用按钮并引入 pacing 间隔延时",
);
assert.match(
  agySource,
  /agyTestAllBtn\.disabled = true;[\s\S]*?for \(let i = 0; i < items\.length; i\+\+\)[\s\S]*?await action\(item\.id, "test"\);[\s\S]*?pacing > 0 && typeof setTimeout === "function"/,
  "AGY 测试所有账号必须顺序执行、禁用按钮并引入 pacing 间隔延时",
);

// 2. CodeBuddy 批量操作防封与节流检验
assert.match(
  codebuddySource,
  /let batchOperationRunning = false;/,
  "CodeBuddy 必须提供批量任务并发互斥锁",
);
assert.match(
  codebuddySource,
  /if \(batchOperationRunning\) return 0;[\s\S]*?batchOperationRunning = true;[\s\S]*?batchButtons\.forEach\(\(b\) => \{ b\.disabled = true; \}\);/,
  "CodeBuddy 批量操作进行中必须禁用所有批量按钮，防止重复点击并发并发打满",
);
assert.match(
  codebuddySource,
  /for \(let i = 0; i < accounts\.length; i\+\+\)[\s\S]*?await action\(account, \{ reload: false \}\)[\s\S]*?pacing > 0 && typeof setTimeout === "function"/,
  "CodeBuddy 批量操作必须顺序执行并引入 pacing 间隔延时",
);

// 3. Codex OAuth / API / Devin 批量额度与用量防封与节流检验
assert.doesNotMatch(
  accountSource,
  /await Promise\.all\(Array\.from\(\{ length: Math\.min\(4, eligible\.length\) \}/,
  "Codex 刷新全部额度不得采用 4 并发无延迟轰炸，避免触发封号",
);
assert.match(
  accountSource,
  /for \(let i = 0; i < eligible\.length; i\+\+\)[\s\S]*?await refreshAuthPresetQuota[\s\S]*?pacing > 0 && typeof setTimeout === "function"/,
  "Codex 刷新全部额度必须采用顺序节流循环执行",
);

assert.doesNotMatch(
  accountSource,
  /const oauthResults = await Promise\.allSettled\(\s*oauthAccounts\.map/,
  "查询用量批量查询不得对 OAuth map 使用 Promise.allSettled 并发",
);
assert.doesNotMatch(
  accountSource,
  /const apiResults = await Promise\.allSettled\(\s*apiAccounts\.map/,
  "查询用量批量查询不得对 API map 使用 Promise.allSettled 并发",
);

assert.doesNotMatch(
  accountSource,
  /if \(activeKind === "api"\)[\s\S]*?await Promise\.allSettled\(identifiable\.map/,
  "子页签通用刷新按钮对 API 用量刷新不得使用 Promise.allSettled 并发全部账号",
);

assert.match(
  agySource,
  /async function quotaAll\([^)]*\)[\s\S]*?sortAgyItems\([\s\S]*?lastAgyItems\.filter/,
  "AGY 刷新全部额度必须通过 sortAgyItems 排序，保证付费账号优先刷新",
);
assert.match(
  agySource,
  /async function quotaAll\(scope = "all"\)[\s\S]*?getAgyPlanKind\(item\?\.quota_cache\) === quotaScope[\s\S]*?for \(let i = 0; i < items\.length; i\+\+\)[\s\S]*?await quota\(item\.id\);/,
  "AGY 快速刷新付费/免费 Pro 必须复用 quotaAll 的顺序节流循环，不得另开并发路径",
);

console.log("PASS llm-batch-refresh-pacing: all batch actions in sub-tabs sequentially paced and concurrency-guarded.");
