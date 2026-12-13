'use strict';

/*
 * The on-screen keys and the keyboard-aware layout, in a real browser against
 * a real shell.
 *
 * Phone (393 wide):
 *   - the keys are there, ten across, and nothing rearranges itself on a timer
 *   - with the keyboard up, the terminal and its keys fill what can be seen,
 *     including when the browser has slid the visible part down the page
 *   - Ctrl, Alt and Shift on the deck change what the keyboard types next
 *   - function keys, paste and copy reach the shell and the clipboard
 *   - a tap on a key does not take the keyboard away from the terminal
 * Tablet (820 wide): more keys in row one, none repeated in row two.
 * Android tablet (Chrome's own name, touch): the same keys and the tablet
 *   layout, because the screen decides and not the browser's name.
 * Desktop (1440 wide, mouse): no on-screen keys at all.
 *
 * The software keyboard is simulated by shrinking window.visualViewport, which
 * is how a phone browser reports it. Set INPUT_DECK_SHOTS=<folder> to keep a
 * picture of each state.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.INPUT_DECK_PORT || 11007);
const BASE = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.INPUT_DECK_SHOTS || '';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ESC = '\x1b';

let passed = 0;
let failed = 0;
let notRun = 0;
/** Thrown by a check that cannot be made on this machine. Neither a pass nor a failure. */
class NotRun extends Error {}

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    if (error instanceof NotRun) {
      notRun += 1;
      console.log(`NOT RUN ${name}: ${error.message}`);
      return;
    }
    failed += 1;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function waitHealth() {
  for (let i = 0; i < 120; i++) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch (_) { /* starting */ }
    await wait(150);
  }
  throw new Error('server did not become healthy');
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** Record every byte the page sends to the shell. */
async function recordInput(page) {
  await page.evaluateOnNewDocument(() => {
    window.__sent = [];
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function patched(data) {
      window.__socket = this; // the connection in use, so a test can drop it
      try {
        if (typeof data === 'string') {
          const message = JSON.parse(data);
          if (message && message.type === 'input') window.__sent.push(message.data);
        }
      } catch (_) { /* not ours */ }
      return send.call(this, data);
    };
  });
}

const sent = (page) => page.evaluate(() => window.__sent.slice());
const clearSent = (page) => page.evaluate(() => { window.__sent.length = 0; });
async function sentAfter(page, action) {
  await clearSent(page);
  await action();
  await wait(120);
  return sent(page);
}

/** Make the page see a software keyboard of the given height. */
async function setKeyboard(page, keyboardHeight, offsetTop = 0) {
  await page.evaluate((kb, top) => {
    const vv = window.visualViewport;
    const full = window.innerHeight;
    Object.defineProperty(vv, 'height', { get: () => full - kb, configurable: true });
    Object.defineProperty(vv, 'offsetTop', { get: () => top, configurable: true });
    vv.dispatchEvent(new Event('resize'));
  }, keyboardHeight, offsetTop);
  await wait(350);
}

const layout = (page) => page.evaluate(() => {
  const rect = (selector) => {
    const element = document.querySelector(selector);
    if (!element) return null;
    // Not offsetParent: that is null for a fixed element even when it shows.
    const r = element.getBoundingClientRect();
    if (getComputedStyle(element).display === 'none' || r.height === 0) return null;
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height), width: Math.round(r.width) };
  };
  const vv = window.visualViewport;
  return {
    classes: document.body.className,
    visibleTop: Math.round(vv.offsetTop),
    visibleBottom: Math.round(vv.offsetTop + vv.height),
    header: rect('.terminal-header'),
    footer: rect('.terminal-footer'),
    device: document.body.dataset.device,
    terminal: rect('#terminal'),
    deck: rect('#inputDeck'),
    columns: Number(document.querySelector('#inputDeck')?.dataset.columns || 0),
    rowOne: [...document.querySelectorAll('#inputDeck .deck-row-primary .deck-key')].map((key) => key.dataset.key),
    size: window.__terminalOne.dimensions(),
    focused: Boolean(document.activeElement && document.activeElement.classList.contains('xterm-helper-textarea'))
  };
});

async function tapKey(page, id) {
  const point = await page.evaluate((key) => {
    const button = document.querySelector(`#inputDeck [data-key="${key}"]`);
    if (!button) return null;
    const tape = button.closest('.deck-tape');
    if (tape) {
      // Bring the key's set into view the way a swipe would.
      const start = [...tape.children].filter((child) => child.classList.contains('is-group-start') && child.dataset.group === button.dataset.group)[0];
      tape.scrollLeft = start.offsetLeft - tape.firstElementChild.offsetLeft;
    }
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.height > 0 && r.width > 0 };
  }, id);
  assert(point && point.visible, `key ${id} is not on screen`);
  await wait(60);
  await page.touchscreen.tap(point.x, point.y);
  await wait(80);
}

/** The middle of a key, for a gesture that is more than a tap. */
async function keyPoint(page, id) {
  const point = await page.evaluate((key) => {
    const button = document.querySelector(`#inputDeck [data-key="${key}"]`);
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.height > 0 && r.width > 0 };
  }, id);
  assert(point && point.visible, `key ${id} is not on screen`);
  return point;
}

async function focusTerminal(page) {
  const box = await page.evaluate(() => {
    const r = document.querySelector('#terminal').getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.touchscreen.tap(box.x, box.y);
  try {
    await page.waitForFunction('document.activeElement && document.activeElement.classList.contains("xterm-helper-textarea")', { timeout: 5000 });
  } catch (error) {
    // Say what the tap met, so a failure here explains itself.
    const met = await page.evaluate((point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      const active = document.activeElement;
      const r = document.querySelector('#terminal').getBoundingClientRect();
      return `tapped ${Math.round(point.x)},${Math.round(point.y)} on ${hit ? hit.tagName + '.' + hit.className : 'nothing'}; `
        + `focus is on ${active ? active.tagName + '.' + active.className : 'nothing'}; `
        + `terminal now at ${Math.round(r.top)} for ${Math.round(r.height)}px; body "${document.body.className}"; `
        + `overlay ${document.querySelector('.input-deck-overlay') ? 'open' : 'closed'}`;
    }, box);
    throw new Error(`the terminal did not take the keyboard: ${met}`);
  }
}

async function openPage(browser, viewport, userAgent, { lateFontMs = 0 } = {}) {
  const page = await browser.newPage();
  if (userAgent) await page.setUserAgent(userAgent);
  await page.setViewport(viewport);
  await recordInput(page);
  if (lateFontMs) {
    // Hold the web font back, so it arrives after the terminal's first measurement
    // every time, not only when the network happens to be slow.
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (/fonts\.(googleapis|gstatic)\.com/.test(request.url())) setTimeout(() => request.continue().catch(() => {}), lateFontMs);
      else request.continue().catch(() => {});
    });
  }
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction('window.__terminalOne && window.__terminalOne.dimensions()', { timeout: 20000 });
  await page.waitForSelector('#status.connected', { timeout: 15000 });
  await wait(600);
  return page;
}

(async () => {
  // The server keeps its settings under HOME; give it one of its own.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'terminalone-input-deck-'));
  const app = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOME: stateDir },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let stderr = '';
  app.stderr.on('data', (chunk) => { stderr += chunk; });
  let browser = null;
  try {
    await waitHealth();
    browser = await puppeteer.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });
    await browser.defaultBrowserContext().overridePermissions(BASE, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);

    // ── Phone ────────────────────────────────────────────────────────────────
    // 393 x 659 is what Safari leaves of an iPhone 16 Pro's 393 x 852 screen.
    const phone = await openPage(browser, { width: 393, height: 659, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const atRest = await layout(phone);

    await check('phone: ten keys across, ending with more-keys and the keyboard', async () => {
      assert(atRest.deck, 'the keys are not on screen');
      assert(atRest.header, 'the header shows while the keyboard is away');
      assert.strictEqual(atRest.columns, 10);
      assert.deepStrictEqual(atRest.rowOne, ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'more', 'keyboard']);
      const old = await phone.evaluate(() => document.querySelectorAll('#keybarIphone, #keybarIpad, .kb-key').length);
      assert.strictEqual(old, 0, 'the old key bars are gone');
    });
    await shot(phone, 'phone-keyboard-away');

    await check('phone: the terminal ends above the keys once its font has loaded', async () => {
      // The web font can arrive after the first measurement; rows drawn with
      // it are taller than the rows that were counted with the stand-in.
      await phone.evaluate(() => document.fonts.ready);
      await wait(700);
      const edges = await phone.evaluate(() => ({
        screen: Math.round(document.querySelector('#terminal .xterm-screen').getBoundingClientRect().bottom),
        deck: Math.round(document.querySelector('#inputDeck').getBoundingClientRect().top)
      }));
      assert(edges.screen <= edges.deck, `the terminal is drawn down to ${edges.screen}, over the keys that start at ${edges.deck}`);
    });

    await check('phone: nothing rearranges itself while a person reads', async () => {
      await wait(8200);
      const later = await layout(phone);
      assert(later.header, 'the header left on its own');
      assert(later.deck, 'the keys left on their own');
      assert.deepStrictEqual(later.size, atRest.size, 'the terminal changed size with nobody touching it');
    });

    await focusTerminal(phone);
    await setKeyboard(phone, 336);
    const typing = await layout(phone);
    await shot(phone, 'phone-typing');

    await check('phone: with the keyboard up, the terminal and its keys fill what can be seen', async () => {
      assert(/\bkeyboard-open\b/.test(typing.classes) && /\btyping-mode\b/.test(typing.classes), typing.classes);
      assert.strictEqual(typing.header, null, 'the header should give up its room');
      assert.strictEqual(typing.footer, null, 'the footer should give up its room');
      assert(typing.terminal.top >= typing.visibleTop, 'the terminal starts above the visible screen');
      assert(typing.deck.bottom <= typing.visibleBottom + 1, `the keys end under the keyboard (${typing.deck.bottom} > ${typing.visibleBottom})`);
      assert(typing.terminal.height >= 200, `the terminal has ${typing.terminal.height}px of ${typing.visibleBottom - typing.visibleTop}`);
      // TerminalOne's type is 14px with rows about 23px apart: 200px is 8 rows.
      assert(typing.size.rows >= 8, `only ${typing.size.rows} rows while typing`);
    });

    await check('phone: still right when the browser slides the visible part down the page', async () => {
      await setKeyboard(phone, 336, 140);
      const slid = await layout(phone);
      assert.strictEqual(slid.visibleTop, 140);
      assert(slid.terminal.top >= 140, `the terminal starts at ${slid.terminal.top}, above the visible top`);
      assert(slid.deck.bottom <= slid.visibleBottom + 1, `the keys end at ${slid.deck.bottom}, under the keyboard at ${slid.visibleBottom}`);
      assert(slid.terminal.height >= 200, `the terminal has ${slid.terminal.height}px`);
      await setKeyboard(phone, 336, 0);
    });

    await check('phone: Ctrl on the deck changes the next typed letter, once', async () => {
      await tapKey(phone, 'ctrl');
      const armed = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
      assert.strictEqual(armed, 'true');
      const first = await sentAfter(phone, () => phone.keyboard.type('u'));
      assert.deepStrictEqual(first, ['\x15'], `Ctrl+U should send 0x15, sent ${JSON.stringify(first)}`);
      const second = await sentAfter(phone, () => phone.keyboard.type('x'));
      assert.deepStrictEqual(second, ['x'], 'Ctrl applies to one key and lets go');
      await sentAfter(phone, () => phone.keyboard.press('Backspace'));
    });

    await check('phone: a second tap locks Ctrl until it is tapped again', async () => {
      await tapKey(phone, 'ctrl');
      await tapKey(phone, 'ctrl');
      const locked = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').classList.contains('is-locked'));
      assert(locked, 'Ctrl should show as locked');
      const both = await sentAfter(phone, async () => { await phone.keyboard.type('a'); await phone.keyboard.type('e'); });
      assert.deepStrictEqual(both, ['\x01', '\x05']);
      await tapKey(phone, 'ctrl');
      const plain = await sentAfter(phone, () => phone.keyboard.type('z'));
      assert.deepStrictEqual(plain, ['z']);
      await sentAfter(phone, () => phone.keyboard.press('Backspace'));
    });

    await check('phone: Alt and Shift combine with the arrow keys', async () => {
      await tapKey(phone, 'alt');
      const word = await sentAfter(phone, () => tapKey(phone, 'left'));
      assert.deepStrictEqual(word, [`${ESC}[1;3D`]);
      const plain = await sentAfter(phone, () => tapKey(phone, 'left'));
      assert.strictEqual(plain.length, 1);
      assert(plain[0] === `${ESC}[D` || plain[0] === `${ESC}OD`, JSON.stringify(plain));
      await tapKey(phone, 'shift');
      const tab = await sentAfter(phone, () => tapKey(phone, 'tab'));
      assert.deepStrictEqual(tab, [`${ESC}[Z`], 'Shift+Tab');
    });

    await check('phone: a held modifier applies to an arrow or Tab from a real keyboard, and that key uses it up', async () => {
      await tapKey(phone, 'alt');
      const word = await sentAfter(phone, () => phone.keyboard.press('ArrowLeft'));
      assert.deepStrictEqual(word, [`${ESC}[1;3D`], `Alt then the keyboard's Left sent ${JSON.stringify(word)}`);
      const alt = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="alt"]').getAttribute('aria-pressed'));
      assert.strictEqual(alt, 'false', 'the arrow should have used Alt up');
      const plain = await sentAfter(phone, () => phone.keyboard.type('x'));
      assert.deepStrictEqual(plain, ['x'], 'the letter after it is plain');
      await sentAfter(phone, () => phone.keyboard.press('Backspace'));
      await tapKey(phone, 'shift');
      const back = await sentAfter(phone, () => phone.keyboard.press('Tab'));
      assert.deepStrictEqual(back, [`${ESC}[Z`], `Shift then the keyboard's Tab sent ${JSON.stringify(back)}`);
    });

    await check('phone: function keys and Ctrl chords are one swipe and one tap away', async () => {
      const f5 = await sentAfter(phone, () => tapKey(phone, 'f5'));
      assert.deepStrictEqual(f5, [`${ESC}[15~`]);
      const f12 = await sentAfter(phone, () => tapKey(phone, 'f12'));
      assert.deepStrictEqual(f12, [`${ESC}[24~`]);
      const clear = await sentAfter(phone, () => tapKey(phone, 'ctrl-u'));
      assert.deepStrictEqual(clear, ['\x15']);
    });

    await check('phone: a tap on a key leaves the keyboard with the terminal', async () => {
      const state = await layout(phone);
      assert(state.focused, 'the terminal lost the keyboard to a key');
    });

    await check('phone: Paste puts the clipboard into the shell', async () => {
      await phone.evaluate(() => navigator.clipboard.writeText('echo deck-$((40+2))'));
      const pasted = await sentAfter(phone, async () => { await tapKey(phone, 'paste'); await wait(300); });
      assert(pasted.join('').includes('echo deck-$((40+2))'), `paste sent ${JSON.stringify(pasted)}`);
      await phone.keyboard.press('Enter');
      await phone.waitForFunction(() => /^deck-42\s*$/m.test(window.__terminalOne.text()), { timeout: 8000 });
    });

    await check('phone: the browser\'s own Paste is not typing, so a held Ctrl leaves it alone', async () => {
      // cat takes its input raw, so a pasted character arrives as itself.
      await phone.keyboard.type('cat');
      await phone.keyboard.press('Enter');
      await wait(500);
      await tapKey(phone, 'ctrl');
      const pasted = await sentAfter(phone, () => phone.evaluate(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'c');
        document.querySelector('#terminal .xterm-helper-textarea')
          .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      }));
      assert.deepStrictEqual(pasted, ['c'], `a pasted "c" was sent as ${JSON.stringify(pasted)}`);
      const ctrl = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
      assert.strictEqual(ctrl, 'true', 'Ctrl is still waiting for a key');
      const stop = await sentAfter(phone, () => phone.keyboard.type('c'));
      assert.deepStrictEqual(stop, ['\x03'], 'the typed c is Ctrl+C, and it ends cat');
      await wait(300);
    });

    await check('phone: a dictated phrase that grows is never read as a key, not even its last letter', async () => {
      // Dictation and some keyboards send what was said so far, again and
      // again: "cat", then "cats". Only the new end goes to the shell, and that
      // end is part of a phrase: a held Ctrl must not turn the "s" into Ctrl+S.
      await tapKey(phone, 'ctrl');
      const said = await sentAfter(phone, () => phone.evaluate(() => {
        const field = document.querySelector('#terminal .xterm-helper-textarea');
        const say = (text) => field.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true, cancelable: true }));
        field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        say('cat');
        say('cats');
        field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      }));
      assert.deepStrictEqual(said, ['cat', 's'], `"cat" then "cats" was sent as ${JSON.stringify(said)}`);
      const ctrl = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
      assert.strictEqual(ctrl, 'true', 'Ctrl is still waiting for a key');
      // A real key takes it: Ctrl+U, which also clears the line.
      const cleared = await sentAfter(phone, () => phone.keyboard.type('u'));
      assert.deepStrictEqual(cleared, ['\x15'], 'the typed u is Ctrl+U');
      await wait(200);
    });

    await check('phone: a swipe that starts on a key that repeats sends nothing; a tap sends one; a hold repeats', async () => {
      const at = await keyPoint(phone, 'left');
      await tapKey(phone, 'alt');
      // A swipe up from the keys opens the command history. It is not a press.
      const swiped = await sentAfter(phone, async () => {
        await phone.touchscreen.touchStart(at.x, at.y);
        for (const rise of [14, 34, 58, 84]) { await phone.touchscreen.touchMove(at.x, at.y - rise); await wait(16); }
        await phone.touchscreen.touchEnd();
        await wait(250);
      });
      assert.deepStrictEqual(swiped, [], `a swipe from the Left key sent ${JSON.stringify(swiped)}`);
      const alt = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="alt"]').getAttribute('aria-pressed'));
      assert.strictEqual(alt, 'true', 'the swipe used Alt up');
      const tray = await phone.evaluate(() => {
        const element = document.querySelector('.t1-swipe-history-tray');
        const open = Boolean(element && element.classList.contains('open'));
        if (open) element.querySelector('.close-btn').click();
        return open;
      });
      assert.strictEqual(tray, true, 'the swipe should still open the command history');
      await wait(200);
      const tapped = await sentAfter(phone, () => tapKey(phone, 'left'));
      assert.deepStrictEqual(tapped, [`${ESC}[1;3D`], `one tap on Left, with Alt held, sent ${JSON.stringify(tapped)}`);
      const held = await sentAfter(phone, async () => {
        await phone.touchscreen.touchStart(at.x, at.y);
        await wait(900);
        await phone.touchscreen.touchEnd();
        await wait(100);
      });
      assert(held.length >= 4, `holding Left for 0.9s sent ${held.length} keys`);
      assert(held.every((bytes) => bytes === `${ESC}[D`), `the hold sent ${JSON.stringify(held.slice(0, 4))}`);
      // Back to an empty line.
      await phone.keyboard.down('Control'); await phone.keyboard.press('c'); await phone.keyboard.up('Control');
      await wait(200);
    });

    await check('phone: what a tool pastes for the person is not typing, so a held Ctrl leaves it alone', async () => {
      await phone.keyboard.type('cat');
      await phone.keyboard.press('Enter');
      await wait(500);
      await tapKey(phone, 'ctrl');
      // The Paste in the Tools drawer, with one letter on the clipboard.
      await phone.evaluate(() => { navigator.clipboard.readText = () => Promise.resolve('c'); });
      try {
        const tool = await sentAfter(phone, async () => {
          await phone.evaluate(() => document.querySelector('button[title="Paste clipboard into terminal"]').click());
          await wait(250);
        });
        assert.deepStrictEqual(tool, ['c'], `the Tools Paste sent ${JSON.stringify(tool)}`);
        const ctrl = await phone.evaluate(() => document.querySelector('#inputDeck [data-key="ctrl"]').getAttribute('aria-pressed'));
        assert.strictEqual(ctrl, 'true', 'Ctrl is still waiting for a key');
      } finally {
        await phone.evaluate(() => { delete navigator.clipboard.readText; });
      }
      const stop = await sentAfter(phone, () => phone.keyboard.type('c'));
      assert.deepStrictEqual(stop, ['\x03'], 'the typed c is Ctrl+C, and it ends cat');
      await wait(300);
    });

    await check('phone: Copy shows the terminal text and copies it, a wrapped line as one line', async () => {
      // A line longer than the screen is wide: the terminal wraps it onto rows.
      await phone.keyboard.type("printf 'w%.0s' {1..100}; echo END");
      await phone.keyboard.press('Enter');
      await phone.waitForFunction(() => /w{20}/.test(window.__terminalOne.text()) && /END/.test(window.__terminalOne.text()), { timeout: 8000 });
      await wait(200);
      const size = await phone.evaluate(() => window.__terminalOne.dimensions());
      assert(size.cols < 100, `the terminal is ${size.cols} wide, so the line does not wrap here`);
      await phone.evaluate(() => navigator.clipboard.writeText('nothing yet'));
      await tapKey(phone, 'copy');
      await phone.waitForSelector('.input-deck-overlay .input-deck-text', { timeout: 3000 });
      // The view is for reading and selecting: the keyboard steps aside for it.
      assert.strictEqual((await layout(phone)).focused, false, 'the copy view should put the keyboard away');
      await setKeyboard(phone, 0);
      await shot(phone, 'phone-copy-view');
      const view = await phone.evaluate(() => {
        const r = document.querySelector('.input-deck-overlay').getBoundingClientRect();
        const title = document.querySelector('.input-deck-overlay h2').getBoundingClientRect();
        return { height: Math.round(r.height), titleHeight: Math.round(title.height) };
      });
      assert(view.height >= 600, `the copy view is ${view.height}px tall`);
      assert(view.titleHeight <= 24, `the title wraps (${view.titleHeight}px)`);
      const shown = await phone.evaluate(() => document.querySelector('.input-deck-overlay .input-deck-text').textContent);
      assert(/^deck-42$/m.test(shown), 'the copy view should hold the shell output');
      const pieces = (text) => JSON.stringify(text.split('\n').filter((line) => /^w+/.test(line)).map((line) => line.length));
      assert(/^w{100}END$/m.test(shown), `the 103-character line is shown in pieces: ${pieces(shown)}`);
      await phone.evaluate(() => [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Copy all').click());
      await phone.waitForFunction(() => !document.querySelector('.input-deck-overlay'), { timeout: 3000 });
      const clipboard = await phone.evaluate(() => navigator.clipboard.readText());
      assert(/^deck-42$/m.test(clipboard), 'the clipboard should hold the shell output');
      assert(/^w{100}END$/m.test(clipboard), `the 103-character line was copied in pieces: ${pieces(clipboard)}`);
      assert((await layout(phone)).focused, 'the terminal gets the keyboard back when the view closes');
      await setKeyboard(phone, 336);
    });

    await check('phone: a key of your own types what you gave it', async () => {
      await phone.evaluate(() => window.__terminalOne.deck.press('editkeys'));
      await phone.waitForSelector('.input-deck-overlay textarea', { timeout: 3000 });
      await phone.evaluate(() => {
        const field = document.querySelector('.input-deck-overlay textarea');
        field.value = 'gs = git status\\n\nstop = ^C';
        [...document.querySelectorAll('.input-deck-overlay button')].find((button) => button.textContent === 'Save').click();
      });
      await phone.waitForFunction(() => !document.querySelector('.input-deck-overlay'), { timeout: 3000 });
      await focusTerminal(phone);
      await shot(phone, 'phone-your-keys');
      const mine = await sentAfter(phone, () => tapKey(phone, 'custom-1'));
      assert.deepStrictEqual(mine, ['\x03']);
      const first = await phone.evaluate(() => document.querySelector('#inputDeck .deck-tape .deck-key').textContent);
      assert.strictEqual(first, 'gs', 'your keys lead the strip');
    });

    await check('phone: the keyboard key puts the keyboard away and the page comes back', async () => {
      await tapKey(phone, 'keyboard');
      const blurred = await layout(phone);
      assert.strictEqual(blurred.focused, false, 'the terminal should let go of the keyboard');
      await setKeyboard(phone, 0);
      const back = await layout(phone);
      assert(back.header, 'the header should return');
      assert(!/\btyping-mode\b/.test(back.classes), back.classes);
      const closedRow = await phone.evaluate(() => [...document.querySelectorAll('#inputDeck .deck-row-closed .deck-key')]
        .filter((key) => key.offsetParent !== null).map((key) => key.dataset.key));
      assert.deepStrictEqual(closedRow.slice(0, 6), ['enter', 'space', 'backspace', 'y', 'n', 'q']);
      const enter = await sentAfter(phone, () => tapKey(phone, 'enter'));
      assert.deepStrictEqual(enter, ['\r'], 'Enter works with the keyboard away');
      // Reading gets the room: the strip of extra keys starts closed here and
      // opens with the more-keys key, remembered apart from the typing choice.
      const stripShown = () => phone.evaluate(() => getComputedStyle(document.querySelector('#inputDeck .deck-tape')).display !== 'none');
      assert.strictEqual(await stripShown(), false, 'the strip should start closed with the keyboard away');
      await tapKey(phone, 'more');
      assert.strictEqual(await stripShown(), true, 'more-keys opens the strip');
      const f1 = await sentAfter(phone, () => tapKey(phone, 'f1'));
      assert.deepStrictEqual(f1, [`${ESC}OP`]);
      await tapKey(phone, 'more');
      assert.strictEqual(await stripShown(), false);
    });
    await check('phone: a paste asked for before the page reconnected is not typed into the new terminal', async () => {
      await focusTerminal(phone);
      await setKeyboard(phone, 336);
      await wait(400);
      // The clipboard answers only when the test lets it.
      await phone.evaluate(() => {
        window.__releaseClipboard = null;
        navigator.clipboard.readText = () => new Promise((resolve) => { window.__releaseClipboard = resolve; });
        window.__fieldBefore = document.querySelector('#terminal .xterm-helper-textarea');
      });
      try {
        await clearSent(phone);
        await tapKey(phone, 'paste');
        await phone.waitForFunction('typeof window.__releaseClipboard === "function"', { timeout: 4000 });
        // The connection drops, as it does when the server restarts or the
        // network goes: the page reconnects by itself and puts a new terminal
        // on the page.
        await phone.evaluate(() => window.__socket.close());
        await phone.waitForFunction(() => {
          const field = document.querySelector('#terminal .xterm-helper-textarea');
          return field && field !== window.__fieldBefore && document.querySelector('#status').classList.contains('connected');
        }, { timeout: 15000 });
        await wait(600);
        await phone.evaluate(() => window.__releaseClipboard('TEXT-FOR-THE-TERMINAL-BEFORE'));
        await wait(600);
        const went = (await sent(phone)).join('');
        assert(!went.includes('TEXT-FOR-THE-TERMINAL-BEFORE'), `the text was typed into the terminal that replaced the one it was for: ${JSON.stringify(went)}`);
        const said = await phone.evaluate(() => [...document.querySelectorAll('.t1toast')].map((toast) => toast.textContent).join(' | '));
        assert(/Nothing was pasted/.test(said), `the person should be told; the page said: ${said}`);
        // The keyboard left with the old terminal. Asked again, the paste arrives.
        await setKeyboard(phone, 0);
        await focusTerminal(phone);
        await setKeyboard(phone, 336);
        await wait(400);
        await phone.evaluate(() => { navigator.clipboard.readText = () => Promise.resolve('echo here'); });
        const again = await sentAfter(phone, async () => { await tapKey(phone, 'paste'); await wait(300); });
        assert(again.join('').includes('echo here'), `a second Paste should arrive; sent ${JSON.stringify(again)}`);
      } finally {
        await phone.evaluate(() => { delete navigator.clipboard.readText; });
      }
    });
    await phone.close();

    // ── Tablet ───────────────────────────────────────────────────────────────
    const tablet = await openPage(browser, { width: 820, height: 1180, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await check('tablet: as many keys as fit in row one, editing keys among them, none repeated below', async () => {
      const state = await layout(tablet);
      assert(state.deck, 'the keys are not on screen');
      // The navigation rail takes part of the width; the keys use what is left.
      const fit = Math.max(10, Math.min(18, Math.floor((state.deck.width - 8) / 45)));
      assert.strictEqual(state.columns, fit);
      assert(state.columns >= 14, `only ${state.columns} keys across on a tablet`);
      const order = ['esc', 'tab', 'ctrl', 'alt', 'left', 'down', 'up', 'right', 'shift', 'home', 'end', 'pgup', 'pgdn', 'del', 'paste', 'copy'];
      assert.deepStrictEqual(state.rowOne, [...order.slice(0, state.columns - 2), 'more', 'keyboard']);
      for (const id of ['shift', 'home', 'end', 'pgup', 'pgdn']) assert(state.rowOne.includes(id), `${id} should be in row one`);
      const strip = await tablet.evaluate(() => [...document.querySelectorAll('#inputDeck .deck-tape .deck-key')].map((key) => key.dataset.key));
      for (const id of state.rowOne) assert(!strip.includes(id), `${id} is in both rows`);
      assert(strip.includes('f1') && strip.includes('f12') && strip.includes('ctrl-c'));
      for (const id of ['paste', 'copy', 'del']) assert(state.rowOne.includes(id) !== strip.includes(id), `${id} should be in exactly one row`);
      // The strip is closed while the keyboard is away; open it to measure.
      await tapKey(tablet, 'more');
      const widths = await tablet.evaluate(() => {
        const one = document.querySelector('#inputDeck .deck-row-primary .deck-key').getBoundingClientRect().width;
        const two = document.querySelector('#inputDeck .deck-tape .deck-key').getBoundingClientRect().width;
        return [one, two];
      });
      assert(Math.abs(widths[0] - widths[1]) < 0.6, `rows do not line up: ${widths}`);
      await tapKey(tablet, 'more');
    });
    await focusTerminal(tablet);
    await setKeyboard(tablet, 400);
    await check('tablet: the keyboard does not cover the keys, and the page keeps its header', async () => {
      const state = await layout(tablet);
      assert(/\bkeyboard-open\b/.test(state.classes) && !/\btyping-mode\b/.test(state.classes), state.classes);
      assert(state.header, 'a tall screen keeps its header while typing');
      assert(state.deck.bottom <= state.visibleBottom + 1, `the keys end at ${state.deck.bottom}, under the keyboard at ${state.visibleBottom}`);
      const home = await sentAfter(tablet, () => tapKey(tablet, 'home'));
      assert.strictEqual(home.length, 1);
      assert(home[0] === `${ESC}[H` || home[0] === `${ESC}OH`, JSON.stringify(home));
    });
    await shot(tablet, 'tablet-typing');
    await tablet.close();

    // ── A web font that arrives late ─────────────────────────────────────────
    // The terminal counts its rows with whatever font is in place when it opens.
    // On a phone the real font usually lands after that, and its rows are taller.
    // Found through the tailnet link on 2026-12-12: the terminal was then drawn
    // 48px over the first row of keys, and a tap on Ctrl met the terminal.
    const lateFont = await openPage(browser, { width: 393, height: 852, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, undefined, { lateFontMs: 1500 });
    await check('phone: a font that arrives late does not push the terminal over the keys', async () => {
      const arrived = await lateFont.waitForFunction(`document.fonts.check("14px 'JetBrains Mono'")`, { timeout: 12000 }).then(() => true, () => false);
      if (!arrived) throw new NotRun('the web font could not be fetched from this machine, so it cannot arrive late');
      await wait(600);
      await focusTerminal(lateFont);
      await setKeyboard(lateFont, 336);
      await wait(500);
      const seen = await lateFont.evaluate(() => {
        const box = document.querySelector('#terminal').getBoundingClientRect();
        const screen = document.querySelector('#terminal .xterm-screen').getBoundingClientRect();
        const ctrl = document.querySelector('#inputDeck [data-mod="ctrl"]').getBoundingClientRect();
        const hit = document.elementFromPoint(ctrl.x + ctrl.width / 2, ctrl.y + ctrl.height / 2);
        return { box: Math.round(box.bottom), screen: Math.round(screen.bottom), atCtrl: hit ? (hit.dataset.mod || hit.className || hit.tagName) : 'nothing', rows: window.__terminalOne.dimensions().rows };
      });
      assert(seen.screen <= seen.box + 1, `the terminal is drawn down to ${seen.screen}, past its own box at ${seen.box} (${seen.rows} rows)`);
      assert.strictEqual(seen.atCtrl, 'ctrl', `a tap on Ctrl meets "${seen.atCtrl}"`);
      const bytes = await sentAfter(lateFont, async () => {
        const ctrl = await lateFont.$('#inputDeck [data-mod="ctrl"]');
        const r = await ctrl.boundingBox();
        await lateFont.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2);
        await wait(120);
        await lateFont.keyboard.type('c');
      });
      assert.deepStrictEqual(bytes, ['\x03'], `Ctrl then c sent ${JSON.stringify(bytes)}`);
    });
    await shot(lateFont, 'phone-late-font-typing');
    await lateFont.close();

    // ── Android tablet ───────────────────────────────────────────────────────
    // A Galaxy Tab in Chrome: not an iPad by name, but a tablet by its screen.
    const android = await openPage(browser, { width: 600, height: 1005, deviceScaleFactor: 1.33, isMobile: true, hasTouch: true },
      'Mozilla/5.0 (Linux; Android 15; SM-X133) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
    await check('android tablet: a touch layout and the same keys, decided by the screen', async () => {
      const state = await layout(android);
      assert.notStrictEqual(state.device, 'desktop', 'an Android tablet is not a desktop');
      assert(state.deck, 'the keys are not on screen');
      assert(state.columns >= 12, `only ${state.columns} keys across`);
      await focusTerminal(android);
      await setKeyboard(android, 380);
      const typing = await layout(android);
      assert(typing.deck.bottom <= typing.visibleBottom + 1, `the keys end at ${typing.deck.bottom}, under the keyboard at ${typing.visibleBottom}`);
      await tapKey(android, 'ctrl');
      const interrupt = await sentAfter(android, () => android.keyboard.type('c'));
      assert.deepStrictEqual(interrupt, ['\x03'], 'Ctrl then c is Ctrl+C');
    });
    await shot(android, 'android-tablet-typing');
    await android.close();

    // ── Desktop ──────────────────────────────────────────────────────────────
    const desktop = await openPage(browser, { width: 1440, height: 900, deviceScaleFactor: 1 });
    await check('desktop: a mouse and a real keyboard get no on-screen keys', async () => {
      const state = await layout(desktop);
      assert.strictEqual(state.deck, null, 'the keys should not show on a desktop');
      assert(state.terminal.height > 500);
    });
    await shot(desktop, 'desktop');
    await desktop.close();
  } catch (error) {
    failed += 1;
    console.error('FAIL input deck:', error.stack || error.message);
    if (stderr) console.error(stderr.slice(-1200));
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { app.kill('SIGKILL'); } catch (_) {} }, 4000);
      app.once('exit', () => { clearTimeout(timer); resolve(); });
      try { app.kill('SIGTERM'); } catch (_) { clearTimeout(timer); resolve(); }
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
  console.log(`RESULT passed=${passed} total=${passed + failed} failures=${failed}${notRun ? ` not_run=${notRun}` : ''}`);
  if (failed) process.exitCode = 1;
})();
