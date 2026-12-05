# Claudetrol protocol

The types live in `shared/src/protocol.ts`, and that file is the contract. This document covers the behavior the types can't express.

## Transport and auth

| Endpoint | Behavior |
|---|---|
| `GET /auth?token=<T>` | Valid token: answers **303 → `/`** and sets the cookie `ct_auth`, which is HttpOnly, SameSite=Lax, and Secure when the request came over https. A valid token works even from a rate-limited IP. Bad token: **401**. After 10 failures per IP per minute: **429**. Failures are wrong tokens, plus wrong `ct_auth` values on `/api/session` and `/ws`. |
| `GET /api/session` | **200** with `SessionInfo` when the cookie is valid, **401** otherwise (**429** for a wrong cookie from a rate-limited IP). The frontend calls this first. On 401 it shows "Not signed in: scan the QR code in the Claudetrol terminal on your Mac." |
| `GET /healthz` | 200 `ok`. Needs no auth. |
| `WS /ws` | Same origin. The upgrade needs a valid cookie and an `Origin` header whose host and port match `Host` exactly. There is no loopback exception, so in dev the Vite proxy must keep `Host`. Otherwise the upgrade gets 401, 403 or 429 (wrong cookie from a rate-limited IP), and the socket never opens. |
| `POST /api/hook` | **Not on TCP** (404). It is served only on the Unix socket `<config dir>/hook-<tmux server>.sock`, mode 0600, for Claude Code hooks. Needs the header `x-claudetrol-secret`. |
| `GET /*` | Static files from `web/dist`. Any unknown non-API path gets `index.html` (SPA fallback). Static files need no auth. |

In dev, Vite on `:5173` proxies `/ws` (with `ws: true`), `/auth` and `/api` to `127.0.0.1:7777`. Open `http://localhost:5173/auth?token=…` once through the proxy to set the cookie.

## Message flow

1. When the socket opens, the server sends `hello`, which includes every pane.
2. The client then sends `subscribe` straight away, and again whenever the focused or visible panes change. Each `subscribe` **replaces** the previous one.
   - `live` is for the focused pane or panes. Those get a `screen` about every 200 ms, but only when the content changed.
   - `preview` is for cards visible on the dashboard. Those get updates about every 1 s, only on change.
   - When a subscription adds a pane, the server immediately sends its latest `screen` if it has one.
3. The server sends `panes` whenever anything in the list changes: topology, title, kind, state or mode. It is always the full list.
4. The server sends `event` on notable transitions:
   - `needs_input` when a pane enters that state. Vibrate and badge.
   - `stopped` when Claude finishes a turn.
   - `notification` for other Claude notifications.
5. Every client message with an `id` gets exactly **one** `ack`:
   - `input` and `keys` are acked once the keys reach tmux.
   - `setMode` is acked after the server verifies the mode, which takes up to ~2 s. `ack.mode` is the final mode, and `ok:false` means it couldn't reach the target.
   - `history` is acked after the history `screen` has been sent.
6. Ping and pong: the client sends `ping` every 20 s. The server answers `pong`. The client reconnects with backoff (0.5 s, 1 s, 2 s, … up to 10 s) if 45 s pass with no message.
7. Malformed messages get `{t:'error'}`, and the socket stays open. A malformed message that still carries a string `id` and a known `t` gets `ack {ok:false, error}` instead, so a pending client promise always settles. An unknown pane gets `ack {ok:false, error:'unknown pane'}`.

## Screen semantics

- `lines` is the visible area of the pane. ANSI SGR (color) escapes are kept. Wrapped lines are joined (`capture-pane -J`), so text can reflow. Trailing blank lines are trimmed.
- Render each line in a `pre-wrap` block. ANSI goes to HTML through `ansi_up`. Box-drawing rules, such as the `────` separators in Claude Code, also wrap. The client can collapse a line that is entirely `─` into a CSS rule.
- `seq` increases per pane. Ignore any `screen` whose `seq` is at or below the last one you saw, unless it is `history:true`.
- `history:true` screens hold scrollback plus the visible lines, up to `lines` lines, with a maximum of 5000. Show them in a "history" overlay or a prepended region. Don't let them replace the live screen.
- `cursor` is optional and may be ignored.

## Pane semantics

- `kind:'claude'` panes always have `claude: {state, mode}`.
- `state` is `working` while Claude is generating (the screen shows "esc to interrupt"). It is `needs_input` while a permission or select dialog is open (answer with keys `1`, `2`, `3` or `Escape`). Otherwise it is `idle`.
- `mode` comes from Claude's status line. `setMode` cycles Shift+Tab, so `auto` and `bypassPermissions` show up only if they are enabled on that Claude instance.
- `title` is Claude's terminal title (`✳ <topic>`). Strip a leading `✳` or spinner glyph before displaying it.

## Input semantics

- `input.text` is typed exactly as given, multi-line included, using bracketed paste. With `submit:true` the server presses Enter about 100 ms later. Send Enter on its own with `keys:['Enter']`.
- Quick keys go through `keys`: Esc → `Escape`, ⇧Tab → `BTab`, ^C → `C-c`, and so on. See `KEYS` in `protocol.ts`.
- The maximum `input.text` is 64 KiB.

## Mock data guidance (for `web/src/mock`)

Use 4 panes:

| Pane | Target | Kind | Title |
|---|---|---|---|
| `%0` | `0:1.1` | claude | `✳ Claude control panel` |
| `%2` | `0:1.2` | shell | zsh |
| `%1` | `0:1.3` | claude | `✳ Claude Code`, in auto mode |
| `%3` | `0:1.4` | shell | zsh |

Example Claude screen lines. `\x1b[38;5;246m` is grey, `\x1b[38;5;109m` is the plan-mode teal and `\x1b[39m` resets the color:
```
\x1b[38;5;246m⏺\x1b[39m I'll start by reading the config.
\x1b[38;5;215m✻\x1b[39m \x1b[38;5;215mMulling…\x1b[38;5;246m (24s · ↓ 2.3k tokens)\x1b[39m
\x1b[38;5;244m────────────────────────────────────────\x1b[39m
\x1b[38;5;246m❯ \x1b[39m
\x1b[38;5;244m────────────────────────────────────────\x1b[39m
  \x1b[38;5;109m⏸ plan mode on\x1b[38;5;246m (shift+tab to cycle) · esc to interrupt\x1b[39m
```
A permission dialog looks like this:
```
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for this command
   3. No, and tell Claude what to do differently (esc)
```

## Proposed changes
Each side appends here and tells the user, who relays it to the other side.

### P1: control characters are stripped from `input.text` (SECURITY-REVIEW F9). From A-lead, 2026-12-05. Status: accepted, A-harden implements it
- The server normalizes `\r\n` and `\r` to `\n`. It then drops every C0 and C1 control character (`\x00-\x08`, `\x0b-\x1f`, `\x7f-\x9f`) except tab and newline, before typing the text. To send Esc, Ctrl-C and similar keys, use `keys`.
- This replaces "typed exactly as given" in Input semantics. Multi-line text into a pane whose program has no bracketed paste (for example macOS `/bin/bash` 3.2) can still run line 1 straight away. The composer warns before sending multi-line text to a `shell` pane.

### P2: valid credentials are never rate-limited (F5). From A-lead. Status: implemented
- `GET /auth` with a valid token or code always answers 303, even from an IP that has hit the limit.
- A WebSocket upgrade or `/api/session` request with a valid cookie is never answered with 429.
- Only failures count toward the limit and get 429: a bad token or code, or a wrong `ct_auth` value. A request with no cookie at all gets 401 and is not counted.

### P3: per-login sessions, logout and one-time login codes (F6, F7). From A-lead. Status: accepted, A-harden implements it (phase 3). B-front can build against it now (mock first)
- `GET /auth?code=<C>` replaces `?token=` in the QR code and in the printed links. The code is random, works once, and expires after about 10 minutes. It answers 303 → `/` with a fresh session cookie, as today. `?token=<T>` keeps working for now, so don't build anything that depends on either parameter.
- Each login gets its own random session id, held in server memory. A session ends when any of these happens: 7 days pass without use, the server restarts, the token is rotated, or the user logs out. The frontend can't tell which of these happened. It only sees the 401.
- `POST /api/logout`: same-origin only (the `Origin` host must match `Host`, otherwise 403). Answers **204**, sets `Set-Cookie: ct_auth=; Max-Age=0; Path=/`, and ends that session. Open sockets for that session are closed with code **4401**.
- The client can't see why a WebSocket upgrade failed, because browsers hide the HTTP status. When the socket fails to open, or closes with 4401, call `GET /api/session`:
  - **401:** stop reconnecting. Show "Signed out. Scan the QR code in the Claudetrol terminal on your Mac."
  - **429:** show "Too many attempts. Try again in a minute."
  - **200:** keep the normal reconnect backoff.

### P4: per-pane action limit (F13). From A-harden, 2026-12-05. Status: implemented in `server/src/actions.ts`. P1 is implemented there too
- Each pane holds at most 32 pending actions (`input`, `keys`, `setMode` and `history`, queued or running). Anything more is answered at once with `ack {ok:false, error:'busy'}` and is never run. The limit is per pane, so other panes are unaffected, and it frees up as the queue drains.
- The client shows a `busy` ack like any other failed ack. It should not retry it automatically.

### P5: Host allow-list, CSP, and dropping clients that stop reading (F10, F12, F13). From A-harden, 2026-12-05. Status: implemented
- **421 for unknown Host.** Every HTTP request and WebSocket upgrade whose `Host` isn't this server's gets **421 Misdirected Request** before auth runs. Allowed: `localhost`, `127.0.0.1` and `[::1]` on any port (so the Vite proxy's `localhost:5173` works), the `--host` address, and the tunnel's exact hostname once it's up. With a wildcard `--host` (`0.0.0.0` or `::`), any IP literal and this Mac's `<name>.local` are allowed too. Opening the app through some other name, such as a custom `/etc/hosts` alias, gets 421.
- **CSP** on every HTTP response: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://<host> wss://<host>; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. `<host>` is the request's own Host. The web app must not use inline scripts, `eval`, external origins, or `<form>` submissions. Inline styles and `data:` images are fine. The Vite dev server doesn't send this header, so test CSP against the built app on the Node server.
- **Clients that stop reading are dropped.** If more than 16 MiB of replies are waiting to be sent to one socket, the server terminates it, and the client sees an abnormal close (1006). This is the normal reconnect path; `screen` pushes are still skipped earlier, at 4 MiB.

### P3 status: implemented by A-harden, 2026-12-05
- Implemented as specified above: `/auth?code=` (with `?token=` still accepted), per-login in-memory sessions with a 7-day idle expiry, `POST /api/logout` (204, cookie cleared, that session's sockets closed with **4401**), and 401 from `/api/session` once a session has ended.
- Beyond the contract, none of it visible to a correctly behaving client:
  - A session only works on the `Host` it signed in on. A cookie replayed on another host or port gets 401.
  - Codes are 22 characters of base64url. At most 4 are outstanding at once, and a newer code pushes out the oldest.
  - The printed "Open on this Mac" link and the phone QR code each carry their own code. The long-lived token is no longer printed anywhere.
  - Pressing Enter in the server's terminal, or `kill -USR1 <pid>`, prints fresh links without restarting. The 401 page from `/auth` tells the user this.
  - Socket traffic counts as use of the session. A socket whose session has ended closes with 4401 on its next message, and anything still in flight from it is ignored.
