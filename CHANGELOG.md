# Changelog

All notable changes to TerminalOne.

## [Unreleased]

Recorded 2026-12-12 on branch `feat/developer-input`. Not released; this text moves under the next version's heading when it is cut.

- **The phone keyboard no longer hides the terminal.** The page is pinned to the part of the screen you can see, including when iOS slides it, so the line you are typing on and the keys above the keyboard stay in view. While you type on a short screen, the header, toolbar, session tabs and footer give their room to the terminal; the keyboard key puts the keyboard away and brings them back.
- **One set of on-screen keys for every touch screen** (`public/input-deck.mjs`), replacing the separate iPhone and iPad key bars. Row one is Esc, Tab, Ctrl, Alt and the arrows; a phone is ten keys across and a tablet takes as many more as fit.
- **Ctrl, Alt and Shift are real modifiers.** One tap holds for the next key, two taps lock. They apply to what you type on the keyboard as well as to the on-screen keys, and they combine (Alt+Left, Shift+Tab). A key on a hardware keyboard counts as well: Alt then the keyboard's Left is Alt+Left, Shift then its Tab is Shift+Tab, and that key uses the modifier up instead of leaving it for the next letter. The browser's own Paste is never changed by a held modifier, and neither is dictation: when a phrase is sent again as it grows ("cat", then "cats"), the new end of it is part of the phrase, not a key. Before this, Ctrl applied only to the bar's own buttons.
- **A strip of further keys**, swiped sideways: paste, copy, Home, End, PgUp, PgDn, Ins, Del, twenty Ctrl chords, F1 to F12, the symbols a phone keyboard buries, and keys you define (`label = text`, with `^C`, `\n`, `\e`, `\t`, `\xNN`).
- **Android phones and tablets are touch devices now.** They were treated as desktops: no on-screen keys, no phone or tablet layout, no voice key. The screen decides, not the browser's name.
- With the keyboard away, a row of Enter, Space, Backspace, y, n and q answers prompts without raising the keyboard.
- **The terminal no longer spills over the keys when its font arrives late.** The terminal counted its rows with a stand-in font and never counted again when JetBrains Mono landed, so the taller real rows were drawn past the terminal's own box: 48px over the first row of keys on a phone, where a tap on Ctrl met the terminal instead. It now measures again each time a font finishes loading. Rows are also spaced as designed from then on (about 21px, not 19px).
- **Notices no longer swallow taps.** A notice such as "Copied" sat over the top of the terminal for three seconds and took any tap meant for it.
- **A phone gets its screen back with the keyboard away too.** On a narrow phone the header is two rows with the icon alone, and the toolbar is behind **Tools**; the terminal has about twice the height it had.
- **The page half of the session profile.** Release 1.1.0 shipped a policy hook (`profile`, `select`) whose page side never left one private installation. It is here now, with nothing about that installation in it: a link can name a tool (`/?tool=<id>`), a profile that requires a folder opens a chooser with the deployment's own folders, the choice and the tool name go to the policy with the shell request, and a tool page keeps its session to its own tab. The plain page behaves as before. Described in LINUX.md.
- **Errors are shown again.** Hiding the notice bar set it to `display: none` in a way no later notice could undo, so after the first connection attempt no error ("WebSocket connection failed", a refused launch, the session limit) was ever seen. The bar now sits in the page above the header instead of on top of it.
- **Paste waits for the right terminal.** The clipboard can take a moment to answer, and the paste sheet stays open as long as you like. If the page reconnects in that time and puts a new terminal up, the text is not typed into it; the page says so and you paste again.
- **The Paste in the Tools drawer is a real paste.** It goes through the same path as the on-screen Paste: held modifiers do not change it, it is wrapped as a paste when the shell asks for that, and it is bound to the terminal you were looking at. Text a tool sends for you (a snippet, a line from the history) is never changed by a held modifier either.
- **A long line is copied whole.** The copy view and Copy all used to break a wrapped line at every row; an address or a command now comes back as the one line it was.
- **A swipe that starts on Backspace or an arrow is not a press.** Those keys acted the moment a finger landed, so the swipe up that opens the command history also deleted a character or moved the cursor. They now act when the finger lifts where it landed, or after it has rested there (0.18 s) to start repeating.
- **Close means closed.** Pressing Close while the page was still asking the server for its session profile, or showing the folder chooser, no longer goes on to start a shell or open the chooser afterwards. Reconnect starts again from the beginning.
- A dialog opened while a phone keyboard is up stays in the part of the screen that can be seen.
- Removed the key-bar settings panel (`keybar-config`); the original is kept in the project's dated quarantine folder.
- Known limits: ten keys across a phone are 33px wide (31px on a 375px phone) and 44px tall. Proven in headless Chrome with a simulated keyboard, not yet on a physical device.

## [1.1.0] — 2026-11-15

- Added an optional Unix-socket listener (`TERMINALONE_SOCKET`). The socket is created with mode `0600`, a graceful shutdown removes it, and startup refuses to replace an existing listener.
- Added an optional policy module (`TERMINALONE_POLICY_MODULE`) for authenticated private deployments. It can authenticate HTTP and WebSocket connections, supply a session profile, control PTY launch, and restrict session resume.
- Added a `HOST` override for the TCP listener. The default remains `127.0.0.1`; a non-loopback address is refused unless a policy module is configured.
- Added session ownership filtering to `/admin/sessions` and a `/session-profile` endpoint.
- Hardened WebSocket session binding so a stale socket cannot act on another connection's session.
- Added `tests/linux-deployment.test.js` and `npm run test:linux`.

## [1.0.3] — 2026-11-08

- Added a Voice / speech-to-text settings section. The STT command, model, language, and argument template are saved server-side in `~/.config/terminalone/voice.json` and used at transcription time.
- Audio is staged under `~/.cache/terminalone`; the server accepts `.txt` or `.srt` output and no longer assumes `whisper` on `PATH` or a fixed `tiny.en` model.
- Explicit `TERMINALONE_STT_*` environment values override the saved setting for deployment and tests.

## [1.0.2] — 2026-11-06

- Added a one-tap **Ctrl+b** shortcut for herdr to the iPhone/iPad key bar and the Snippets row. It sends Control plus lowercase b immediately, without switching keyboards or pressing Enter.
- Bound shell respawn storms, preserved early input, and reset terminal context more cleanly after disconnects.
- Fall back to an available shell when `/bin/zsh` is missing on the host.
- Hardened browser input-guard so short batched keystrokes are not dropped.
- Patched body-parser, proxy-addr, and qs advisories; pinned CI to Node 22.
- Updated package homepage to https://floydslabs.com and refreshed commercial studio screenshots.

## [1.0.0] — 2026-06-26

### Initial public release

This is the first public release of TerminalOne, a browser-based terminal emulator
with 39 feature modules and PWA install support.

### Features

- Live PTY terminal via WebSocket — your actual shell, in your browser
- 39 feature modules covering command palette, session switching, search, clipboard,
  export, zoom, theme catalog, autosave, OS notification bridge, configurable key bar,
  and more
- Voice input module with bounded browser microphone capture, local Whisper-backed
  server transcription, review-before-run insertion, and oversized audio guards
- PWA support — install on iPad/iPhone as a standalone fullscreen app
- macOS launchd service installer with `t1` CLI launcher and Spotlight integration
- Responsive layout across phone, tablet, and desktop
- Settings import/export and theme system with dark/light mode
- 20/20 ShellFish-parity features implemented and tested

### Build and test

- 6 test suites (input-guard, smoke, feature, feature-behavior, voice, responsive)
- Install/uninstall/reinstall verified end-to-end
- Beta release review cleared with no blockers (docs/BETA_RELEASE_READINESS_2026-06-26.md)
