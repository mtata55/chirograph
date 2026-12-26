#!/bin/bash
# Workbench Phase 0 / spike 1: derive "whose move" from Claude Code hooks.
# Invoked for every hook event. Reads the hook JSON on stdin, writes:
#   ~/.chirograph/status/<session_id>.json   current state (atomic replace)
#   ~/.chirograph/events.jsonl               append-only log (raw-ish payload + derived state)
# Must never block or fail a Claude session: always exits 0, no stdout.

set -u
DIR="${CHIROGRAPH_HOME:-$HOME/.chirograph}"
mkdir -p "$DIR/status" 2>/dev/null || exit 0

payload=$(cat) || exit 0

# Liveness: nearest ancestor process named claude (hooks may run via an intermediate shell).
cpid=""; p=$PPID
for _ in 1 2 3 4; do
  [ -n "$p" ] && [ "$p" -gt 1 ] 2>/dev/null || break
  case "$(ps -o comm= -p "$p" 2>/dev/null)" in *claude*) cpid=$p; break;; esac
  p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
done
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)

# Derive state. who: "agent" | "me" | "ended". reason: why.
derived=$(printf '%s' "$payload" | /usr/bin/jq -c --arg now "$now" '
  . as $p
  | ($p.hook_event_name // "unknown") as $e
  | (if   $e == "UserPromptSubmit"   then {who:"agent", reason:"prompt"}
     elif $e == "PreToolUse"         then {who:"agent", reason:"tool"}
     elif $e == "PostToolUse"        then {who:"agent", reason:"tool_done"}
     elif $e == "PostToolUseFailure" then {who:"agent", reason:"tool_failed"}
     elif $e == "PermissionRequest"  then {who:"me",    reason:"permission"}
     elif $e == "Notification" then
          (if   $p.notification_type == "permission_prompt"  then {who:"me", reason:"permission"}
           elif $p.notification_type == "idle_prompt"        then {who:"me", reason:"idle"}
           elif $p.notification_type == "elicitation_dialog" then {who:"me", reason:"question"}
           else null end)            # auth_success etc: no state change
     elif $e == "Stop"               then {who:"me",    reason:"turn_end"}
     elif $e == "SessionStart"       then {who:"me",    reason:("start:" + ($p.source // "?"))}
     elif $e == "SessionEnd"         then {who:"ended", reason:($p.reason // "end")}
     else null end) as $s
  | {
      ts: $now,
      session_id: $p.session_id,
      event: $e,
      cwd: $p.cwd,
      state: $s,
      # Extract only. Never log tool_response or file contents. For the Phase 2 alarm eval we keep
      # file paths, URLs and the first 200 chars of commands, with obvious secrets redacted.
      detail: ({
        notification_type: $p.notification_type,
        message: ($p.message // null | if . then .[0:160] else null end),
        tool: $p.tool_name,
        path: ($p.tool_input.file_path // $p.tool_input.notebook_path // $p.tool_input.path // null),
        url: ($p.tool_input.url // null | if . then .[0:200] else null end),
        command: ($p.tool_input.command // null | if . then (.[0:200]
          | gsub("(?i)bearer\\s+[^\\s\"'"'"']+"; "Bearer [REDACTED]")
          | gsub("(?i)(?<k>token|apikey|api_key|secret|password|passwd|pwd)(?<s>\"?[ :=]+)(?:\"[^\"]*\"|'"'"'[^'"'"']*'"'"'|[^\\s\"'"'"'&]+)"; "\(.k)\(.s)[REDACTED]")
          | gsub("(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gh[ousr]_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)"; "[REDACTED]")) else null end),
        prompt: ($p.prompt // null | if . then .[0:120] else null end),
        source: $p.source,
        reason: $p.reason,
        stop_hook_active: $p.stop_hook_active,
        transcript_path: $p.transcript_path
      } | with_entries(select(.value != null)))
    }
' 2>/dev/null) || exit 0

[ -n "$derived" ] || exit 0
printf '%s\n' "$derived" >> "$DIR/events.jsonl"

sid=$(printf '%s' "$derived" | /usr/bin/jq -r '.session_id // empty')
[ -n "$sid" ] || exit 0
has_state=$(printf '%s' "$derived" | /usr/bin/jq -r 'if .state then "y" else "n" end')

f="$DIR/status/$sid.json"
prev='{}'
[ -f "$f" ] && prev=$(cat "$f" 2>/dev/null || echo '{}')

# Status file: current state + when it last *changed* (age = time in this state)
# + last event seen (liveness).
printf '%s' "$prev" | /usr/bin/jq -c --argjson d "$derived" --arg hs "$has_state" --arg cpid "$cpid" '
  . as $prev
  | ($d.state // {who: $prev.who, reason: $prev.reason}) as $s
  | {
      session_id: $d.session_id,
      cwd: ($d.cwd // $prev.cwd),
      pid: (if $cpid != "" then ($cpid | tonumber) else $prev.pid end),
      title: ($prev.title // $d.detail.prompt),
      last_prompt: ($d.detail.prompt // $prev.last_prompt),
      last_prompt_at: (if $d.event == "UserPromptSubmit" then $d.ts else $prev.last_prompt_at end),
      who: $s.who,
      reason: $s.reason,
      since: (if $hs == "y" and ($prev.who != $s.who) then $d.ts else ($prev.since // $d.ts) end),
      last_event: $d.event,
      last_event_at: $d.ts,
      transcript_path: ($d.detail.transcript_path // $prev.transcript_path)
    }
' > "$f.tmp" 2>/dev/null && mv -f "$f.tmp" "$f"

# Sessions running inside Chirograph learn how to show the user a file. SessionStart stdout is added to the
# session's context (documented hook behaviour). Only these sessions, so VS Code sessions aren't told about it.
if [ "${TERM_PROGRAM:-}" = "Chirograph" ] && [ "$(printf '%s' "$derived" | /usr/bin/jq -r '.event')" = "SessionStart" ]; then
  echo "This session runs inside Chirograph, a desktop app that shows this terminal beside a file viewer. When the user asks you to open, show or pull up a file for them to read (a memo, a plan, a doc), run: $HOME/Code/chirograph/spikes/hooks/chirograph-open <path> . It opens the file in the viewer next to this session. Don't use \`open\` or \`code\` for that unless the user asks for VS Code or another app."
fi

exit 0
