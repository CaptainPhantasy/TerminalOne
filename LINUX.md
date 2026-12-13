# Private deployment on Linux

These are optional, deployment-neutral features of TerminalOne, not a separate
fork or distribution. With no environment variables set, TerminalOne behaves
exactly as it does upstream.

## Keep the default loopback listener

`HOST` defaults to `127.0.0.1`. A non-loopback address exposes a real shell, so
TerminalOne refuses to start on one unless `TERMINALONE_POLICY_MODULE` provides
authentication. For remote access, prefer the authenticated HTTPS proxy
described in the README.

## Private Unix socket

Set `TERMINALONE_SOCKET=/path/to/socket` to listen on a Unix socket instead of
TCP. The socket is created with mode `0600`. A graceful shutdown removes it.

If a socket already exists, startup is refused rather than replacing a live
listener. After a crash, verify that no TerminalOne process is using the socket,
move the stale socket aside (for example into a dated quarantine directory), and
start again.

The socket bypasses the loopback Host-header boundary because filesystem
permissions are the access gate. Keep the socket in a directory that only the
service account can reach.

## Optional policy module

Set `TERMINALONE_POLICY_MODULE=/path/to/policy.js` to load a policy module.
The module may export:

- `authenticate(req)` -> principal
- `validOrigin(req)` -> boolean
- `profile(req)` -> object
- `select(session, message)`
- `launch(session, cwd)` -> `{ command, args, env, cwd, initialInput? }`
- `canResume(caller, target, message)` -> boolean

The policy runs before the HTTP routes and the WebSocket handshake.
`authenticate` establishes a principal, `validOrigin` approves sensitive
actions, `profile` supplies the `/session-profile` response, and `select`,
`launch`, and `canResume` control PTY creation and resume. If the module is
absent, the upstream request-boundary checks apply.

A minimal module looks like this:

```js
module.exports = {
  authenticate() { return 'local-operator'; },
  validOrigin() { return true; },
  profile() { return { requireDirectory: false }; },
  select(session) { session.owner = 'local-operator'; },
  launch(session, cwd) {
    return {
      command: '/bin/bash',
      args: ['-l'],
      env: { ...process.env, TERM: 'xterm-256color' },
      cwd: cwd || process.env.HOME,
    };
  },
  canResume() { return true; },
};
```

No deployment-specific configuration, credentials, or paths are included here.

### What the page does with the profile

The page asks `GET /session-profile` once per browser tab, before it opens a
shell, and passes its own query string along, so `profile(req)` can answer for
the tool a link names (`/?tool=<id>`). Without a policy the answer is
`{ "requireDirectory": false }` and the page connects as it always has.

| Field | Effect in the page |
|---|---|
| `requireDirectory` | `true` opens a folder chooser before any shell starts. |
| `label` | The chooser's title. Default: "Open terminal". |
| `home` | Named in the help line and the field's example. |
| `defaultDirectory` | Filled into the field to begin with. |
| `workspaceDescription` | The help line, in place of the default. |
| `canCreateDirectory` | Says whether a folder that does not exist yet will be made. The policy does the making; the page only says so. |
| `availableDirectories` | A list of `{ label, path, readOnly }` shown as buttons; one tap fills the field. |

The chosen folder arrives in `select(session, message)` as `message.cwd`, and
the tool name as `message.toolId`, on every `shell` request (`toolId` on
`resume` too). The page only proposes: `select` and `launch` decide. When
`select` throws, its message is shown above the header and the chooser opens
again on the next Reconnect.

A page opened for a tool keeps its session and its folder to its own browser
tab: two cards of the same tool are two shells, and a reload or a dropped
connection in a tab resumes that tab's shell without asking again. The plain
page (no `tool`) keeps one session per browser, which survives a closed tab.

## Tests

`npm run test:linux` starts a server on a temporary Unix socket with a test
policy module. It checks the socket mode, health, profile, session listing, the
non-loopback guard, stale-socket refusal, and socket cleanup on shutdown.

`npm run test:chooser` drives the folder chooser in a browser against a server
with a test policy: the chooser before any shell, a shell in the chosen folder,
resume after a reload, a second tab with its own shell, a refused folder, Cancel,
and an unknown tool.
