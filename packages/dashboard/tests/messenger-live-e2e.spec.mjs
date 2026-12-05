import test from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DASHBOARD_DIR = path.resolve(__dirname, "..")
const REPO_ROOT = path.resolve(DASHBOARD_DIR, "../..")

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      srv.close(() => resolve(addr.port))
    })
    srv.on("error", reject)
  })
}

async function waitForHttp(url, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return res.status
      lastErr = new Error(`HTTP ${res.status} from ${url}`)
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr?.message || lastErr}`)
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      resolve()
    }, 5000)
    child.once("exit", () => {
      clearTimeout(timer)
      resolve()
    })
    try { child.kill("SIGTERM") } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

const PLAYWRIGHT_SCENARIO = String.raw`
import json
import os
import sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
screenshot_dir = sys.argv[2]
gate_secret = sys.argv[3]
os.makedirs(screenshot_dir, exist_ok=True)

console_errors = []
page_errors = []
http_5xx = []
steps_log = []

def log_step(msg):
    print(f"[E2E] {msg}", flush=True)
    steps_log.append(msg)

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(
        viewport={"width": 1440, "height": 900},
        extra_http_headers={
            "x-naia-gate-secret": gate_secret,
            "x-ax-account-key": "alice",
            "x-ax-user": "Alice",
        },
    )
    page = context.new_page()

    def on_console(msg):
        if msg.type != "error":
            return
        loc_url = (msg.location or {}).get("url", "")
        # Optional Matrix nav-bar probe intentionally returns 404 when Matrix backend is disabled
        if loc_url.endswith("/api/ax-messenger/status"):
            return
        console_errors.append(f"{msg.text} ({loc_url})" if loc_url else msg.text)

    page.on("console", on_console)
    page.on("pageerror", lambda err: page_errors.append(str(err)))
    page.on("response", lambda res: http_5xx.append(f"{res.status} {res.url}") if res.status >= 500 else None)

    # 1. Initial /messages load & channel list
    log_step("1. Navigate to /messages and verify channel list")
    page.goto(f"{base_url}/messages", wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector('[data-testid="messenger"]', timeout=20000)
    page.wait_for_selector('[data-testid="channel-item"]', timeout=20000)
    initial_channels = page.locator('[data-testid="channel-item"]').count()
    assert initial_channels >= 1, f"Expected >=1 channel, got {initial_channels}"
    log_step(f"   Loaded {initial_channels} channels")

    # 2. Create private channel
    log_step("2. Create private channel via + 새 채널")
    page.locator('[data-testid="new-channel-btn"]').click()
    page.wait_for_selector('[data-testid="create-channel-form"]', timeout=10000)
    page.locator('[data-testid="create-channel-name"]').fill("secret-e2e-room")
    page.locator('[data-testid="create-channel-visibility"]').select_option("private")
    page.locator('[data-testid="create-channel-submit"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="messenger-channel-title"]');
            return el && el.textContent && el.textContent.includes('secret-e2e-room');
        }""",
        timeout=15000,
    )
    log_step("   Switched to private channel secret-e2e-room")

    # 3. Open 멤버·설정 and invite bob
    log_step("3. Open channel settings and invite bob")
    page.locator('[data-testid="channel-settings-btn"]').click()
    page.wait_for_selector('[data-testid="channel-settings-panel"]', timeout=10000)
    page.locator('[data-testid="channel-invite-id"]').fill("bob")
    page.locator('[data-testid="channel-invite-submit"]').click()
    page.wait_for_function(
        """() => {
            const items = Array.from(document.querySelectorAll('[data-testid="channel-member-item"]'));
            return items.some(el => (el.textContent || '').includes('bob'));
        }""",
        timeout=15000,
    )
    log_step("   Invited bob and verified in member list")
    # Close settings panel by toggling button
    page.locator('[data-testid="channel-settings-btn"]').click()

    # 4. Send message + thread reply + @bob mention
    log_step("4. Send main message, thread reply, and @bob mention")
    main_msg_text = "e2e-main-message-alpha"
    page.locator('[data-testid="composer-input"]').first.fill(main_msg_text)
    page.locator('[data-testid="composer-send"]').first.click()
    page.wait_for_function(
        """(txt) => {
            const items = Array.from(document.querySelectorAll('[data-testid="msg-item"]'));
            return items.some(el => (el.textContent || '').includes(txt));
        }""",
        arg=main_msg_text,
        timeout=15000,
    )
    # Inline reply via msg-reply (stays in main timeline, does NOT open thread-panel)
    main_item = page.locator('[data-testid="msg-item"]', has_text=main_msg_text).first
    main_item.hover()
    main_item.locator('[data-testid="msg-reply"]').click()
    page.wait_for_selector('[data-testid="reply-target-bar"]', timeout=10000)
    assert page.locator('[data-testid="thread-panel"]').count() == 0, "Clicking msg-reply must NOT open thread-panel"
    inline_reply_text = "e2e-inline-reply-delta"
    page.locator('[data-testid="composer-input"]').first.fill(inline_reply_text)
    page.locator('[data-testid="composer-send"]').first.click()
    page.wait_for_function(
        """(txt) => {
            const list = document.querySelector('[data-testid="message-list"]');
            if (!list) return false;
            const items = Array.from(list.querySelectorAll('[data-testid="msg-item"]'));
            return items.some(el => (el.textContent || '').includes(txt) && Boolean(el.querySelector('[data-testid="msg-reply-ref"]')));
        }""",
        arg=inline_reply_text,
        timeout=15000,
    )
    assert page.locator('[data-testid="thread-panel"]').count() == 0, "Sending inline reply must NOT open thread-panel"
    assert page.locator('[data-testid="reply-target-bar"]').count() == 0, "Sending inline reply must clear reply-target-bar"
    log_step("   Sent inline reply in main timeline with msg-reply-ref (no thread-panel)")

    # Explicit thread reply via msg-thread with @bob mention
    main_item = page.locator('[data-testid="msg-item"]', has_text=main_msg_text).first
    main_item.hover()
    main_item.locator('[data-testid="msg-thread"]').click()
    page.wait_for_selector('[data-testid="thread-panel"]', timeout=10000)
    reply_text = "hello @bob thread-reply-beta"
    thread_panel = page.locator('[data-testid="thread-panel"]')
    thread_panel.locator('[data-testid="composer-input"]').fill(reply_text)
    thread_panel.locator('[data-testid="composer-send"]').click()
    page.wait_for_function(
        """(txt) => {
            const panel = document.querySelector('[data-testid="thread-panel"]');
            return panel && (panel.textContent || '').includes(txt);
        }""",
        arg="thread-reply-beta",
        timeout=15000,
    )
    # Return to parent channel via breadcrumb before continuing channel timeline checks
    page.locator('[data-testid="thread-breadcrumb-channel"]').click()
    page.locator('[data-testid="thread-main-view"]').wait_for(state="hidden", timeout=10000)
    log_step("   Sent main message and @bob thread reply")

    # 5. Inline edit main message -> verify (수정됨)
    log_step("5. Inline edit message and verify (수정됨)")
    edited_text = "e2e-main-message-edited-gamma"
    main_item = page.locator('[data-testid="msg-item"]', has_text=main_msg_text).first
    main_item.hover()
    main_item.locator('[data-testid="msg-edit"]').click()
    page.wait_for_selector('[data-testid="msg-edit-form"]', timeout=10000)
    page.locator('[data-testid="msg-edit-input"]').fill(edited_text)
    page.locator('[data-testid="msg-edit-save"]').click()
    page.wait_for_function(
        """(txt) => {
            const items = Array.from(document.querySelectorAll('[data-testid="msg-item"]'));
            return items.some(el => (el.textContent || '').includes(txt) && el.querySelector('[data-testid="msg-edited-badge"]'));
        }""",
        arg=edited_text,
        timeout=15000,
    )
    log_step("   Message edited and (수정됨) badge visible")

    # 6. Pin message -> verify pinned-messages-bar
    log_step("6. Pin edited message and verify pinned-messages-bar")
    edited_item = page.locator('[data-testid="msg-item"]', has_text=edited_text).first
    edited_item.hover()
    edited_item.locator('button[aria-label="고정"]').click()
    page.wait_for_selector('[data-testid="pinned-messages-bar"]', timeout=15000)
    pin_bar_text = page.locator('[data-testid="pinned-messages-bar"]').text_content() or ""
    assert edited_text in pin_bar_text, f"Expected pinned bar to contain edited text, got: {pin_bar_text}"
    log_step("   Pinned message visible in pinned-messages-bar")

    # Capture main screenshot before DM/delete
    main_shot = os.path.join(screenshot_dir, "e2e-messages-main.png")
    page.screenshot(path=main_shot, full_page=False)
    os.chmod(main_shot, 0o644)

    # 7. Create 1:1 DM with bob and send message
    log_step("7. Create 1:1 DM with bob and send message")
    page.locator('[data-testid="new-dm-btn"]').click()
    page.wait_for_selector('[data-testid="create-dm-form"]', timeout=10000)
    page.locator('[data-testid="create-dm-peer-id"]').fill("bob")
    page.locator('[data-testid="create-dm-submit"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="messenger-channel-title"]');
            return el && el.textContent && el.textContent.includes('bob');
        }""",
        timeout=15000,
    )
    dm_text = "e2e-dm-message-delta"
    page.locator('[data-testid="messenger-main"] [data-testid="composer-input"]').fill(dm_text)
    page.locator('[data-testid="messenger-main"] [data-testid="composer-send"]').click()
    page.wait_for_function(
        """(txt) => {
            const main = document.querySelector('[data-testid="messenger-main"]');
            return main && (main.textContent || '').includes(txt);
        }""",
        arg=dm_text,
        timeout=15000,
    )
    log_step("   Created DM with bob and sent message")

    # 8. Search message and click result to navigate back
    log_step("8. Search for edited message and click result")
    page.locator('[data-testid="message-search-input"]').fill("edited-gamma")
    page.locator('[data-testid="message-search-input"]').press("Enter")
    page.wait_for_selector('[data-testid="message-search-result-item"]', timeout=15000)
    page.locator('[data-testid="message-search-result-item"]').first.click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="messenger-channel-title"]');
            return el && el.textContent && el.textContent.includes('secret-e2e-room');
        }""",
        timeout=15000,
    )
    log_step("   Search result navigated back to secret-e2e-room")

    # 9. Soft delete message -> verify 삭제된 메시지입니다 + pin auto-removed -> reload and verify persistence
    log_step("9. Soft delete pinned message, verify auto-unpin, and reload page")
    target_item = page.locator('[data-testid="msg-item"]', has_text=edited_text).first
    target_item.hover()
    target_item.locator('[data-testid="msg-delete"]').click()
    page.wait_for_selector('[data-testid="msg-deleted"]', timeout=15000)
    deleted_text = page.locator('[data-testid="msg-deleted"]').first.text_content() or ""
    assert "삭제된 메시지입니다" in deleted_text, f"Expected deleted placeholder, got: {deleted_text}"
    page.wait_for_function(
        """() => !document.querySelector('[data-testid="pinned-messages-bar"]')""",
        timeout=15000,
    )
    log_step("   Soft delete verified and pin auto-removed")

    # Reload and verify persistence
    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector('[data-testid="messenger"]', timeout=20000)
    page.wait_for_selector('[data-testid="channel-item"]', timeout=20000)

    # Verify private channel & DM still exist in sidebar
    sidebar_text = page.locator('[data-testid="channel-list"]').text_content() or ""
    assert "secret-e2e-room" in sidebar_text, f"Private channel missing after reload: {sidebar_text}"
    assert "bob" in sidebar_text, f"DM with bob missing after reload: {sidebar_text}"

    # Ensure we are on secret-e2e-room
    page.locator('[data-testid="channel-item"]', has_text="secret-e2e-room").first.click()
    page.wait_for_selector('[data-testid="msg-deleted"]', timeout=15000)
    assert page.locator('[data-testid="pinned-messages-bar"]').count() == 0, "Pin bar should remain empty after reload"

    reload_shot = os.path.join(screenshot_dir, "e2e-messages-after-reload.png")
    page.screenshot(path=reload_shot, full_page=False)
    os.chmod(reload_shot, 0o644)
    log_step("   Post-reload persistence verified and screenshot saved")

    # 10. Viewport & scroll containment + auto-scroll-to-bottom + jump-to-bottom-btn (1280x720)
    log_step("10. Seed 45 messages and verify 1280x720 viewport scroll & jump-to-bottom UX")
    page.set_viewport_size({"width": 1280, "height": 720})
    page.locator('[data-testid="new-channel-btn"]').click()
    page.wait_for_selector('[data-testid="create-channel-form"]', timeout=10000)
    page.locator('[data-testid="create-channel-name"]').fill("scroll-test-room")
    page.locator('[data-testid="create-channel-submit"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="messenger-channel-title"]');
            return el && el.textContent && el.textContent.includes('scroll-test-room');
        }""",
        timeout=15000,
    )
    # Seed 45 messages via dashboard portal API using the authenticated page context
    seeded = page.evaluate(
        """async () => {
            const chRes = await fetch('/api/portal/messenger/channels');
            const chData = await chRes.json();
            const list = Array.isArray(chData) ? chData : (chData.channels || []);
            const ch = list.find(c => c.name === 'scroll-test-room' || c.id === 'scroll-test-room');
            if (!ch) throw new Error('scroll-test-room not found');
            for (let i = 1; i <= 45; i++) {
                const res = await fetch('/api/portal/messenger/channels/' + encodeURIComponent(ch.id) + '/messages', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ body: 'scroll-seed-message-' + String(i).padStart(2, '0') + ' body text for scroll height verification' }),
                });
                if (!res.ok) throw new Error('Seed failed at ' + i + ': HTTP ' + res.status);
            }
            return ch.id;
        }"""
    )
    # Reload /messages and open scroll-test-room fresh
    page.goto(f"{base_url}/messages", wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector('[data-testid="channel-item"]', timeout=20000)
    page.locator('[data-testid="channel-item"]', has_text="scroll-test-room").first.click()
    page.wait_for_function(
        """() => document.querySelectorAll('[data-testid="msg-item"]').length >= 40""",
        timeout=20000,
    )
    page.wait_for_timeout(300)

    scroll_metrics = page.evaluate(
        """() => {
            const list = document.querySelector('[data-testid="message-list"]');
            const composer = document.querySelector('[data-testid="composer-input"]');
            const cRect = composer ? composer.getBoundingClientRect() : null;
            return {
                docScrollHeight: document.documentElement.scrollHeight,
                innerHeight: window.innerHeight,
                listScrollHeight: list ? list.scrollHeight : 0,
                listClientHeight: list ? list.clientHeight : 0,
                listScrollTop: list ? list.scrollTop : 0,
                distanceFromBottom: list ? (list.scrollHeight - list.scrollTop - list.clientHeight) : 9999,
                composerTop: cRect ? cRect.top : -1,
                composerBottom: cRect ? cRect.bottom : 9999,
            };
        }"""
    )
    log_step(f"   Scroll metrics (initial): {json.dumps(scroll_metrics)}")
    assert scroll_metrics["docScrollHeight"] <= scroll_metrics["innerHeight"] + 2, f"Outer page scrolled: {scroll_metrics}"
    assert scroll_metrics["listScrollHeight"] > scroll_metrics["listClientHeight"], f"Internal message-list not scrollable: {scroll_metrics}"
    assert scroll_metrics["distanceFromBottom"] < 80, f"Message list did not auto-scroll to bottom: {scroll_metrics}"
    assert scroll_metrics["composerTop"] >= 0 and scroll_metrics["composerBottom"] <= scroll_metrics["innerHeight"] + 2, f"Composer not visible in initial viewport: {scroll_metrics}"
    assert page.locator('[data-testid="jump-to-bottom-btn"]').count() == 0, "jump-to-bottom-btn should be hidden at bottom"

    # Scroll up to top -> jump-to-bottom-btn appears
    page.evaluate("""() => { const l = document.querySelector('[data-testid="message-list"]'); if (l) { l.scrollTop = 0; l.dispatchEvent(new Event('scroll')); } }""")
    page.wait_for_selector('[data-testid="jump-to-bottom-btn"]', timeout=10000)
    log_step("   jump-to-bottom-btn appeared after scrolling to top")

    # Click jump-to-bottom-btn -> scrolls back to bottom and hides button
    page.locator('[data-testid="jump-to-bottom-btn"]').click()
    page.wait_for_function("""() => !document.querySelector('[data-testid="jump-to-bottom-btn"]')""", timeout=10000)
    after_jump = page.evaluate(
        """() => {
            const l = document.querySelector('[data-testid="message-list"]');
            return l ? (l.scrollHeight - l.scrollTop - l.clientHeight) : 9999;
        }"""
    )
    assert after_jump < 80, f"Expected near bottom after jump-to-bottom click, got distance={after_jump}"
    log_step(f"   jump-to-bottom-btn scrolled back to bottom (distance={after_jump}) and hid")

    # 11. Clipboard image paste (Ctrl+V) -> upload -> thumbnail preview -> send
    log_step("11. Paste 1x1 PNG image into composer, verify thumbnail preview, and send")
    page.evaluate(
        """() => {
            const ta = document.querySelector('[data-testid="composer-input"]');
            if (!ta) throw new Error('composer-input not found');
            const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const file = new File([bytes], '', { type: 'image/png' });
            const dt = new DataTransfer();
            dt.items.add(file);
            const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
            ta.dispatchEvent(ev);
        }"""
    )
    page.wait_for_selector('[data-testid="composer-attachment-thumb"]', timeout=15000)
    page.locator('[data-testid="composer-send"]').first.click()
    page.wait_for_function(
        """() => !document.querySelector('[data-testid="composer-attachment-thumb"]')""",
        timeout=15000,
    )
    log_step("   Pasted PNG uploaded, previewed with composer-attachment-thumb, and sent")

    # 12. @지 Korean mention autocomplete -> select 지나 -> send -> highlighted msg-mention
    log_step("12. Type @지 in composer, pick 지나 from mention-list, send, and verify msg-mention")
    composer = page.locator('[data-testid="composer-input"]').first
    composer.click()
    composer.type("@지")
    page.wait_for_selector('[data-testid="mention-list"]', timeout=10000)
    mention_list_text = page.locator('[data-testid="mention-list"]').text_content() or ""
    assert "지나" in mention_list_text, f"Expected 지나 in mention-list, got: {mention_list_text}"
    page.locator('[data-testid="mention-list"] button', has_text="지나").first.dispatch_event("mousedown")
    composer.type("확인 부탁드립니다")
    page.locator('[data-testid="composer-send"]').first.click()
    page.wait_for_function(
        """() => {
            const mentions = Array.from(document.querySelectorAll('[data-testid="msg-mention"]'));
            return mentions.some(el => (el.textContent || '').trim() === '@지나');
        }""",
        timeout=15000,
    )
    log_step("   @지 autocomplete inserted @지나 and rendered highlighted msg-mention")

    # 13. Avatar settings: upload 1x1 PNG for self, set emoji for jina agent, verify img HTTP 200 & reload persistence
    log_step("13. Open avatar-settings-panel, upload self PNG, set jina emoji, verify img & reload persistence")
    page.locator('[data-testid="avatar-settings-btn"]').first.click()
    page.wait_for_selector('[data-testid="avatar-settings-panel"]', timeout=10000)
    import base64
    png_bytes = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")
    page.locator('[data-testid="avatar-self-upload"]').set_input_files({
        "name": "self-avatar.png",
        "mimeType": "image/png",
        "buffer": png_bytes,
    })
    page.wait_for_selector('[data-testid="msg-avatar"] img', timeout=15000)
    page.locator('[data-testid="avatar-agent-row-jina"] button[data-emoji="🚀"]').first.click()
    page.wait_for_function(
        """() => {
            const imgs = Array.from(document.querySelectorAll('[data-testid="msg-avatar"] img'));
            return imgs.some(img => img.complete && img.naturalWidth > 0);
        }""",
        timeout=15000,
    )
    img_src = page.locator('[data-testid="msg-avatar"] img').first.get_attribute("src") or ""
    assert "/api/portal/messenger/avatars/human/" in img_src, f"Unexpected avatar img src: {img_src}"
    origin = page.evaluate("() => window.location.origin")
    resp = page.request.get(f"{origin}{img_src}")
    assert resp.status == 200, f"Expected 200 for avatar image, got {resp.status}"
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('[data-testid="msg-avatar"] img', timeout=15000)
    page.wait_for_function(
        """() => {
            const imgs = Array.from(document.querySelectorAll('[data-testid="msg-avatar"] img'));
            return imgs.some(img => img.complete && img.naturalWidth > 0);
        }""",
        timeout=15000,
    )
    log_step("   Avatar uploaded, rendered with HTTP 200, and persisted across reload")

    # 14. AX doc side-panel (/docs?source=...&path=...) & drag-selection quote to chat composer
    log_step("14. Send /docs?source=adk&path=common/messenger-quickstart.md, open in DocPreview, select text, quote to composer")
    composer = page.locator('[data-testid="composer-input"]').first
    composer.click()
    composer.fill("문서 확인: /docs?source=adk&path=common/messenger-quickstart.md")
    page.locator('[data-testid="composer-send"]').first.click()
    doc_link = page.locator('[data-testid="msg-doc-link"][data-doc-key*="/docs?source=adk"]').last
    doc_link.wait_for(state="visible", timeout=15000)
    url_before_doc = page.url
    doc_link.click()
    page.wait_for_selector('[data-testid="doc-preview"]', timeout=15000)
    assert "/messages" in page.url, f"Expected to stay on /messages, navigated to {page.url}"
    assert page.url.split("#")[0] == url_before_doc.split("#")[0], f"Unexpected navigation: {url_before_doc} -> {page.url}"
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="doc-preview"]');
            return el && (el.textContent || '').includes('나이아 메신저');
        }""",
        timeout=15000,
    )
    selected_text = page.evaluate(
        """() => {
            const preview = document.querySelector('[data-testid="doc-preview"]');
            const p = preview ? preview.querySelector('p, h1, h2') : null;
            if (!p || !p.firstChild) return '';
            const range = document.createRange();
            range.selectNodeContents(p);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            return sel.toString().trim();
        }"""
    )
    assert len(selected_text) > 0, "Failed to select text inside doc-preview"
    quote_btn = page.locator('[data-testid="doc-quote-to-chat-btn"]')
    quote_btn.wait_for(state="visible", timeout=10000)
    quote_btn.click()
    composer_val = page.locator('[data-testid="composer-input"]').first.input_value()
    assert "[📄" in composer_val, f"Expected doc link header [📄 ...] in composer, got: {composer_val}"
    assert selected_text[:10] in composer_val, f"Expected selected text '{selected_text[:10]}' in composer, got: {composer_val}"
    log_step("   DocPreview opened in-place and drag-selection quoted into composer")

    # 15. Channel owner agent badge, settings selector, and persistence across reload
    log_step("15. Assign channel owner agent in settings and verify badge persists across reload")
    owner_badge = page.locator('[data-testid="channel-owner-badge"]')
    owner_badge.wait_for(state="visible", timeout=10000)
    owner_badge.click()
    owner_select = page.locator('[data-testid="channel-owner-select"]')
    owner_select.wait_for(state="visible", timeout=10000)
    owner_select.select_option("jina")
    page.locator('[data-testid="channel-owner-save"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="channel-owner-badge"]');
            return el && (el.textContent || '').includes('지나');
        }""",
        timeout=15000,
    )
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('[data-testid="channel-owner-badge"]', timeout=15000)
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="channel-owner-badge"]');
            return el && (el.textContent || '').includes('지나');
        }""",
        timeout=15000,
    )
    log_step("   Channel owner agent badge updated immediately and persisted across reload")

    # 16. Dedicated /messages/groups page: navigate, create group, add/remove member, rename, reload persistence, return to /messages & @autocomplete
    log_step("16. Navigate to /messages/groups, create/manage/rename group devteam, verify reload persistence & @ autocomplete")
    groups_btn = page.locator('[data-testid="groups-settings-btn"]')
    groups_btn.wait_for(state="visible", timeout=10000)
    groups_btn.click()
    page.locator('[data-testid="groups-page"][data-ready="true"]').wait_for(state="visible", timeout=25000)
    assert "/messages/groups" in page.url, f"Expected /messages/groups URL, got: {page.url}"
    page.locator('[data-testid="group-handle-input"]').fill("devteam")
    page.locator('[data-testid="group-name-input"]').fill("개발팀")
    page.locator('[data-testid="group-create-submit"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="groups-page-list"]');
            return el && (el.textContent || '').includes('@devteam');
        }""",
        timeout=15000,
    )
    # Add agent member (jina) and human member, then remove human member
    page.locator('[data-testid="group-quick-add-devteam-jina"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="groups-page-list"]');
            return el && (el.textContent || '').includes('지나');
        }""",
        timeout=15000,
    )
    page.locator('[data-testid="group-add-human-input-devteam"]').fill("tempuser")
    page.locator('[data-testid="group-add-human-submit-devteam"]').click()
    page.locator('[data-testid="group-remove-member-devteam-tempuser"]').wait_for(state="visible", timeout=15000)
    page.locator('[data-testid="group-remove-member-devteam-tempuser"]').click()
    page.locator('[data-testid="group-remove-member-devteam-tempuser"]').wait_for(state="hidden", timeout=15000)
    # Rename group via inline rename input
    rename_input = page.locator('[data-testid^="group-rename-input-"]').first
    rename_input.wait_for(state="visible", timeout=10000)
    rename_input.fill("개발본부")
    page.locator('[data-testid^="group-rename-submit-"]').first.click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="groups-page-list"]');
            return el && (el.textContent || '').includes('개발본부');
        }""",
        timeout=15000,
    )
    # Reload /messages/groups and verify persistence
    page.reload(wait_until="domcontentloaded")
    page.locator('[data-testid="groups-page"][data-ready="true"]').wait_for(state="visible", timeout=25000)
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="groups-page-list"]');
            return el && (el.textContent || '').includes('@devteam') && (el.textContent || '').includes('개발본부') && (el.textContent || '').includes('지나');
        }""",
        timeout=15000,
    )
    # Return to /messages via back link and test @개발 autocomplete in Composer
    page.locator('[data-testid="groups-back-to-messages"]').click()
    page.locator('[data-testid="composer-input"]').first.wait_for(state="visible", timeout=15000)
    assert "/messages/groups" not in page.url, f"Expected to return to /messages, got: {page.url}"
    composer = page.locator('[data-testid="composer-input"]').first
    composer.click()
    composer.fill("@개발")
    mention_list = page.locator('[data-testid="mention-list"]')
    mention_list.wait_for(state="visible", timeout=10000)
    assert "@devteam" in (mention_list.text_content() or ""), f"Expected @devteam in mention-list, got: {mention_list.text_content()}"
    mention_list.locator("button", has_text="@devteam").click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="composer-input"]');
            return el && (el.value || '').includes('@devteam');
        }""",
        timeout=10000,
    )
    composer.press("End")
    composer.type("그룹 멘션 확인")
    page.locator('[data-testid="composer-send"]').first.click()
    page.wait_for_function(
        """() => {
            const mentions = Array.from(document.querySelectorAll('[data-testid="msg-mention"]'));
            return mentions.some(el => (el.textContent || '').trim() === '@devteam') && (document.body.textContent || '').includes('그룹 멘션 확인');
        }""",
        timeout=15000,
    )
    log_step("   Dedicated /messages/groups page verified (create, add/remove member, rename, reload persistence, back to /messages, @ autocomplete)")

    log_step("17. Verify sidebar title and action buttons stay single-line (height <= 34)")
    for testid in ["messenger-sidebar-title", "new-channel-btn", "new-dm-btn", "groups-settings-btn", "avatar-settings-btn"]:
        box = page.locator(f'[data-testid="{testid}"]').first.bounding_box()
        assert box is not None and box["height"] <= 34, f"{testid} wrapped onto 2 lines: {box}"
    log_step("   Sidebar title and action buttons all <= 34px height")

    log_step("18. Verify Workspace Hub toggle opens integrated right drawer without duplicate tabs and without leaving /messages")
    # Close groups-panel modal left open by step 16
    if page.locator('[data-testid="groups-panel"]').count() > 0:
        page.locator('[data-testid="groups-panel"] button').first.click()
        page.locator('[data-testid="groups-panel"]').wait_for(state="hidden", timeout=10000)
    page.locator('[data-testid="workspace-drawer-toggle"]').first.click()
    page.locator('[data-testid="workspace-drawer"]').first.wait_for(state="visible", timeout=10000)
    assert page.locator('[data-testid="workspace-tab-docs"]').count() == 1, f"Expected single workspace-tab-docs, got {page.locator('[data-testid=\"workspace-tab-docs\"]').count()}"
    for tab_name in ["docs", "schedule", "decisions", "work"]:
        tab_btn = page.locator(f'[data-testid="workspace-tab-{tab_name}"]').first
        tab_btn.wait_for(state="visible", timeout=10000)
        tab_btn.click()
        drawer = page.locator('[data-testid="workspace-drawer"]').first
        drawer.wait_for(state="visible", timeout=10000)
        assert "/messages" in page.url, f"Expected to stay on /messages, got: {page.url}"
        if tab_name == "docs":
            page.wait_for_function(
                "() => !!document.querySelector('[data-testid=\"workspace-doc-item\"], [data-testid=\"workspace-doc-folder\"]')",
                timeout=10000,
            )
            if page.locator('[data-testid="workspace-doc-item"]').count() == 0:
                page.locator('[data-testid="workspace-doc-folder"]').first.click()
            doc_item = page.locator('[data-testid="workspace-doc-item"]').first
            doc_item.wait_for(state="visible", timeout=10000)
            cite_btn = page.locator('[data-testid="workspace-cite-btn"]').first
            cite_btn.wait_for(state="visible", timeout=10000)
            cite_btn.click()
            page.wait_for_function(
                "() => { const ta = document.querySelector('textarea'); return ta && ta.value.includes('messenger-quickstart.md'); }",
                timeout=10000,
            )
            doc_item.click()
            page.locator('[data-testid="workspace-doc-back"]').first.wait_for(state="visible", timeout=10000)
            page.locator('[data-testid="workspace-doc-back"]').first.click()
            doc_item.wait_for(state="visible", timeout=10000)
    # Close drawer by clicking workspace-drawer-toggle again
    page.locator('[data-testid="workspace-drawer-toggle"]').first.click()
    page.locator('[data-testid="workspace-drawer"]').wait_for(state="hidden", timeout=10000)
    log_step("   Workspace Hub 4-tab switcher verified (docs open+cite, schedule, decisions, work)")

    # 19. Manual channel thread creation & sidebar nested thread list persistence
    log_step("19. Create manual channel thread via + 스레드, verify sidebar nested item, ThreadPane, and reload persistence")
    page.locator('[data-testid="create-thread-btn"]').click()
    page.wait_for_selector('[data-testid="create-thread-form"]', timeout=10000)
    page.locator('[data-testid="create-thread-title"]').fill("테스트 스레드")
    page.locator('[data-testid="create-thread-body"]').fill("수동 스레드 시작 메시지")
    page.locator('[data-testid="create-thread-submit"]').click()
    page.wait_for_selector('[data-testid="thread-panel"]', timeout=10000)
    sidebar_thread = page.locator('[data-testid^="sidebar-thread-item-"]', has_text="테스트 스레드").first
    sidebar_thread.wait_for(state="visible", timeout=10000)
    thread_testid = sidebar_thread.get_attribute("data-testid")
    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.wait_for_selector('[data-testid="messenger"]', timeout=20000)
    reloaded_thread = page.locator(f'[data-testid="{thread_testid}"]')
    reloaded_thread.wait_for(state="visible", timeout=10000)
    reloaded_thread.click()
    page.wait_for_selector('[data-testid="thread-panel"]', timeout=10000)
    log_step("   Manual channel thread created, listed in sidebar, opened in ThreadPane, and persisted across reload")

    # 20. PWA Manifest, Service Worker, Icons & Notification toggle button
    log_step("20. Verify PWA /manifest.webmanifest, /sw.js, icons, and messenger-notify-btn")
    manifest_res = page.request.get(f"{base_url}/manifest.webmanifest")
    assert manifest_res.status == 200, f"Expected 200 for /manifest.webmanifest, got {manifest_res.status}"
    manifest_json = manifest_res.json()
    assert manifest_json.get("display") == "standalone", f"Expected display=standalone, got {manifest_json}"
    assert manifest_json.get("start_url") == "/messages", f"Expected start_url=/messages, got {manifest_json}"
    assert isinstance(manifest_json.get("icons"), list) and len(manifest_json["icons"]) >= 2, f"Expected icons in manifest: {manifest_json}"

    sw_res = page.request.get(f"{base_url}/sw.js")
    assert sw_res.status == 200, f"Expected 200 for /sw.js, got {sw_res.status}"
    sw_ct = sw_res.headers.get("content-type", "")
    assert ("javascript" in sw_ct), f"Expected javascript content-type for /sw.js, got {sw_ct}"

    for icon_path in ("/icons/icon-192.png", "/icons/icon-512.png"):
        icon_res = page.request.get(f"{base_url}{icon_path}")
        assert icon_res.status == 200, f"Expected 200 for {icon_path}, got {icon_res.status}"

    notify_btn = page.locator('[data-testid="messenger-notify-btn"]')
    notify_btn.wait_for(state="visible", timeout=10000)
    voice_btn = page.locator('[data-testid="voice-record-btn"]').first
    voice_btn.wait_for(state="visible", timeout=10000)
    log_step("   PWA manifest, sw.js, PNG icons, messenger-notify-btn, and desktop voice-record-btn verified")

    # 21. UX Polish: Top nav order, last-channel restore on 대화 tab click, and Composer ArrowUp/ArrowDown history
    log_step("21. Verify top nav order, last-channel restore on 대화 click, and Composer ArrowUp/ArrowDown history")
    nav_hrefs = page.evaluate("""() => {
      return Array.from(document.querySelectorAll('nav a[href]')).map((a) => a.getAttribute('href'))
    }""")
    # Index 0 is the brand logo link (/docs); primary top-nav tabs follow it.
    tab_hrefs = nav_hrefs[1:]
    msg_idx = next((i for i, h in enumerate(tab_hrefs) if h == "/messages"), -1)
    sched_idx = next((i for i, h in enumerate(tab_hrefs) if h == "/schedule"), -1)
    docs_idx = next((i for i, h in enumerate(tab_hrefs) if h == "/docs"), -1)
    assert msg_idx != -1 and sched_idx != -1 and docs_idx != -1, f"Expected /messages, /schedule, /docs in nav tabs: {tab_hrefs}"
    assert msg_idx < sched_idx < docs_idx, f"Expected /messages before /schedule before /docs, got {tab_hrefs}"

    # Select non-first channel (자유), send a message, verify ArrowUp/ArrowDown history
    page.locator('[data-testid="messenger-sidebar"] a', has_text="자유").first.click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"messenger-channel-title\"]')?.textContent || '').includes('자유')",
        timeout=10000,
    )
    hist_msg = "ux-polish-history-check-01"
    comp = page.locator('[data-testid="composer-input"]')
    comp.fill(hist_msg)
    comp.press("Enter")
    page.get_by_text(hist_msg).first.wait_for(state="visible", timeout=10000)
    comp.click()
    comp.press("ArrowUp")
    assert comp.input_value() == hist_msg, f"Expected ArrowUp to recall {hist_msg!r}, got {comp.input_value()!r}"
    comp.press("ArrowDown")
    assert comp.input_value() == "", f"Expected ArrowDown to restore empty draft, got {comp.input_value()!r}"

    # Reload /messages -> must restore 자유 (last viewed channel)
    page.goto(f"{base_url}/messages", wait_until="domcontentloaded")
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"messenger-channel-title\"]')?.textContent || '').includes('자유')",
        timeout=15000,
    )
    # Navigate away to /messages/groups and click top-nav 대화 (/messages) -> must restore 자유
    page.locator('[data-testid="groups-settings-btn"]').first.click()
    page.wait_for_url("**/messages/groups**", timeout=10000)
    page.locator('nav a[href="/messages"]').first.click()
    page.wait_for_function(
        "() => (document.querySelector('[data-testid=\"messenger-channel-title\"]')?.textContent || '').includes('자유')",
        timeout=15000,
    )
    log_step("   Top nav order, last-channel restore on 대화 tab click, and Composer ArrowUp/ArrowDown history verified")

    # 22. UX Polish B: Header de-squishing with right pane open at 1280x720, single workspace-tab-docs, sidebar mentions, and avatar profile popover
    log_step("22. Verify channel header de-squishing (height <= 36) with WorkspaceDrawer open at 1280x720, single workspace-tab-docs, and avatar profile popover")
    page.set_viewport_size({"width": 1280, "height": 720})
    page.locator('[data-testid="workspace-drawer-toggle"]').first.click()
    page.locator('[data-testid="workspace-drawer"]').first.wait_for(state="visible", timeout=10000)
    assert page.locator('[data-testid="workspace-tab-docs"]').count() == 1, "workspace-tab-docs must appear only once"
    header_btns = page.locator('[data-testid="messenger-main"] > header button, [data-testid="messenger-main"] > header [data-testid="messenger-stream-status"]')
    btn_count = header_btns.count()
    assert btn_count > 0, "Expected channel header buttons"
    for i in range(btn_count):
        el = header_btns.nth(i)
        if el.is_visible():
            box = el.bounding_box()
            assert box is not None and box["height"] <= 36, f"Header button {i} squished vertically: {box}"
    page.locator('[data-testid="workspace-drawer-toggle"]').first.click()
    page.locator('[data-testid="workspace-drawer"]').wait_for(state="hidden", timeout=10000)
    # Click a message avatar to verify actor-profile-popover
    page.locator('[data-testid="msg-avatar-btn"]').first.click()
    page.locator('[data-testid="actor-profile-popover"]').first.wait_for(state="visible", timeout=10000)
    log_step("   Header de-squishing, single workspace-tab-docs, and actor-profile-popover verified")

    # 23. Sidebar channel owner badge & drag-and-drop channel reorder persistence across reload
    log_step("23. Verify sidebar-channel-owner-* badge and drag-and-drop channel reorder persistence across reload")
    owner_badge = page.locator('[data-testid^="sidebar-channel-owner-"]').first
    owner_badge.wait_for(state="visible", timeout=10000)
    non_dm_before = page.evaluate("""() => {
        return Array.from(document.querySelectorAll('[data-testid="channel-list"] [data-testid="channel-item"]'))
            .map((el) => el.getAttribute('data-channel-id'))
            .filter((id) => id && !id.startsWith('dm:'));
    }""")
    assert len(non_dm_before) >= 2, f"Need at least 2 non-DM channels to reorder, got: {non_dm_before}"
    src_id = non_dm_before[-1]
    dst_id = non_dm_before[0]
    page.evaluate("""([srcId, dstId]) => {
        const src = document.querySelector('[data-testid="channel-item"][data-channel-id="' + CSS.escape(srcId) + '"]');
        const dst = document.querySelector('[data-testid="channel-item"][data-channel-id="' + CSS.escape(dstId) + '"]');
        if (!src || !dst) throw new Error("Missing drag source or target");
        const dt = new DataTransfer();
        src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
        dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }""", [src_id, dst_id])
    page.wait_for_function(
        """(expectedFirst) => {
            const ids = Array.from(document.querySelectorAll('[data-testid="channel-list"] [data-testid="channel-item"]'))
                .map((el) => el.getAttribute('data-channel-id'))
                .filter((id) => id && !id.startsWith('dm:'));
            return ids[0] === expectedFirst;
        }""",
        arg=src_id,
        timeout=10000,
    )
    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=15000)
    page.wait_for_function(
        """(expectedFirst) => {
            const ids = Array.from(document.querySelectorAll('[data-testid="channel-list"] [data-testid="channel-item"]'))
                .map((el) => el.getAttribute('data-channel-id'))
                .filter((id) => id && !id.startsWith('dm:'));
            return ids[0] === expectedFirst;
        }""",
        arg=src_id,
        timeout=15000,
    )
    log_step(f"   Sidebar owner badge visible and channel reorder persisted across reload ({src_id} -> first)")

    # 24. Channel rename/delete + Thread rename/delete with reload persistence
    log_step("24. Channel rename/delete and Thread rename/delete with reload persistence")
    mgmt_ch = page.evaluate("""async () => {
        const res = await fetch('/api/portal/messenger/channels', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'e2e-mgmt-ch', name: '관리임시채널', visibility: 'public' }),
        });
        return { ok: res.ok, status: res.status, data: await res.json() };
    }""")
    assert mgmt_ch["ok"], f"Failed to create mgmt channel: {mgmt_ch}"
    mgmt_th = page.evaluate("""async () => {
        const res = await fetch('/api/portal/messenger/channels/e2e-mgmt-ch/threads', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: '초기 스레드 제목', body: '스레드 첫 글' }),
        });
        return { ok: res.ok, status: res.status, data: await res.json() };
    }""")
    assert mgmt_th["ok"], f"Failed to create mgmt thread: {mgmt_th}"
    mgmt_th_id = mgmt_th["data"]["thread"]["id"]

    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').wait_for(state="visible", timeout=15000)
    page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').click()

    # Rename channel via ChannelSettingsPanel
    page.locator('[data-testid="channel-settings-btn"]').click()
    page.locator('[data-testid="channel-rename-input"]').wait_for(state="visible", timeout=10000)
    page.locator('[data-testid="channel-rename-input"]').fill("개명된관리채널")
    page.locator('[data-testid="channel-rename-save"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]');
            return Boolean(el && el.textContent && el.textContent.includes('개명된관리채널'));
        }""",
        timeout=10000,
    )
    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').wait_for(state="visible", timeout=15000)
    assert "개명된관리채널" in page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').inner_text()

    # Open thread in full-width main pane, verify breadcrumb, back-to-channel, collapsible sidebar threads, rename, and delete
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').wait_for(state="visible", timeout=10000)
    # Collapse and expand sidebar threads for e2e-mgmt-ch and verify persistence
    toggle_btn = page.locator('[data-testid="channel-threads-toggle-e2e-mgmt-ch"]')
    toggle_btn.wait_for(state="visible", timeout=10000)
    assert toggle_btn.get_attribute("aria-expanded") == "true"
    toggle_btn.click()
    assert toggle_btn.get_attribute("aria-expanded") == "false"
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').wait_for(state="detached", timeout=10000)
    page.reload(wait_until="domcontentloaded", timeout=30000)
    toggle_btn = page.locator('[data-testid="channel-threads-toggle-e2e-mgmt-ch"]')
    toggle_btn.wait_for(state="visible", timeout=15000)
    assert toggle_btn.get_attribute("aria-expanded") == "false"
    toggle_btn.click()
    assert toggle_btn.get_attribute("aria-expanded") == "true"
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').wait_for(state="visible", timeout=10000)

    # Clicking sidebar thread opens full-width main-pane thread view (NOT squeezed side drawer)
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').click()
    page.locator('[data-testid="thread-main-view"]').wait_for(state="visible", timeout=10000)
    assert page.locator('[data-testid="messenger-side"]').count() == 0, "Opening thread must NOT open squeezed side drawer"
    bc_text = page.locator('[data-testid="thread-breadcrumb"]').inner_text()
    assert "개명된관리채널" in bc_text and "›" in bc_text, f"Expected breadcrumb '# 개명된관리채널 › ...', got {bc_text!r}"

    # Verify ThreadMainView auto-scrolls to bottom on many messages and after sending while scrolled up
    for i in range(18):
        r_post = page.evaluate(
            """async ({ chId, rootId, idx }) => {
                const res = await fetch('/api/portal/messenger/channels/' + encodeURIComponent(chId) + '/messages', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        body: 'Thread scroll test message #' + idx + '\\nLine 2 for height\\nLine 3 for height',
                        reply_to_id: rootId,
                        thread_root_id: rootId,
                    }),
                });
                return res.status;
            }""",
            {"chId": "e2e-mgmt-ch", "rootId": mgmt_th_id, "idx": i},
        )
        assert r_post in (200, 201), f"Failed to post thread reply {i}: {r_post}"
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="thread-message-list"]');
            return Boolean(el && el.scrollHeight > el.clientHeight + 40 && (el.scrollTop + el.clientHeight >= el.scrollHeight - 2));
        }""",
        timeout=15000,
    )
    # Scroll up and verify thread-jump-to-bottom-btn appears
    page.evaluate("""() => {
        const el = document.querySelector('[data-testid="thread-message-list"]');
        if (el) { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); }
    }""")
    page.locator('[data-testid="thread-jump-to-bottom-btn"]').wait_for(state="visible", timeout=5000)
    # Sending own reply while scrolled up must force-scroll back to bottom
    thread_input = page.locator('[data-testid="thread-composer"] textarea')
    thread_input.fill("Own reply forcing scroll to bottom")
    thread_input.press("Enter")
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="thread-message-list"]');
            return Boolean(
                el &&
                el.textContent &&
                el.textContent.includes('Own reply forcing scroll to bottom') &&
                (el.scrollTop + el.clientHeight >= el.scrollHeight - 2)
            );
        }""",
        timeout=15000,
    )

    # Clicking breadcrumb channel returns to parent channel
    page.locator('[data-testid="thread-breadcrumb-channel"]').click()
    page.locator('[data-testid="thread-main-view"]').wait_for(state="hidden", timeout=10000)
    # Re-open thread to rename and delete
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').click()
    page.locator('[data-testid="thread-rename-input"]').wait_for(state="visible", timeout=10000)
    page.locator('[data-testid="thread-rename-input"]').fill("변경된 스레드 제목")
    page.locator('[data-testid="thread-rename-save"]').click()
    page.wait_for_function(
        """(tid) => {
            const el = document.querySelector('[data-testid="sidebar-thread-item-' + tid + '"]');
            return Boolean(el && el.textContent && el.textContent.includes('변경된 스레드 제목'));
        }""",
        arg=mgmt_th_id,
        timeout=10000,
    )
    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').wait_for(state="visible", timeout=15000)
    assert "변경된 스레드 제목" in page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').inner_text()

    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').click()
    page.locator('[data-testid="thread-delete-btn"]').wait_for(state="visible", timeout=10000)
    page.locator('[data-testid="thread-delete-btn"]').click()
    page.locator('[data-testid="thread-delete-confirm"]').click()
    page.locator('[data-testid="thread-panel"]').wait_for(state="hidden", timeout=10000)
    page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').wait_for(state="detached", timeout=10000)

    # Delete channel via ChannelSettingsPanel (2-step confirm) and verify reload persistence
    page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').click()
    page.locator('[data-testid="channel-settings-btn"]').click()
    page.locator('[data-testid="channel-delete-btn"]').wait_for(state="visible", timeout=10000)
    page.locator('[data-testid="channel-delete-btn"]').click()
    page.locator('[data-testid="channel-delete-confirm"]').click()
    page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').wait_for(state="detached", timeout=10000)
    page.reload(wait_until="domcontentloaded", timeout=30000)
    page.locator('[data-testid="channel-list"]').wait_for(state="visible", timeout=15000)
    assert page.locator('[data-testid="channel-item"][data-channel-id="e2e-mgmt-ch"]').count() == 0
    assert page.locator(f'[data-testid="sidebar-thread-item-{mgmt_th_id}"]').count() == 0
    log_step("   Channel rename/delete and Thread rename/delete persisted across reload")

    # WorkspaceDrawer: 1-click expand/restore + inline New Doc creation + inline DocPreview edit/save
    log_step("25. WorkspaceDrawer expand/restore, + New Doc, and DocPreview inline edit/save")
    page.locator('[data-testid="channel-item"]').first.click()
    if not page.locator('[data-testid="workspace-drawer"]').is_visible():
        page.locator('[data-testid="workspace-drawer-toggle"]').click()
    page.locator('[data-testid="workspace-drawer"]').wait_for(state="visible", timeout=10000)
    side_box_before = page.locator('[data-testid="messenger-side"]').bounding_box()
    page.locator('[data-testid="workspace-expand-btn"]').click()
    page.wait_for_timeout(150)
    side_box_expanded = page.locator('[data-testid="messenger-side"]').bounding_box()
    assert side_box_expanded["width"] > side_box_before["width"] + 200, (
        f"Expected expanded side width > {side_box_before['width'] + 200}, got {side_box_expanded['width']}"
    )
    page.locator('[data-testid="workspace-expand-btn"]').click()
    page.wait_for_timeout(150)
    side_box_restored = page.locator('[data-testid="messenger-side"]').bounding_box()
    assert abs(side_box_restored["width"] - side_box_before["width"]) <= 10, (
        f"Expected restored side width ~{side_box_before['width']}, got {side_box_restored['width']}"
    )

    page.locator('[data-testid="workspace-new-doc-btn"]').wait_for(state="visible", timeout=10000)
    if page.locator('[data-testid="workspace-doc-folder"]', has_text="common").count() > 0:
        page.locator('[data-testid="workspace-doc-folder"]', has_text="common").first.click()
        page.wait_for_timeout(200)
    page.locator('[data-testid="workspace-new-doc-btn"]').click()
    page.locator('[data-testid="workspace-new-doc-form"]').wait_for(state="visible", timeout=10000)
    page.locator('[data-testid="workspace-new-doc-name"]').fill("e2e-inline-note")
    page.locator('[data-testid="workspace-new-doc-content"]').fill("# E2E Created Doc\n\nInitial content.")
    page.locator('[data-testid="workspace-new-doc-save"]').click()
    page.locator('[data-testid="doc-preview"]').wait_for(state="visible", timeout=10000)
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="doc-preview"]');
            return Boolean(el && el.textContent && el.textContent.includes('E2E Created Doc'));
        }""",
        timeout=10000,
    )
    page.locator('[data-testid="doc-preview-edit-btn"]').click()
    page.locator('[data-testid="doc-preview-editor"]').wait_for(state="visible", timeout=10000)
    page.locator('[data-testid="doc-preview-editor"]').fill("# E2E Updated Doc\n\nEdited inline in messenger.")
    page.locator('[data-testid="doc-preview-save-btn"]').click()
    page.wait_for_function(
        """() => {
            const el = document.querySelector('[data-testid="doc-preview"]');
            return Boolean(el && el.textContent && el.textContent.includes('E2E Updated Doc'));
        }""",
        timeout=10000,
    )
    log_step("   WorkspaceDrawer expand/restore, + New Doc, and DocPreview inline edit/save succeeded")

    browser.close()

result = {
    "console_errors": console_errors,
    "page_errors": page_errors,
    "http_5xx": http_5xx,
    "steps": steps_log,
    "scroll_metrics": scroll_metrics,
    "after_jump_distance": after_jump,
}
print("E2E_RESULT_JSON:" + json.dumps(result, ensure_ascii=False), flush=True)
if console_errors or page_errors or http_5xx:
    sys.exit(1)
`

test("ADK Messenger live browser E2E (real server + real dashboard + Playwright Chromium)", { timeout: 180000 }, async () => {
  const apiPort = await getFreePort()
  const dashPort = await getFreePort()
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "ax-msg-live-e2e-"))
  const dataDir = path.join(tmpBase, "data")
  const xdgDir = path.join(tmpBase, "xdg")
  const gateSecretFile = path.join(tmpBase, "gate-secret")
  const gateSecret = crypto.randomBytes(16).toString("hex")
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(xdgDir, { recursive: true })
  fs.writeFileSync(gateSecretFile, gateSecret + "\n", { mode: 0o600 })
  const screenshotDir = process.env.E2E_SCREENSHOT_DIR || path.join(tmpBase, "out")

  let serverProc = null
  let dashProc = null
  const serverLogs = []
  const dashLogs = []

  try {
    fs.mkdirSync(path.join(dataDir, "docs", "common"), { recursive: true })
    fs.writeFileSync(
      path.join(dataDir, "docs", "common", "messenger-quickstart.md"),
      "# 나이아 메신저 빠른 시작\n\nSQLite DB와 기본 채널을 만듭니다.\n",
      "utf8",
    )
    serverProc = spawn(
      process.execPath,
      ["--import", "tsx", "packages/server/src/cli.ts", "serve", "--host", "127.0.0.1", "--port", String(apiPort), "--root", dataDir],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: xdgDir,
          NAIA_MESSENGER_ENABLED: "1",
          NAIA_MESSENGER_ROLES: "jina:지나,minho:민호,naia:나이아",
          NAIA_MESSENGER_DB: path.join(dataDir, "messenger.db"),
          NAIA_MESSENGER_WAKE_SPOOL_DIR: path.join(dataDir, "wake-spool"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    serverProc.stdout.on("data", (d) => serverLogs.push(d.toString()))
    serverProc.stderr.on("data", (d) => serverLogs.push(d.toString()))

    await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 20000)

    dashProc = spawn(
      process.execPath,
      ["server.mjs", "-p", String(dashPort), "-H", "127.0.0.1"],
      {
        cwd: DASHBOARD_DIR,
        env: {
          ...process.env,
          NODE_ENV: "development",
          XDG_RUNTIME_DIR: xdgDir,
          NAIA_GATE_SECRET_FILE: gateSecretFile,
          NAIA_API_PORT: String(apiPort),
          NAIA_DASHBOARD_PORT: String(dashPort),
          NAIA_DASHBOARD_HOST: "127.0.0.1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    dashProc.stdout.on("data", (d) => dashLogs.push(d.toString()))
    dashProc.stderr.on("data", (d) => dashLogs.push(d.toString()))

    await waitForHttp(`http://127.0.0.1:${dashPort}/messages`, 60000)

    const py = spawnSync(
      "python3",
      ["-c", PLAYWRIGHT_SCENARIO, `http://127.0.0.1:${dashPort}`, screenshotDir, gateSecret],
      { encoding: "utf8", timeout: 120000 },
    )

    if (py.stdout) process.stdout.write(py.stdout)
    if (py.stderr) process.stderr.write(py.stderr)

    assert.equal(
      py.status,
      0,
      `Playwright E2E failed (exit=${py.status}).\n--- SERVER LOGS ---\n${serverLogs.join("").slice(-1500)}\n--- DASHBOARD LOGS ---\n${dashLogs.join("").slice(-1500)}`,
    )

    const markerLine = (py.stdout || "").split(/\r?\n/).find((l) => l.startsWith("E2E_RESULT_JSON:"))
    assert.ok(markerLine, "Missing E2E_RESULT_JSON output from Playwright runner")
    const summary = JSON.parse(markerLine.slice("E2E_RESULT_JSON:".length))
    assert.deepEqual(summary.console_errors, [], `Expected 0 console.error, got: ${JSON.stringify(summary.console_errors)}`)
    assert.deepEqual(summary.page_errors, [], `Expected 0 pageerror, got: ${JSON.stringify(summary.page_errors)}`)
    assert.deepEqual(summary.http_5xx, [], `Expected 0 HTTP 5xx, got: ${JSON.stringify(summary.http_5xx)}`)
  } finally {
    await stopChild(dashProc)
    await stopChild(serverProc)
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})
