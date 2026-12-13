import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

const source = readFileSync(new URL("../static/auto-model-switch-settings.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.listeners = {}; this.value = ""; this.checked = false; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(event, callback) { this.listeners[event] = callback; }
  setAttribute(name, value) { this[name] = value; }
  async fire(event = "click") { await this.listeners[event]?.(); }
}
function nodes(root) { return [root, ...(root.children || []).flatMap(nodes)]; }
const config = () => ({ enabled: false, trigger_keywords: ["quota exhausted"], agents: [{ agent: "NativeAgent", enabled: true, models: ["model-b", "model-a"], switch_command: "/pick-model", resume_text: "继续", current_models: ["live-model"], live_sessions: 2, detected: true }] });
async function harness(probe) {
  const ids = Object.fromEntries(["card", "enabled", "agents", "trigger-keywords", "status", "load", "save"].map((id) => [`auto-model-switch-${id}`, new Element(id)]));
  const calls = [];
  const context = vm.createContext({ document: { getElementById: (id) => ids[id], createElement: (tag) => new Element(tag), createTextNode: (text) => ({ textContent: text }) }, requestJson: async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method: options.method || "GET", body });
    if (url.endsWith("/probe")) return probe(body);
    if (options.method === "PUT") return { ...body, agents: body.agents.map((agent) => ({ ...agent, current_models: [], live_sessions: 0 })) };
    return config();
  } });
  vm.runInContext(source, context);
  await new Promise((resolve) => setImmediate(resolve));
  const container = ids["auto-model-switch-agents"];
  return { ids, calls, container, all: () => nodes(container), button: (text) => nodes(container).find((n) => n.tagName === "button" && n.textContent === text) };
}

test("card belongs to terminal category and renders live API agent/model data", async () => {
  const panel = html.slice(html.indexOf('id="settings-panel-terminal"'), html.indexOf('id="settings-panel-compile"'));
  assert.match(panel, /id="auto-model-switch-card"/);
  assert.match(html, /defer src="\/assets\/auto-model-switch-settings\.js/);
  const h = await harness();
  assert.ok(h.all().some((n) => n.textContent?.includes("live-model")));
  assert.equal(h.container.children[0].dataset.agent, "NativeAgent");
  assert.equal(h.ids["auto-model-switch-status"].dataset.tone, "success");
});

test("sorting, deleting, manual additions and edited command determine saved body", async () => {
  const h = await harness();
  await h.button("↓").fire();
  const command = h.all().find((n) => n.tagName === "input" && n.value === "/pick-model");
  command.value = "/new-command";
  await command.fire("input");
  await h.ids["auto-model-switch-save"].fire();
  assert.deepEqual(h.calls.at(-1).body.agents[0].models, ["model-a", "model-b"]);
  assert.equal(h.calls.at(-1).body.agents[0].switch_command, "/new-command");
  assert.deepEqual(h.calls.at(-1).body.trigger_keywords, ["quota exhausted"]);
  await h.button("×").fire();
  const manual = h.all().find((n) => n.tagName === "input" && n.className === "text-input mono-text" && n.value === "");
  manual.value = "model-c";
  await h.button("加入").fire();
  await h.ids["auto-model-switch-save"].fire();
  assert.deepEqual(h.calls.at(-1).body.agents[0].models, ["model-b", "model-c"]);
});

test("probe candidates append once and preserve saved model priorities", async () => {
  const h = await harness(async () => ({ models: ["candidate-model"], probed_at: 1 }));
  await h.button("从终端读取模型").fire();
  const candidate = h.all().filter((n) => n.tagName === "input" && n.type === "checkbox").at(-1);
  assert.equal(candidate.checked, false);
  candidate.checked = true;
  await candidate.fire("change");
  candidate.checked = true;
  await candidate.fire("change");
  await h.ids["auto-model-switch-save"].fire();
  assert.deepEqual(h.calls.at(-1).body.agents[0].models, ["model-b", "model-a", "candidate-model"]);
});

test("failed probe displays parse reason and raw excerpt as text", async () => {
  const h = await harness(async () => ({ models: [], parse_failure_reason: "picker unavailable", raw_excerpt: "<script>raw terminal</script>" }));
  await h.button("从终端读取模型").fire();
  assert.ok(h.all().some((n) => n.dataset?.tone === "warn" && n.textContent.includes("picker unavailable")));
  assert.ok(h.all().some((n) => n.tagName === "pre" && n.textContent === "<script>raw terminal</script>"));
});

test("409 candidates produce an explicit session selector and retry body", async () => {
  let count = 0;
  const h = await harness(async () => {
    if (++count === 1) throw new Error(JSON.stringify({ error: "multiple sessions", candidates: [{ session_id: "s2", name: "native-2", model_family: "current" }] }));
    return { models: ["model-c"] };
  });
  await h.button("从终端读取模型").fire();
  const select = h.all().find((n) => n.tagName === "select");
  assert.equal(select.hidden, false);
  select.value = "s2";
  await h.button("从终端读取模型").fire();
  assert.deepEqual(h.calls.at(-1).body, { agent: "NativeAgent", session_id: "s2" });
});
