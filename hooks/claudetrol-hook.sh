#!/bin/sh
# Claudetrol hook for Claude Code. `npm run hooks:install` installs a read-only copy of this file into
# the config dir; re-run it after changing this file.
# Forwards the hook JSON from stdin to the local Claudetrol server, tagged with $TMUX_PANE.
# It must never block or fail Claude: it always consumes stdin, posts in the background and exits 0.
#
# The server listens on a Unix socket in the private config dir, one per tmux server:
# hook-<name>.sock, where <name> is the basename of the tmux socket in $TMUX ("default" unless tmux -L
# was used). When Claudetrol isn't running there is no listener, so nothing is sent anywhere, and the
# endpoint is never on the TCP port that cloudflared forwards.

if [ -z "${TMUX_PANE:-}" ] || [ -z "${TMUX:-}" ]; then
  cat >/dev/null 2>&1
  exit 0
fi

body=$(cat 2>/dev/null)

case "$TMUX_PANE" in
  %*[!0-9]* | % ) exit 0 ;;
  %[0-9]*) ;;
  *) exit 0 ;;
esac

# $TMUX is "<socket path>,<server pid>,<session index>".
tmux_socket=${TMUX%%,*}
name=${tmux_socket##*/}
case "$name" in
  '' | *[!A-Za-z0-9_.-]*) exit 0 ;;
esac

DIR="${CLAUDETROL_CONFIG_DIR:-$HOME/.config/claudetrol}"
SOCK="$DIR/hook-$name.sock"
[ -S "$SOCK" ] || exit 0
[ -r "$DIR/hook-secret" ] || exit 0
secret=$(tr -d ' \t\r\n' < "$DIR/hook-secret" 2>/dev/null)
case "$secret" in
  '' | *[!0-9a-fA-F]*) exit 0 ;;
esac

# Only the fields the server reads go on, so prompts and paths stay here. Without jq, or if it fails or prints
# nothing, the body goes as it came: hooks must keep working. The secret goes in through a curl config on fd 3,
# so it never shows up in `ps` output.
(
  trimmed=$(printf '%s' "$body" | jq -c '{hook_event_name, session_id, message}') && [ -n "$trimmed" ] && body=$trimmed
  printf '%s' "$body" | curl -q -s -m 1 --noproxy '*' --unix-socket "$SOCK" -X POST "http://localhost/api/hook" \
    -H 'content-type: application/json' \
    -H "x-tmux-pane: $TMUX_PANE" \
    -K /dev/fd/3 \
    --data-binary @- 3<<CFG
header = "x-claudetrol-secret: $secret"
CFG
) </dev/null >/dev/null 2>&1 &

exit 0
