# Security

Claudetrol lets a signed-in phone type into your terminals, so a hole in it can amount to a shell on your Mac. Reports are welcome.

## Reporting a vulnerability
Please report it privately: on GitHub, open the repo's **Security** tab and choose **Report a vulnerability**. Don't open a public issue for it. Include the steps to reproduce it and what an attacker gains.

Only the latest commit on `main` is supported.

## What's protected, and against whom
- **Main threat:** someone on the internet who knows or guesses the `*.trycloudflare.com` URL, but has no sign-in code, token or session.
- **Also considered:** web pages and programs on other ports of the same Mac, other user accounts and sandboxed apps on it, and files an agent can write in the repo.
- **With file sharing on, or while "Add a Mac" is open:** also anyone on the same local network.
- **Out of scope:** anyone who already has your session cookie, your access token (`~/.config/claudetrol/token`) or your macOS account. They can type into your terminals by design.

The [README](README.md#security) summarizes the defenses. The full review is in [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md): findings F1–F115, how each was tested, and how each was fixed and checked. Rounds 1 and 2 cover the code up to commit `5b5de33`. Round 3 (2026-12-08) covers `692075c`, which added the status colors and the layout view. Round 4 (2026-12-27) covers file sharing and multiple Macs. Its fixes were re-checked by the reviewers, apart from a few listed in §9.1 of that document, and file sharing hasn't been tried on real devices. Round 5 (2026-12-28) covers the sign-in on this Mac and the Sign in button. Round 6 (2026-12-28) covers the Devices screen and adding Macs.

## Known limitations
None of these lets a remote attacker in without a sign-in.
- **File sharing (off by default) opens a port on your local network** (53317, or the next free one; LocalSend over TLS). Anyone on that network can connect and ask to send you files. Nothing is accepted without a tap in the panel, except transfers between your own Macs that the panel or an agent started, and devices you chose to always accept. "Always accept" trusts the device's certificate, whatever name it uses later; `npm run files -- forget <name>` undoes it.
- **Someone on your network with several addresses can get in the way of file sharing:** keep others from connecting, keep incoming requests on your screen, push your phone off the device list, or keep a large offer from an unknown device waiting. None of that gets a file accepted or opens your files to them, and the panel keeps working. But any device can call itself "iPhone": whatever you send to an impostor goes to it. (F52–F54, F69)
- **With file sharing on, a signed-in phone can browse and copy your home folder** between your devices, minus hidden files, `~/Library` and files whose names look like keys or credentials. That filter is a best effort that goes by name: a password in `notes.txt` is shared like any other file, and so is a hard link to a hidden file, under its new name. (F47)
- **"Agents can only look and fetch" is a limit of the `claudetrol-files` command, not a sandbox.** Any program running as you can read the access token, sign in, and send or delete like the app.
- **A Mac you share with** (`npm run peer -- share <name> on`) can read what the filter above allows, and can have this Mac send any of it to any address, not only to itself. Each such send is logged in the server's terminal but isn't shown in the transfer list, and turning sharing off doesn't stop one that's already running; restarting the server does. (F63)
- **A Mac you allowed under "Add a Mac" can see and type into this Mac's terminals, from any network, until you remove it.** That amounts to a shell here, for whoever controls that Mac. It can't sign in or remove devices on the Devices screen, it isn't shown the other Macs in your panel, and it gets no access in the other direction. But a shell here can read this Mac's link keys and access token, so somebody determined can go further. With file sharing on, it can also browse and fetch what the filter above allows. A Mac added by hand with `npm run peer` works with this Mac's access token, which can do everything.
- **The six digits are what protects adding a Mac.** Any device on your network can ask while the screen is open, under any name, so a request that says "studio" proves nothing. Tap **Allow** only if the other Mac shows the same code at that moment. While the screen is open (5 minutes at most), this Mac also announces its name on the network and listens on one extra port. Anyone on that network can make an attempt fail, but not succeed. (F108)
- **Linked Macs send a small packet to the local network** every 30 seconds while they can't reach each other. It's encrypted and says nothing about you, but its presence shows that Claudetrol runs here.
- **Any signed-in device can sign in more devices, and sign others out,** from the Devices screen. It can already type into your terminals, so this adds nothing it couldn't do there. Signing a device out also ends the links it made, but not the devices that already used one: after losing a phone, check that list, or restart with `--rotate-token`, which signs out everything.
- **Force-killing the server (SIGKILL) leaves `cloudflared` running,** so the tunnel's address keeps pointing at the port. Stop that `cloudflared` yourself.
- **The cookie from a sign-in on this Mac** reaches every local port, because cookies ignore ports. On its own it can't open your terminals: that also takes a key that only the app's own origin holds. It can still read the files in `memes/`. After you stop the Vite dev server, whatever serves its port next can read the key stored there, so sign out first. (F18, F103)
- **Bidirectional-text control characters** are removed, or shown as `<U+202E>` in session names. Right-to-left letters themselves can still reorder the text around them. (F28, F38)
- **Red alerts are read from the screen.** Text that a tool or Claude prints on an idle Claude pane, such as `API Error: 503`, can turn its card red. Open the pane before acting on one. (F33)
- **The layout view keeps a few things in the browser after sign-out:** which view you picked, the symbols and border styles you gave panes, and the tmux targets they're attached to, which include session names. (F34)
- **Pane symbols can move after a tmux server restart.** A symbol is tied to the pane's position and id, and ids start over when tmux restarts. (F35)
- **Very large output is cut.** Scrollback says when older lines were left out. A live screen over 4 MiB keeps only its newest lines, with no note in the app. (F20)
