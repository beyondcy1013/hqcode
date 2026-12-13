import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = readFileSync(new URL('../static/terminal-specified-task.js', import.meta.url), 'utf8');
const terminalSessionsSource = readFileSync(new URL('../static/terminal-sessions.js', import.meta.url), 'utf8');
const settingsLoadSaveSource = readFileSync(new URL('../static/app-settings-load-save.js', import.meta.url), 'utf8');
const designatePresetSource = readFileSync(new URL('../static/terminal-designate-preset.js', import.meta.url), 'utf8');
const terminalHtml = readFileSync(new URL('../static/terminal.html', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../static/index.html', import.meta.url), 'utf8');

const start = source.indexOf('let terminalSpecifiedTaskWorkspaceSessions = null;');
const end = source.indexOf('function terminalSpecifiedTaskWorkspaceLabel', start);

function fixture(state, requestJson, extraGlobals = {}) {
  const context = vm.createContext({
    state,
    requestJson,
    console: { warn() {} },
    terminalSpecifiedTaskResolveWorkspacePath: (path) => {
      const raw = String(path || '').trim();
      if (!raw) return String(state?.workspaceDir || '/').replace(/\/+$/, '') || '/';
      if (raw.startsWith('/')) {
        const parts = raw.split('/').filter(Boolean);
        const stack = [];
        for (const part of parts) {
          if (part === '.') continue;
          if (part === '..') stack.pop();
          else stack.push(part);
        }
        return '/' + stack.join('/');
      }
      const baseParts = String(state?.workspaceDir || '').split('/').filter(Boolean);
      for (const part of raw.split('/').filter(Boolean)) {
        if (part === '.') continue;
        if (part === '..') baseParts.pop();
        else baseParts.push(part);
      }
      return '/' + baseParts.join('/');
    },
    terminalSpecifiedTaskSessionPath: (session) => session.path,
    terminalSpecifiedTaskCurrentPath: () => '/home/codes/current',
    ...extraGlobals,
  });
  vm.runInContext(source.slice(start, end), context);
  return context;
}

const choices = (context, current = '/home/codes/current') =>
  Array.from(context.terminalSpecifiedTaskWorkspaceChoices(current));

test('current directory stays first and recent terminal precedes fifteen older workspace visits', () => {
  const history = Array.from({ length: 15 }, (_, i) => ({ path: '/home/codes/old-' + i, last_opened_at: 100 + i }));
  history.push({ path: '/home/codes/system', last_opened_at: 1 });
  const original = JSON.stringify(history);
  const context = fixture({ workspaceHistory: history, sessions: [{ path: 'system', last_opened_at: 500 }], workspaceDir: '/home/codes' });
  const result = choices(context);
  assert.equal(result[0], '/home/codes/current');
  assert.equal(result[1], '/home/codes/system');
  assert.equal(result[2], '/home/codes/old-14');
  assert.equal(result.filter((path) => path === '/home/codes/current').length, 1);
  assert.equal(result.filter((path) => path === '/home/codes/system').length, 1);
  assert.equal(JSON.stringify(history), original);
});

test('deduplicates latest timestamps, prefers display_path, uses max(last_opened_at, created_at), and tolerates malformed entries', () => {
  const context = fixture({
    workspaceHistory: [
      null,
      {},
      '/home/codes/legacy',
      { path: '/home/codes/a', last_opened_at: 30 },
      { path: '/home/codes/a/', last_opened_at: 40 },
      { path: '/home/codes/b', last_opened_at: 'bad' },
    ],
    sessions: [
      { path: '', created_at: 50 },
      { path: '../outside', display_path: '/home/outside', created_at: 90, last_opened_at: 60 },
    ],
    workspaceDir: '/home/codes',
  });
  const result = choices(context);
  assert.equal(result[0], '/home/codes/current');
  assert.equal(result[1], '/home/outside');
  assert.equal(result[2], '/home/codes');
  assert.equal(result[3], '/home/codes/a');
  assert.equal(result.filter((path) => path === '/home/codes/a').length, 1);
  assert.ok(result.includes('/home/codes/legacy'));
});

test('refreshes settings, active sessions, closed archives, and recent conversations every time the dialog opens', async () => {
  const calls = [];
  let lastOpened = 200;
  let archiveUsed = 150;
  const context = fixture(
    { workspaceHistory: [], sessions: [], workspaceDir: '/initial' },
    async (url) => {
      calls.push(url);
      if (url === '/api/settings') {
        return {
          workspace_dir: '/home/codes',
          workspace_history: [{ path: '/home/codes/other', last_opened_at: 300 }],
        };
      }
      if (url === '/api/terminal/sessions?all=true&history=true') {
        return { sessions: [{ path: 'system', display_path: '/home/codes/system', last_opened_at: lastOpened }] };
      }
      if (url === '/api/terminal/resume-archives') {
        return {
          archives: [
            { cwd: 'www', last_used_at: archiveUsed, updated_at: 100 },
            { cwd: '../sibling', created_at: 250 },
            { cwd: '', created_at: 120 },
          ],
        };
      }
      if (url === '/api/terminal/codex-conversations?recent_days=7') {
        return {
          conversations: [
            { cwd: '/home/codes/study/kidsGuard', updated_at: 350 },
            { cwd: '/tmp', updated_at: 999 },
            { cwd: '/home/root', updated_at: 999 },
            { cwd: '/home/codes/.gemini/worktrees/branch-1', updated_at: 999 },
            { cwd: '/home/codes/tools/worktrees/x', updated_at: 999 },
          ],
        };
      }
      return {};
    },
  );

  await context.refreshTerminalSpecifiedTaskWorkspaceHistory();
  assert.equal(context.state.workspaceDir, '/home/codes');
  let result = choices(context);
  assert.equal(result[0], '/home/codes/current');
  assert.equal(result[1], '/home/codes/study/kidsGuard');
  assert.equal(result[2], '/home/codes/other');
  assert.equal(result[3], '/home/sibling');
  assert.equal(result[4], '/home/codes/system');
  assert.equal(result[5], '/home/codes/www');
  assert.ok(result.includes('/home/codes'));
  assert.ok(!result.includes('/tmp'));
  assert.ok(!result.includes('/home/root'));
  assert.ok(!result.some((p) => p.includes('worktrees')));

  lastOpened = 400;
  archiveUsed = 500;
  await context.refreshTerminalSpecifiedTaskWorkspaceHistory();
  result = choices(context);
  assert.equal(result[1], '/home/codes/www');
  assert.equal(result[2], '/home/codes/system');
  assert.deepEqual(calls, [
    '/api/settings',
    '/api/terminal/sessions?all=true&history=true',
    '/api/terminal/resume-archives',
    '/api/terminal/codex-conversations?recent_days=7',
    '/api/settings',
    '/api/terminal/sessions?all=true&history=true',
    '/api/terminal/resume-archives',
    '/api/terminal/codex-conversations?recent_days=7',
  ]);
  assert.ok(source.includes('await refreshTerminalSpecifiedTaskWorkspaceHistory();'));
});

test('refresh failure preserves known workspace, local session history, and cached archives/conversations', async () => {
  let failAll = false;
  const context = fixture(
    {
      workspaceHistory: [{ path: '/home/codes/old', last_opened_at: 1 }],
      sessions: [{ path: 'system', last_opened_at: 2 }],
      workspaceDir: '/home/codes',
    },
    async (url) => {
      if (failAll) throw new Error('offline');
      if (url === '/api/terminal/resume-archives') {
        return { archives: [{ cwd: 'apps/aiSchool', updated_at: 10 }] };
      }
      if (url === '/api/terminal/codex-conversations?recent_days=7') {
        return { conversations: [{ cwd: '/home/codes/study/openmaic', updated_at: 8 }] };
      }
      return {};
    },
  );
  await context.refreshTerminalSpecifiedTaskWorkspaceHistory();
  failAll = true;
  await context.refreshTerminalSpecifiedTaskWorkspaceHistory();
  const result = choices(context);
  assert.equal(result[0], '/home/codes/current');
  assert.equal(result[1], '/home/codes/apps/aiSchool');
  assert.equal(result[2], '/home/codes/study/openmaic');
  assert.equal(result[3], '/home/codes/system');
  assert.ok(result.includes('/home/codes/old'));
});

test('refresh clears supplement deadline timer when archives and conversations finish quickly', async () => {
  const activeTimers = new Set();
  const context = fixture(
    { workspaceHistory: [], sessions: [], workspaceDir: '/home/codes' },
    async (url) => {
      if (url === '/api/settings') return { workspace_dir: '/home/codes', workspace_history: [] };
      if (url === '/api/terminal/sessions?all=true&history=true') return { sessions: [] };
      if (url === '/api/terminal/resume-archives') return { archives: [] };
      if (url === '/api/terminal/codex-conversations?recent_days=7') return { conversations: [] };
      return {};
    },
    {
      setTimeout(fn, ms) {
        const id = globalThis.setTimeout(fn, ms);
        activeTimers.add(id);
        return id;
      },
      clearTimeout(id) {
        activeTimers.delete(id);
        globalThis.clearTimeout(id);
      },
    },
  );
  await context.refreshTerminalSpecifiedTaskWorkspaceHistory();
  assert.equal(activeTimers.size, 0);
});

test('recordTerminalWorkspaceHistory updates optimistically, merges latest server history without resurrecting deleted entries, and skips redundant PUTs', async () => {
  let serverHistory = [
    { path: '/home/codes/concurrent-tab', last_opened_at: 900 },
    { path: '/home/codes/existing', last_opened_at: 500 },
  ];
  const calls = [];
  const context = fixture(
    {
      workspaceDir: '/home/codes',
      workspaceHistory: [
        { path: '/home/codes/deleted-in-other-tab', last_opened_at: 800 },
        { path: '/home/codes/existing', last_opened_at: 500 },
      ],
      sessions: [],
    },
    async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url === '/api/settings' && (!opts.method || opts.method === 'GET')) {
        return { workspace_dir: '/home/codes', workspace_history: serverHistory };
      }
      if (url === '/api/settings' && opts.method === 'PUT') {
        serverHistory = opts.body ? JSON.parse(opts.body).workspace_history : serverHistory;
        return { workspace_history: serverHistory };
      }
      return {};
    },
  );

  // Optimistic update moves the newly opened directory right behind current directory immediately.
  const promise = context.recordTerminalWorkspaceHistory('/home/codes/www', 1000);
  assert.equal(choices(context)[1], '/home/codes/www');

  const ok = await promise;
  assert.equal(ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[1].method, 'PUT');
  assert.deepEqual(
    calls[1].body.workspace_history.map((item) => item.path),
    ['/home/codes/www', '/home/codes/concurrent-tab', '/home/codes/existing'],
  );
  assert.ok(!calls[1].body.workspace_history.some((item) => item.path === '/home/codes/deleted-in-other-tab'));

  // Recording an equal or older timestamp does not trigger a redundant PUT.
  calls.length = 0;
  const skipped = await context.recordTerminalWorkspaceHistory('/home/codes/www', 950);
  assert.equal(skipped, true);
  assert.deepEqual(calls.map((c) => c.method), ['GET']);
});

test('terminal-sessions.js records workspace history on create and preserves session timestamp on close without Date.now()', () => {
  const createStart = terminalSessionsSource.indexOf('async function createSession(');
  const createEnd = terminalSessionsSource.indexOf('async function renameSession(', createStart);
  const createBody = terminalSessionsSource.slice(createStart, createEnd);
  assert.match(createBody, /recordTerminalWorkspaceHistory\(/);

  const deleteStart = terminalSessionsSource.indexOf('async function deleteSession(');
  const deleteEnd = terminalSessionsSource.indexOf('if (cancelled || !state.sessions.some', deleteStart);
  const deleteBody = terminalSessionsSource.slice(deleteStart, deleteEnd);
  const matches = deleteBody.match(/recordTerminalWorkspaceHistory\(/g) || [];
  assert.equal(matches.length, 2, 'deleteSession must record workspace history in both hide branches');
  assert.doesNotMatch(
    deleteBody.slice(deleteBody.indexOf('recordTerminalWorkspaceHistory') - 250, deleteBody.indexOf('recordTerminalWorkspaceHistory') + 300),
    /Date\.now\(\)/,
    'closing a terminal must preserve session last_opened_at/created_at rather than Date.now()',
  );
});

test('saveSettings omits workspace_history, designate-preset defaults sourcePath to undefined, and HTML bumps asset versions', () => {
  const saveStart = settingsLoadSaveSource.indexOf('async function saveSettings(');
  const saveBody = settingsLoadSaveSource.slice(saveStart);
  assert.doesNotMatch(saveBody, /workspace_history\s*:/);

  assert.match(
    designatePresetSource,
    /async function openTerminalNewSessionDialog\(trigger = null, sourcePath = undefined, options = \{\}\)/,
  );

  assert.match(terminalHtml, /\/assets\/terminal-specified-task\.js\?v=20261123-workspace-recency/);
  assert.match(terminalHtml, /\/assets\/terminal-sessions\.js\?v=20261123-workspace-recency/);
  assert.match(terminalHtml, /\/assets\/terminal-designate-preset\.js\?v=20261123-workspace-recency/);

  assert.match(indexHtml, /\/assets\/terminal-specified-task\.js\?v=20261123-workspace-recency/);
  assert.match(indexHtml, /\/assets\/terminal-designate-preset\.js\?v=20261123-workspace-recency/);
  assert.match(indexHtml, /\/assets\/app-settings-load-save\.js\?v=20261123-workspace-recency/);
});
