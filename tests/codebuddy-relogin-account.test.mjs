import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../static/app-codebuddy-manager.js', import.meta.url), 'utf8');
const accountManager = readFileSync(
  new URL('../static/app-codex-account-manager.js', import.meta.url),
  'utf8',
);

class FakeElement {
  constructor(id) {
    this.id = id;
    this.hidden = true;
    this.dataset = {};
    this.children = [];
    this.listeners = {};
    this._text = '';
  }
  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }
  get textContent() {
    return this._text;
  }
  appendChild(child) {
    this.children.push(child);
  }
  addEventListener(event, handler) {
    this.listeners[event] = handler;
  }
}

function harness(options = {}) {
  const status = new FakeElement('codex-account-status');
  const timers = [];
  const opened = [];
  const calls = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const clearedCreditsErrors = [];
  const clearedAccountErrors = [];
  const reloadArgs = [];
  let reloaded = 0;
  const window = {
    clearCodeBuddyCreditsError(id) {
      clearedCreditsErrors.push(id);
    },
    clearAccountError(kind, id) {
      clearedAccountErrors.push([kind, id]);
    },
    addEventListener(event, fn) {
      if (!winListeners.has(event)) winListeners.set(event, []);
      winListeners.get(event).push(fn);
    },
    removeEventListener(event, fn) {
      const list = winListeners.get(event);
      if (list) winListeners.set(event, list.filter((item) => item !== fn));
    },
    open(url) {
      opened.push(url);
      return {};
    },
  };
  const doc = {
    hidden: false,
    getElementById(id) {
      return id === 'codex-account-status' ? status : null;
    },
    createElement(tag) {
      return { tag, href: '', target: '', rel: '', textContent: '' };
    },
    createTextNode(text) {
      return { text };
    },
    addEventListener(event, fn) {
      if (!docListeners.has(event)) docListeners.set(event, []);
      docListeners.get(event).push(fn);
    },
    removeEventListener(event, fn) {
      const list = docListeners.get(event);
      if (list) docListeners.set(event, list.filter((item) => item !== fn));
    },
  };
  vm.runInNewContext(source, {
    window,
    document: doc,
    requestJson: async (url, requestOptions) => {
      calls.push({ url, options: requestOptions });
      if (url.endsWith('/oauth/start')) {
        return (
          options.startResult || {
            loginId: 'wb_1',
            verificationUri: 'https://www.codebuddy.ai/login?platform=CLI&state=abc',
          }
        );
      }
      if (url.endsWith('/oauth/poll')) {
        if (typeof options.pollHandler === 'function') {
          return await options.pollHandler(calls.filter((c) => c.url.endsWith('/oauth/poll')).length);
        }
        return { done: true, account: { email: 'user@example.com' } };
      }
      if (url.endsWith('/oauth/status')) {
        if (typeof options.statusHandler === 'function') {
          return await options.statusHandler();
        }
        throw new Error('unexpected request: ' + url);
      }
      if (url.endsWith('/credits')) {
        if (typeof options.creditsHandler === 'function') {
          return await options.creditsHandler(url);
        }
        throw new Error('unexpected request: ' + url);
      }
      throw new Error('unexpected request: ' + url);
    },
    loadCodexAccounts: async (kind) => {
      reloaded += 1;
      reloadArgs.push(kind || 'all');
    },
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout: () => {},
    URL,
    console,
  });
  return {
    manager: window.WebClxCodeBuddyManager,
    status,
    timers,
    opened,
    calls,
    doc,
    clearedCreditsErrors,
    clearedAccountErrors,
    reloadArgs,
    fireVisibility(hidden = false) {
      doc.hidden = hidden;
      for (const fn of [...(docListeners.get('visibilitychange') || [])]) {
        fn();
      }
    },
    reloaded: () => reloaded,
  };
}

test('relogin binds the existing account and opens the official login page', async () => {
  const h = harness();
  await h.manager.reloginAccount({ id: 'acc-ai', name: '海外号', variant: 'ai' });

  const start = h.calls.find((call) => call.url.endsWith('/oauth/start'));
  assert.ok(start, 'must request an oauth login link');
  assert.deepEqual(JSON.parse(start.options.body), { variant: 'ai', account_id: 'acc-ai' });
  assert.equal(h.opened[0], 'https://www.codebuddy.ai/login?platform=CLI&state=abc');
  assert.equal(h.status.hidden, false);
  assert.match(h.status.textContent, /海外号/);
  const anchor = h.status.children.find((child) => child.tag === 'a');
  assert.equal(anchor.href, 'https://www.codebuddy.ai/login?platform=CLI&state=abc');

  const poll = h.timers.shift()?.fn;
  assert.equal(typeof poll, 'function', 'must schedule token polling');
  await poll();
  assert.match(h.status.textContent, /已更新/);
  assert.equal(h.reloaded(), 1);
});

test('relogin refuses a login link outside the official CodeBuddy domains', async () => {
  const h = harness({
    startResult: {
      loginId: 'wb_bad',
      verificationUri: 'https://www.codebuddy.ai.evil.example/login?state=1',
    },
  });
  await h.manager.reloginAccount({ id: 'acc-ai', name: '海外号', variant: 'ai' });
  assert.equal(h.opened.length, 0);
  assert.equal(h.timers.length, 0);
  assert.match(h.status.textContent, /无法识别的链接/);
});

test('the codebuddy row menu exposes re-login for an existing account', () => {
  assert.match(accountManager, /label: "重新登录"/);
  assert.match(accountManager, /reloginAccount\?\.\(account\)/);
});

test('relogin retries across transient poll errors instead of giving up', async () => {
  const h = harness({
    pollHandler: async (attempt) => {
      if (attempt <= 2) {
        throw new Error('Failed to fetch');
      }
      if (attempt === 3) {
        return { done: false, status: 'finalizing' };
      }
      return { done: true, account: { email: 'retry@example.com' } };
    },
  });
  await h.manager.reloginAccount({ id: 'acc-ai', name: '海外号', variant: 'ai' });

  // 第 1 次失败 -> 不中断，保留登录链接并调度下一次重试
  await h.timers.shift().fn();
  assert.match(h.status.textContent, /重试/);
  assert.ok(h.status.children.some((c) => c.tag === 'a'), 'retry status should keep login link');
  assert.equal(h.timers.length, 1);

  // 第 2 次失败 -> 仍继续调度
  await h.timers.shift().fn();
  assert.match(h.status.textContent, /第 2 次重试/);
  assert.equal(h.timers.length, 1);

  // 第 3 次返回 finalizing -> 提示正在同步账号信息
  await h.timers.shift().fn();
  assert.match(h.status.textContent, /正在同步/);
  assert.equal(h.timers.length, 1);

  // 第 4 次完成 -> 更新状态并重载账号列表
  await h.timers.shift().fn();
  assert.match(h.status.textContent, /已更新 retry@example\.com 的授权/);
  assert.equal(h.reloaded(), 1);
  assert.equal(h.timers.length, 0);
});

test('relogin triggers an immediate poll when the browser tab regains visibility', async () => {
  let pollCount = 0;
  const h = harness({
    pollHandler: async () => {
      pollCount += 1;
      return { done: true, account: { email: 'wakeup@example.com' } };
    },
  });
  await h.manager.reloginAccount({ id: 'acc-cn', name: '国内号', variant: 'cn' });
  assert.equal(pollCount, 0);

  // 切回页面触发 visibilitychange (!document.hidden)，无需等定时器即刻轮询
  h.fireVisibility(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pollCount, 1);
  assert.match(h.status.textContent, /已更新 wakeup@example\.com 的授权/);
  assert.equal(h.reloaded(), 1);
});

test('relogin clears stale error badges and silently refreshes credits on success', async () => {
  const h = harness({
    pollHandler: async () => ({
      done: true,
      account: { id: 'cb-err-1', email: 'fixed@example.com' },
    }),
    creditsHandler: async () => ({ ok: true, totalRemaining: 120, updatedAt: Date.now() }),
  });
  await h.manager.reloginAccount({ id: 'cb-err-1', name: '故障账号', variant: 'cn' });
  await h.timers.shift().fn();

  assert.deepEqual(h.clearedCreditsErrors, ['cb-err-1', 'cb-err-1']);
  assert.deepEqual(h.clearedAccountErrors, [
    ['codebuddy', 'cb-err-1'],
    ['codebuddy', 'cb-err-1'],
  ]);
  assert.equal(h.reloaded(), 2);
  assert.deepEqual(h.reloadArgs, ['codebuddy', 'codebuddy']);
  assert.ok(h.calls.some((c) => c.url === '/api/auth/codebuddy-accounts/cb-err-1/credits'));
});

test('syncOauthStatus refreshes foreground list once when backend completes login in background', async () => {
  const h = harness({
    statusHandler: async () => ({
      ok: true,
      pending: [],
      recentCompleted: [
        {
          loginId: 'wb_bg_done',
          accountId: 'cb-bg-1',
          variant: 'cn',
          completedAtMs: Date.now(),
          result: {
            done: true,
            account: { id: 'cb-bg-1', email: 'bg@example.com' },
          },
        },
      ],
    }),
    creditsHandler: async () => ({ ok: true, totalRemaining: 80, updatedAt: Date.now() }),
  });

  await h.manager.syncOauthStatus();
  assert.match(h.status.textContent, /已更新 bg@example\.com 的授权/);
  assert.deepEqual(h.clearedCreditsErrors, ['cb-bg-1', 'cb-bg-1']);
  assert.equal(h.reloaded(), 2);

  // 同一个 loginId 再次 syncOauthStatus 应幂等去重，不再重复刷新
  await h.manager.syncOauthStatus();
  assert.equal(h.reloaded(), 2);
});

test('syncOauthStatus re-attaches polling when backend still has a pending OAuth login', async () => {
  const h = harness({
    statusHandler: async () => ({
      ok: true,
      pending: [
        {
          loginId: 'wb_resume_1',
          accountId: 'cb-resume-1',
          variant: 'cn',
          status: 'pending',
        },
      ],
      recentCompleted: [],
    }),
    pollHandler: async () => ({
      done: true,
      account: { id: 'cb-resume-1', email: 'resumed@example.com' },
    }),
  });

  await h.manager.syncOauthStatus();
  assert.equal(h.timers.length, 1, 'must attach pollRelogin timer for active server pending task');

  await h.timers.shift().fn();
  assert.match(h.status.textContent, /已更新 resumed@example\.com 的授权/);
  assert.equal(h.reloaded(), 1);
});
