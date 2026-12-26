#!/bin/bash
# Chirograph status line wrapper.
# 1. Records this session's context-window usage (documented statusLine payload) to
#    ~/.chirograph/ctx/<session_id>.json for the app's session header.
# 2. Prints context use first ("Context 39% of 1M used", as Codex and Grok show in their own footers),
#    then the user's original status line, unchanged.
# Never fails the status line: recording errors are ignored.

DIR="${CHIROGRAPH_HOME:-$HOME/.chirograph}/ctx"
payload=$(cat)

{
  mkdir -p "$DIR"
  sid=$(printf '%s' "$payload" | /usr/bin/jq -r '.session_id // empty')
  if [ -n "$sid" ] && [[ "$sid" =~ ^[0-9a-f-]{36}$ ]]; then
    printf '%s' "$payload" | /usr/bin/jq -c --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{
      ts: $ts,
      used_percentage: .context_window.used_percentage,
      remaining_percentage: .context_window.remaining_percentage,
      context_window_size: .context_window.context_window_size,
      total_input_tokens: .context_window.total_input_tokens,
      model: (.model.display_name // .model.id // null)
    }' > "$DIR/$sid.json.tmp" && mv -f "$DIR/$sid.json.tmp" "$DIR/$sid.json"
  fi
} 2>/dev/null

# --- context use, in Claude's own footer: the session header shows it only as a warning past 80% ---
ctx=$(printf '%s' "$payload" | /usr/bin/jq -r '.context_window as $c | if ($c.used_percentage // null) == null then empty
  else "Context \($c.used_percentage | round)% of \(if ($c.context_window_size // 0) >= 1000000 then "\(($c.context_window_size / 1000000 * 10 | round) / 10)M" else "\(($c.context_window_size // 0) / 1000 | round)k" end) used" end' 2>/dev/null)
[ -n "$ctx" ] && printf "%s · " "$ctx"

# --- original status line (from ~/.claude/settings.json before 16 Dec 2026; GovEVA segment removed 23 Dec 2026) ---
# status-line.txt is written by getriff 1.1.12 and later; dm-status.txt is the fallback until then.
RIFF_DIR="$HOME/.riff/keys/app.getriff.org"
printf "getriff: %s" "$( (cat "$RIFF_DIR/status-line.txt" || cat "$RIFF_DIR/dm-status.txt") 2>/dev/null | sed "s/^riff: //")"
