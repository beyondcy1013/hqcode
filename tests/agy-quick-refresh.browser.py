import json
import re
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

# AGY「快速刷新付费 / 免费 Pro」浏览器回归：源码 HTML + 运行服务资源。
# AGY 预设列表与批量任务用桩数据，不读取本机账号，也不触发真实额度查询。
root = Path(__file__).resolve().parents[1]
token = Path('/home/bin/webclx/.webclx-local-api-token').read_text().strip()

PAID = {'ok': True, 'models': {'gemini-4-neon': {}}}
FREE = {'ok': True, 'models': {'gemini-2.5-pro': {}}}
PRESETS = [
    {'id': 'agy-free-a', 'name': 'Free A', 'email': 'free-a@test', 'valid': True, 'disabled': False, 'quota_cache': FREE, 'quota_cached_at': 1},
    {'id': 'agy-unknown', 'name': 'Unknown', 'email': 'unknown@test', 'valid': True, 'disabled': False},
    {'id': 'agy-paid-a', 'name': 'Paid A', 'email': 'paid-a@test', 'valid': True, 'disabled': False, 'quota_cache': PAID, 'quota_cached_at': 1},
    {'id': 'agy-paid-off', 'name': 'Paid Off', 'email': 'paid-off@test', 'valid': True, 'disabled': True, 'quota_cache': PAID, 'quota_cached_at': 1},
    {'id': 'agy-free-b', 'name': 'Free B', 'email': 'free-b@test', 'valid': True, 'disabled': False, 'quota_cache': FREE, 'quota_cached_at': 1},
    {'id': 'agy-paid-b', 'name': 'Paid B', 'email': 'paid-b@test', 'valid': True, 'disabled': False, 'quota_cache': PAID, 'quota_cached_at': 1},
]
# 刷新全部额度保持付费优先，其余保持列表顺序。
EXPECTED_IDS = {
    'agy-quota-paid': ['agy-paid-a', 'agy-paid-b'],
    'agy-quota-free': ['agy-free-a', 'agy-free-b'],
    'agy-quota-all': ['agy-paid-a', 'agy-paid-b', 'agy-free-a', 'agy-unknown', 'agy-free-b'],
}
SCOPE_LABEL = {'agy-quota-paid': '付费 Pro', 'agy-quota-free': '免费 Pro', 'agy-quota-all': None}


def geometry(page):
    return page.evaluate('''() => {
      const bar = document.getElementById('native-login-backup').getBoundingClientRect();
      const rect = (id) => {
        const el = document.getElementById(id);
        const box = el.getBoundingClientRect();
        return {
          left: box.left, right: box.right, top: box.top, height: box.height,
          label: el.textContent, title: el.title,
          truncated: el.scrollWidth > el.clientWidth + 1,
        };
      };
      return {
        barLeft: bar.left, barRight: bar.right, barHeight: Math.round(bar.height),
        all: rect('agy-quota-all'), paid: rect('agy-quota-paid'), free: rect('agy-quota-free'),
        scrollWidth: document.documentElement.scrollWidth,
      };
    }''')


failures = []


def check(condition, message):
    if not condition:
        failures.append(message)
    print(('  ok   ' if condition else '  FAIL ') + message)


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path='/opt/google/chrome/chrome', headless=True, args=['--no-sandbox'])
    try:
        for width in [320, 390, 1366]:
            mobile = width < 640
            page = browser.new_page(viewport={'width': width, 'height': 900}, is_mobile=mobile, has_touch=mobile)
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            batch_posts = []
            per_account_quota_calls = []

            def route(r):
                u = urlparse(r.request.url)
                if u.hostname != '127.0.0.1':
                    r.abort()
                    return
                if u.path == '/llm_api':
                    r.fulfill(content_type='text/html', body=(root / 'static/index.html').read_text())
                    return
                if u.path == '/api/agy/presets' and r.request.method == 'GET':
                    r.fulfill(content_type='application/json', body=json.dumps(PRESETS))
                    return
                if u.path == '/api/agy/presets/quota-all' and r.request.method == 'POST':
                    body = json.loads(r.request.post_data or '{}')
                    batch_posts.append(body)
                    total = len(body.get('ids') or [])
                    r.fulfill(content_type='application/json', body=json.dumps({'ok': True, 'started': True, 'task': {
                        'running': False, 'total': total, 'completed': total, 'succeeded': total, 'failed': 0,
                        'skipped_in_flight': 0, 'current_id': None, 'current_name': None, 'errors': [],
                        'started_at_ms': 1000, 'finished_at_ms': 2000,
                    }}))
                    return
                if re.fullmatch(r'/api/agy/presets/[^/]+/quota', u.path):
                    per_account_quota_calls.append(u.path)
                    r.abort()
                    return
                if u.path.startswith('/api/'):
                    r.continue_(headers={**r.request.headers, 'X-WebClx-Local-Token': token})
                    return
                r.continue_()

            page.route('**/*', route)
            page.goto('http://127.0.0.1:11111/llm_api', wait_until='networkidle')

            page.locator('.account-type-tab[data-kind="oauth"]').click()
            page.wait_for_timeout(150)
            for button_id in EXPECTED_IDS:
                check(not page.locator(f'#{button_id}').is_visible(), f'{width}: #{button_id} hidden on the OAuth tab')

            page.locator('.account-type-tab[data-kind="agy"]').click()
            page.wait_for_function('document.querySelectorAll("#agy-preset-list tr[data-agy-id]").length === 6')
            for locale, labels in (('zh-CN', ['刷新全部额度', '快速刷新付费 Pro', '快速刷新免费 Pro']),
                                   ('en', ['Refresh all quotas', 'Refresh paid Pro', 'Refresh free Pro'])):
                page.evaluate('(value) => window.webclxI18n.setLocale(value)', locale)
                page.wait_for_timeout(250)
                g = geometry(page)
                check([g['all']['label'], g['paid']['label'], g['free']['label']] == labels, f'{width} {locale}: labels {g["paid"]["label"]!r}/{g["free"]["label"]!r}')
                check(g['scrollWidth'] <= width + 1, f'{width} {locale}: no page horizontal overflow ({g["scrollWidth"]})')
                inside = all(g[key]['left'] >= g['barLeft'] - 0.5 and g[key]['right'] <= g['barRight'] + 0.5
                             for key in ('all', 'paid', 'free'))
                check(inside, f'{width} {locale}: quota buttons stay inside the actions bar')
                check(not g['paid']['truncated'] and not g['free']['truncated'], f'{width} {locale}: quick labels are not truncated')
                if locale == 'en':
                    check(g['paid']['title'].startswith('Refresh only paid Pro'), f'{width}: English tooltip {g["paid"]["title"]!r}')
                if mobile:
                    # 手机端两个快速按钮并排共用一行，常用操作区高度不超过 190px。
                    check(g['barHeight'] <= 190, f'{width} {locale}: actions bar height {g["barHeight"]} <= 190')
                    check(abs(g['paid']['top'] - g['free']['top']) < 1, f'{width} {locale}: paid/free quick buttons share one row')

            page.evaluate('window.webclxI18n.setLocale("zh-CN")')
            page.wait_for_timeout(250)
            for button_id, expected_ids in EXPECTED_IDS.items():
                label = SCOPE_LABEL[button_id]
                before = len(batch_posts)
                page.locator(f'#{button_id}').click()
                page.wait_for_function('!document.getElementById("agy-quota-all").disabled && document.querySelectorAll("#agy-preset-list tr[data-agy-id]").length === 6')
                page.wait_for_timeout(200)
                expected_status = f'{label} 账号额度已刷新完成：成功 {len(expected_ids)} 个' if label else f'所有 AGY 账号额度已刷新完成：成功 {len(expected_ids)} 个'
                check(len(batch_posts) == before + 1 and batch_posts[-1] == {'ids': expected_ids},
                      f'{width}: #{button_id} posts exactly {expected_ids}')
                check(page.locator('#agy-status').inner_text() == expected_status,
                      f'{width}: #{button_id} status {page.locator("#agy-status").inner_text()!r}')
                restored = page.evaluate('''() => ['agy-quota-all', 'agy-quota-paid', 'agy-quota-free'].map((id) => {
                  const button = document.getElementById(id);
                  return [button.disabled, button.textContent];
                })''')
                check(restored == [[False, '刷新全部额度'], [False, '快速刷新付费 Pro'], [False, '快速刷新免费 Pro']],
                      f'{width}: #{button_id} restores all three batch buttons {restored}')
            check(not per_account_quota_calls, f'{width}: no per-account quota request leaked {per_account_quota_calls[:2]}')
            # 英文环境下点击后，三个按钮恢复为英文标签而不是中文原文。
            page.evaluate('window.webclxI18n.setLocale("en")')
            page.wait_for_timeout(250)
            page.locator('#agy-quota-paid').click()
            page.wait_for_function('!document.getElementById("agy-quota-all").disabled && document.querySelectorAll("#agy-preset-list tr[data-agy-id]").length === 6')
            page.wait_for_timeout(250)
            restored_en = page.evaluate('''() => ['agy-quota-all', 'agy-quota-paid', 'agy-quota-free'].map((id) => {
              const button = document.getElementById(id);
              return [button.disabled, button.textContent];
            })''')
            check(restored_en == [[False, 'Refresh all quotas'], [False, 'Refresh paid Pro'], [False, 'Refresh free Pro']],
                  f'{width}: English labels restored after a quick refresh {restored_en}')
            check(not errors, f'{width}: no page errors {errors[:2]}')
            print(f'PASS {width}px: AGY quick refresh paid/free scoping, labels, layout and button exclusivity')
            page.close()
    finally:
        browser.close()

assert not failures, failures
