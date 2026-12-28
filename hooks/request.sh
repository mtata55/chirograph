# Sourced by chirograph-open and chirograph-run: hands a request to the app, from inside an agent's sandbox too.
# Codex's sandbox allows writes to /tmp but not ~/.chirograph, and blocks `ps`. So requests go to a drop folder in
# /tmp (the app drains this private directory), and the sender is named by
# its process ancestors, plus its session id (`session_env` in the driver) for when `ps` is refused.
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

drop_dir() { echo "${CHIROGRAPH_DROP:-/tmp/chirograph-$UID}"; }   # where requests go and answers come back

new_token() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 16; }

await_answer() {   # await_answer <token> <seconds>: prints the app's answer (JSON), or nothing if none came
  local f n
  f="$(drop_dir)/reply-$1.json"
  for ((n = 0; n < $2 * 10; n++)); do
    if [ -f "$f" ]; then cat "$f"; rm -f "$f"; return 0; fi
    sleep 0.1
  done
  return 1
}

send_request() {   # send_request <name> <json object>
  local dir pids=("$PPID") sids=() p=$PPID v ts
  dir=$(drop_dir)
  mkdir -p -m 700 "$dir" || return 1
  # /tmp is shared: use the folder only if it's really ours.
  if [ -L "$dir" ] || [ ! -O "$dir" ]; then echo "refused: $dir isn't owned by you" >&2; return 1; fi
  for _ in 1 2 3 4 5 6 7 8; do
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ') || true
    [ -n "$p" ] && [ "$p" -gt 1 ] || break; pids+=("$p")
  done
  for v in $(/usr/bin/jq -r '.session_env // empty' "$here"/../drivers/*.json); do
    if [[ "${!v}" =~ ^[A-Za-z0-9_-]{1,80}$ ]]; then sids+=("\"${!v}\""); fi
  done
  ts=$(python3 -c 'import time; print(int(time.time()*1000))') || return 1
  local tmp
  tmp=$(mktemp "$dir/$1-$ts-XXXXXXXX") || return 1
  /usr/bin/jq -n --argjson r "$2" --argjson ts "$ts" --argjson pids "[$(IFS=,; echo "${pids[*]}")]" --argjson sids "[$(IFS=,; echo "${sids[*]}")]" \
    '$r + {pids: $pids, sids: $sids, ts: $ts}' > "$tmp" && mv "$tmp" "$tmp.json"
}
