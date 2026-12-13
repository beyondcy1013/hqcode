#!/usr/bin/env python3
"""
HQCode Promotional Video Generator (1920x1080 @ 30fps, H.264 + AAC).

Outputs:
  - docs/assets/hqcode-promo.mp4
  - docs/assets/hqcode-promo-poster.png

Requirements:
  - ffmpeg, ffprobe
  - python3 + playwright + numpy
  - System Chromium binary
"""

from __future__ import annotations

import base64
import html
import json
import math
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

import numpy as np
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
ASSETS_DIR = REPO_ROOT / "docs" / "assets"
OUTPUT_VIDEO = ASSETS_DIR / "hqcode-promo.mp4"
OUTPUT_POSTER = ASSETS_DIR / "hqcode-promo-poster.png"
HQCODE_BIN = Path("/home/bin/hqcode/hqcode")

WIDTH = 1920
HEIGHT = 1080
FPS = 30
DURATION_SEC = 48.0
TOTAL_FRAMES = int(WIDTH * 0 + FPS * DURATION_SEC)  # 1440 frames
POSTER_TIME_SEC = 21.0  # Hero scene peak: all 3 roles + both group messages visible


def find_chromium() -> str:
    for candidate in (
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("google-chrome"),
        "/home/codes/third_party/browser-tools/bin/chromium",
    ):
        if candidate and Path(candidate).exists():
            return candidate
    raise RuntimeError("Chromium binary not found in PATH")


def find_free_port(preferred: int = 19993) -> int:
    for port in [preferred, *range(preferred + 1, preferred + 40)]:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) != 0:
                return port
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def wait_for_http(url: str, timeout_sec: float = 15.0) -> None:
    deadline = time.monotonic() + timeout_sec
    last_err: Exception | None = None
    while time.monotonic() < deadline:
        try:
            req = urllib.request.Request(url, method="GET")
            with urllib.request.urlopen(req, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:  # noqa: BLE001
            last_err = exc
        time.sleep(0.2)
    raise RuntimeError(f"Server did not become ready at {url}: {last_err}")


def to_data_uri(png_bytes: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(png_bytes).decode("ascii")


def capture_real_screenshots(chromium_path: str) -> dict[str, str]:
    """Spin up an isolated ephemeral HQCode server and capture real sanitized UI screenshots."""
    if not HQCODE_BIN.exists():
        raise RuntimeError(f"Expected HQCode binary at {HQCODE_BIN}")

    port = find_free_port(19993)
    base_url = f"http://127.0.0.1:{port}"
    tmp_root = Path(tempfile.mkdtemp(prefix="hqcode_promo_"))
    data_dir = tmp_root / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    log_path = tmp_root / "server.log"

    env = os.environ.copy()
    env["HQCODE_ADDR"] = f"127.0.0.1:{port}"
    env["HQCODE_STATIC_DIR"] = str(REPO_ROOT / "static")
    env["RUST_LOG"] = "hqcode=warn"

    screenshots: dict[str, str] = {}
    proc: subprocess.Popen[bytes] | None = None

    try:
        with open(log_path, "wb") as log_file:
            proc = subprocess.Popen(
                [str(HQCODE_BIN), "serve"],
                cwd=str(data_dir),
                env=env,
                stdout=log_file,
                stderr=subprocess.STDOUT,
            )

        wait_for_http(f"{base_url}/login", timeout_sec=18.0)

        pw_file = data_dir / ".hqcode-initial-password"
        deadline = time.monotonic() + 8.0
        while not pw_file.exists() and time.monotonic() < deadline:
            time.sleep(0.1)
        if not pw_file.exists():
            raise RuntimeError(f"Initial password file was not created in {data_dir}")
        init_creds = json.loads(pw_file.read_text(encoding="utf-8"))
        init_username = init_creds.get("username", "hqcode")
        init_password = init_creds["password"]

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=chromium_path,
                args=["--no-sandbox", "--disable-dev-shm-usage"],
                headless=True,
            )
            context = browser.new_context(
                viewport={"width": 1440, "height": 900},
                device_scale_factor=1,
            )
            page = context.new_page()

            # 1) Capture /login in ZH and EN
            page.goto(f"{base_url}/login", wait_until="networkidle")
            page.evaluate("localStorage.setItem('hqcode-theme', 'dark'); document.documentElement.dataset.theme = 'dark';")
            page.wait_for_timeout(300)
            screenshots["login_zh"] = to_data_uri(page.screenshot(type="png"))

            # Toggle language to EN via the UI <select>
            page.select_option("select", "en")
            page.wait_for_timeout(300)
            submit_text = page.locator("#login-submit").inner_text().strip()
            assert submit_text != "登录", f"Expected English login button, got: {submit_text}"
            screenshots["login_en"] = to_data_uri(page.screenshot(type="png"))

            # Switch back to ZH and authenticate
            page.select_option("select", "zh-CN")
            page.wait_for_timeout(200)
            login_res = page.evaluate(
                """async ({username, password}) => {
                    const res = await fetch('/api/auth/login', {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({username, password})
                    });
                    return {ok: res.ok, status: res.status};
                }""",
                {"username": init_username, "password": init_password},
            )
            if not login_res.get("ok"):
                raise RuntimeError(f"Ephemeral login failed: {login_res}")

            # 2) Capture / (workspace browser) in dark mode
            page.goto(f"{base_url}/", wait_until="networkidle")
            page.evaluate(
                """() => {
                    localStorage.setItem('hqcode-theme', 'dark');
                    document.documentElement.dataset.theme = 'dark';
                    // Mask host-specific subtitle/badge if any appears
                    for (const el of document.querySelectorAll('.host-pill, [data-host-name]')) {
                        if (el.textContent) el.textContent = 'hqcode-server';
                    }
                }"""
            )
            page.wait_for_timeout(450)
            screenshots["workspace"] = to_data_uri(page.screenshot(type="png"))

            # 3) Seed realistic collaboration agents, groups & messages in ephemeral state, then capture /collaboration
            seed_script = """async () => {
                const post = async (url, payload) => {
                    const r = await fetch(url, {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify(payload)
                    });
                    const txt = await r.text();
                    if (!r.ok) throw new Error(`POST ${url} -> ${r.status}: ${txt}`);
                    return txt ? JSON.parse(txt) : {};
                };
                await post('/api/collaboration/agents', {
                    agent_id: 'claude-arch',
                    name: 'Claude Architect',
                    platform: 'claude-code',
                    capabilities: ['architecture', 'planning', 'code-review'],
                    session_id: 'hqcode_s1'
                });
                await post('/api/collaboration/agents', {
                    agent_id: 'codex-worker',
                    name: 'Codex Worker',
                    platform: 'codex-cli',
                    capabilities: ['rust', 'frontend', 'testing'],
                    session_id: 'hqcode_s2'
                });
                await post('/api/collaboration/agents', {
                    agent_id: 'qa-verifier',
                    name: 'QA Verifier',
                    platform: 'opencode',
                    capabilities: ['e2e', 'cargo-test', 'release-gate'],
                    session_id: 'hqcode_s3'
                });
                const g1 = await post('/api/collaboration/groups', {
                    project_id: 'hqcode',
                    name: '核心重构组 · i18n-crate',
                    topic: 'shared crates + UI theme consistency + Playwright E2E gate',
                    owner_agent_id: 'claude-arch'
                });
                const g2 = await post('/api/collaboration/groups', {
                    project_id: 'hqcode',
                    name: '移动端配对巡检组 · mobile-qr',
                    topic: 'anti-prefetch pairing + soft keyboard bar + device revoke',
                    owner_agent_id: 'qa-verifier'
                });
                const gid = (g1.group && g1.group.group_id) || g1.group_id;
                if (gid) {
                    await post(`/api/collaboration/groups/${gid}/join`, {agent_id: 'codex-worker', role: 'executor'});
                    await post(`/api/collaboration/groups/${gid}/join`, {agent_id: 'qa-verifier', role: 'reviewer'});
                    const m1 = await post(`/api/collaboration/groups/${gid}/messages`, {
                        sender_agent_id: 'claude-arch',
                        kind: 'plan',
                        text: '[规划派发] 请将后端错误翻译抽入 crates/i18n_core，并统一 /downloads 与主站深浅主题及顶部导航。'
                    });
                    const m2 = await post(`/api/collaboration/groups/${gid}/messages`, {
                        sender_agent_id: 'codex-worker',
                        kind: 'progress',
                        text: '[执行完成] 已接入 localize_response 中间件与 theme-init.js，cargo test -p i18n_core 全部通过。'
                    });
                    const m3 = await post(`/api/collaboration/groups/${gid}/messages`, {
                        sender_agent_id: 'qa-verifier',
                        kind: 'verify',
                        text: '[复核通过] Playwright 7 页面全量断言通过：深浅主题切换 0 闪烁，401 错误按语言自动切换，可准备发布。'
                    });
                    for (const msgObj of [m1, m2, m3]) {
                        const mid = (msgObj.message && msgObj.message.message_id) || msgObj.message_id;
                        if (mid) {
                            await post(`/api/collaboration/messages/${mid}/ack`, {agent_id: 'codex-worker', status: 'accepted'});
                            await post(`/api/collaboration/messages/${mid}/ack`, {agent_id: 'qa-verifier', status: 'completed'});
                        }
                    }
                }
                return gid;
            }"""
            page.evaluate(seed_script)
            page.goto(f"{base_url}/collaboration", wait_until="networkidle")
            page.evaluate("localStorage.setItem('hqcode-theme', 'dark'); document.documentElement.dataset.theme = 'dark';")
            page.wait_for_timeout(700)
            # Click first group card/item if available so messages render
            page.evaluate(
                """() => {
                    const groupBtn = document.querySelector('#groups button, #groups .collab-item, #groups > div');
                    if (groupBtn) groupBtn.click();
                }"""
            )
            page.wait_for_timeout(450)
            screenshots["collaboration"] = to_data_uri(page.screenshot(type="png"))

            # 4) Capture /downloads (unified dark theme!)
            page.goto(f"{base_url}/downloads", wait_until="networkidle")
            page.evaluate("localStorage.setItem('hqcode-theme', 'dark'); document.documentElement.dataset.theme = 'dark';")
            page.wait_for_timeout(450)
            screenshots["downloads"] = to_data_uri(page.screenshot(type="png"))

            context.close()
            browser.close()
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
        shutil.rmtree(tmp_root, ignore_errors=True)

    return screenshots


def synthesize_audio(wav_path: Path, duration_sec: float = DURATION_SEC, sr: int = 44100) -> None:
    """Synthesize a clean, warm ambient electronic soundtrack with scene accent chimes."""
    n = int(duration_sec * sr)
    t = np.linspace(0.0, duration_sec, n, endpoint=False)

    # Chord progression: Am9 -> Fmaj7 -> Cmaj9 -> G6 (each chord 4.0s, looping smoothly)
    chords = [
        [220.00, 261.63, 329.63, 392.00, 493.88],  # Am9
        [174.61, 220.00, 261.63, 329.63, 392.00],  # Fmaj7
        [130.81, 196.00, 246.94, 293.66, 329.63],  # Cmaj9
        [196.00, 246.94, 293.66, 329.63, 440.00],  # G6
    ]
    chord_len = 4.0

    pad_l = np.zeros(n, dtype=np.float64)
    pad_r = np.zeros(n, dtype=np.float64)

    # Render smooth crossfaded chord segments
    total_bars = int(math.ceil(duration_sec / chord_len))
    for bar in range(total_bars):
        start_s = bar * chord_len
        end_s = min(duration_sec, (bar + 1) * chord_len)
        i0 = int(start_s * sr)
        i1 = int(end_s * sr)
        if i1 <= i0:
            continue
        seg_t = t[i0:i1] - start_s
        seg_dur = (i1 - i0) / sr
        attack = np.minimum(seg_t / 0.85, 1.0)
        release = np.minimum((seg_dur - seg_t) / 0.85, 1.0)
        env = np.sin(0.5 * np.pi * np.clip(attack, 0.0, 1.0)) * np.sin(0.5 * np.pi * np.clip(release, 0.0, 1.0))

        notes = chords[bar % len(chords)]
        for idx, freq in enumerate(notes):
            detune = 1.0 + (idx - 2) * 0.0016
            wave_l = 0.65 * np.sin(2.0 * np.pi * freq * detune * t[i0:i1]) + 0.12 * np.sin(2.0 * np.pi * freq * 2.0 * t[i0:i1])
            wave_r = 0.65 * np.sin(2.0 * np.pi * freq * (2.0 - detune) * t[i0:i1]) + 0.12 * np.sin(2.0 * np.pi * freq * 2.0 * t[i0:i1])
            weight = 0.14 if idx == 0 else 0.085
            pan = 0.35 + 0.3 * (idx / max(1, len(notes) - 1))
            pad_l[i0:i1] += weight * env * wave_l * (1.2 - pan)
            pad_r[i0:i1] += weight * env * wave_r * (0.2 + pan)

    # Subtle sub-bass pulse (every 0.5s, energetic yet unobtrusive)
    arp_notes = [440.0, 523.25, 659.25, 783.99, 659.25, 587.33, 523.25, 493.88]
    step_sec = 0.5
    num_steps = int(duration_sec / step_sec)
    arp_l = np.zeros(n, dtype=np.float64)
    arp_r = np.zeros(n, dtype=np.float64)
    for step in range(num_steps):
        st = step * step_sec
        i0 = int(st * sr)
        i1 = min(n, i0 + int(0.42 * sr))
        if i1 <= i0:
            continue
        lt = t[i0:i1] - st
        env = (1.0 - np.exp(-lt / 0.015)) * np.exp(-lt / 0.16)
        # Mildly lift energy during Scene 3 (hero: 13.5s - 25.5s)
        boost = 1.25 if 13.5 <= st <= 25.5 else 0.9
        freq = arp_notes[step % len(arp_notes)] * (1.0 if step % 16 < 12 else 1.5)
        tone = np.sin(2.0 * np.pi * freq * lt) * 0.08 * boost
        pan = 0.35 if step % 2 == 0 else 0.65
        arp_l[i0:i1] += env * tone * (1.1 - pan)
        arp_r[i0:i1] += env * tone * (0.1 + pan)

        # Gentle warm pulse on quarter-bar (every 1.0s)
        if step % 2 == 0:
            bi1 = min(n, i0 + int(0.28 * sr))
            bt = t[i0:bi1] - st
            benv = (1.0 - np.exp(-bt / 0.008)) * np.exp(-bt / 0.09)
            kick = np.sin(2.0 * np.pi * (88.0 * np.exp(-bt * 9.0) + 46.0) * bt) * 0.14 * boost
            arp_l[i0:bi1] += benv * kick
            arp_r[i0:bi1] += benv * kick

    # Clean glass-bell accent chimes on scene transitions
    chime_times = [0.2, 6.5, 13.5, 18.8, 25.5, 36.5, 43.0]
    chime_freqs = [659.25, 783.99, 880.00, 1046.50, 783.99, 880.00, 987.77]
    fx_l = np.zeros(n, dtype=np.float64)
    fx_r = np.zeros(n, dtype=np.float64)
    for ct, cf in zip(chime_times, chime_freqs):
        i0 = int(ct * sr)
        i1 = min(n, i0 + int(1.3 * sr))
        if i1 <= i0:
            continue
        lt = t[i0:i1] - ct
        env = (1.0 - np.exp(-lt / 0.012)) * np.exp(-lt / 0.42)
        bell = (0.7 * np.sin(2.0 * np.pi * cf * lt) + 0.25 * np.sin(2.0 * np.pi * cf * 1.5 * lt)) * 0.10
        fx_l[i0:i1] += env * bell * 0.9
        fx_r[i0:i1] += env * bell * 1.1

    mix_l = pad_l + arp_l + fx_l
    mix_r = pad_r + arp_r + fx_r

    # Master fade in / fade out & soft limiting
    fade_in = np.clip(t / 1.0, 0.0, 1.0)
    fade_out = np.clip((duration_sec - t) / 2.6, 0.0, 1.0)
    master_env = np.sin(0.5 * np.pi * fade_in) * np.sin(0.5 * np.pi * fade_out)

    mix_l = np.tanh(mix_l * master_env * 1.1) * 0.48
    mix_r = np.tanh(mix_r * master_env * 1.1) * 0.48

    stereo = np.stack([mix_l, mix_r], axis=1)
    pcm = np.clip(stereo * 32767.0, -32768, 32767).astype(np.int16)

    with wave.open(str(wav_path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())


def build_stage_html(screenshots: dict[str, str]) -> str:
    """Build deterministic 1920x1080 motion-graphics HTML controlled by window.renderAt(t)."""
    payload_json = json.dumps(screenshots)
    # Use Noto Sans CJK SC first for razor-sharp Chinese glyphs
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  html, body {{
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    background: #080d12;
    color: #f0f6fc;
    font-family: "Noto Sans CJK SC", "Noto Sans CJK", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }}
  code, pre, .mono {{
    font-family: "JetBrains Mono", "Cascadia Mono", "DejaVu Sans Mono", ui-monospace, monospace;
  }}
  #stage {{
    position: relative;
    width: 1920px;
    height: 1080px;
    overflow: hidden;
    background:
      radial-gradient(circle at 18% 22%, rgba(63, 185, 80, 0.18), transparent 44%),
      radial-gradient(circle at 82% 76%, rgba(88, 166, 255, 0.16), transparent 46%),
      linear-gradient(135deg, #070b10 0%, #0d1520 52%, #081018 100%);
  }}
  .grid-bg {{
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(139, 148, 158, 0.045) 1px, transparent 1px),
      linear-gradient(90deg, rgba(139, 148, 158, 0.045) 1px, transparent 1px);
    background-size: 64px 64px;
    mask-image: radial-gradient(ellipse at center, black 55%, transparent 96%);
  }}
  .scene {{
    position: absolute;
    inset: 0;
    opacity: 0;
    pointer-events: none;
    padding: 72px 96px;
    display: flex;
    flex-direction: column;
    justify-content: center;
  }}
  .badge-pill {{
    display: inline-flex;
    align-items: center;
    gap: 10px;
    padding: 8px 18px;
    border-radius: 999px;
    border: 1px solid rgba(63, 185, 80, 0.45);
    background: rgba(22, 27, 34, 0.92);
    color: #56d364;
    font-size: 20px;
    font-weight: 600;
    letter-spacing: 0.4px;
    width: fit-content;
  }}
  .badge-pill.blue {{
    border-color: rgba(88, 166, 255, 0.45);
    color: #79c0ff;
  }}
  .dot-live {{
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #3fb950;
    box-shadow: 0 0 14px #3fb950;
  }}
  .dot-blue {{
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #58a6ff;
    box-shadow: 0 0 14px #58a6ff;
  }}

  /* Top subtle brand watermark inside slides */
  .top-chrome {{
    position: absolute;
    top: 34px;
    left: 64px;
    right: 64px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    z-index: 30;
    opacity: 0.9;
  }}
  .top-brand {{
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 22px;
    font-weight: 700;
    color: #e6edf3;
  }}
  .top-progress-wrap {{
    display: flex;
    align-items: center;
    gap: 16px;
    font-size: 16px;
    color: #8b949e;
  }}
  .progress-track {{
    width: 240px;
    height: 5px;
    border-radius: 999px;
    background: rgba(255,255,255,0.09);
    overflow: hidden;
  }}
  .progress-fill {{
    height: 100%;
    width: 0%;
    background: linear-gradient(90deg, #3fb950, #58a6ff);
    border-radius: 999px;
  }}

  /* Scene 1: Brand Reveal */
  .s1-wrap {{
    display: grid;
    grid-template-columns: 1.15fr 0.85fr;
    gap: 64px;
    align-items: center;
  }}
  .s1-title-row {{
    display: flex;
    align-items: center;
    gap: 24px;
    margin-top: 24px;
  }}
  .s1-orb {{
    width: 58px;
    height: 58px;
    border-radius: 18px;
    background: linear-gradient(135deg, #3fb950, #238636);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 28px;
    font-weight: 800;
    color: #081018;
    box-shadow: 0 0 42px rgba(63, 185, 80, 0.42);
  }}
  .s1-h1 {{
    font-size: 92px;
    font-weight: 800;
    letter-spacing: -2px;
    line-height: 1.05;
    background: linear-gradient(135deg, #ffffff 15%, #a5d6ff 65%, #7ee787 100%);
    -webkit-background-clip: text;
    color: transparent;
  }}
  .s1-sub {{
    margin-top: 22px;
    font-size: 38px;
    font-weight: 700;
    color: #e6edf3;
    line-height: 1.35;
  }}
  .s1-desc {{
    margin-top: 18px;
    font-size: 24px;
    color: #9fb1c4;
    line-height: 1.6;
    max-width: 820px;
  }}
  .s1-pills {{
    margin-top: 34px;
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
  }}
  .tag-chip {{
    padding: 12px 22px;
    border-radius: 12px;
    background: rgba(22, 27, 34, 0.92);
    border: 1px solid #2b384b;
    font-size: 21px;
    font-weight: 600;
    color: #d2deea;
  }}
  .tag-chip strong {{
    color: #56d364;
  }}
  .term-card {{
    background: #0d1117;
    border: 1.5px solid #2a3647;
    border-radius: 18px;
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.55);
    overflow: hidden;
  }}
  .term-head {{
    padding: 16px 22px;
    background: #131a23;
    border-bottom: 1px solid #232d3b;
    display: flex;
    align-items: center;
    gap: 10px;
  }}
  .win-dot {{ width: 13px; height: 13px; border-radius: 50%; }}
  .term-body {{
    padding: 28px 30px;
    font-size: 20px;
    line-height: 1.85;
  }}
  .c-blue {{ color: #79c0ff; }}
  .c-green {{ color: #56d364; }}
  .c-muted {{ color: #8b949e; }}
  .c-amber {{ color: #e3b341; }}

  /* Scene 2: Comparison */
  .sec-header {{
    margin-bottom: 36px;
  }}
  .sec-h2 {{
    margin-top: 14px;
    font-size: 56px;
    font-weight: 800;
    letter-spacing: -1px;
    line-height: 1.2;
  }}
  .cmp-grid {{
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 36px;
    align-items: stretch;
  }}
  .cmp-card {{
    border-radius: 22px;
    padding: 36px 40px;
    border: 1.5px solid #293342;
    background: rgba(13, 19, 27, 0.92);
    display: flex;
    flex-direction: column;
    gap: 22px;
  }}
  .cmp-card.hero {{
    border-color: rgba(63, 185, 80, 0.55);
    background: linear-gradient(160deg, rgba(14, 27, 24, 0.96), rgba(13, 19, 29, 0.96));
    box-shadow: 0 22px 60px rgba(46, 160, 67, 0.14);
  }}
  .cmp-title {{
    font-size: 32px;
    font-weight: 800;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }}
  .cmp-item {{
    padding: 18px 22px;
    border-radius: 14px;
    background: rgba(255,255,255,0.03);
    border: 1px solid rgba(255,255,255,0.06);
  }}
  .cmp-item-title {{
    font-size: 23px;
    font-weight: 700;
    margin-bottom: 6px;
  }}
  .cmp-item-desc {{
    font-size: 19px;
    color: #98a8ba;
    line-height: 1.5;
  }}

  /* Scene 3: Hero — Terminal Group Collaboration */
  .s3-board {{
    position: relative;
    display: grid;
    grid-template-columns: 410px 1fr;
    gap: 24px;
    height: 620px;
  }}
  .s3-sidebar {{
    background: #0d131c;
    border: 1.5px solid #283546;
    border-radius: 20px;
    padding: 24px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }}
  .s3-side-title {{
    font-size: 18px;
    font-weight: 700;
    color: #8b949e;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    margin-bottom: 4px;
  }}
  .group-item {{
    padding: 18px 20px;
    border-radius: 14px;
    border: 1px solid #243040;
    background: #111924;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }}
  .group-item.active {{
    border-color: #3fb950;
    background: linear-gradient(135deg, rgba(46, 160, 67, 0.16), rgba(17, 25, 36, 0.98));
    box-shadow: 0 0 28px rgba(63, 185, 80, 0.14);
  }}
  .group-row {{
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 22px;
    font-weight: 700;
  }}
  .group-count {{
    padding: 3px 12px;
    border-radius: 999px;
    font-size: 16px;
    background: rgba(63, 185, 80, 0.2);
    color: #56d364;
  }}
  .group-meta {{
    font-size: 17px;
    color: #92a4b8;
  }}
  .s3-main {{
    position: relative;
    background: #0d131c;
    border: 1.5px solid #283546;
    border-radius: 20px;
    padding: 24px 28px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }}
  .s3-lanes {{
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 18px;
    height: 365px;
    position: relative;
    z-index: 2;
  }}
  .lane-card {{
    background: #090e14;
    border: 1.5px solid #263344;
    border-radius: 16px;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }}
  .lane-card.role-plan {{ border-top: 4px solid #a371f7; }}
  .lane-card.role-exec {{ border-top: 4px solid #3fb950; }}
  .lane-card.role-qa {{ border-top: 4px solid #58a6ff; }}
  .lane-head {{
    display: flex;
    align-items: center;
    justify-content: space-between;
  }}
  .role-badge {{
    padding: 4px 12px;
    border-radius: 8px;
    font-size: 16px;
    font-weight: 700;
  }}
  .rb-plan {{ background: rgba(163, 113, 247, 0.18); color: #d2a8ff; }}
  .rb-exec {{ background: rgba(63, 185, 80, 0.18); color: #7ee787; }}
  .rb-qa {{ background: rgba(88, 166, 255, 0.18); color: #79c0ff; }}
  .lane-name {{
    font-size: 20px;
    font-weight: 700;
    color: #f0f6fc;
  }}
  .lane-log {{
    font-size: 16px;
    line-height: 1.65;
    color: #c9d1d9;
    background: #06090d;
    border: 1px solid #1c2531;
    border-radius: 10px;
    padding: 14px;
    flex: 1;
    overflow: hidden;
  }}
  .s3-bus {{
    height: 168px;
    border-radius: 16px;
    background: #090e15;
    border: 1px solid #243244;
    padding: 16px 22px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 10px;
  }}
  .bus-msg {{
    display: flex;
    align-items: center;
    gap: 14px;
    font-size: 18px;
    padding: 8px 14px;
    border-radius: 10px;
    background: rgba(255,255,255,0.03);
  }}
  .s3-footer-pills {{
    margin-top: 22px;
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 16px;
  }}
  .mini-pillar {{
    padding: 14px 18px;
    border-radius: 12px;
    background: rgba(17, 25, 36, 0.9);
    border: 1px solid #293648;
    font-size: 20px;
    font-weight: 700;
    text-align: center;
    color: #dbe7f3;
  }}

  /* Scene 4: Real UI Showcase */
  .s4-stage {{
    position: relative;
    height: 700px;
    width: 100%;
  }}
  .ui-frame {{
    position: absolute;
    inset: 0;
    display: grid;
    grid-template-columns: 1.48fr 0.52fr;
    gap: 32px;
    align-items: center;
    opacity: 0;
  }}
  .browser-shot {{
    background: #0d1117;
    border: 1.5px solid #2e3b4e;
    border-radius: 18px;
    overflow: hidden;
    box-shadow: 0 28px 80px rgba(0, 0, 0, 0.65);
  }}
  .browser-bar {{
    height: 44px;
    background: #141c27;
    border-bottom: 1px solid #263141;
    padding: 0 18px;
    display: flex;
    align-items: center;
    gap: 10px;
  }}
  .browser-url {{
    margin-left: 14px;
    padding: 4px 16px;
    border-radius: 8px;
    background: #0b1017;
    border: 1px solid #273242;
    font-size: 15px;
    color: #9fb1c4;
  }}
  .shot-img-wrap {{
    width: 100%;
    height: 610px;
    overflow: hidden;
    background: #0d1117;
  }}
  .shot-img-wrap img {{
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: top center;
    display: block;
  }}
  .ui-side-info {{
    display: flex;
    flex-direction: column;
    gap: 18px;
  }}
  .ui-side-card {{
    padding: 22px 24px;
    border-radius: 16px;
    background: rgba(15, 22, 32, 0.92);
    border: 1px solid #2a3749;
  }}
  .ui-side-card h3 {{
    font-size: 25px;
    font-weight: 700;
    color: #56d364;
    margin-bottom: 8px;
  }}
  .ui-side-card p {{
    font-size: 19px;
    color: #b4c2d0;
    line-height: 1.55;
  }}

  /* Scene 5: CLI + Features */
  .s5-grid {{
    display: grid;
    grid-template-columns: 1.05fr 0.95fr;
    gap: 44px;
    align-items: center;
  }}
  .metric-grid {{
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 20px;
  }}
  .metric-card {{
    padding: 28px 26px;
    border-radius: 18px;
    background: rgba(14, 20, 29, 0.94);
    border: 1.5px solid #293648;
  }}
  .metric-val {{
    font-size: 40px;
    font-weight: 800;
    color: #56d364;
    margin-bottom: 8px;
  }}
  .metric-val.blue {{ color: #79c0ff; }}
  .metric-lbl {{
    font-size: 22px;
    font-weight: 700;
    margin-bottom: 6px;
  }}
  .metric-sub {{
    font-size: 17px;
    color: #8f9fb2;
    line-height: 1.5;
  }}

  /* Scene 6: Outro */
  .s6-center {{
    align-items: center;
    text-align: center;
  }}
  .s6-logo {{
    font-size: 108px;
    font-weight: 800;
    letter-spacing: -2.5px;
    background: linear-gradient(135deg, #ffffff 10%, #79c0ff 55%, #56d364 100%);
    -webkit-background-clip: text;
    color: transparent;
    margin-top: 18px;
  }}
  .s6-slogan {{
    margin-top: 20px;
    font-size: 40px;
    font-weight: 700;
    color: #e6edf3;
  }}
  .s6-url {{
    margin-top: 34px;
    padding: 18px 36px;
    border-radius: 16px;
    border: 1.5px solid rgba(63, 185, 80, 0.55);
    background: rgba(16, 26, 24, 0.9);
    font-size: 28px;
    font-weight: 700;
    color: #7ee787;
  }}
</style>
</head>
<body>
<div id="stage">
  <div class="grid-bg"></div>

  <div class="top-chrome" id="top-chrome">
    <div class="top-brand">
      <span class="dot-live"></span>
      <span>HQCode</span>
      <span style="color:#8b949e;font-weight:500;font-size:18px;">| Coding Agents' Headquarters</span>
    </div>
    <div class="top-progress-wrap">
      <span id="chrome-chapter">01 / 06 品牌发布</span>
      <div class="progress-track"><div class="progress-fill" id="progress-fill"></div></div>
    </div>
  </div>

  <!-- SCENE 1: BRAND REVEAL (0.0s - 6.5s) -->
  <section class="scene" id="scene-1">
    <div class="s1-wrap">
      <div>
        <div class="badge-pill" id="s1-badge"><span class="dot-live"></span> MIT 开源 · Rust 单二进制控制面</div>
        <div class="s1-title-row" id="s1-title">
          <div class="s1-orb mono">HQ</div>
          <h1 class="s1-h1">HQCode</h1>
        </div>
        <div class="s1-sub" id="s1-sub">Your Coding Agents' Headquarters<br/>让每一个 AI 编程终端常驻、同步、可协同</div>
        <p class="s1-desc" id="s1-desc">
          原生隔离 tmux 会话接管 Claude Code、Codex CLI、OpenCode 与交互式 Shell。
          不修改原生配置、关浏览器不掉线，支持多终端分组协作与手机扫码无缝接管。
        </p>
        <div class="s1-pills" id="s1-pills">
          <div class="tag-chip"><strong>Rust</strong> 单文件服务端</div>
          <div class="tag-chip"><strong>终端分组</strong> 多代理协同</div>
          <div class="tag-chip"><strong>零环境注入</strong> 原生上下文</div>
          <div class="tag-chip"><strong>中 / 英双语</strong> 全栈实时切换</div>
        </div>
      </div>
      <div class="term-card" id="s1-card">
        <div class="term-head">
          <span class="win-dot" style="background:#f85149"></span>
          <span class="win-dot" style="background:#d29922"></span>
          <span class="win-dot" style="background:#3fb950"></span>
          <span class="mono c-muted" style="margin-left:10px;font-size:16px;">hqcode · tmux -L hqcode_s1</span>
        </div>
        <div class="term-body mono">
          <div id="s1-line1" class="c-blue">$ hqcode serve --lan --workspace ~/projects</div>
          <div id="s1-line2" class="c-green">✓ listening on 0.0.0.0:19900 (single Rust binary)</div>
          <div id="s1-line3" class="c-muted">● group/refactor   claude-arch ⇄ codex-worker ⇄ qa</div>
          <div id="s1-line4" class="c-green">● tmux-isolated   0 env injection · 100% native CLI</div>
          <div id="s1-line5" class="c-amber">● remote-pairing  one-time QR ready for mobile</div>
          <div id="s1-line6" class="c-blue" style="margin-top:10px;">+ Ready for multi-agent group handoff ✓</div>
        </div>
      </div>
    </div>
  </section>

  <!-- SCENE 2: WHY SERVER-FIRST (6.5s - 13.5s) -->
  <section class="scene" id="scene-2">
    <div class="sec-header" id="s2-head">
      <div class="badge-pill blue"><span class="dot-blue"></span> 架构革新 · Server-First</div>
      <h2 class="sec-h2">告别桌面套壳断线与孤岛终端</h2>
    </div>
    <div class="cmp-grid">
      <div class="cmp-card" id="s2-left">
        <div class="cmp-title" style="color:#9fb1c4;">
          <span>传统本地桌面外壳 / 散乱窗口</span>
          <span style="font-size:18px;color:#f85149;">痛点</span>
        </div>
        <div class="cmp-item">
          <div class="cmp-item-title">会话强绑定桌面进程</div>
          <div class="cmp-item-desc">电脑休眠、更新或关闭窗口即中断长任务，进度与终端上下文难恢复</div>
        </div>
        <div class="cmp-item">
          <div class="cmp-item-title">多窗口各自为战</div>
          <div class="cmp-item-desc">规划、编码与测试终端彼此隔离，全靠人工来回复制粘贴上下文</div>
        </div>
        <div class="cmp-item">
          <div class="cmp-item-title">二次封装滞后且重度</div>
          <div class="cmp-item-desc">桌面依赖动辄数百 MB，且容易吞掉上游 CLI 最新交互与斜杠指令</div>
        </div>
      </div>
      <div class="cmp-card hero" id="s2-right">
        <div class="cmp-title" style="color:#7ee787;">
          <span>HQCode · 服务端控制面</span>
          <span style="font-size:18px;color:#56d364;">优势</span>
        </div>
        <div class="cmp-item" style="border-color:rgba(63,185,80,0.28);">
          <div class="cmp-item-title" style="color:#7ee787;">独立 tmux 常驻隔离</div>
          <div class="cmp-item-desc">按会话隔离 socket 与 systemd scope，刷新或重启控制面不丢失任何终端现场</div>
        </div>
        <div class="cmp-item" style="border-color:rgba(63,185,80,0.28);">
          <div class="cmp-item-title" style="color:#7ee787;">终端分组与智能体协作</div>
          <div class="cmp-item-desc">按项目/专题建立协作分组，规划・执行・复核跨终端有序接力与确认</div>
        </div>
        <div class="cmp-item" style="border-color:rgba(63,185,80,0.28);">
          <div class="cmp-item-title" style="color:#7ee787;">Terminal I/O Only 零注入</div>
          <div class="cmp-item-desc">不覆盖 HOME / CODEX_HOME，完整保留原生工具链并在桌面与手机端实时接管</div>
        </div>
      </div>
    </div>
  </section>

  <!-- SCENE 3: HERO - TERMINAL GROUP COLLABORATION (13.5s - 25.5s) -->
  <section class="scene" id="scene-3">
    <div class="sec-header" style="margin-bottom:24px;" id="s3-head">
      <div class="badge-pill"><span class="dot-live"></span> 核心亮点 · 终端分组协作</div>
      <h2 class="sec-h2" style="font-size:50px;">把零散终端组织成有分工、有回执的 AI 工程战队</h2>
    </div>
    <div class="s3-board" id="s3-board">
      <div class="s3-sidebar">
        <div class="s3-side-title">项目终端分组 / Groups</div>
        <div class="group-item active" id="s3-g1">
          <div class="group-row"><span>🚀 核心重构组</span><span class="group-count">3 在线</span></div>
          <div class="group-meta">i18n_core + 主题统一 · seq #18</div>
        </div>
        <div class="group-item" id="s3-g2">
          <div class="group-row"><span>🧪 验收巡检组</span><span class="group-count" style="background:rgba(88,166,255,0.2);color:#79c0ff;">2 就绪</span></div>
          <div class="group-meta">Playwright E2E + Cargo 门禁</div>
        </div>
        <div class="group-item" id="s3-g3">
          <div class="group-row"><span>📦 发版同步组</span><span class="group-count" style="background:rgba(139,148,158,0.2);color:#c9d1d9;">1 待命</span></div>
          <div class="group-meta">双仓 Crate 同步 · 脱敏校验</div>
        </div>
        <div style="margin-top:auto;padding:16px;border-radius:12px;background:#0a1017;border:1px solid #223042;">
          <div style="font-size:17px;font-weight:700;color:#79c0ff;margin-bottom:6px;">为什么分组协作更高效？</div>
          <div style="font-size:16px;color:#98a8ba;line-height:1.55;">
            每个终端专注于明确角色，任务消息与 <span class="mono c-green">Ack 回执</span> 留痕可追溯，告别上下文互相污染。
          </div>
        </div>
      </div>

      <div class="s3-main">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
          <div style="font-size:22px;font-weight:700;">活跃协作分组：<span class="c-green">核心重构组 · i18n-crate</span></div>
          <div class="mono" style="font-size:16px;color:#8b949e;" id="s3-status-txt">消息投递与状态回执同步中...</div>
        </div>

        <div class="s3-lanes">
          <div class="lane-card role-plan" id="s3-lane1">
            <div class="lane-head">
              <span class="role-badge rb-plan">规划 Architect</span>
              <span class="mono c-muted" style="font-size:15px;">tmux · s1</span>
            </div>
            <div class="lane-name">Claude Code · 方案拆解</div>
            <div class="lane-log mono" id="s3-log1">
              <div class="c-muted">$ claude --session plan-i18n</div>
              <div style="color:#d2a8ff;margin-top:6px;">[已分析] 识别 401 错误未翻译、/downloads 浅色背景漂移</div>
              <div class="c-green" style="margin-top:6px;">→ 向分组派发：抽离 crates/i18n_core 并统一全站 Theme</div>
            </div>
          </div>

          <div class="lane-card role-exec" id="s3-lane2">
            <div class="lane-head">
              <span class="role-badge rb-exec">执行 Executor</span>
              <span class="mono c-muted" style="font-size:15px;">tmux · s2</span>
            </div>
            <div class="lane-name">Codex CLI · 编码实施</div>
            <div class="lane-log mono" id="s3-log2">
              <div class="c-muted">$ codex --group core-refactor</div>
              <div class="c-blue" style="margin-top:6px;">[收到派发 seq#16] 创建 i18n_core + localize_response</div>
              <div class="c-green" style="margin-top:6px;">✓ 更新 6 个页面 + downloads.rs + 双端同步完成</div>
            </div>
          </div>

          <div class="lane-card role-qa" id="s3-lane3">
            <div class="lane-head">
              <span class="role-badge rb-qa">复核 Verifier</span>
              <span class="mono c-muted" style="font-size:15px;">tmux · s3</span>
            </div>
            <div class="lane-name">OpenCode / QA · 门禁验收</div>
            <div class="lane-log mono" id="s3-log3">
              <div class="c-muted">$ cargo test --offline -p i18n_core</div>
              <div class="c-blue" style="margin-top:6px;">[核验 Diff] 59 Node tests + Playwright 7 routes</div>
              <div class="c-green" style="margin-top:6px;">✓ 全部断言通过 → 回传 Ack[pass]</div>
            </div>
          </div>
        </div>

        <div class="s3-bus" id="s3-bus">
          <div style="font-size:16px;font-weight:700;color:#8b949e;display:flex;justify-content:space-between;">
            <span>群组消息总线 · Group Discussion Stream</span>
            <span class="mono c-green">Markdown 投影 · 幂等发信 · 已读回执</span>
          </div>
          <div class="bus-msg" id="s3-msg1">
            <span class="role-badge rb-plan">Claude Architect</span>
            <span>@codex-worker 拆分 i18n_core 共享 Crate，让双项目通过统一依赖自然同步</span>
            <span class="mono c-green" style="margin-left:auto;">✓ Acked (2/2)</span>
          </div>
          <div class="bus-msg" id="s3-msg2">
            <span class="role-badge rb-exec">Codex Worker</span>
            <span>已完成 crates/i18n_core 与 /downloads 暗色主题对齐，请 QA 复核 7 个路由页面</span>
            <span class="mono c-blue" style="margin-left:auto;">✓ Verified</span>
          </div>
        </div>
      </div>
    </div>
    <div class="s3-footer-pills" id="s3-pillars">
      <div class="mini-pillar">按项目主题分组管理</div>
      <div class="mini-pillar">规划・执行・复核明确分工</div>
      <div class="mini-pillar">幂等发信与 Ack 确认回执</div>
      <div class="mini-pillar">不绑定私有云・本机即跑</div>
    </div>
  </section>

  <!-- SCENE 4: REAL UI SHOWCASE (25.5s - 36.5s) -->
  <section class="scene" id="scene-4">
    <div class="sec-header" style="margin-bottom:24px;" id="s4-head">
      <div class="badge-pill blue"><span class="dot-blue"></span> 实机界面演示 · 统一视觉与全栈双语</div>
      <h2 class="sec-h2" style="font-size:48px;">真实控制面体验：分组协作・统一主题・中英双语</h2>
    </div>
    <div class="s4-stage">
      <!-- Slide 4A: Collaboration -->
      <div class="ui-frame" id="s4-f1">
        <div class="browser-shot">
          <div class="browser-bar">
            <span class="win-dot" style="background:#f85149"></span>
            <span class="win-dot" style="background:#d29922"></span>
            <span class="win-dot" style="background:#3fb950"></span>
            <span class="browser-url mono">http://your-host:19900/collaboration</span>
          </div>
          <div class="shot-img-wrap"><img id="img-collab" alt="HQCode Collaboration"/></div>
        </div>
        <div class="ui-side-info">
          <div class="ui-side-card">
            <h3>真实协作面板 · /collaboration</h3>
            <p>左侧统一管理注册智能体与会话状态，中间按项目分组展示讨论主题，右侧实时流式展示分组消息与成员确认。</p>
          </div>
          <div class="ui-side-card">
            <h3>状态与审计可追溯</h3>
            <p>内置 seq 序号、成员身份准入校验与 Markdown 投影，多代理长时间配合也不乱序。</p>
          </div>
        </div>
      </div>

      <!-- Slide 4B: Downloads Unified Dark Theme -->
      <div class="ui-frame" id="s4-f2">
        <div class="browser-shot">
          <div class="browser-bar">
            <span class="win-dot" style="background:#f85149"></span>
            <span class="win-dot" style="background:#d29922"></span>
            <span class="win-dot" style="background:#3fb950"></span>
            <span class="browser-url mono">http://your-host:19900/downloads</span>
          </div>
          <div class="shot-img-wrap"><img id="img-downloads" alt="HQCode Downloads"/></div>
        </div>
        <div class="ui-side-info">
          <div class="ui-side-card">
            <h3>全站主题规范化 · /downloads</h3>
            <p>全面统一深色/浅色主题变量与 8 项顶部导航栏，跨标签页切换视觉连贯、零闪烁。</p>
          </div>
          <div class="ui-side-card">
            <h3>共享核心自动同步</h3>
            <p>通过 workspace 共享 crate 架构，国际化词典与核心能力可在双项目间高效协同更新。</p>
          </div>
        </div>
      </div>

      <!-- Slide 4C: Instant EN / ZH Login + Fullstack i18n -->
      <div class="ui-frame" id="s4-f3">
        <div class="browser-shot">
          <div class="browser-bar">
            <span class="win-dot" style="background:#f85149"></span>
            <span class="win-dot" style="background:#d29922"></span>
            <span class="win-dot" style="background:#3fb950"></span>
            <span class="browser-url mono">http://your-host:19900/login (中文 / English)</span>
          </div>
          <div class="shot-img-wrap" style="display:grid;grid-template-columns:1fr 1fr;gap:4px;background:#1c2531;">
            <img id="img-login-zh" style="object-fit:cover;object-position:center;" alt="Login ZH"/>
            <img id="img-login-en" style="object-fit:cover;object-position:center;" alt="Login EN"/>
          </div>
        </div>
        <div class="ui-side-info">
          <div class="ui-side-card">
            <h3>中英双语全栈同步</h3>
            <p>页面按钮一键切换中文与 English，同时通过 Cookie 与请求中间件自动本地化后端 401/4xx 接口报错。</p>
          </div>
          <div class="ui-side-card">
            <h3>安全引导与便捷运维</h3>
            <p>支持首次引导密码自动清理，以及 <span class="mono c-green">hqcode passwd / doctor / pair</span> 本地运维命令。</p>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- SCENE 5: CLI DEPLOY & KEY METRICS (36.5s - 43.0s) -->
  <section class="scene" id="scene-5">
    <div class="sec-header" style="margin-bottom:34px;" id="s5-head">
      <div class="badge-pill"><span class="dot-live"></span> 极简部署与跨端接管</div>
      <h2 class="sec-h2">一条命令启动，桌面与手机随时接管现场</h2>
    </div>
    <div class="s5-grid">
      <div class="term-card" id="s5-term">
        <div class="term-head">
          <span class="win-dot" style="background:#f85149"></span>
          <span class="win-dot" style="background:#d29922"></span>
          <span class="win-dot" style="background:#3fb950"></span>
          <span class="mono c-muted" style="margin-left:10px;font-size:16px;">quickstart · bash</span>
        </div>
        <div class="term-body mono" style="font-size:21px;line-height:1.95;">
          <div class="c-blue">$ hqcode doctor</div>
          <div class="c-green">✓ tmux · git · claude · codex · opencode ready</div>
          <div class="c-blue" style="margin-top:12px;">$ hqcode serve --lan --workspace ~/workspace</div>
          <div class="c-muted">→ Web UI:  http://&lt;your-lan-ip&gt;:19900</div>
          <div class="c-green">→ Mobile:  one-time anti-prefetch QR generated</div>
          <div class="c-blue" style="margin-top:12px;">$ hqcode use api "primary"</div>
          <div class="c-amber">✓ terminal presets switched cleanly without leaks</div>
        </div>
      </div>
      <div class="metric-grid" id="s5-metrics">
        <div class="metric-card">
          <div class="metric-val">Rust</div>
          <div class="metric-lbl">单二进制轻量化控制面</div>
          <div class="metric-sub">无沉重桌面运行时，适合开发机、WSL2 与轻量云主机常驻</div>
        </div>
        <div class="metric-card">
          <div class="metric-val blue">tmux</div>
          <div class="metric-lbl">进程重启不断线</div>
          <div class="metric-sub">按会话隔离 socket，关闭浏览器或更新重启依然保留现场</div>
        </div>
        <div class="metric-card">
          <div class="metric-val blue">Teams</div>
          <div class="metric-lbl">分组多终端协同</div>
          <div class="metric-sub">Claude / Codex / OpenCode 分组编排，消息回执一目了然</div>
        </div>
        <div class="metric-card">
          <div class="metric-val">i18n</div>
          <div class="metric-lbl">中英双语・安全扫码</div>
          <div class="metric-sub">前后端一致本地化，支持手机防预取扫码接管与秒级吊销</div>
        </div>
      </div>
    </div>
  </section>

  <!-- SCENE 6: OUTRO (43.0s - 48.0s) -->
  <section class="scene s6-center" id="scene-6">
    <div class="badge-pill" id="s6-badge"><span class="dot-live"></span> Open Source · MIT License</div>
    <div class="s6-logo" id="s6-logo">HQCode</div>
    <div class="s6-slogan" id="s6-slogan">把每一个终端，组织成高效协作的 AI 工程战队</div>
    <div style="margin-top:18px;font-size:25px;color:#9fb1c4;" id="s6-sub">
      终端分组协作 · 原生 tmux 常驻 · 零注入兼容 Claude Code / Codex / OpenCode
    </div>
    <div class="s6-url mono" id="s6-url">github.com/beyondcy1013/hqcode</div>
  </section>
</div>

<script>
const SHOTS = {payload_json};
document.getElementById('img-collab').src = SHOTS.collaboration;
document.getElementById('img-downloads').src = SHOTS.downloads;
document.getElementById('img-login-zh').src = SHOTS.login_zh;
document.getElementById('img-login-en').src = SHOTS.login_en;

function clamp(v, a = 0, b = 1) {{ return Math.max(a, Math.min(b, v)); }}
function easeOutCubic(x) {{ x = clamp(x); return 1 - Math.pow(1 - x, 3); }}
function easeInOutCubic(x) {{ x = clamp(x); return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2; }}

function sceneWindowOpacity(t, start, end, fadeIn = 0.5, fadeOut = 0.45) {{
  if (t < start || t > end) return 0;
  const fi = fadeIn > 0 ? clamp((t - start) / fadeIn) : 1;
  const fo = fadeOut > 0 ? clamp((end - t) / fadeOut) : 1;
  return Math.min(fi, fo);
}}

function setAnim(id, progress, dy = 26, scaleFrom = 1) {{
  const el = document.getElementById(id);
  if (!el) return;
  const e = easeOutCubic(progress);
  el.style.opacity = e;
  el.style.transform = `translate3d(0, ${{(1 - e) * dy}}px, 0) scale(${{scaleFrom + (1 - scaleFrom) * e}})`;
}}

const CHAPTERS = [
  [0.0, 6.5, '01 / 06 品牌与定位'],
  [6.5, 13.5, '02 / 06 Server-First 架构'],
  [13.5, 25.5, '03 / 06 核心亮点：终端分组协作'],
  [25.5, 36.5, '04 / 06 实机界面演示'],
  [36.5, 43.0, '05 / 06 极简部署与特性'],
  [43.0, 48.1, '06 / 06 立即体验 HQCode'],
];

window.renderAt = function(t) {{
  const pct = clamp(t / {DURATION_SEC:.2f}) * 100;
  document.getElementById('progress-fill').style.width = pct.toFixed(2) + '%';
  for (const [a, b, label] of CHAPTERS) {{
    if (t >= a && t <= b) {{
      document.getElementById('chrome-chapter').textContent = label;
      break;
    }}
  }}
  document.getElementById('top-chrome').style.opacity = t > 43.3 ? clamp(1 - (t - 43.3) / 0.6) : 0.92;

  // Scene 1: 0.0 - 6.5
  const s1 = sceneWindowOpacity(t, 0.0, 6.6, 0.35, 0.45);
  document.getElementById('scene-1').style.opacity = s1;
  if (s1 > 0) {{
    setAnim('s1-badge', (t - 0.1) / 0.6, 18);
    setAnim('s1-title', (t - 0.25) / 0.7, 24);
    setAnim('s1-sub', (t - 0.5) / 0.7, 24);
    setAnim('s1-desc', (t - 0.75) / 0.7, 20);
    setAnim('s1-pills', (t - 1.0) / 0.7, 18);
    setAnim('s1-card', (t - 0.6) / 0.9, 30, 0.97);
    const lines = ['s1-line1', 's1-line2', 's1-line3', 's1-line4', 's1-line5', 's1-line6'];
    lines.forEach((id, i) => {{
      const p = clamp((t - (1.1 + i * 0.55)) / 0.4);
      document.getElementById(id).style.opacity = p;
    }});
  }}

  // Scene 2: 6.5 - 13.5
  const s2 = sceneWindowOpacity(t, 6.4, 13.6, 0.45, 0.45);
  document.getElementById('scene-2').style.opacity = s2;
  if (s2 > 0) {{
    setAnim('s2-head', (t - 6.5) / 0.6, 22);
    setAnim('s2-left', (t - 6.9) / 0.8, 30);
    setAnim('s2-right', (t - 7.3) / 0.8, 30, 0.98);
  }}

  // Scene 3: 13.5 - 25.5 (Hero: Terminal Group Collaboration)
  const s3 = sceneWindowOpacity(t, 13.4, 25.6, 0.45, 0.45);
  document.getElementById('scene-3').style.opacity = s3;
  if (s3 > 0) {{
    setAnim('s3-head', (t - 13.5) / 0.6, 20);
    setAnim('s3-board', (t - 13.8) / 0.75, 24);
    setAnim('s3-g1', (t - 14.0) / 0.5, 14);
    setAnim('s3-g2', (t - 14.3) / 0.5, 14);
    setAnim('s3-g3', (t - 14.6) / 0.5, 14);
    setAnim('s3-lane1', (t - 14.7) / 0.7, 22);
    setAnim('s3-lane2', (t - 15.6) / 0.7, 22);
    setAnim('s3-lane3', (t - 16.5) / 0.7, 22);
    setAnim('s3-msg1', (t - 17.6) / 0.65, 16);
    setAnim('s3-msg2', (t - 19.2) / 0.65, 16);
    setAnim('s3-pillars', (t - 18.0) / 0.7, 18);

    const status = document.getElementById('s3-status-txt');
    if (t < 16.2) status.textContent = '1/3 规划终端拆解任务并向分组派发...';
    else if (t < 18.8) status.textContent = '2/3 执行终端接收消息并完成双仓改动...';
    else status.textContent = '3/3 复核终端完成门禁测试 → 群组 Ack 通过 ✓';
  }}

  // Scene 4: 25.5 - 36.5 (Real UI Gallery - 3 subframes ~3.6s each)
  const s4 = sceneWindowOpacity(t, 25.4, 36.6, 0.45, 0.45);
  document.getElementById('scene-4').style.opacity = s4;
  if (s4 > 0) {{
    setAnim('s4-head', (t - 25.5) / 0.55, 20);
    const subs = [
      ['s4-f1', 25.5, 29.3],
      ['s4-f2', 29.2, 32.9],
      ['s4-f3', 32.8, 36.6],
    ];
    for (const [fid, sa, sb] of subs) {{
      const op = sceneWindowOpacity(t, sa, sb, 0.4, 0.38);
      const el = document.getElementById(fid);
      el.style.opacity = op;
      const p = clamp((t - sa) / (sb - sa));
      el.style.transform = `translate3d(0, ${{(1 - clamp((t - sa) / 0.45)) * 18}}px, 0) scale(${{0.99 + 0.015 * p}})`;
    }}
  }}

  // Scene 5: 36.5 - 43.0
  const s5 = sceneWindowOpacity(t, 36.4, 43.1, 0.45, 0.45);
  document.getElementById('scene-5').style.opacity = s5;
  if (s5 > 0) {{
    setAnim('s5-head', (t - 36.5) / 0.55, 20);
    setAnim('s5-term', (t - 36.8) / 0.7, 24);
    setAnim('s5-metrics', (t - 37.2) / 0.7, 24);
  }}

  // Scene 6: 43.0 - 48.0
  const s6 = sceneWindowOpacity(t, 42.9, 48.2, 0.55, 0.4);
  document.getElementById('scene-6').style.opacity = s6;
  if (s6 > 0) {{
    setAnim('s6-badge', (t - 43.1) / 0.5, 16);
    setAnim('s6-logo', (t - 43.3) / 0.7, 24, 0.94);
    setAnim('s6-slogan', (t - 43.6) / 0.6, 20);
    setAnim('s6-sub', (t - 43.9) / 0.6, 18);
    setAnim('s6-url', (t - 44.2) / 0.6, 16);
  }}
}};
</script>
</body>
</html>"""


def main() -> int:
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    chromium_path = find_chromium()
    print(f"[1/4] Capturing live HQCode screenshots with Chromium: {chromium_path}")
    screenshots = capture_real_screenshots(chromium_path)
    print(f"      Captured {len(screenshots)} real UI screenshots")

    with tempfile.TemporaryDirectory(prefix="hqcode_video_render_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        audio_wav = tmp_dir / "soundtrack.wav"
        stage_html = tmp_dir / "stage.html"

        print("[2/4] Synthesizing stereo ambient electronic soundtrack...")
        synthesize_audio(audio_wav, duration_sec=DURATION_SEC)

        stage_html.write_text(build_stage_html(screenshots), encoding="utf-8")

        print(f"[3/4] Rendering {TOTAL_FRAMES} frames @ {FPS}fps and encoding {OUTPUT_VIDEO.name}...")
        ffmpeg_cmd = [
            "ffmpeg",
            "-y",
            "-f", "image2pipe",
            "-vcodec", "mjpeg",
            "-framerate", str(FPS),
            "-i", "-",
            "-i", str(audio_wav),
            "-c:v", "libx264",
            "-preset", "medium",
            "-crf", "18",
            "-pix_fmt", "yuv420p",
            "-c:a", "aac",
            "-b:a", "192k",
            "-shortest",
            "-movflags", "+faststart",
            str(OUTPUT_VIDEO),
        ]

        ff = subprocess.Popen(
            ffmpeg_cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        assert ff.stdin is not None

        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=chromium_path,
                args=["--no-sandbox", "--disable-dev-shm-usage"],
                headless=True,
            )
            page = browser.new_page(viewport={"width": WIDTH, "height": HEIGHT}, device_scale_factor=1)
            page.goto(stage_html.as_uri(), wait_until="load")
            page.wait_for_timeout(300)

            # Capture high-res PNG poster frame from hero scene
            page.evaluate(f"window.renderAt({POSTER_TIME_SEC:.4f})")
            OUTPUT_POSTER.write_bytes(page.screenshot(type="png"))
            print(f"      Saved poster frame: {OUTPUT_POSTER}")

            for frame_idx in range(TOTAL_FRAMES):
                t = frame_idx / FPS
                page.evaluate(f"window.renderAt({t:.4f})")
                jpg_bytes = page.screenshot(type="jpeg", quality=93)
                ff.stdin.write(jpg_bytes)
                if (frame_idx + 1) % 240 == 0 or frame_idx + 1 == TOTAL_FRAMES:
                    print(f"      Encoded frame {frame_idx + 1}/{TOTAL_FRAMES} ({t:.1f}s)")

            browser.close()

        ff.stdin.flush()
        ff.stdin.close()
        ff.stdin = None
        out, err = ff.communicate()
        if ff.returncode != 0:
            raise RuntimeError(f"ffmpeg failed ({ff.returncode}):\n{err.decode('utf-8', errors='replace')}")

    print(f"[4/4] Done! Video saved to {OUTPUT_VIDEO}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
