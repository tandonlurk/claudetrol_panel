# Claudetrol Panel

Control your [Claude Code](https://claude.com/claude-code) sessions, and the shells around them, from your phone.

Claudetrol mirrors every pane of your tmux server to a mobile web app. You can see which Claude sessions are working, which ones are waiting for you, and which ones hit an error. Tap a pane to read its screen, answer a permission prompt, switch modes or type a reply. Your Mac stays the only place anything runs: the phone gets a view of the panes and a keyboard.

<p align="center">
  <img src="docs/images/dashboard.png" width="260" alt="Dashboard: one Claude pane needs input (yellow), one is working (green), plus two shells">
  &nbsp;
  <img src="docs/images/pane.png" width="260" alt="A Claude pane waiting on a permission prompt, with mode buttons, quick keys and a reply box">
</p>
<p align="center">
  <img src="docs/images/layout.png" width="540" alt="Layout view: the tmux window's 2×2 pane arrangement as colored squares">
</p>

<sub>Screenshots are from the built-in demo mode (`?mock=1`), not a real session.</sub>

## What you get
- **A dashboard of every pane** with a live preview. Panes that need input come first.
- **Status colors.** Green is working, yellow is waiting for you (a permission prompt or a question), red is an interrupted turn, a usage limit or an API error. The header counts each one.
- **A full terminal view per pane**, updated about five times a second. Pull down at the top to load scrollback.
- **Quick keys** for what Claude asks most: Esc, Shift+Tab, arrows, Enter, 1/2/3 and Ctrl+C.
- **A mode switch**: Default, Accept edits, Plan and Auto.
- **A reply box** for typing or dictating, with any phone keyboard. Sending several lines to a shell asks first, since a shell may run each line as it arrives.
- **A layout view** that draws the tmux window's real pane arrangement as colored squares. You can give each pane its own symbol and border style.
- **Party mode**, on by default in the layout view, which is also the default view (the gear at the top right switches them off; it also holds Radio, Style and Edit). The header shows working, idle, needs-input and error counts. Opening a square shows just that pane, with arrows to step through the others; **Side-by-side panes** in the gear menu brings back the multi-pane grid on big screens: every pane becomes an animated meme square. Working panes swirl and change color. A pane that finishes flashes green with air horns until you tap it, and one that needs you flashes yellow. Tap **Arm horns** once per page load to get sound.
- **Attention signals** when a pane starts waiting: a screen flash, a count in the page title, and vibration and an app badge where the browser supports them.

## How it works
```
phone ──https──▶ Cloudflare quick tunnel ──▶ Claudetrol server (127.0.0.1:7777) ──▶ tmux
                                                     ▲
                       Claude Code hooks (optional) ─┘ Unix socket, never TCP
```
A small Node server reads each pane with `tmux capture-pane` and types into it with `tmux send-keys`. Claude's state (working, needs input, mode) comes from reading the screen. If you install the optional hooks, Claude Code reports it directly. The phone app talks to the server over one WebSocket.

## Requirements
- macOS. It's built and tested there; Linux should work but hasn't been tried.
- Node 22.12 or later
- tmux 3.0 or later, with your Claude Code sessions running in its panes
- [`cloudflared`](https://github.com/cloudflare/cloudflared) for phone access. No Cloudflare account is needed.

If you have Homebrew, `npm run panel` offers to install tmux and `cloudflared` for you.

## Quick start
```bash
git clone https://github.com/tandonlurk/claudetrol_panel.git
cd claudetrol_panel
npm run panel
```
That installs the packages, builds the app, starts the server, opens a tunnel and opens a setup page in your browser. Scan the QR code on that page with your phone's camera, then tap **Sign in**. The terminal shows a QR code too.

The panel shows what runs in tmux. If nothing does yet, run `tmux new -s work` in another terminal and start `claude` in it.

Use the same command from then on, also after a `git pull`: it reinstalls packages only when they changed. Stop it with Ctrl-C.

**More devices:** tap the devices button at the top of the panel, on the Mac or on any device that's signed in. The Devices screen shows a QR code for the next phone or tablet, lists everything that is signed in, and signs any of it out. Each code works once and is replaced by itself. With no signed-in device at hand, `kill -USR1 <pid>` (the server prints its pid) prints a fresh code in the Mac's terminal.

The tunnel's address changes every time the server restarts, so scan a new code after each restart. If `cloudflared` exits, Claudetrol restarts it. That is a new address too: the setup page on the Mac shows the new code by itself.

**On this Mac only:** `npm run panel -- --local` serves the app on `http://127.0.0.1:7777` without a tunnel.

**Just looking:** after `npm install`, run `npm run dev:web` and open `http://localhost:5173/?mock=1`. That's the demo from the screenshots, with simulated panes and no tmux or server.

## Options
| Flag | What it does |
|---|---|
| `--local` | No tunnel: this Mac only (`npm run panel` only) |
| `--no-open` | Don't open the setup page (`npm run panel` only) |
| `--open` | Open the setup page in this Mac's browser (`npm run panel` does this by default) |
| `--tunnel` | Start a Cloudflare quick tunnel and print a QR code (`npm run panel` does this by default) |
| `--local-link` | With `--tunnel`, also print a sign-in link for this Mac |
| `--port <n>` | Port to listen on (default 7777) |
| `--socket <name>` | Mirror an isolated tmux server (`tmux -L <name>`) instead of your default one |
| `--rotate-token` | Make a new access token, which signs out every device |
| `--host <addr>` | Address to bind (default `127.0.0.1`). Anything else exposes terminal control to your network. |

Pass flags after `--`, for example `npm run panel -- --port 7800`. To skip the setup steps, `npm start` and `npm run tunnel` run the server alone, without and with a tunnel.

## Party mode images and sounds
In party view, **Style** picks a sprite and a border for each of Claude, Codex, agy and shells, and **Radio** plays background music made up in the browser. Images replace the built-in art, and a file named after an agent (`codex-dance.gif`, `claude.png`, `agy.webp`, `shell.gif`) goes to that agent. Sound files replace the air horns, except those named `radio*`, which become radio tracks. Codex and agy reactions come from reading their screens; agy's has not been checked against a live session.

**Edit** gives a square the Claude, Codex or agy logo, or a sticker: an image named `sticker-…` in `memes/`. Stickers also orbit the squares in party mode.

Drop files into `memes/` at the repo root and reload the app. No rebuild or restart. They're served only to signed-in devices and are gitignored. [`memes/README.md`](memes/README.md) lists the file types and limits.

## Optional: Claude Code hooks
```bash
npm run hooks:install                   # add the hooks
npm run hooks:install -- --dry-run      # print the resulting settings.json, change nothing
npm run hooks:install -- --uninstall    # remove them
```
The installer adds a hook for `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop` and `SessionEnd` to `~/.claude/settings.json`. It backs the file up first and keeps the five newest backups. Claude Code then reports when a turn starts and ends and when it's waiting for you, so the status is right even when the screen is ambiguous.

The hook script only talks to a Unix socket in `~/.config/claudetrol/`, and only when Claudetrol is running. It never uses the network. With `jq` installed it passes on only the event's name, the session id and the message; without it, everything Claude Code gives the hook, prompts included. It always exits successfully, so it can't block or break Claude. Re-run the installer after pulling changes to `hooks/`.

## Several Macs on one page
You can show the panes of your other Macs in the same panel, labelled by Mac. It works like pairing over Bluetooth: they meet once on the same network, and stay connected on different ones afterwards.

1. Run `npm run panel` on both Macs, on the same Wi-Fi.
2. On both, open **Devices** and choose **Add a Mac**.
3. On the Mac you want to use as your panel, pick the other one. Both show the same six digits.
4. Tap **It matches** there and **Allow** on the other Mac.

- **It goes one way:** the Mac where you picked the other one shows its panes. For both directions, add from each side.
- **Allow only your own Macs.** The other Mac can then see this Mac's terminals and type into them. Either side can undo it under **Devices**, at once.
- **Both Macs need the tunnel,** which `npm run panel` opens. A Mac that restarts gets a new address and tells the others. If both restart while they're on different networks, neither knows where the other went: put them on the same network once, and they find each other without pairing again.
- **It doesn't find the other Mac?** macOS asks once whether your terminal app may find devices on the local network. Turn it on in System Settings → Privacy & Security → Local Network, then restart Claudetrol. Guest and office Wi-Fi often keeps devices apart; a phone hotspot works.

<details>
<summary>By hand, without a tunnel</summary>

On the other Mac, start the server so that it can be reached, and read its token:

```bash
npm run panel -- --local --host 0.0.0.0      # prints a warning: anyone on the network with the token can type into its terminals
cat ~/.config/claudetrol/token
```

On the Mac you use as your panel, add it and restart the server:

```bash
npm run peer -- add air http://<air-name>.local:7777 <token>
npm run panel
```

`npm run peer -- list` and `remove <name>` manage the list. This link is plain http, so only use it on a network you trust.
</details>

## Files between your devices

Browse the files on each Mac from the panel, pick some and send them to another Mac or to your iPhone. Agents can fetch a file from your other Mac when it isn't on theirs. The bytes go straight over your local network with the [LocalSend](https://localsend.org) protocol, never through the tunnel, so both devices must be on the same network.

It is off until you turn it on. On each Mac:

```bash
npm run files -- enable       # opens LocalSend's port (53317) on your network
npm run files:install         # optional: lets agents find and fetch files (a command, a Claude Code skill, a line in ~/.claude/AGENTS.md)
```

Then restart Claudetrol and tap the folder button. Run `files:install` again after pulling changes, since agents use an installed copy. Copying between Macs needs them added (above) and on the same network; to also let another Mac (and its agents) read files from the hub, run `npm run peer -- share air on` on the hub and restart it. `npm run files -- status` shows the settings, and `disable` turns sharing off after a restart.

- **What is shared:** your home folder. Never shown, sent or found:
  - hidden files and folders (names starting with a dot, such as `.ssh` and `.env`), and `~/Library`;
  - key and certificate files (`.pem`, `.p12`, `.kdbx`, `.tfstate` and the like, `id_rsa`, a private `.key`; Keynote decks are fine);
  - names that look like secrets, such as `credentials.json`, `secrets.yaml`, `passwords.docx` or `recovery-codes.txt`, including backups and copies of them;
  - links that lead to any of these, or outside your home folder.

  This goes by name, so it can't catch everything: a password in `notes.txt` is shared like any other file.
- **Where files land:** `~/claudetrol-inbox/<device>/`, under the **Received** button. Nothing is ever overwritten, and only received files can be deleted from the panel.
- **Folders:** `node_modules`, `__pycache__`, links and protected files inside a folder are left out. One transfer holds at most 4000 files.
- **Space:** received files may use 20 GB, and 10 GB of the disk is always kept free. Change that with `npm run files -- limit <GB>` and `keep-free <GB>`. A transfer that doesn't fit is refused before it starts.
- **iPhone:** install the LocalSend app, leave its PIN off, and keep it open; the phone then shows up under "Send to…" on the hub. Sending from the phone to a Mac asks you in the panel first. **Always accept** skips that for this device from then on; `npm run files -- forget <name>` on that Mac undoes it. After you decline, the same device has to wait 30 seconds, longer if it happens again.
- **"Can't reach it" or no nearby devices?** macOS asks once whether your terminal app may find devices on the local network. Turn it on in System Settings → Privacy & Security → Local Network, then restart Claudetrol. If you use the macOS firewall, allow incoming connections for `node`.

## Security
Signing in gives the phone the power to type into your terminals, which amounts to a shell on your Mac. Claudetrol is built around that:
- The server listens on `127.0.0.1` only. The tunnel is the only way in from outside.
- The tunnel URL is random, but treat it as public. Everything except the static app needs a session. Sessions come from a one-time sign-in code (the QR code, then a tap on **Sign in**, so a link preview can't use it up) or the access token in `~/.config/claudetrol/token`. A sign-in on this Mac also needs a key kept by the browser, because its cookie alone reaches every local port.
- Another Mac can only be added while **Add a Mac** is open on both, on the same network, after someone has compared six digits on the two screens. Only then does this Mac listen on your network. Linked Macs prove who they are with a key that is never sent.
- Wrong codes, tokens and cookies are rate limited: 10 failures a minute per IP.
- Cookies are HttpOnly and SameSite=Lax. WebSocket upgrades must come from the same origin. Requests for unknown hosts are refused, and every response carries a strict Content Security Policy.
- The Devices screen lists everything that is signed in. Removing a device there cuts it off at once. `--rotate-token` signs out every device.
- Control characters are stripped from typed text, and terminal hyperlinks are shown as plain text.

The design went through a security review, in [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md). Known limitations and how to report a vulnerability are in [`SECURITY.md`](SECURITY.md).

## Development
```bash
npm run dev:server     # server with reload (add `-- --socket ct-test` for an isolated tmux)
npm run dev:web        # Vite on :5173, proxying to the server on :7777
npm test               # server and web tests; integration tests use their own tmux server
npm run typecheck
```
[`AGENTS.md`](AGENTS.md) has the repo layout, the safe end-to-end test recipe and the rules for coding agents working in this repo. [`docs/PROTOCOL.md`](docs/PROTOCOL.md) and [`shared/src/protocol.ts`](shared/src/protocol.ts) define the WebSocket protocol.

## License
[MIT](LICENSE)

Claudetrol is an independent project. It isn't affiliated with or endorsed by Anthropic. Claude is a trademark of Anthropic.
