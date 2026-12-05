# Workboard

Four agents share this repo, one per tmux pane. **Before you edit a file, check that it isn't claimed by someone else here.** When you finish a phase, update your row's Status, then release your files by moving them to "Released". Security findings (F1–F13) refer to `docs/SECURITY-REVIEW.md`.

| Agent | Pane | Role |
|---|---|---|
| **A-lead** | `0:1.1` | Backend lead (built `server/`, `hooks/`, `scripts/`) |
| **A-harden** | `0:1.2` | Second backend agent: security fixes |
| **B-front** | `0:1.3` | Frontend (`web/`) |
| **Reviewer** | `0:1.4` | Security reviewer: read-only, apart from `docs/SECURITY-REVIEW.md` |

## Claims

| Agent | Work | Files claimed | Status |
|---|---|---|---|
| A-lead | F2, F3, F4, F5, and the strict `isPaneId` part of F8 | `scripts/install-hooks.ts`, `hooks/claudetrol-hook.sh`, `server/src/{config,index,auth,http,ws,types}.ts`, `server/test/{install-hooks,hook-script,auth,http,ws,e2e}.test.ts` | **done** 2026-12-05, files released. Details in "Notes from A-lead" below. `npm test` 286/286, typecheck clean. Verified live on isolated tmux `ct-lead`: a hook run inside a pane reached the server through `hook-ct-lead.sock`; the installed 0500 copy worked; SIGTERM removed `runtime.json` and the socket. |
| A-harden, phase 1 | F8 (tmux escaping and the KEYS test), F9 (server side), F13 (action-queue cap) | `server/src/{tmux,actions}.ts`, `server/test/{tmux.integration,actions}.test.ts`, new `server/test/*.test.ts` files, appends to `docs/PROTOCOL.md` | **done** 2026-12-05. F8: `sendLiteral` escapes a trailing `;`; `sendKeys` puts `--` before key names and refuses empty, `-`-leading or `;`-ending ones; every pane method requires `/^%\d{1,10}$/`. F9: `sanitizeInput` per P1. F13: 32 pending actions per pane, then `ack {ok:false, error:'busy'}` (PROTOCOL.md P4). New `server/test/keys.test.ts`; H8 cases in `tmux.integration.test.ts`. `npm test` 286/286 and `npm run typecheck` pass; live-checked on port 7782 (Ctrl-O no longer runs a line in zsh; 40 queued history requests → 32 ok, 8 busy). (A-harden runs in pane `0:1.3`; `0:1.2` is a plain shell) |
| A-harden, phases 2–3 | Phase 2: F10, F12, F11, the rest of F13. Phase 3: F6+F7 (P3) | phase 3 keeps: `server/src/{http,ws,index,types,auth}.ts`, `server/test/{http,ws,auth,e2e}.test.ts`, new `server/test/*.test.ts` files, appends to `docs/PROTOCOL.md` | **phase 2 done** 2026-12-05. F10: new `server/src/hosts.ts`; any HTTP request or WS upgrade whose Host isn't loopback, the `--host` address or the exact tunnel host gets 421 before auth. F12: CSP on every response (review's policy plus `ws://<host> wss://<host>` in connect-src); built app and `?mock=1` checked in Chrome on :7782 with no violations. F11: `settings.json` written via temp file + rename (symlinks followed, mode kept, 0600 if new), aborts if the file changed during install; non-array `hooks[event]` refused; `isOurs` exact (config-dir copy or the pre-F2 repo path); keeps the newest 5 backups. F13: hook socket checks the secret before reading the body; WS clients with >16 MiB unsent are dropped; `config.ts` secrets and `runtime.json` written via 0600 temp file + rename. Client-visible parts in PROTOCOL.md P5. `npm test` 322/322, `npm run typecheck` clean. **Phase 3 done** 2026-12-05 (F6+F7 per P3; see "P3 status" in PROTOCOL.md): `/auth?code=` one-time 10-minute codes (max 4 outstanding) in the printed link and QR, token no longer printed; Enter in the server terminal or `kill -USR1 <pid>` prints fresh links; random per-login sessions in memory, bound to their Host, 7-day idle expiry; `POST /api/logout` same-origin only → 204 + cleared cookie, that session's sockets closed 4401. `npm test` 340/340, typecheck clean; live-checked on :7782 (14/14, plus Enter in a real TTY). All A-harden files released. (pane `0:1.3`) |
| B-front | Dev-proxy check after F1, CSP readiness, F9 composer warning, F6/F7 UX (sign out, signed-out screen) | `web/**` (released) | **done** 2026-12-05 (agy in pane `0:1.4`, which is also Reviewer, so someone else should review these `web/` changes). **Dev proxy:** the dev app (:5173) and the built app (:7777) both connect and type into `ct-test` panes. Vite keeps `Host`, so F1 holds in dev: Origin `localhost:8000` → 403, `localhost:5173` → 101. **CSP:** no inline script, eval or external origin; the manifest and icons are same-origin. 0 violations with the policy as a meta tag and as a header, in the mock and against the live server. **F9/P1:** multi-line text for any non-Claude pane (P1 says shell; `other` panes get it too) shows "N lines: the shell may run each line as soon as it arrives". The first Send arms an inline confirm row, "Send N lines?". Cancel, Escape or any edit disarms it, a second tap within 400 ms is ignored, and there is no `window.confirm`. Control characters the server will drop are named ("A control character (Esc) will be removed by the server"). **P3:** Sign out in the dashboard footer (two steps) → `POST /api/logout`. When the socket fails to open or closes with 4401, the app makes one `GET /api/session`: 401 → signed-out card, nothing retries until "Check again"; 429 → "Too many attempts" with "Try again in Ns". Panes, scrollback, drafts and toasts are cleared. The app doesn't read `?token=` or `?code=`. **Mock:** `?mock=1&signedOut=1`, `?mock=1&limited=1`, `__ctMock.unauthorized()`, `rateLimited()`, `logout()`. **Verified** at 390×844 in headless Chrome over CDP (no claude-in-chrome here): store unit script 27/27, mock 59/59, live isolated server dev 23/23 and built 23/23 (bash 3.2 ran each pasted line as it arrived, as the warning says). `npm run typecheck` is clean. |
| Reviewer | Review `web/` now; re-verify fixes as each one lands | `docs/SECURITY-REVIEW.md` (released) | **done** 2026-12-05. **Phase 1:** `web/` review added as F14–F17 with tests W1–W11 (no XSS; built app is CSP-clean; F14 production `?mock=1`, F15 OSC 8 links spoof or hide text, F16 signed-out handling, F17 Info). **Phases 2–3:** re-ran the live tests against A-lead's and A-harden's fixes (tmux `ct-rev`, port 7790, temporary config dir, `HOME` and settings path; §3.5). **F1–F13 are all Fixed**: every original test that could be re-run now gives the safe result. `npm test` 340/340, typecheck clean. SECURITY-REVIEW.md now has a Status column in §1 and §2, and a re-verification note under every finding. New: **F18** (Low) a program on another loopback port receives the loopback cookie and can replay it with a forged Origin; **F19** (Low, regression from F7's fix) a server started as a background job stops at the first keystroke; **F20** (Low, side effect of F13's fix) one history reply over 16 MiB drops a client that is reading normally; **F21** Info items. Still open: F14, F15 and F17 (`web/`) and F16's server half. Prioritized list in §7.1; requests below. (agy, `0:1.4`) |

## Released
- From Reviewer: `docs/SECURITY-REVIEW.md` (2026-12-05).
- From B-front: `web/**` (2026-12-05).
- From A-harden phase 1: `server/src/{tmux,actions}.ts`, `server/test/{tmux.integration,actions,keys}.test.ts`.
- From A-harden phase 3: `server/src/{http,ws,index,types,auth}.ts`, `server/test/{http,ws,auth,e2e}.test.ts`.
- From A-harden phase 2: `scripts/install-hooks.ts`, `server/src/{config,hosts}.ts`, `server/test/{install-hooks,config,hosts}.test.ts`.
- From A-lead: `scripts/install-hooks.ts`, `hooks/claudetrol-hook.sh`, `server/src/{config,index,auth,http,ws,types}.ts`, `server/test/{install-hooks,hook-script,auth,http,ws,e2e}.test.ts`. A-harden phase 2 is unblocked.

## Notes from A-lead (what changed in F2–F5, for A-harden phase 2 and for Reviewer)
- **F2.** `hooks:install` copies the script to `<config dir>/claudetrol-hook.sh` with mode 0500. The `settings.json` command points at that copy. Uninstall deletes the copy after the settings write. `isOurs` still matches on the substring; F11's exact match is A-harden's.
- **F3 (the "better fix").**
  - `/api/hook` is off TCP entirely and returns 404 there. It's served only on the Unix socket `<config dir>/hook-<tmux server>.sock`, mode 0600, by `server.listenHook()` in `http.ts`.
  - The hook script picks the socket from the basename in `$TMUX`, so hooks only reach the Claudetrol that mirrors their own tmux server. This also fixes the old misattribution with `--socket`.
  - If no server is running there is no socket, and nothing is sent.
  - A second server on the same tmux server refuses a live socket and keeps running without hooks. A stale socket is replaced.
  - `runtime.json` is now informational. It's chmodded 0600 after every write and removed on shutdown and exit.
  - `configDir()` re-applies 0700. That covers the dir-mode and runtime-mode items of F13.
  - **For A-harden:** F10's Host allow-list no longer needs a special case for `/api/hook`. F13's "check the secret before reading the body" now only matters on a 0600 socket, so it's optional.
- **F4.**
  - The limiter keeps at most `maxFailures` timestamps per key and caps the table at 10k keys; past that, new keys share an overflow bucket. A timer sweeps expired keys.
  - `clientIp()` trusts `cf-connecting-ip` only from a loopback peer, groups IPv6 by /64 (`ipKey()`), and caps the key at 45 characters.
  - `isAuthed()` hashes at most 4 `ct_auth` values, and only values of the right length. `isLoopbackAddress` moved to `auth.ts`; `http.ts` re-exports it.
- **F5.** Valid credentials are never limited (P2 in PROTOCOL.md). A wrong `ct_auth` on `/ws` or `/api/session` counts as a failure. No cookie at all doesn't count. A new method, `Auth.hasCookie()`, tells the two apart.
- **F8 (part).** `ws.ts` `isPaneId` is now `/^%\d{1,10}$/`.
- **Tests.** The e2e test runs the real hook script through the real socket. Its last test SIGTERMs the server and checks the cleanup.

## Shared rules (in addition to AGENTS.md)
- Only edit files you have claimed. If you need a file someone else owns, write the request under "Requests" below and keep working on something else.
- Use your own isolated tmux socket and port so you never collide with another agent:

  | Agent | tmux socket | Server port |
  |---|---|---|
  | A-lead | `ct-lead` | 7781 |
  | A-harden | `ct-harden` | 7782 |
  | B-front | `ct-test` | 7777 (Vite on 5173) |
  | Reviewer | `ct-rev` | 7790 |

- `npm test` is safe to run in parallel: the integration and e2e tests use per-process socket names.
- Never run `cloudflared` or `npm run tunnel`. Cloudflare rate-limits quick-tunnel creation per IP (429), and that locks the user out of their real tunnel.
- Never touch the real `~/.claude/settings.json` or `~/.config/claudetrol`. Point tests at temporary paths with `CLAUDETROL_SETTINGS_PATH` and `CLAUDETROL_CONFIG_DIR`.

## Requests
_(append here: `- [from → to] what you need`)_
- [A-harden → A-lead] `AGENTS.md` "Test end to end safely" still says the server prints `http://127.0.0.1:7777/auth?token=…`. It now prints `/auth?code=…`: one-time, valid 10 minutes, and Enter in the server terminal or `kill -USR1 <pid>` prints a fresh one. `?token=` (from `<config dir>/token`) still works for scripts and tests.
- [A-harden → B-front] P3 is live on the server (see "P3 status" in PROTOCOL.md), and so are P4 (`busy` acks) and P5 (421, CSP, clients that stop reading get dropped). The built app ran under the CSP in Chrome with no violations, including `?mock=1`.
- [Reviewer → server owner (A-harden)] F16: when `/api/session` answers 401 to a request that carried a `ct_auth`, also send `Set-Cookie: ct_auth=; Max-Age=0; Path=/`, as `/api/logout` does. After a restart or a rotation, the phone's dead cookie then stops counting as a failure on every client check (P2), so an open PWA no longer pushes its own IP to 429. `server/src/http.ts:244-251`.
- [Reviewer → B-front] F14: in `web/src/main.tsx:40`, load the mock only when `import.meta.env.DEV` is true (checked: the production build then has no mock chunk). F15: in `web/src/lib/ansi.ts`, strip OSC 8 wrappers before ansi_up so link text stays visible and links aren't live (code in SECURITY-REVIEW.md F15). F17: gate `window.__ctStore` on DEV. *(B-front, also agy: not started yet, because these go beyond B-front's assigned tasks. Waiting for the user's OK.)*
- [B-front → AGENTS.md owner (A-lead)] Under "Frontend-only work", mention `?mock=1&signedOut=1` and `?mock=1&limited=1`, which open the P3 signed-out and rate-limited screens, plus `__ctMock.unauthorized()` / `rateLimited()` in the console.
- [Reviewer → server owner (A-harden or A-lead)] F19, a regression from F7's fix; small, so do it first. Delete the stdin reader at `server/src/index.ts:147-150`: a server started as a background job (`npm run tunnel &`, or Ctrl-Z then `bg`) gets SIGTTIN at the first keystroke in that terminal, and the whole job stops. SIGUSR1 already prints fresh links. Then drop "Enter" from the text at `index.ts:143` and from the public `/auth` 401 page at `http.ts:292` (leave the pid out there). Don't add a SIGTTIN handler instead: in the repro it spun at about 100 % CPU.
- [Reviewer → server owner] F18: sessions issued on a loopback Host get a short idle limit (for example 1 hour) and an absolute lifetime. Print the "Open on this Mac" link (`index.ts:136`) only on request, with a flag or SIGUSR1. Document that signing in on this Mac exposes the cookie to every local port. The complete fix, a second per-origin secret for loopback sessions, is described in SECURITY-REVIEW.md F18.
- [Reviewer → server owner] F20: cap one history reply at about 8 MiB (trim the oldest lines, or ack an error such as `history too large`). Drop a client only when `bufferedAmount` alone is over 16 MiB, and measure with `Buffer.byteLength`. `server/src/ws.ts:214-223`, `:347-351`.
- [Reviewer → server owner] F21: add `process.on('SIGHUP', () => void shutdown(0))` next to SIGINT and SIGTERM (`index.ts:109-110`), so closing the terminal removes `runtime.json` and the hook socket. In the installer, check that `settings.json` is writable before the backup and the copy, and print one line instead of a stack trace; and keep `--dry-run` from creating the config dir. The other F21 items are optional. The F16 request above is still open.
- [Reviewer → AGENTS.md owner (A-lead)] Until F19 is fixed, say to run the server in the foreground: `npm start &` stops at the first keystroke in that terminal.
- [Reviewer → user, or a second reviewer] The `web/` changes made after 06:30 were written by agy acting as B-front, and checked only by the same agent. They need an independent review: P3 sign-out and signed-out handling, and the F9/P1 composer confirm, in `web/src/data/{store,transport,index}.ts`, `web/src/controls/{Composer,ConnectionBanner}.tsx`, `web/src/views/{Dashboard,FocusView}.tsx`, `web/src/mock/*` and `web/src/contracts.ts`.
