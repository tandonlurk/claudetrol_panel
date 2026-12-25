# Security

Claudetrol lets a signed-in phone type into your terminals, so a hole in it can amount to a shell on your Mac. Reports are welcome.

## Reporting a vulnerability
Please report it privately: on GitHub, open the repo's **Security** tab and choose **Report a vulnerability**. Don't open a public issue for it. Include the steps to reproduce it and what an attacker gains.

Only the latest commit on `main` is supported.

## What's protected, and against whom
- **Main threat:** someone on the internet who knows or guesses the `*.trycloudflare.com` URL, but has no sign-in code, token or session.
- **Also considered:** web pages and programs on other ports of the same Mac, other user accounts and sandboxed apps on it, and files an agent can write in the repo.
- **Out of scope:** anyone who already has your session cookie, your access token (`~/.config/claudetrol/token`) or your macOS account. They can type into your terminals by design.

The [README](README.md#security) summarizes the defenses. The full review is in [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md): findings F1–F39, how each was tested, and how each was fixed and checked. Rounds 1 and 2 cover the code up to commit `5b5de33`. Round 3 (2026-12-08) covers `692075c`, which added the status colors and the layout view.

## Known limitations
None of these lets a remote attacker in without a sign-in.
- **File sharing (off by default) has not had the security review above.** Turned on, it adds a port on your local network (53317, LocalSend over TLS). Anyone on that network can connect and ask to send you files; nothing is accepted without a tap in the panel, unless the sender's certificate is one you chose to always accept. Received names are cleaned, and files are saved without execute permission.
- **With file sharing on, a signed-in phone can browse and copy your home folder** between your devices, minus hidden files, `~/Library` and files whose names look like keys or credentials. That filter goes by name: a password in `notes.txt` is shared like any other file. Agents can copy files from your other Macs to the one they run on. A peer can read the hub's files only after `npm run peer -- share <name> on`.
- **The cookie from a sign-in on this Mac** reaches every local port, because cookies ignore ports. A program listening on another local port could replay it. Sessions signed in on the Mac end after 1 hour idle or 12 hours, and with `--tunnel` the Mac's sign-in link is printed only with `--local-link`. Phones aren't affected. (F18)
- **Bidirectional-text control characters** are removed, or shown as `<U+202E>` in session names. Right-to-left letters themselves can still reorder the text around them. (F28, F38)
- **Red alerts are read from the screen.** Text that a tool or Claude prints on an idle Claude pane, such as `API Error: 503`, can turn its card red. Open the pane before acting on one. (F33)
- **The layout view keeps a few things in the browser after sign-out:** which view you picked, the symbols and border styles you gave panes, and the tmux targets they're attached to, which include session names. (F34)
- **Pane symbols can move after a tmux server restart.** A symbol is tied to the pane's position and id, and ids start over when tmux restarts. (F35)
- **Very long scrollback** can be cut short without saying so, and a single very large screen isn't capped. (F20)
- **tmux older than 3.0** isn't refused at startup, though it isn't supported. (§7.1)
