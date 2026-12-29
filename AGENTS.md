# Claudetrol Panel

A phone control panel for Claude Code sessions (and shells) running in tmux panes. A local Node server mirrors each pane: it captures the screen with `capture-pane` and types into the pane with `send-keys` or a paste. It serves a mobile web app over a WebSocket, and you reach it from the phone through a Cloudflare quick tunnel protected by a token.

Requires Node 22.12+ and tmux 3.0+ (the pane list uses tmux's regex `s///` format modifier); `--tunnel` also needs `cloudflared`.

## Layout
| Path | What |
|---|---|
| `shared/src/protocol.ts` | The WebSocket contract between `server/` and `web/`. A change needs both sides and a note in `docs/PROTOCOL.md`. |
| `docs/PROTOCOL.md` | Protocol semantics the types can't express; append new sections at the end |
| `server/` | tmux bridge, status parser, poller, HTTP/WS, auth, tunnel, actions, hook ingest; `peers.ts` + `composite.ts` merge other Macs' panes in (P15, `peers.json`); `devices.ts` lists what is signed in and makes links for more (P19); `link/` pairs Macs on the same network and keeps them connected (P20, P21) |
| `server/src/files/` | File sharing (P16): `scope.ts` is the only gate to the disk, `localsend/` speaks LocalSend v2 with Node built-ins |
| `hooks/`, `scripts/` | Claude Code hook script, the agents' `claudetrol-files.mjs`, and the scripts that install them; `panel.mjs` (`npm run panel`) must stay plain Node without packages, since it runs before any are installed |
| `web/` | Vite + React + TS app (`ansi_up` for ANSI → HTML) |

When several agents work in this checkout at once, each one edits only the files its task names.

The internal server interfaces are in `server/src/types.ts`, and the on-disk config helpers are in `server/src/config.ts`.

## Rules
- **Never send input to the user's real tmux server in automated tests or verification.** The real server is the default socket, and one of its panes is a live Claude session. Typing into it corrupts that session. Always use an isolated tmux server: `tmux -L ct-test …`, with `--socket ct-test` on the Claudetrol server. Read-only `list-panes` and `capture-pane` on the real server are fine.
- **Dependencies are already installed. Do not run `npm install`.** Agents working here in parallel share one `node_modules` and lockfile, and installs running at the same time corrupt them. If you truly need a package, stop and ask the user. `npm run panel` can install too, so use `npm start` here, and test `panel` in a fresh clone.
- Don't commit unless the user asks.
- `media-dropbox/` (gitignored) is where the user drops images, sounds and notes for you to implement: look there when they say "check the dropbox". `memes/` is different: it holds files the app serves.
- Stylesheets are global: give each component its own class prefix and grep for it first (`.pt` is the pane terminal; party art is `.pty`). Check new UI in a browser, since tests run without a DOM.
- Ports: the server on `7777`, the Vite dev server on `5173`.
- Server modules use `execFile` for tmux, never a shell string.
- A regex or loop over outside text (names, screens, messages) must be linear and length-capped, since it blocks the whole server. Time it on a 4,000-character run of spaces and of a repeated match.

## Commands
```bash
npm run panel                      # what users run: scripts/panel.mjs checks tools, runs `npm ci` if node_modules doesn't match the lockfile, builds, then becomes the server with --tunnel --open (`-- --local`, `-- --no-open` for neither)
npm run dev:server                 # tsx watch server/src/index.ts  (add `-- --socket ct-test` for isolated)
npm run dev:web                    # vite on :5173, proxying /ws /auth /api -> :7777 (CLAUDETROL_PORT=<port> for another server)
npm run build                      # builds web/dist
npm start                          # serves web/dist + /ws on 127.0.0.1:7777 and prints a sign-in link
npm run tunnel                     # = npm start -- --tunnel: also opens a cloudflared quick tunnel + prints a phone QR (retries on Cloudflare 429s)
npm start -- --socket ct-test      # point at an isolated tmux server
npm test                           # server + web vitest (server: unit + isolated-tmux integration)
npm test -w web                    # web only: web/test/, node env, no DOM
npm run typecheck
npm run hooks:install              # opt-in: adds Claude hooks to ~/.claude/settings.json (backs it up first)
```
For a second Vite alongside the first: `CLAUDETROL_PORT=<port> npm run dev:web -- -- --port <p>` (strictPort is on). Both `--` are needed: `dev:web` runs a nested `npm run dev -w web`, so with only one, npm eats `--port` and Vite falls back to 5173.

Sign-in links are `/auth?code=…`: each works once, for 10 minutes. `kill -USR1 <pid>` (the pid is printed) prints fresh ones; the server never reads its terminal, so `npm start &` is fine. With `--tunnel` the phone link and QR come once the tunnel is up, and the "Open on this Mac" link only with `--local-link`; without `--tunnel` that link is always printed. Scripts and tests can use `/auth?token=…` with the token from `<config dir>/token`. Opening a `?code=` link only shows a **Sign in** button; its POST redeems the code. On a loopback Host the page presses it by itself. `--open` starts the real browser: in a test, put a fake `open` first on PATH. `/auth?token=…` signs in at once, but on a loopback Host it redirects to `/#k=<key>`, and `/ws`, `/api/session` and `/api/logout` then need that key as well as the cookie: read it from `Location` (PROTOCOL.md P17).

Cookies ignore ports, so signing in on this Mac (any loopback Host, including `localhost:5173`) exposes the cookie to every local port. Those sessions end after 1 hour idle or 12 hours; others after 7 days idle or 30 days. Without the key, that cookie opens only `/api/memes*`.

Everything lives in `~/.config/claudetrol/`, mode 0700:

| File | What |
|---|---|
| `token` | The access token |
| `peers.json` | Other Macs whose panes this server lists (added in the app, or `npm run peer -- add|remove|list`), and under `hubs` the Macs that list this one. Holds link keys. |
| `hook-secret` | Secret the hook sends with each event |
| `files.json`, `localsend.pem` | File sharing settings and trusted devices; this Mac's LocalSend certificate |
| `claudetrol-files` | The installed read-only copy of `hooks/claudetrol-files.mjs` (`npm run files:install` after changing it) |
| `runtime.json` | Port, pid and tunnel URL. Informational only; removed on shutdown. |
| `open-<pid>.html` | Takes the browser to the setup page (`--open`); deleted after a minute |
| `hook-<tmux server>.sock` | The server's hook listener |
| `claudetrol-hook.sh` | The installed read-only copy of `hooks/claudetrol-hook.sh` |

Set `CLAUDETROL_CONFIG_DIR` to use a temporary directory in tests.

Hooks reach the server only through that Unix socket, never over TCP. The hook script picks the socket from the basename of the tmux socket in `$TMUX`: `default`, or the `-L` name. So a server started with `--socket ct-test` only gets hooks from panes of that tmux server. After changing `hooks/claudetrol-hook.sh`, re-run `npm run hooks:install`; Claude Code runs the installed copy, not the repo file.

## Testing file sharing
Two servers on one Mac can pose as two Macs: give each its own `CLAUDETROL_CONFIG_DIR`, `--socket`, `--port` and `CLAUDETROL_FILES_ROOT` (a stand-in home folder; the inbox goes inside it), run `npm run files -- enable` in both, and add one as a peer of the other. Start them inside the `ct-test` tmux server: macOS may deny Local Network access to an agent's own shell, and multicast then fails with `EHOSTUNREACH`. `?mock=1&full=1` (no room on air), `&nofiles=1` (sharing off) and `__ctMock.incoming()` cover the UI.

## Testing linked Macs
As above, with two config dirs, sockets and ports, plus `--tunnel`: a linked Mac needs an address. Put a fake `cloudflared` first on PATH that prints a new `https://<name>.trycloudflare.com` on each start, and forward requests for that host to the local port (for example with a `NODE_OPTIONS=--require` preload that patches `tls.connect`). Pair in two separate browser contexts, since both servers are on `127.0.0.1`. Then restart one server, restart both, and remove the link from either side. Discovery uses real multicast, so another Claudetrol on the network with "Add a Mac" open shows up too.

## Test end to end safely
```bash
tmux -L ct-test new-session -d -s t -x 100 -y 30 'bash --norc'
tmux -L ct-test split-window -t t 'bash --norc'
npm start -- --socket ct-test      # note the printed http://127.0.0.1:7777/auth?code=… link
# frontend: open that link on :7777 (built) or on localhost:5173 (dev), at a 390x844 viewport
tmux -L ct-test kill-server        # clean up
```
Frontend-only work: `npm run dev:web`, then open `http://localhost:5173/?mock=1`. The in-browser mock implements the full protocol, so no server is needed. `?mock=1&signedOut=1` and `?mock=1&limited=1` open the signed-out and rate-limited screens, as do `__ctMock.unauthorized()` and `rateLimited()` in the console. `__ctMock.alert('%1', 'limit' | 'api_error' | 'interrupted')` turns a Claude pane red (P9), and `__ctMock.needsInput('%0')` turns one yellow. `__ctMock.truncateHistory(n)` makes history replies keep only the newest `n` lines, marked truncated (`false` to undo). `?mock=1&six=1` gives a 3×2 layout, where `%2` and `%3` pose as codex and agy (`__ctMock.busy('%2', true)`). `?mock=1&five=1` is that layout with its last pane closed: the layout view keeps the 3×2 grid and puts Clawd in the empty cell. For the Devices screen (`#/devices`): `&alone=1` (first run), `&nopanes=1`, `&tunnel=starting|retrying|off`, `__ctMock.join('iPad', 'tablet')`, `tunnel(state)` and `codeExpiry(ms)`. For adding a Mac there: `&mac=1` and `&macoffline=1` (one is linked), `&viewer=1` (one shows this Mac), `&nobody=1` (none found), `__ctMock.pairIncoming('studio')`, `pairFail(error?)` and `pairBlocked()`. The mock, these URLs and the `window.__ctMock` / `__ctStore` helpers exist only on the dev server: the production build drops them.

Real-phone end-to-end test (the user does this): `npm run build && npm run tunnel`, then scan the QR code.
