#!/usr/bin/env node
'use strict';

/*
 * The folder chooser and tool launch, in a real browser against a real server
 * with a deployment policy:
 *
 *   /?tool=<id> asks the policy's session profile first. When the profile
 *   requires a folder, a dialog offers the deployment's folders; the choice
 *   goes to the policy with the shell request; the shell starts there. A tool
 *   page keeps its session and folder to its own tab. A folder the policy
 *   refuses is reported where the person can see it, and can be chosen again.
 *
 * Run: node tests/workspace-chooser-ui.test.cjs      (CHOOSER_PORT to change the port)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.CHOOSER_PORT || 11008);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.CHOOSER_SHOTS || '';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

const PHONE = { width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

async function open(browser, query = '?tool=demo') {
  const page = await browser.newPage();
  await page.setViewport(PHONE);
  await page.goto(`${BASE}/${query}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.__terminalOne', { timeout: 20000 });
  return page;
}

const dialog = (page) => page.evaluate(() => {
  const modal = document.querySelector('#workspaceModal');
  const panel = modal.querySelector('.settings-panel').getBoundingClientRect();
  return {
    open: modal.classList.contains('open') && getComputedStyle(modal).display !== 'none',
    title: document.querySelector('#workspaceTitle').textContent,
    help: document.querySelector('#workspaceHelp').textContent,
    choices: Array.from(document.querySelectorAll('#workspaceChoices button')).map((b) => ({ text: b.textContent, height: Math.round(b.getBoundingClientRect().height) })),
    value: document.querySelector('#workspacePath').value,
    inert: document.querySelector('.app-shell').inert,
    panel: { top: Math.round(panel.top), bottom: Math.round(panel.bottom) },
    status: document.querySelector('#status').textContent.trim(),
  };
});

const banner = (page) => page.evaluate(() => {
  const b = document.querySelector('#banner').getBoundingClientRect();
  const h = document.querySelector('.terminal-header').getBoundingClientRect();
  return { text: document.querySelector('#banner').textContent, height: Math.round(b.height), bottom: Math.round(b.bottom), headerTop: Math.round(h.top) };
});

async function tap(page, selector) {
  const box = await (await page.$(selector)).boundingBox();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

async function run(page, command, expected) {
  const box = await page.evaluate(() => {
    const r = document.querySelector('#terminal').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(box.x, box.y);
  await page.keyboard.type(command, { delay: 4 });
  await page.keyboard.press('Enter');
  await page.waitForFunction((needle) => String(window.__terminalOne.text()).includes(needle), { timeout: 8000 }, expected);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't1-chooser-'));
  const workspace = path.join(tmp, 'work');
  const alpha = path.join(workspace, 'alpha');
  const archive = path.join(workspace, 'archive');
  fs.mkdirSync(alpha, { recursive: true });
  fs.mkdirSync(archive, { recursive: true });
  const policyFile = path.join(tmp, 'policy.js');
  fs.writeFileSync(policyFile, `'use strict';
const WORK = ${JSON.stringify(workspace)};
module.exports = {
  authenticate() { return 'test-owner'; },
  validOrigin() { return true; },
  profile(req) {
    const tool = new URL(req.url, 'http://local').searchParams.get('tool');
    if (tool === 'plain') return { requireDirectory: false, label: 'Plain shell' };
    if (tool !== 'demo') throw new Error('Unknown tool');
    return {
      requireDirectory: true, label: 'Open Demo Tool', home: WORK, defaultDirectory: '',
      workspaceDescription: 'Pick the project this tool should work in.', canCreateDirectory: false,
      availableDirectories: [{ label: 'Alpha', path: WORK + '/alpha' }, { label: 'Archive', path: WORK + '/archive', readOnly: true }],
    };
  },
  select(session, data) {
    if (data.toolId === 'plain') { session.owner = 'test-owner'; session.toolId = 'plain'; return; }
    if (data.toolId !== 'demo') throw new Error('Unknown tool');
    if (!data.cwd || !String(data.cwd).startsWith(WORK + '/')) throw new Error('That folder is outside the workspace');
    session.owner = 'test-owner';
    session.toolId = data.toolId;
  },
  launch(session, cwd) {
    return { command: '/bin/bash', args: ['--noprofile', '--norc'], env: { ...process.env, TERM: 'xterm-256color', PS1: 'demo$ ' }, cwd };
  },
  canResume() { return true; },
};
`);

  const server = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOME: tmp, SHELL: '/bin/bash', TERMINALONE_POLICY_MODULE: policyFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  let browser = null;
  try {
    let up = false;
    for (let i = 0; i < 120 && !up; i++) {
      try { up = (await fetch(`${BASE}/health`)).ok; } catch (_) { /* starting */ }
      if (!up) await wait(150);
    }
    if (!up) throw new Error(`the server did not start:\n${serverLog}`);

    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] });

    // ── The chooser comes first ──────────────────────────────────────────────
    const first = await open(browser);
    await first.waitForSelector('#workspaceModal.open', { timeout: 8000 });
    const asked = await dialog(first);
    await shot(first, 'chooser-phone');

    await check('a tool page asks for a folder before any shell starts', async () => {
      assert(asked.open, 'the chooser is not showing');
      assert.strictEqual(asked.title, 'Open Demo Tool');
      assert(/Pick the project this tool should work in\./.test(asked.help), asked.help);
      assert(/must already exist/.test(asked.help), asked.help);
      assert.deepStrictEqual(asked.choices.map((c) => c.text), ['Alpha', 'Archive (read-only)']);
      assert(asked.choices.every((c) => c.height >= 44), `a folder button is ${Math.min(...asked.choices.map((c) => c.height))}px tall`);
      assert.strictEqual(asked.inert, true, 'the page behind the dialog can still be used');
      assert.notStrictEqual(asked.status, 'Connected', 'a shell started before a folder was chosen');
      assert.strictEqual(await first.evaluate(() => window.__terminalOne.launchTool), 'demo');
    });

    await check('with the phone keyboard up, the whole chooser stays in view', async () => {
      await tap(first, '#workspacePath');
      await first.evaluate(() => {
        const vv = window.visualViewport;
        const full = window.innerHeight;
        Object.defineProperty(vv, 'height', { get: () => full - 336, configurable: true });
        Object.defineProperty(vv, 'offsetTop', { get: () => 0, configurable: true });
        vv.dispatchEvent(new Event('resize'));
      });
      await wait(450);
      const up = await dialog(first);
      await shot(first, 'chooser-phone-keyboard');
      assert(up.panel.top >= 0 && up.panel.bottom <= 852 - 336, `the dialog runs from ${up.panel.top} to ${up.panel.bottom}; the keyboard starts at ${852 - 336}`);
      await first.evaluate(() => {
        const vv = window.visualViewport;
        const full = window.innerHeight;
        Object.defineProperty(vv, 'height', { get: () => full, configurable: true });
        vv.dispatchEvent(new Event('resize'));
      });
      await wait(300);
    });

    await check('picking an offered folder starts the shell in it', async () => {
      await tap(first, '#workspaceChoices button');
      assert.strictEqual((await dialog(first)).value, alpha);
      await first.evaluate(() => document.querySelector('#workspaceForm').requestSubmit());
      await first.waitForSelector('#status.connected', { timeout: 15000 });
      const after = await dialog(first);
      assert.strictEqual(after.open, false, 'the chooser stayed open');
      assert.strictEqual(after.inert, false, 'the page stayed locked');
      await run(first, 'echo "in:$(pwd)"', `in:${alpha}`);
    });

    const sessionId = await first.evaluate(() => window.__terminalOne.savedSession());

    await check('a reload in the same tab resumes the shell without asking again', async () => {
      await first.reload({ waitUntil: 'domcontentloaded' });
      await first.waitForFunction('window.__terminalOne', { timeout: 20000 });
      await first.waitForSelector('#status.connected', { timeout: 15000 });
      assert.strictEqual((await dialog(first)).open, false, 'the chooser opened again');
      assert.strictEqual(await first.evaluate(() => window.__terminalOne.savedSession()), sessionId, 'a different session came back');
      await run(first, 'echo "still:$(pwd)"', `still:${alpha}`);
    });

    // ── A second card of the same tool is its own shell ──────────────────────
    const second = await open(browser);
    await check('a second tab of the same tool asks again and gets its own shell', async () => {
      await second.waitForSelector('#workspaceModal.open', { timeout: 8000 });
      await second.evaluate((folder) => { document.querySelector('#workspacePath').value = folder; document.querySelector('#workspaceForm').requestSubmit(); }, archive);
      await second.waitForSelector('#status.connected', { timeout: 15000 });
      const other = await second.evaluate(() => window.__terminalOne.savedSession());
      assert(other && other !== sessionId, `the second tab took over the first tab's session (${other})`);
      await run(second, 'echo "in:$(pwd)"', `in:${archive}`);
    });
    await second.close();

    // ── A folder the deployment refuses ──────────────────────────────────────
    const refused = await open(browser);
    await check('a refused folder is said out loud, above the header, and can be chosen again', async () => {
      await refused.waitForSelector('#workspaceModal.open', { timeout: 8000 });
      await refused.evaluate(() => { document.querySelector('#workspacePath').value = '/etc'; document.querySelector('#workspaceForm').requestSubmit(); });
      await refused.waitForFunction(() => /outside the workspace/.test(document.querySelector('#banner').textContent), { timeout: 8000 });
      const seen = await banner(refused);
      await shot(refused, 'refused-folder-phone');
      assert(seen.height > 0, `the notice is in the page but takes no room (it cannot be seen): "${seen.text}"`);
      assert(seen.bottom <= seen.headerTop + 1, `the notice ends at ${seen.bottom}, over the header that starts at ${seen.headerTop}`);
      assert.strictEqual(await refused.evaluate(() => window.__terminalOne.folder), null, 'the refused folder was kept');
      await refused.evaluate(() => document.querySelector('#reconnectBtn').click());
      await refused.waitForSelector('#workspaceModal.open', { timeout: 8000 });
    });

    await check('Cancel leaves a plain notice, and Reconnect brings the chooser back', async () => {
      await refused.evaluate(() => document.querySelector('#workspaceCancel').click());
      await refused.waitForFunction(() => /Choose a project folder/.test(document.querySelector('#banner').textContent), { timeout: 5000 });
      const seen = await banner(refused);
      assert(seen.height > 0, 'the notice cannot be seen');
      assert.strictEqual((await dialog(refused)).open, false);
      await refused.evaluate(() => document.querySelector('#reconnectBtn').click());
      await refused.waitForSelector('#workspaceModal.open', { timeout: 8000 });
    });
    await refused.close();

    // ── A tool the deployment does not know ──────────────────────────────────
    const unknown = await open(browser, '?tool=nope');
    await check('an unknown tool gets a notice, not a shell', async () => {
      await unknown.waitForFunction(() => /profile unavailable/.test(document.querySelector('#banner').textContent), { timeout: 8000 });
      const seen = await banner(unknown);
      assert(seen.height > 0, 'the notice cannot be seen');
      assert.strictEqual((await dialog(unknown)).open, false);
      assert.notStrictEqual((await dialog(unknown)).status, 'Connected');
    });
    await unknown.close();

    // ── Close pressed while the page is still asking for its profile ─────────
    // The answer is held back on purpose, so Close always lands before it.
    const sessions = async () => (await (await fetch(`${BASE}/health`)).json()).sessions;
    const status = (page) => page.evaluate(() => document.querySelector('#status').textContent.trim());
    async function openHeld(query, holdMs) {
      const page = await browser.newPage();
      await page.setViewport(PHONE);
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/session-profile') setTimeout(() => request.continue().catch(() => {}), holdMs);
        else request.continue().catch(() => {});
      });
      await page.goto(`${BASE}/${query}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction('window.__terminalOne', { timeout: 20000 });
      return page;
    }

    await check('Close while the profile is still loading starts no shell, and Reconnect then starts one', async () => {
      const before = await sessions();
      const page = await openHeld('?tool=plain', 1500);
      await page.evaluate(() => document.querySelector('#closeBtn').click());
      await wait(3000);
      assert.strictEqual(await page.evaluate(() => window.__terminalOne.dimensions()), null, 'a terminal was opened after Close');
      assert.notStrictEqual(await status(page), 'Connected', 'the page says Connected after Close');
      assert.strictEqual(await sessions(), before, 'a shell was started after Close');
      await page.evaluate(() => document.querySelector('#reconnectBtn').click());
      await page.waitForFunction(() => document.querySelector('#status').textContent.trim() === 'Connected', { timeout: 10000 });
      assert.strictEqual(await sessions(), before + 1, 'Reconnect should start exactly one shell');
      await page.close();
    });

    await check('Close while the profile is still loading opens no chooser, and Reconnect then asks', async () => {
      const page = await openHeld('?tool=demo', 1500);
      await page.evaluate(() => document.querySelector('#closeBtn').click());
      await wait(3000);
      const after = await dialog(page);
      assert.strictEqual(after.open, false, 'the chooser opened after Close');
      assert.strictEqual(after.inert, false, 'the page was left unusable');
      await page.evaluate(() => document.querySelector('#reconnectBtn').click());
      await page.waitForSelector('#workspaceModal.open', { timeout: 10000 });
      await page.close();
    });

    await check('Close then Reconnect at once, with the first answer still on its way, starts one shell', async () => {
      const before = await sessions();
      const page = await openHeld('?tool=plain', 1500);
      await page.evaluate(() => { document.querySelector('#closeBtn').click(); document.querySelector('#reconnectBtn').click(); });
      await page.waitForFunction(() => document.querySelector('#status').textContent.trim() === 'Connected', { timeout: 10000 });
      await wait(2500);
      assert.strictEqual(await sessions(), before + 1, 'one Reconnect is one shell');
      assert.strictEqual(await status(page), 'Connected');
      await run(page, 'echo still-$((20+2))', 'still-22');
      await page.close();
    });

    await first.close();
  } catch (error) {
    failed += 1;
    console.error(`FAIL the test could not run to its end: ${error.stack || error.message}`);
    if (serverLog) console.error(serverLog.slice(-1500));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { server.kill('SIGKILL'); } catch (_) {} resolve(); }, 4000);
      server.once('exit', () => { clearTimeout(timer); resolve(); });
      try { server.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
    });
  }
  console.log(`RESULT passed=${passed} total=${passed + failed} failures=${failed}`);
  if (failed) process.exitCode = 1;
})();
