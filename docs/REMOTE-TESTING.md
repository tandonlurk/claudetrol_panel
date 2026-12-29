# Remote testing checklist

## Updating a running server

> [!WARNING]
> **Do this while sitting at the Mac.** A restart signs every device out and gives the tunnel a new address. Signing in also works differently now and hasn't been tried on a real phone.

- [ ] In the Claudetrol folder, `npm run build`. Build first: a new server with the old app can't sign in on this Mac.
- [ ] Stop the old server (`Ctrl-C` in its window), then `caffeinate -is npm run tunnel`. See the note on a lingering tunnel under [File sharing](#file-sharing).
- [ ] If you use the hooks, `npm run hooks:install`: Claude Code runs the installed copy of the script.
- [ ] Scan the new QR code and tap **Sign in**.
- [ ] Update your other Macs too.

## Before you start (at the Mac)
- [ ] Plugged in, lid open. `pgrep -lf caffeinate` shows a running hold.
- [ ] Optional, for better status colors: `npm run hooks:install` (`-- --dry-run` previews it).
- [ ] In a new tmux window (`Ctrl-b c`):
  ```bash
  cd ~/dev/claudetrol_panel && npm run build && caffeinate -is npm run tunnel
  ```

## Phone, on cellular (Wi-Fi off)
- [ ] Scan the QR code and tap **Sign in**. Use a Safari tab, not a home-screen icon.
- [ ] Dashboard lists every pane. Claude panes show a status; the Codex pane shows as a normal pane.
- [ ] In a shell pane, send `echo hello`.
- [ ] In a Claude pane, send a prompt: the card turns green, then idle.
- [ ] Trigger a permission prompt: the card turns yellow and the phone signals it. Answer it.
- [ ] Switch modes on a Claude pane, then switch back.
- [ ] Layout view: tap a square. Give a pane a symbol; it also shows in the pane view.
- [ ] Zoom a tmux window (`Ctrl-b z`): the layout view shows a grid without overlaps.
- [ ] Lock the phone for 5 minutes, unlock: it reconnects.
- [ ] Devices (top right): the phone is listed as an iPhone under "This device", and the Mac under "Also signed in".
- [ ] Sign out there. Does it work, or show "That didn't work: Server answered HTTP 403"?
- [ ] Sign in again: scan the code on the Mac's setup page (`npm run panel` opens it) and tap **Sign in**. The page says "✓ iPhone connected" and shows a new code.

## iPad
- [ ] On the phone: Devices → **Connect a phone or tablet**. Scan that code with the iPad and tap **Sign in**. It is listed as an iPad, not a Mac.
- [ ] Remove the iPad from the phone: it shows "Signed out" at once. Sign it in again.
- [ ] Portrait and landscape: the pane view shows more than one pane when there's room.

## Two Macs
- [ ] `npm run panel` on both, same Wi-Fi. Open **Devices → Add a Mac** on both: each lists the other. If not, check the Local Network permission.
- [ ] Pick one. The six digits match on both screens. **It matches** on one, **Allow** on the other: its panes appear, without a restart.
- [ ] Open one of its panes and send `echo hello`.
- [ ] Try once with **Don't allow**, and once letting it run out: nothing is added, and both screens say why.
- [ ] Put one Mac on the phone's hotspot. Its panes come back by themselves.
- [ ] Restart Claudetrol on that Mac: its panes come back within a minute, at the new address.
- [ ] Restart it on both while they're apart: the panel says to put them on the same network. Do that: they reconnect without pairing.
- [ ] Remove it on one side: it's gone from the other too.

## Recovery
- [ ] At the Mac, `pkill -f 'cloudflared tunnel'` (this stops every cloudflared tunnel on the Mac). The server should restart it and print a new QR code. The setup page says that it's trying again, then shows the new code by itself.
- [ ] Don't send `^C` to the server's own pane from the phone: it stops the server.

## File sharing

> [!WARNING]
> **Do this while sitting at the Mac.** The server has to be restarted to run the new code, and if it doesn't come back you lose your way in from outside. Stopping a server that runs older code can leave its tunnel up for about 30 seconds: wait, and check that `pgrep -lf 'cloudflared tunnel'` no longer lists it, before going on.

### Set up
- [ ] Get this version of the code onto both Macs.
- [ ] On each Mac, in the Claudetrol folder:
  ```bash
  npm run files -- enable
  npm run files:install
  npm run files -- status
  ```
- [ ] On the other Mac (called `air` here; see "Several Macs on one page" in the [README](../README.md)): `npm start -- --host 0.0.0.0`.
- [ ] On the hub, unless the peer is already listed: `npm run peer -- add air http://<air-name>.local:7777 <token>`.
- [ ] On the hub: stop the old server (`Ctrl-C` in its window), then `npm run build && caffeinate -is npm run tunnel`. The startup lines include `Files: on, receiving on port …`.
- [ ] Scan the new QR code and tap **Sign in**. Install LocalSend on the iPhone, leave its PIN off, and put phone and Macs on the same Wi-Fi.

### macOS permission
- [ ] If macOS asks whether your terminal app may find devices on the local network, allow it (System Settings → Privacy & Security → Local Network), on both Macs, then restart Claudetrol.
- [ ] With the macOS firewall on, allow incoming connections for `node`.
- [ ] Open LocalSend on the phone, then the folder button in the panel. The phone is listed under "Send to…", and LocalSend lists the Mac. If not, look in the server's terminal for "couldn't announce to nearby devices".

### iPhone to Mac
Keep the panel open on the Mac or an iPad for the first few, so LocalSend can stay in front on the phone.
- [ ] Send a photo to the Mac. The panel asks, naming the phone and its address. **Accept**. The file is under **Received** and in `~/claudetrol-inbox/`.
- [ ] Send again and **Decline**: LocalSend says it was rejected. Sending again at once is refused without asking; after 30 seconds it asks again. **Accept** that one, which resets the wait.
- [ ] Send and don't answer: the request goes away after 60 seconds. Wait another 30 before the next step.
- [ ] Send and **Always accept**. The next send arrives without asking. Then `npm run files -- forget <name>` (`status` lists the names): it asks again.
- [ ] Send about 100 photos at once: all of them arrive.
- [ ] Accept a request on the phone itself, switching from LocalSend to Safari within 60 seconds. Note whether the transfer survives.

### Mac to iPhone
- [ ] Pick a file, **Send to…**, the phone, **Send**. Accept it in LocalSend.
- [ ] Decline one on the phone: the panel shows it failed.
- [ ] With the send sheet open, switch to LocalSend and back: the selection and the sheet are still there.

### The two Macs
- [ ] Send a file and a folder from the hub to `air`, and from `air` to the hub. No one is asked to accept.
- [ ] Send from the iPhone to `air`: the request also shows in the hub's panel, and Accept works from there.
- [ ] In a tmux pane on the hub: `~/.config/claudetrol/claudetrol-files find <name>`, then `get air:~/<path>`.
- [ ] `npm run peer -- share air on`, restart the hub, and run `find` and `get` from a tmux pane on `air`. Then `share air off`: they stop working.

### Cancel, size and space
- [ ] Cancel from the panel while it waits for the phone to accept, and during a transfer.
- [ ] Cancel on the phone while receiving, and while sending. No partial file is left under `~/claudetrol-inbox/.partial/`.
- [ ] Send a file of a few GB between the Macs, and one from the phone. Progress moves, the panes stay responsive, and locking the phone doesn't stop a Mac-to-Mac transfer.
- [ ] `npm run files -- limit 1`, send something over 1 GB to that Mac: refused before it starts. Then `limit 20` (or your old value).

### Last
- [ ] In a Safari tab, **Devices → Sign out**. Note whether it works or shows "That didn't work: Server answered HTTP 403", and add the result to `AGENTS.md`.
- [ ] Does the tunnel keep its address when the Mac sleeps for 10 minutes, and when it changes Wi-Fi? Note both.

## Still undecided
- A usage-limit dialog shows as yellow "needs input". Should the label name the limit?
- Should Sign out also clear the saved pane symbols? (F34)
