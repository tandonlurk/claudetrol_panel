# Claudetrol protocol

The types live in `shared/src/protocol.ts`, and that file is the contract. This document covers the behavior the types can't express.

## Transport and auth

| Endpoint | Behavior |
|---|---|
| `GET /auth?token=<T>` | Valid token: answers **303 → `/`** and sets the cookie `ct_auth`, which is HttpOnly, SameSite=Lax, and Secure when the request came over https. A valid token works even from a rate-limited IP. Bad token: **401**. After 10 failures per IP per minute: **429**. Failures are wrong tokens, plus wrong `ct_auth` values on `/api/session` and `/ws`. On a loopback Host the redirect is to `/#k=<key>` (P17). |
| `GET /auth?code=<C>`, `POST /auth` | The page with the **Sign in** button, and the POST that redeems the code (P17). |
| `GET /api/session` | **200** with `SessionInfo` when the cookie is valid (and, for a loopback sign-in, the key: P17), **401** otherwise (**429** for a wrong cookie from a rate-limited IP). The frontend calls this first. On 401 it shows "Not signed in: scan the QR code in the Claudetrol terminal on your Mac." |
| `GET /healthz` | 200 `ok`. Needs no auth. |
| `WS /ws` | Same origin. The upgrade needs a valid cookie (and, for a loopback sign-in, the key: P17) and an `Origin` header whose host and port match `Host` exactly. There is no loopback exception, so in dev the Vite proxy must keep `Host`. Otherwise the upgrade gets 401, 403 or 429 (wrong cookie from a rate-limited IP), and the socket never opens. |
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
- `POST /api/logout`: same-origin only (the `Origin` host must match `Host`, otherwise 403). Answers **204**, sets `Set-Cookie: ct_auth=; Max-Age=0; Path=/`, and ends that session. Open sockets for that session are closed with code **4401**. A live session's cookie without its key, or on another Host or port, gets **409** instead (P17).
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

### P7: web hardening and short history replies (F14, F15, F17, F22–F24, client side of F20). From R2-web, 2026-12-05. Status: implemented in `web/`
- **The mock is dev-only (F14).** `?mock=1`, `&signedOut=1` and `&limited=1` work only on the Vite dev server. A production build, which is what `npm start` serves, contains no mock code and ignores them. `window.__ctStore` also exists only in dev builds (F17).
- **OSC 8 links render as plain text (F15).** The client strips OSC 8 hyperlink wrappers before rendering. The link text always shows, whatever the scheme, and nothing on screen is a live link.
- **The focus view's active tab and the event toasts show the tmux target** (e.g. `0:1.2`) beside the title, as the pane cards already do. A program can set its pane's title but not its target (F17).
- **Dev server (F17).** `server.cors: false`. `CLAUDETROL_PORT=<port> npm run dev:web` proxies to a Claudetrol server on another port (default 7777). A value that isn't a port number stops Vite at startup. The proxy still keeps the browser's `Host`.
- **Short history replies (F20).** A `history` reply with fewer lines than requested counts as all there is. The client shows it and never asks again on its own; the user's next pull asks for `MAX_HISTORY_LINES`. Open: if the server trims a reply down to nothing above the live screen, the client shows "No earlier history", because it can't tell a trimmed reply from a pane without scrollback. An optional `truncated: true` on that `screen` message would fix it. (Done since: `truncated`, P18.)
- **Signed-out text (F19).** The banner's second line now reads "Each code works once. Run the kill -USR1 command shown in that terminal for a fresh one."
- **Stripping can't build a new link (F15, round 2).** `stripHyperlinks()` makes up to three passes, so removing one wrapper can't join the text around it into a new link (`ESC]8 ESC]8;;BEL ;;https://… BEL`). Deeper nesting, or an introducer split by an extra ESC, loses its ESCs instead and keeps its text. The renderer's ansi_up also gets an empty URL allowlist, so it emits no `<a>` whatever reaches it. The allowlist has no prototype: ansi_up looks schemes up by key, so `constructor:` and `__proto__:` URLs would pass a plain `{}`.
- **Slow history pulls (round 2).** An 8 MiB `history` reply (P6) takes about 67 s at 1 Mbit/s, and pongs and acks queue behind it. While a history request is unacked, the client allows 120 s of silence instead of 45 s before it reconnects, skips its foreground ping probe, and gives any ack that falls due up to 120 s instead of 20 s. That carries 8 MiB down to about 0.56 Mbit/s; before, a pull reconnected below about 1.5 Mbit/s and timed out below about 3.3 Mbit/s. A failed pull shows Retry. Nothing requests history by itself, after a reconnect or otherwise, so a slow link can't start a loop.
- **No stray input after a send (F22, F24).** "Send N lines" keeps its row until the ack, inert and reading "Sending…", so nothing moves under the finger. The pane's quick keys, mode control and Send ignore taps while its send is pending, for at most 2 s so that ^C and Esc stay usable when an ack is slow, and for 450 ms after the ack, a failure, a timeout or Cancel. A double tap can no longer type a key, Ctrl-C included, or an extra Enter. Cmd/Ctrl+Enter sends once per press; auto-repeat is ignored.
- **Sign-out sends its Origin (F24).** The logout `fetch` sets `referrerPolicy: 'same-origin'`, so the page's `Referrer-Policy: no-referrer` can't turn its Origin into `null`, which the server refuses with 403. The Fetch spec does that only to non-cors requests, so Chrome already sent the real Origin; WebKit is not yet checked on an iPhone.
- **Accessibility (F23).** Live regions hold only fixed text: the signed-out and rate-limited cards' `role="alert"` leaves out the button and its countdown, and the reconnecting banner's seconds are `aria-hidden`. The lines note's `role="status"` stays mounted and only its text changes. Busy buttons ("Check again", the sign-out confirm, the multi-line confirm) use `aria-disabled` instead of `disabled`, so they keep keyboard focus. Focus returns to "Sign out" after Cancel, Escape or a failed sign-out, and moves to the signed-out or rate-limited card when it appears and focus was lost. The confirm buttons are 44 px tall. "Checking…" still shows for a fixed 800 ms; the store's real check state isn't exposed.

### P6: history replies are capped, and held-back screens are resent (F20, F13). From R2-server-ws, 2026-12-05. Status: implemented in `server/src/{ws,actions,tmux}.ts`
- A `history` reply (the `screen` with `history: true`) is at most 8 MiB of JSON. If the requested lines would make it bigger, the server drops the oldest lines until it fits, so the reply can hold fewer lines than requested. It still holds the newest lines, still comes before the ack, and is still acked `ok: true`, never with an error the client would retry. Only very dense panes hit this: 5000 lines of per-cell truecolour are about 29 MB of JSON, and about 1,450 of those lines fit. P7 covers how the client treats a short reply.
- Amends P5: a client is dropped only when more than 16 MiB is already waiting to be sent when the next message goes out. The message being sent doesn't count, so one large reply to a client that keeps reading no longer gets it dropped.
- **Held-back screens are resent (round 2b).** A `screen` for a client with more than 4 MiB already waiting is held back, not dropped. Once that backlog is under 4 MiB again (checked every 200 ms), the client gets the pane's latest screen once, even if the pane has gone quiet since. The frames in between are never sent, so `seq` can jump.
  - This also applies to the screens a `subscribe` sends for added panes, so subscribing to many big panes arrives paced instead of getting the client dropped.
  - A held-back pane is forgotten when the client unsubscribes from it or the pane goes away.
- **A `history` request whose socket closed while it waited in the pane's queue is skipped:** no capture and no ack.
- **Pane titles (`PaneInfo.title`) are cut to their first 256 code points.** Any program in a pane can set its title to any length, and the title goes out in `hello` and every `panes` list.
- **Control characters in pane fields become `_` (round 2c)** in `cwd`, `command`, `session` and `title`; this needs tmux 3.0+. tmux 3.7 itself sends an empty `command` when a process name has them. A directory name with a newline in it can no longer make up a pane or rewrite another pane's fields. On an older tmux, a pane whose `cwd` or `command` holds tmux's field separator gets all four fields empty instead.
- **A pane in several sessions (grouped sessions, a linked window) is listed once**, under the first session tmux lists it in. Before, it came once per session, every time with the same `id`.

### P8: sign-in links, session lifetimes and the 401 cookie (F16, F18, F19, F21). From R2-server-core, 2026-12-05. Status: implemented in `server/`
- **A 401 from `/api/session` clears a dead cookie (F16).** If the request carried a `ct_auth` cookie, the 401 (and a 429) also sends `Set-Cookie: ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`, with `Secure` over https, as `/api/logout` does. The next check carries no cookie, so it isn't counted as a failure (P2), and an open app no longer pushes its own IP to 429. Cookies ignore ports, so on this Mac this also drops another local port's cookie for the same hostname (for example the built app on 7777 while Vite is on 5173). Signing in there again fixes it.
- **Session lifetimes (F18, F21).** Every session now also ends 30 days after sign-in, however often it's used, and the cookie's `Max-Age` is 2592000 to match. A session signed in on a loopback Host (`localhost`, `127.0.0.1` or `[::1]` on any port, which includes the Vite proxy's `localhost:5173`) ends after 1 hour without use or 12 hours after sign-in, and its cookie has `Max-Age=43200`. The limits are shorter because every local server the browser visits receives that cookie. The client still sees only a 401 (P3).
- **Printed links (F18, F19).** This replaces the Enter line in "P3 status". The server never reads its terminal, so it keeps running as a background job. `kill -USR1 <pid>`, with the pid printed under the links, prints fresh ones. With `--tunnel`, the phone link and QR code appear once the tunnel is up, and the "Open on this Mac" link is printed only with `--local-link`. Without `--tunnel`, the local link is printed as before. The `/auth` 401 page points at the `kill -USR1` command shown in the terminal. The page is public, so it leaves out the pid.
- **Smaller changes (F21), none visible to a correctly behaving client:**
  - A bare `/auth`, with no code or token, gets the 401 page but isn't counted as a failure.
  - `x-forwarded-proto` and `cf-visitor` add `Secure` only when the peer is loopback, as cloudflared is.
  - A request without `Host` never matches a session.
  - SIGHUP shuts the server down like SIGTERM, removing `runtime.json` and the hook socket.
  - `Auth.peekSession` looks a session up without renewing it. A refused WebSocket upgrade uses it, so it doesn't keep the session alive (R2-server-ws).

### P9: pane positions and alerts (round 3). From R3-server, 2026-12-05. Status: implemented in `server/src/{tmux,status,poller,types}.ts`; the fields are in `shared/src/protocol.ts`
- **`PaneInfo.left`, `top`, `windowActive`.** Sent by this server, except that `left` and `top` are left out for zoomed windows (P11); the types keep all three optional. `left` and `top` are the pane's cell position in its window (`#{pane_left}`, `#{pane_top}`), and `windowActive` is `#{window_active}`: the window is its session's current window. With `cols` and `rows` they redraw the window's layout; tmux's 1-cell borders are the gaps. `windowActive` is about the session's current window, not about which session or client is in front. Positions are validated like the other numbers in the pane list, so a pane can't forge them.
- **`ClaudeStatus.alert`.** A turn that ended badly, read from the screen: `{ kind: 'interrupted' | 'limit' | 'api_error', text }`. `text` is the message line with its marker (`⎿`, `●`, `⏺`) and ANSI removed, trimmed and cut to 200 characters. It is pane text: render it as text.
  - **Only while not working.** The server leaves `alert` out when the merged state is `working`, including when hooks say a turn is active while the screen still shows the last turn's message. It is gone as soon as the next turn starts, and does not come back when that turn ends cleanly. It can accompany `idle` and `needs_input`.
  - **What counts.** Only a screen line whose message *starts* with a known form, after an optional marker and leading whitespace:
    - `interrupted`: `Interrupted · What should Claude do instead?`, `Interrupted by user`.
    - `api_error`: `API Error: 529 {…}`, `API Error (Request timed out.)`, `API Error: Connection error.`
    - `limit`: `Claude usage limit reached. Your limit will reset at 5pm (…).`, `Claude AI usage limit reached|1717171717`, `5-hour limit reached ∙ resets 5pm`, `Weekly limit reached ∙ resets Mon 9am`, `You've hit your limit · resets 5pm`, `Usage limit reached`.
    A reply such as `● The rate limit middleware returns 429 when the usage limit is reached` is prose and gives no alert.
  - **Where it looks.** With a prompt box: upward from just above it, over at most 8 non-empty lines, skipping the finished spinner (`✻ Brewed for 3m`), and stopping at the first echoed user message (`> ` or `❯ ` at column 0). So an interrupt above a newer user message doesn't count. Without a prompt box: the same patterns on the last 6 non-empty lines. The nearest match wins.
  - **Limit dialogs.** A numbered dialog whose text above it says a limit was hit keeps `state: 'needs_input'` and gets `alert.kind = 'limit'`. An ordinary permission dialog has no alert.
  - **Updates.** A new, changed or cleared alert triggers a `panes` message. It goes through the same two-capture confirmation as the state, so one half-drawn frame doesn't flash an alert.

### P10: an alert never rides on a permission prompt (SECURITY-REVIEW F30). From sec-server, 2026-12-08. Status: implemented in `server/src/{status,poller}.ts`; no change to the wire format
This narrows two rules of P9. Clients built for P9 keep working; they just see fewer alerts.
- **Limit dialogs.** Replaces P9's "Limit dialogs". Only the usage-limit dialog, whose option 1 starts with `Stop and wait` (`❯ 1. Stop and wait for limit to reset`), keeps `state: 'needs_input'` and gets `alert.kind = 'limit'`, and only if a limit line sits above it, found as before. Permission, plan-approval and other dialogs never carry an alert, whatever the text above their options says. That text is the command, its description, the plan or a file's contents, which the model and the files it reads choose. If Claude Code rewords the limit dialog, it shows as a plain `needs_input` until the server is updated.
- **Only with the screen's own state.** Replaces "It can accompany `idle` and `needs_input`" in P9's "Only while not working". The server sends `alert` only when the merged state is the state the screen was read with: `idle` for an idle screen, or `needs_input` for the limit dialog. If hooks report a turn (`working`) or a permission prompt (`needs_input`) that the screen doesn't show yet, the alert on screen is from the last turn and is left out.
- **Clients.** A pane in `needs_input` should be shown and counted as needing input even if an alert comes with it. The web app does this since F31 (2026-12-08). Round 3 (`692075c`) did the opposite: the alert won.

### P11: zoomed windows and tunnel restarts. 2026-12-13. Status: implemented; no change to the wire format
- **Zoomed windows (SECURITY-REVIEW F36).** The server leaves out `left` and `top` for every pane of a zoomed window, so a client draws that window as a grid instead of overlapping rectangles.
- **Tunnel restarts.** If cloudflared exits, the server restarts it. The old tunnel hostname is refused (421) from then on, and the new one is allowed. Sessions are bound to their Host, so a client must sign in again at the new address.

### P12: meme files for party mode. 2026-12-14. Status: implemented in `server/src/{memes,http}.ts`; `MemeList` and the extension lists are in `shared/src/protocol.ts`
HTTP only; the WebSocket protocol and `PROTOCOL_VERSION` don't change.
- **`GET /api/memes`** answers `{ ok: true, files: string[] }`: bare file names from the meme folder, sorted by code unit, at most 100. A missing folder is an empty list.
- **`GET /api/memes/<encodeURIComponent(name)>`** serves one file with its image or audio `Content-Type`, `Content-Length` and `Cache-Control: private, no-cache`. `HEAD` works on both routes. There is no `Range` support, so a client fetches a sound whole (and decodes it with Web Audio) rather than pointing a media element at it.
- **Auth** is the `/api/session` check, including the rate limit on wrong cookies: 401, or 429 once limited.
- **What is served.** Regular files directly in the folder, with an extension in `MEME_IMAGE_EXTENSIONS` or `MEME_SOUND_EXTENSIONS` (no SVG, which can carry script), a name of letters, digits, spaces and `. _ - ( )` with no leading dot or `..`, and at most 20 MB. A symlink counts only if it points at such a file in the same folder. Anything else is a 404 and isn't listed.
- **Folder.** `<repo root>/memes`, or `CLAUDETROL_MEMES_DIR`.

### P13: agent identity for codex and agy. Status: implemented in `server/src/{status,poller}.ts`; fields in `shared/src/protocol.ts`
- **`PaneInfo.agent`.** `codex` or `agy`, from the foreground command (`codex`, `codex-<platform>`, `agy`); their `kind` stays `other`. Claude panes have no `agent`: `kind` already says it. A Codex installed through npm shows as `node` and gets no `agent`.
- **`PaneInfo.busy`.** codex and agy only: the bottom 12 non-empty lines show the hint the CLI prints while a turn runs (codex: `(<time> • esc to interrupt)`; agy: `esc to cancel` or `esc to interrupt`). Idle needs two captures. It doesn't tell a finished turn from an approval prompt. The agy pattern comes from strings in its binary and has not been checked against a live screen.


### P14: Space as a named key. 2026-12-20. Status: implemented; `KEYS` in `shared/src/protocol.ts`
- **`Space` joins `KEYS`.** tmux key name `Space`. It toggles a checkbox in a multi-select menu, which can't be done by typing a space: the composer treats blank text as "send Enter". The quick-key row now has `←`, `→` and `␣` (Left, Right and Space were already valid keys, except Space). A server from before P14 rejects `Space` with `invalid key`.

### P15: peers, several Macs on one page. 2026-12-20. Status: implemented in `server/src/{peers,composite,config,index,ws}.ts`; fields in `shared/src/protocol.ts`
- **Hub and peers.** Each Mac runs its own Claudetrol server. One of them (the hub, the Mac the phone talks to) lists the others in `<config dir>/peers.json` (`npm run peer -- add <name> <url> <token>`). The hub signs in to each peer with that peer's token (`GET /auth?token=`), opens its `/ws` like a phone, mirrors its panes and screens, and forwards input, keys, mode changes and history to it. Peers need no change; with no peers listed the hub behaves as before. A peer must be reachable from the hub: bind it with `--host 0.0.0.0` on a LAN (plain http, so only on a network you trust) or use its tunnel URL. On a loopback URL the hub also needs the sign-in key (P17).
- **Pane ids.** A peer's pane `%3` is `air:%3` in the hub's messages. The prefix is the peer's name (`a-z`, `0-9`, `-`, `_`, at most 32). This Mac's panes keep plain ids. The hub strips the prefix before forwarding, and refuses an unknown prefix with `unknown pane`. Peer panes whose ids aren't a plain `%N` are dropped, so two hubs listing each other can't loop.
- **`PaneInfo.host`.** The peer's name, on its panes only. A pane without it is on the `local` host.
- **`hosts` on `hello` and `panes`.** `HostInfo[]`, this Mac first (`local: true`), then each peer with `status`: `online`, `connecting`, `offline` or `unauthorized`, and a short `error`. Absent when there are no peers. A peer's last-known panes stay in the list while it is offline, so a wifi blip doesn't pull a pane from under the phone; actions on them fail with `<name> is offline`.
- **Numbers and subscriptions.** The hub numbers a peer's screens itself (`seq` never goes backwards when the peer restarts) and asks the peer for the union of what all phones watch. The peer's `event`s arrive with prefixed pane ids. A peer's Claude hooks stay on its own Mac; the hub sees its status from the peer's own parsing.
- **Reconnects.** Exponential backoff from 1 s to 30 s; a refused token or a 429 waits 60 s so the hub doesn't count against its own address. `peers.json` is re-read at every attempt, so a changed address needs no restart; adding or removing a peer needs one.
- **What a peer sends is checked (2026-12-27).** A message that isn't a JSON object is ignored, and so is one that fails while being handled. Panes, events, acks, transfers and requests are rebuilt field by field: **unknown fields are dropped**, so a new field in `shared/src/protocol.ts` must be added to the cleaners in `server/src/peers.ts` too.
  - A pane needs a `%N` id, a string `kind` and finite `cols` and `rows`; a transfer an `id`, a string `state` and a finite `startedAt`; a request an `id` and a finite `expiresAt`. Others are dropped.
  - At most 1000 panes and 20,000 screen lines. A live screen is kept only for a listed pane. Strings are cut to fixed lengths, and an unknown file error code becomes `failed`.
- **Web.** Peer panes carry a host chip on cards, the host in the tab and tile target, and their windows are listed by Mac in the layout view (`air 0:1`; the layout key is `air|0:1`). Layout decor for a peer pane is stored under `air|<target>`. One line at the top names each Mac that is not online.

### P16: files between devices. 2026-12-25. Status: implemented in `server/src/files/`, `peers.ts`, `ws.ts`, `http.ts` and `web/src/views/files/`; types in `shared/src/protocol.ts`
- **Off by default.** `npm run files -- enable` writes `<config dir>/files.json`; the server then puts `features: ['files']` on `hello`. A peer without the feature is listed as `unsupported`. Requests to a server with sharing off fail with code `off`.
- **`files` → `filesReply`.** The client picks an `id`; the reply repeats it, with `result` (its type goes with the op) or `error` and `code`. Ops: `devices`, `list`, `search`, `space`, `check`, `send`, `cancel`, `answer`, `remove`. `send` answers as soon as the transfer is queued; progress comes as `transfers`.
- **`transfers`.** The whole list (running, and the last 50 finished) plus the incoming requests, sent after `hello` and on every change. In memory only: a restart clears it.
- **Paths** are relative to the home folder, `/`-separated; `''` is the home folder. The Mac that owns the files checks every path itself, after resolving symlinks: inside the home folder, no hidden component, not `~/Library`, not something that looks like a key or credentials. `hidden` counts what a listing left out.
- **How bytes travel.** The panel only orchestrates. The destination checks its space, reserves it, and returns a ticket: its LAN addresses, port and certificate fingerprint. The source then sends directly with LocalSend v2 (HTTPS with client certificates, port 53317 or the next free one). The destination accepts without asking only when the sender's certificate and the exact file list match the ticket. Nothing goes over `/ws` or the tunnel, so both devices must be on the same network.
- **Space.** `available` is the smaller of `cap - used` and `free - keepFree`, less what running transfers have reserved. What doesn't fit is refused with `no_space` before any byte is sent. Received files go to `~/claudetrol-inbox/<device>/`, are written under `.partial` and renamed when complete, and never replace a file (`name (2).ext`). `remove` works only inside that folder.
- **Peers.** The hub calls a peer with `host.*` ops on the socket it already holds. A peer can't open a connection to a hub on loopback, so for the other direction the hub sends `filesOffer` and answers the peer's `filesCall` with `filesResult`, limited to read-only ops and sending (`SHARED_OPS`). The hub offers this only for a peer with `share: true` in `peers.json` (`npm run peer -- share <name> on`); such a hub is `readOnly` in the peer's device list.
- **Nearby devices** (phones with the LocalSend app) are found by multicast on `224.0.0.167:53317` and have ids `near:<fingerprint>`. They only appear while their app is open. A send from an unknown one becomes an `IncomingRequest` for 60 s; `answer` takes `accept`, `always` (remembers its certificate) or `decline`. Files can be sent to them only from the hub's own Mac. A phone can send to any Mac that shares files; a peer's request is shown on the hub too, with `host` naming that Mac.
- **Certificate.** `<config dir>/localsend.pem` must be X.509 v3: LocalSend refuses v1, which is what macOS's `openssl req -x509` writes when given no extension.
- **Agents.** `POST /api/files` on the hook Unix socket, with the hook secret, never on TCP. Ops: `devices`, `list`, `search`, `space`, `get`, `transfer`. Agents can copy files to their own Mac only; they can't send elsewhere, delete or answer requests.

Added after the security review of 2026-12-27 (`docs/SECURITY-REVIEW.md` §9):
- **What the receiving port refuses.** A sender has to present a client certificate; `prepare-upload` without one is 403 and its body isn't read.
  - 413: a `prepare-upload` body over 2 MiB or with more than 100,000 `{`, `[` or `,`; a `register` body over 64 KiB.
  - Bodies other than uploads must arrive within 15 s, a TLS handshake within 10 s. 16 connections per address, 64 in all.
  - 429: a body over 64 KiB (or of unannounced length) from an unknown device while another from the same address, or 8 in all, is being read. Trusted devices and ticket holders are exempt.
- **Prompts.** At most 3 open, one per certificate and one per address; otherwise 409. After a decline or timeout both wait, 30 s doubling to 10 min, and get 429; an accept resets that. The first time a sender gives up, the wait is 5 s; later times count as a decline. An offer that doesn't fit is refused with 507 without a prompt, and counts as a decline.
- **Names.** `/` and `\` in a device's alias become `_`. `IncomingRequest.device` is the alias followed by the address in parentheses.
- **Discovery** answers only source addresses on a local IPv4 subnet. The device list holds 64, at most 2 per address, and adds the address to a name that two share.
- **Sending.** A 204, or a 200 with no file tokens, is a failure. If only some files are taken, the transfer ends `done` with an `error` note and `done` below `bytes`. A `101`, or a connection that closes without an answer, is a failure. The offer has the accept time plus 4 s in all; an upload fails after about a minute in which the receiver takes nothing or doesn't answer. `/cancel` isn't waited for.
- **Limits.** 4000 files and 200 chosen paths per transfer. A Mac runs 16 sends at once, 8 of them for peers it shares with. The list holds 50 transfers, with at most 20 transfers and 4 requests from each other Mac, running ones first; `saved` is cut to 200 paths and 32,000 characters.
- **Answers from another Mac** (manifest, ticket, job, job status, saved paths, space) are validated; a bad one fails the request. A manifest's `bytes` must equal the sum of its sizes. Listings and search results are passed on as received.
- **Search.** One at a time, 4 waiting; a fifth drops the oldest with `too many searches at once: try again`. It may answer with what it has and `partial: true`, after 11 s at most (about 2 s when another is waiting) plus 1 s to look up the hits.
- **Paths and errors.** A name over 255 UTF-16 units is `bad_request`. File system errors that have no message of their own are sent as `it failed (CODE)`, without the path.

### P17: sign-in with a button, and a second secret on loopback (F18, F21). 2026-12-28. Status: implemented in `server/src/{auth,request,signin,http,ws,peers}.ts` and `web/`
- **A code is redeemed by a button.** `GET /auth?code=<C>` redeems nothing. It answers with a page that is the same whatever the code, and `HEAD` gets 405. The button sends `POST /auth` with the code as the body and the header `x-claudetrol-signin` (without it: **403**). A good code answers **200** `{ok: true, location}` with the session cookie; a used or expired one **401**, or **429** from a rate-limited IP. The page's script is `/auth/signin.js`. This replaces the 303 that P3 gives for `?code=`.
- **`GET /auth?token=<T>` still signs in at once**, for scripts and hubs.
- **The key.** A sign-in whose Host is loopback (`localhost`, `127.0.0.1` or `[::1]`, on any port) also gets a 128-bit key. The app keeps it in its origin's storage, which other ports can't read; the server keeps only its digest. Other Hosts, the tunnel's included, get no key, and nothing below changes for them.
- **How the key arrives.** The server names it in a fragment, which browsers never send to a server: `/#k=<key>`, in `location` (from `POST /auth`) or `Location` (from `?token=`). The sign-in page stores the key itself and goes to `/`, so a code sign-in leaves no key in the browser's history. After `?token=`, or if storage refuses, the app gets the fragment. It removes it from the address bar, holds the key per tab, and saves it only once `/api/session` accepts it; on a 401 it tries the stored key, which a bad fragment therefore can't replace. A `?token=` sign-in still leaves the key in the history.
- **Where it's needed.** `/api/session` and `/api/logout` take it in the header `x-claudetrol-key`. `/ws` takes it as an offered subprotocol, `claudetrol.key.<key>`, next to `claudetrol`; the server only ever selects `claudetrol`. Without it, `/api/session` and `/ws` answer 401, and `/api/logout` answers **409** and leaves the session alone; the app says the sign-out failed.
- **`/api/memes*` takes the cookie alone**, because `<img>` and `<audio>` can't send a header. Such a request doesn't renew a session that has a key.
- **A live session's cookie is never cleared or counted as a wrong one**, whether it lacks the key or came in on another Host or port. This amends P8.
- **Origin scheme.** On `/ws` and `/api/logout`, an `http:` Origin is refused when the request came over https, and an `https:` Origin on a plain request is refused on a loopback Host.
- **Peers.** The hub reads the key from `Location` and offers it on `/ws`. A peer that sends none is handled as before. A hub older than this can't connect to a newer peer through a loopback URL; by `.local` name, IP or tunnel URL, old and new mix.

### P18: truncated screens, and one history request at a time (F20). 2026-12-28. Status: implemented in `server/src/{ws,poller,actions,tmux,peers}.ts` and `web/`
- **`truncated: true`** on a `screen` means lines were left out to fit a size cap. On a history reply the app says "Older lines were too long to load" and doesn't offer more.
- **Live and initial screens are capped at 4 MiB of JSON.** The newest lines are kept and the cursor moves with them, or is dropped if its line went. A newest line that is too big by itself is sent as plain text, cut to its end. The app shows no note for a truncated live screen.
- **One history request at a time per client.** Each waits until at most 4 MiB is waiting to be sent, and its reply and ack go out together. With 32 already queued or running, the next is acked `busy`.
- **A client whose backlog keeps a history reply waiting for 120 s is dropped.** This adds to P6's 16 MiB rule. A client that sends nothing is still dropped after 60 s; one that keeps pinging without reading, with no request queued behind, can hold up to 12 MiB.
- **A capture is stopped when its client closes, is dropped or signs out.**
- **Peers.** A hub is one client of its peer, so its phones' history requests for that Mac run one after another, and a later one can exceed the hub's 20 s timeout. There is no cancel message: the hub stops waiting, and the peer still captures and answers.

### P19: devices, and the setup page. 2026-12-28. Status: implemented in `server/src/{devices,qr,browser,auth,ws,http,index,supervisor}.ts` and `web/src/views/devices/`
- **`hello.features` has `devices`.** The client then sends `{t:'devices', id, req}` and gets one `{t:'devicesReply', id, ok, result?, error?}`, never an ack. `error` is a sentence for the user. A malformed `req` gets a failed reply too.
- **`list`** answers with a `DeviceList` and subscribes the socket: every later change arrives as a whole `{t:'deviceList', …}`, at most one per 50 ms. A client asks again after each reconnect. `current` marks the asking client's own session. `online` means that it has a socket open.
- **`invite`** answers with a sign-in link on the tunnel's address, its lifetime in ms and its QR code as rows of `0` and `1`, without a quiet zone. It fails while there is no tunnel. A client's newest two links stay valid, so replacing the one on screen doesn't break one that was just scanned; older ones are withdrawn. The app asks for a new link when a device signs in, when `tunnelHost` changes and two minutes before the old one expires. Eight codes can be outstanding in all, up from four. When a session ends, the links it made stop working (F111).
- **`signOut {device}`** ends that session: its sockets close with 4401. `device` is a random public id, not derived from the cookie. Any signed-in device may do all of this, since it can already type into the terminals.
- **What a device is called** comes from the server's own short list of names, matched against the User-Agent, so nothing a client sends is ever shown. The sign-in page adds `x-claudetrol-touch: <navigator.maxTouchPoints>`, since an iPad's Safari says it is a Mac. A `?token=` sign-in is listed as `script`: another Mac's hub looks like that too.
- **Signing in again replaces the browser's old session** if its cookie came along and belongs to the same Host. The old one leaves the list at once and ends 30 s later: ended at once, another tab's 401 could clear the new cookie. Ending the new session ends it too, so removing a device cuts off all its tabs.
- **A dead tunnel address ends its sessions.** They were bound to that Host and could never be used again. `tunnel` is `off`, `starting`, `up` or `retrying`.
- **The setup page** is `#/devices` in the Mac's browser. `--open` (which `npm run panel` adds, except over ssh, without a terminal or with `--no-open`) opens `/auth?code=…#/devices`. A command line is visible to other accounts, so the browser gets a 0600 file in the config dir that redirects there; it is deleted after a minute, or on exit. The sign-in page follows the fragment `#/devices` and no other.
- **On a loopback Host the sign-in page signs in without the tap.** The tap keeps link previews from using up a code (F21), and none of those can open this Mac's own address.

### P20: add a Mac, like pairing over Bluetooth. 2026-12-28. Status: implemented in `server/src/link/{macs,pairing,pairing-crypto,discovery}.ts`, `server/src/{multicast,devices,composite,peers,config}.ts` and `web/src/views/devices/`
- **On the screen.** `DeviceList` gains `macs` (whose panes are in this panel), `viewers` (Macs that show this one's) and `pair`, the state of "Add a Mac". That state belongs to the Mac, not to a client: every signed-in device sees it, and any of them can answer. New `devices` ops: `pair {act}` with `open`, `close` or `cancel`, `pair {act: 'confirm', code}` with the code the person saw (another one is refused, since the question may have changed meanwhile), `pairAdd {mac}` with an id from `pair.found`, `removeMac {name}` and `removeViewer {id}`.
- **Adding goes one way.** The Mac where the other one was picked shows its panes. The other direction takes a second pairing. Two Macs that list each other don't pass on each other's panes, and `peers.ts` reports panes and transfers only when they changed, or the two would echo them forever.
- **Finding each other.** While it's open (5 minutes at most), a Mac sends `{claudetrol:1, t:'pair', id, name, port}` to 239.255.77.17:47717 every 1.5 s, and `{claudetrol:1, t:'bye', id}` when it closes. `id` is new each time. A Mac leaves the list after 6 s of silence. The list holds 32, at most 4 per address, and adds the address to a name that two share. `blocked` means that this Mac doesn't hear its own packets.
- **The listener.** `port` is a separate plain HTTP server on a random IPv4 port, there only while the screen is open, plus up to 2 s to tell the other Mac how it ended. The main server isn't involved. It takes `POST` with `content-type: application/json`, without an `Origin`, from addresses on a local subnet; 4 KB, 5 s, 32 connections, 4 per address.
- **The exchange.** A asks, B is asked. Keys are X25519, new for each attempt; nonces are 32 bytes; binary values are base64url.
  1. `/pair/hello {v:1, name, key}` → `{attempt, name, key, commit}`. `commit` is B's promise about its nonce.
  2. `/pair/nonce {attempt, nonce}` → `{nonce}`, once per attempt. A checks it against `commit`. Both now show six digits, made of both keys, nonces and names. Somebody in the middle has to commit before they can know either code, so the two agree once in a million tries, and each try costs a tap (below).
  3. `/pair/say {attempt, box}` every 0.7 s → `{box}`. A box is AES-256-GCM over `{n, say, …}`, with a key per direction and `n` always rising. A says `wait`, `yes` with its address, `done`, or `no` with `why`; B answers `wait`, `yes` with its address, `done` or `no`.
- **Who saves when.** B saves once both people said yes, then answers `yes`; A saves on that and says `done`. If A vanishes at that moment, B keeps an entry that nobody uses: it is listed under "Macs that show this one", and can be removed there.
- **When it ends.** The people have 2 minutes to compare. An attempt is over after 10 s without a word from the other Mac. One attempt at a time; a second Mac gets `busy`. After an attempt that came to nothing, that address waits 3, 10, 30, 120, then 300 s, and after "Don't allow" nobody can ask for 3 s. **Once B has shown a code, only its own person's "Don't allow" leads back to looking.** However else the attempt ends, B's screen says why and its listener closes until somebody there taps **Try again**: the asker learns B's code first, and could otherwise ask again and again until it equals the one on another Mac (F108).
- **What is stored.** The link's `id` (32 hex characters) and `key` (64) come from the key exchange and are never sent. A's `peers.json` gets them under `peers`, in place of `token`, with `url` and `at`; B's gets them under `hubs`. 32 of each at most. An address belongs to one Mac: pairing it again replaces the old link, and takes over nothing from it, `share` included. Entries with a `token` work as before.
- **No restart.** Macs come and go while the server runs. `hosts` is still absent without peers.
- **Removing** works from either side, at once: it ends the other Mac's session (4401) and tells the other side (P21, `remove`).

### P21: linked Macs keep finding each other. 2026-12-28. Status: implemented in `server/src/link/{service,messages,beacon}.ts`
- **`POST /auth/link`** carries every message between two linked Macs, at most 4 KB of JSON: `{v:1, op, id, host, time, nonce, url?, at?, mac}`. `op` is `signIn`, `address` or `remove`, `nonce` 32 hex characters. `mac` is the hex HMAC-SHA256, under the link's key, of the JSON array `["claudetrol-link-request-v1", op, id, host, time, nonce, url|null, at|null]`. The key itself is never sent.
- **What is checked.** `host` is the host the sender dialled and must be the one the request came in on, so whoever gets an old tunnel address can't pass the message on. `time` may be 5 minutes off. A nonce works once and is remembered for 11 minutes, 1,000 per link. An unknown id, a wrong MAC, a wrong host and a used nonce all get the same 401. A wrong clock gets a signed `clock`, so the app can say so. An `Origin` header gets 403.
- **The answer proves itself too**: `{v:1, ok, error?, key?, url?, at?, mac}`, with a MAC over `["claudetrol-link-answer-v1", op, id, nonce, error|null, "ct_auth=…"|null, key|null, url|null, at|null]`. It covers the session cookie, which travels in `Set-Cookie`. The sender trusts nothing before that MAC checks out, and follows no redirect.
- **`signIn`** works in one direction only: from the Mac that shows the panes. It then opens `/ws` like any client. Its session is marked with the link, isn't listed as a device, gets `not allowed` for every `devices` request, and replaces the link's earlier session. It gets this Mac and nothing else: no `hosts`, no panes, screens, events or transfers of the Macs that this one shows, `unknown pane` for theirs, and of the `files` ops only `host.*`, and `cancel` and `answer` for what this Mac runs itself. Its transfer list leaves out those that this Mac runs with a third one.
- **`address`** tells a linked Mac where this one is now. A new tunnel address goes to every linked Mac 4 s after it's up, then again after 5, 15, 60 and every 300 s until acknowledged. The answer holds the other Mac's own address, and sign-ins carry the sender's, so one message is enough for both. `at` says as of when an address holds; older ones are ignored, and so are those from the future.
- **Which addresses count.** `https://<name>.trycloudflare.com`, or plain http on loopback, 10/8, 172.16/12 and 192.168/16. Anything else is dropped, so a message can't point a Mac at a host of the sender's choice.
- **The beacon** is for when both addresses changed. While a linked Mac can't be reached, this one sends a UDP packet to 239.255.77.17:47717 every 30 s: `0x01`, a 12-byte nonce, 256 bytes of AES-256-GCM and its tag, always 285 bytes, under a key derived per link and direction. It holds the address and its time. Others on the network can't read it or tell which Mac it is for. A receiver takes 32 packets per source and 256 in all in 10 s.
- **`remove`** is sent once, with 4 s to answer. If it gets lost, the other Mac finds out at its next sign-in, and says "It no longer has this Mac on its list. Add it again."
