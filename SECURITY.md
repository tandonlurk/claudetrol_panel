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
- **The cookie from a sign-in on this Mac** reaches every local port, because cookies ignore ports. A program listening on another local port could replay it. Sessions signed in on the Mac end after 1 hour idle or 12 hours, and with `--tunnel` the Mac's sign-in link is printed only with `--local-link`. Phones aren't affected. (F18)
- **Bidirectional-text control characters** in pane titles, directory names, tmux session names or terminal output can make text display in a misleading order. (F28, F38)
- **Red alerts are read from the screen.** Text that a tool or Claude prints on an idle Claude pane, such as `API Error: 503`, can turn its card red. Open the pane before acting on one. (F33)
- **The layout view keeps a few things in the browser after sign-out:** which view you picked, the symbols and border styles you gave panes, and the tmux targets they're attached to, which include session names. (F34)
- **Pane symbols follow the tmux position** (`session:window.pane`), not the pane itself, so after panes are closed, moved or renumbered, a symbol can show up on a different pane. (F35)
- **In a zoomed tmux window** the layout view draws the panes' squares on top of each other. A tap opens the pane drawn on top. (F36)
- **Very long scrollback** can be cut short without saying so, and a single very large screen isn't capped. (F20)
- **tmux older than 3.0** isn't refused at startup, though it isn't supported. (§7.1)
