# Remote testing checklist

## Before you start (at the Mac)
- [ ] Plugged in, lid open. `pgrep -lf caffeinate` shows a running hold.
- [ ] Optional, for better status colors: `npm run hooks:install` (`-- --dry-run` previews it).
- [ ] In a new tmux window (`Ctrl-b c`):
  ```bash
  cd ~/dev/claudetrol_panel && npm run build && caffeinate -is npm run tunnel
  ```

## Phone, on cellular (Wi-Fi off)
- [ ] Scan the QR code. Use a Safari tab, not a home-screen icon.
- [ ] Dashboard lists every pane. Claude panes show a status; the Codex pane shows as a normal pane.
- [ ] In a shell pane, send `echo hello`.
- [ ] In a Claude pane, send a prompt: the card turns green, then idle.
- [ ] Trigger a permission prompt: the card turns yellow and the phone signals it. Answer it.
- [ ] Switch modes on a Claude pane, then switch back.
- [ ] Layout view: tap a square. Give a pane a symbol; it also shows in the pane view.
- [ ] Zoom a tmux window (`Ctrl-b z`): the layout view shows a grid without overlaps.
- [ ] Lock the phone for 5 minutes, unlock: it reconnects.
- [ ] Sign out. Does it work, or show "Couldn't sign out: Server answered HTTP 403"?
- [ ] Sign in again: at the Mac, `kill -USR1 <pid>` and scan the new code.

## iPad
- [ ] `kill -USR1 <pid>` and open the new link (each works once, for 10 minutes).
- [ ] Portrait and landscape: the pane view shows more than one pane when there's room.

## Recovery
- [ ] At the Mac, `pkill -f 'cloudflared tunnel'` (this stops every cloudflared tunnel on the Mac). The server should restart it and print a new QR code.
- [ ] Don't send `^C` to the server's own pane from the phone: it stops the server.

## Still undecided
- A usage-limit dialog shows as yellow "needs input". Should the label name the limit?
- Should Sign out also clear the saved pane symbols? (F34)
