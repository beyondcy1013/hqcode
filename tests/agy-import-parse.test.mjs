import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const managerSource = readFileSync(
  new URL("../static/app-agy-manager.js", import.meta.url),
  "utf8",
);

const context = {
  window: {},
  document: { getElementById: () => null },
  localStorage: { getItem: () => null, setItem: () => {} },
  CSS: { escape: (value) => String(value) },
  navigator: {},
  fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve([]) }),
  Blob: class {},
  URL: { createObjectURL: () => "", revokeObjectURL: () => {} },
};
vm.runInNewContext(managerSource, context);
const { parseImportText } = context.window.agyManager;
assert.equal(typeof parseImportText, "function", "parseImportText 应暴露在 window.agyManager 上供测试");

const deliveryText = `sample.user@example.com----samplepw----aaaa bbbb cccc dddd eeee ffff gggg hhhh 订阅成功 2026-09-21 21:13:20 账号凭证获取成功 {"client_id": "test-oauth-client-id.example.invalid", "client_secret": "test-oauth-client-secret", "token": "ya29.test-access", "refresh_token": "1//06flat-refresh", "scopes": ["https://www.googleapis.com/auth/cloud-platform"], "token_uri": "https://oauth2.googleapis.com/token", "project_id": "aicode-consumers", "expiry": "2026-09-21T14:13:56.509535+00:00"} 反重力验证成功 5483794059|https://card.example.invalid/api/sms/record?key=sample-key`;

const mixed = parseImportText(deliveryText);
assert.equal(mixed.length, 1);
assert.equal(mixed[0].email, "sample.user@example.com");
assert.equal(mixed[0].refresh_token, "1//06flat-refresh");
assert.equal(mixed[0].token, "ya29.test-access");
assert.equal(mixed[0].project_id, "aicode-consumers");

// 无 email 的凭证 JSON 单独出现时按原样透传，由后端按条报"缺少有效 email"
const noEmail = parseImportText('{"refresh_token": "1//no-email-refresh"}');
assert.equal(noEmail.length, 1);
assert.equal(noEmail[0].refresh_token, "1//no-email-refresh");
assert.equal(noEmail[0].email, undefined);

// 多账号投递：email 行与后续 JSON 按出现顺序配对
const multiText = [
  "a.one@gmail.com----pw1----code1 账号凭证获取成功 {\"refresh_token\": \"1//refresh-a\"}",
  "b.two@gmail.com----pw2----code2 账号凭证获取成功 {\"refresh_token\": \"1//refresh-b\"}",
].join("\n");
const multi = parseImportText(multiText);
assert.equal(multi.length, 2);
assert.equal(multi[0].email, "a.one@gmail.com");
assert.equal(multi[0].refresh_token, "1//refresh-a");
assert.equal(multi[1].email, "b.two@gmail.com");
assert.equal(multi[1].refresh_token, "1//refresh-b");

// 纯 JSON 数组的老用法保持不变
const legacy = parseImportText('[{"email":"legacy@gmail.com","refresh_token":"1//legacy"}]');
assert.equal(legacy.length, 1);
assert.equal(legacy[0].refresh_token, "1//legacy");

// 支持管道符 | 分隔且含辅助邮箱的多字段投递格式，以及自动提取 2FA 到 note
const pipeText = `pipe.user@example.com|SamplePass123|aux.user@example.invalid|sampletotpsecretabcdefgh234567ab|2024|Portugal 登录成功 2026-11-16 13:59:52 订阅成功 账号凭证获取成功 {"client_id": "test-oauth-client-id.example.invalid", "refresh_token": "1//0657c"}`;
const pipeResult = parseImportText(pipeText);
assert.equal(pipeResult.length, 1);
assert.equal(pipeResult[0].email, "pipe.user@example.com");
assert.equal(pipeResult[0].refresh_token, "1//0657c");
assert.equal(pipeResult[0].note, "SAMPLETOTPSECRETABCDEFGH234567AB");

// deliveryText 中的空格分组 2FA 提取到 note，并忽略 URL 中的 hex key
assert.equal(mixed[0].note, "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH");

// email----密码----2FA----裸 refresh_token（无花括号 JSON）
const bareWith2FaText = "anasipaul05@gmail.com----paulanasi4751----5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5----1//06GBhtDYHccIxCgYIARAAGAYSSQF-L9Irk-Hs5p2xaJHD8BZfvMR-RHI6E-3hnobPCO7Ri0HAlfqy2kxVrpWH-4YvZs9A3WoUVgUK-7W3VllvQXKZRu_qsw8J6Sw";
const bareWith2Fa = parseImportText(bareWith2FaText);
assert.equal(bareWith2Fa.length, 1);
assert.equal(bareWith2Fa[0].email, "anasipaul05@gmail.com");
assert.equal(bareWith2Fa[0].note, "5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5");
assert.equal(
  bareWith2Fa[0].refresh_token,
  "1//06GBhtDYHccIxCgYIARAAGAYSSQF-L9Irk-Hs5p2xaJHD8BZfvMR-RHI6E-3hnobPCO7Ri0HAlfqy2kxVrpWH-4YvZs9A3WoUVgUK-7W3VllvQXKZRu_qsw8J6Sw",
);

// 仅裸 refresh_token（无邮箱，含中文前缀及内部双连字符 --，且不被尾部 ---- 吞并）
const bareTokenWithPrefix = "导入：1//052cylIeec_AKCgYIARAAGAUSSQF-L9IrOlt4d_6jCUrXUdWGJ9tR_2q2plh_b-upnGf--QqK1Zp1mt81hUoAhGb372ii2EAZUIUKdc-D6ocxAgqJgpJdwz1NgLI";
const bareOnly = parseImportText(bareTokenWithPrefix);
assert.equal(bareOnly.length, 1);
assert.equal(bareOnly[0].email, undefined);
assert.equal(
  bareOnly[0].refresh_token,
  "1//052cylIeec_AKCgYIARAAGAUSSQF-L9IrOlt4d_6jCUrXUdWGJ9tR_2q2plh_b-upnGf--QqK1Zp1mt81hUoAhGb372ii2EAZUIUKdc-D6ocxAgqJgpJdwz1NgLI",
);

const bareTokenTrailingDelim = "1//052cylIeec_AKCgYIARAAGAUSSQF-L9IrOlt4d_6jCUrXUdWGJ9tR_2q2plh_b-upnGf--QqK1Zp1mt81hUoAhGb372ii2EAZUIUKdc----extra";
const bareTrailingRes = parseImportText(bareTokenTrailingDelim);
assert.equal(bareTrailingRes.length, 1);
assert.equal(
  bareTrailingRes[0].refresh_token,
  "1//052cylIeec_AKCgYIARAAGAUSSQF-L9IrOlt4d_6jCUrXUdWGJ9tR_2q2plh_b-upnGf--QqK1Zp1mt81hUoAhGb372ii2EAZUIUKdc",
);

// 多行裸 refresh_token
const multiBare = parseImportText([
  "1//052cylIeec_AKCgYIARAAGAUSSQF-firstToken123456",
  "1//052cylIeec_AKCgYIARAAGAUSSQF-secondToken654321",
].join("\n"));
assert.equal(multiBare.length, 2);
assert.equal(multiBare[0].email, undefined);
assert.equal(multiBare[1].email, undefined);
assert.equal(multiBare[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-firstToken123456");
assert.equal(multiBare[1].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-secondToken654321");

// 不带花括号的键值对片段（1//... 和 rt.1....）
const unbraced1 = parseImportText('添加一个账号："refresh_token": "1//052cylIeec_AKCgYIARAAGAUSSQF-keyedToken12345"');
assert.equal(unbraced1.length, 1);
assert.equal(unbraced1[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-keyedToken12345");
assert.equal(unbraced1[0].email, undefined);

const unbracedRt = parseImportText('"refresh_token": "rt.1.AAABK2qDCmnD3IBgLvVJJXo61PKSS5-WeF77OHhfolt7wa6I"');
assert.equal(unbracedRt.length, 1);
assert.equal(unbracedRt[0].refresh_token, "rt.1.AAABK2qDCmnD3IBgLvVJJXo61PKSS5-WeF77OHhfolt7wa6I");
assert.equal(unbracedRt[0].email, undefined);

// 宽松分隔符（空格 / 逗号 / 冒号 / 换行）分隔 email 与裸 1//...
for (const sep of [" ", ", ", ": ", "\n"]) {
  const loose = parseImportText(`loose.user@gmail.com${sep}1//052cylIeec_AKCgYIARAAGAUSSQF-looseToken1234`);
  assert.equal(loose.length, 1, `sep ${JSON.stringify(sep)} should parse 1 item`);
  assert.equal(loose[0].email, "loose.user@gmail.com");
  assert.equal(loose[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-looseToken1234");
}

// 内嵌 JSON 中的 1//... 不重复生成条目
const embeddedNoDup = parseImportText('user.dup@gmail.com----pw----{"refresh_token":"1//052cylIeec_AKCgYIARAAGAUSSQF-jsonOnly12345"}');
assert.equal(embeddedNoDup.length, 1);
assert.equal(embeddedNoDup[0].email, "user.dup@gmail.com");
assert.equal(embeddedNoDup[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-jsonOnly12345");

// 两边带多余文字的标准/包裹/嵌套 JSON
const wrappedAccounts = parseImportText('前缀 {"accounts":[{"refresh_token":"1//052cylIeec_AKCgYIARAAGAUSSQF-wrappedAcc1","email":"wrap1@gmail.com","note":"NOTE1"}]} 后缀');
assert.equal(wrappedAccounts.length, 1);
assert.equal(wrappedAccounts[0].email, "wrap1@gmail.com");
assert.equal(wrappedAccounts[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-wrappedAcc1");
assert.equal(wrappedAccounts[0].note, "NOTE1");

const wrappedItems = parseImportText('前缀 {"items":[{"email":"wrap2@gmail.com","refresh_token":"1//052cylIeec_AKCgYIARAAGAUSSQF-wrappedItem2"}]} 后缀');
assert.equal(wrappedItems.length, 1);
assert.equal(wrappedItems[0].email, "wrap2@gmail.com");
assert.equal(wrappedItems[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-wrappedItem2");

const wrappedNested = parseImportText('前缀 {"auth_method":"consumer","id_token_email":"nested@gmail.com","token":{"refresh_token":"1//052cylIeec_AKCgYIARAAGAUSSQF-nestedTok3"}} 后缀');
assert.equal(wrappedNested.length, 1);
assert.equal(wrappedNested[0].id_token_email, "nested@gmail.com");
assert.equal(wrappedNested[0].token.refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-nestedTok3");

const wrappedNative = parseImportText('前缀 {"format":"webclx-native-login","files":{".gemini/antigravity-cli/antigravity-oauth-token":"e30="}} 后缀');
assert.equal(wrappedNative.length, 1);
assert.equal(wrappedNative[0].format, "webclx-native-login");

const wrappedDeep = parseImportText('前缀 {"outer":{"email":"deep@gmail.com","refresh_token":"1//052cylIeec_AKCgYIARAAGAUSSQF-deepTok4"}} 后缀');
assert.equal(wrappedDeep.length, 1);
assert.equal(wrappedDeep[0].email, "deep@gmail.com");
assert.equal(wrappedDeep[0].refresh_token, "1//052cylIeec_AKCgYIARAAGAUSSQF-deepTok4");

// 点击导入账号时自动识别全局工作目录近 10 分钟新修改 JSON 文件的入口与容器
assert.match(managerSource, /\/api\/agy\/presets\/recent-import-files/);
assert.match(managerSource, /\/api\/agy\/presets\/import-workspace-file/);
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
assert.match(indexHtml, /id="agy-import-recent-files"/);
