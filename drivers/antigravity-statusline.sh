#!/bin/bash
# Antigravity's translator (D-019): its hooks don't report a permission prompt or Esc, but the payload it sends its
# status line does. Turns two documented fields into events for chirograph-hook, then prints the usual status line.
#   tool_confirmation_pending: true   waiting for the user  -> StatusLine / waiting -> permission
#   agent_state: "idle"               stopped without Stop  -> StatusLine / idle    -> interrupt
# Set as statusLine.command in ~/.gemini/antigravity-cli/settings.json. Never fails or delays the status line.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
HOOKS="$HERE/../hooks"
HOME_DIR="${CHIROGRAPH_HOME:-$HOME/.chirograph}"
payload=$(cat)

IFS=$'\t' read -r sid state pending < <(printf '%s' "$payload" | /usr/bin/jq -r \
  '[.conversation_id // .session_id // "-", .agent_state // "-", (.tool_confirmation_pending == true)] | @tsv' 2>/dev/null)
if [[ "$sid" =~ ^[0-9a-f-]{36}$ ]]; then
  status="$HOME_DIR/status/$sid.json" seen="$HOME_DIR/ctx/$sid.state"
  mkdir -p "$HOME_DIR/ctx" 2>/dev/null; printf '%s' "$state" 2>/dev/null > "$seen"
  move() { /usr/bin/jq -r '"\(.who)/\(.reason)"' "$status"; }
  send() {
    printf '%s' "$payload" | /usr/bin/jq -c --arg s "$1" --arg sid "$sid" \
      '{hookEventName: "StatusLine", conversationId: $sid, cwd, transcriptPath: .transcript_path, chirographState: $s}' \
      | "$HOOKS/chirograph-hook" --driver antigravity
  }
  # Detached, with none of the status line's own output held open: the agent waits for that to close.
  (
    now=$(move)
    if [ "$pending" = true ]; then
      case "$now" in agent/*) send waiting ;; esac
    elif [ "$state" = idle ]; then
      # A turn that ends normally also goes idle: give its Stop two seconds to arrive before calling this an interrupt.
      case "$now" in agent/*|me/permission)
        sleep 2; [ "$(cat "$seen")" = idle ] && [ "$(move)" = "$now" ] && send idle ;;
      esac
    fi
  ) </dev/null >/dev/null 2>&1 &
fi

printf '%s' "$payload" | "$HOOKS/statusline.sh"
