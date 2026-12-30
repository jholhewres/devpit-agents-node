import { fakeBin } from "./fake-bin.ts";

/**
 * A fake `claude` for tests: records its argv, stdin and MCP config under $FAKE_CLAUDE_LOG,
 * then answers by $FAKE_CLAUDE_MODE: ok (default), sleep, tool (one call of the node's own, that takes a second), garbage, fail, nomcp, burst,
 * extra (a server nobody gave it), badresult (a result the protocol refuses as is), mail (a call of a connection's tool),
 * deaf (as sleep, but only a kill ends it),
 * compact (compacts its conversation, then reads mail for a second), early (exits before reading its input),
 * unreachable (its API cannot be reached, for the first $FAKE_CLAUDE_DOWN runs, after a call with $FAKE_CLAUDE_USED),
 * bare (a later CLI, whose `-p` reads no subscription login unless told to) or nologin (one that never does).
 * With $FAKE_CLAUDE_COMPACTS_UNTIL, a `/compact` lasts until that file is there.
 * A `--resume` of $FAKE_CLAUDE_MISSING answers as the CLI does for a conversation it cannot
 * find; every run appends its argv to $FAKE_CLAUDE_LOG.calls.
 */
export function fakeClaude(dir: string): Promise<string> {
  return fakeBin(
    dir,
    "claude",
    `log="\${FAKE_CLAUDE_LOG:-/dev/null}"
printf '%s\\n' "$@" > "$log.argv"
printf '%s\n' "$*" >> "$log.calls"
[ "$1" = "auth" ] || printf '%s' "\${CLAUDE_CONFIG_DIR:-}" > "$log.dir"
[ "$1" = "-p" ] && printf '%s %s' "\${CLAUDE_CODE_SIMPLE:-}" "\${CLAUDE_CODE_SAFE_MODE:-}" > "$log.modes"
resume=""
prev=""; for a in "$@"; do
  [ "$prev" = "--resume" ] && resume="$a"
  [ "$prev" = "--mcp-config" ] && cp "$a" "$log.mcp.json" 2>/dev/null
  [ "$prev" = "--settings" ] && cp "$a" "$log.settings" 2>/dev/null
  [ "$prev" = "--append-system-prompt-file" ] && cp "$a" "$log.prompt" 2>/dev/null
  prev="$a"
done
mode="\${FAKE_CLAUDE_MODE:-ok}"
if [ "$1" = "-p" ] && [ -n "\${FAKE_NANOBOT_ANSWERS:-}" ]; then
  # A NanoBot's run: answers the next line of that file, or sleeps when there is none.
  n=$(($(cat "$log.runs" 2>/dev/null || echo 0) + 1)); echo "$n" > "$log.runs"
  cat > "$log.stdin.$n"
  prev=""; for a in "$@"; do
    [ "$prev" = "--system-prompt-file" ] && cp "$a" "$log.prompt"
    [ "$prev" = "--mcp-config" ] && cp "$a" "$log.mcp.json"
    prev="$a"
  done
  pwd > "$log.cwd"; ls -A > "$log.files"
  echo '{"type":"system","subtype":"init","session_id":"nb","permissionMode":"dontAsk","tools":['"\${FAKE_NANOBOT_TOOLS:-}"'],"'"\${FAKE_NANOBOT_SERVERS_AS:-mcp_servers}"'":['"\${FAKE_NANOBOT_SERVERS:-}"']}'
  answer=$(sed -n "\${n}p" "$FAKE_NANOBOT_ANSWERS")
  if [ -z "$answer" ]; then sleep 30 & echo $! > "$log.child"; : > "$log.ready"; wait $!; exit 1; fi
  printf '%s\n' "$answer"
  exit 0
fi
if [ "$1" = "--version" ]; then echo "2.1.345 (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ]; then echo '{"loggedIn":'"\${FAKE_CLAUDE_LOGGED_IN:-true}"'}'; exit 0; fi
if [ "$1" = "--settings" ] && [ "$3" = "mcp" ]; then echo 'No MCP servers configured.'; exit 0; fi
if [ "$1" = "mcp" ]; then echo 'github: npx secret-arg - ✔ Connected'; exit 0; fi
if [ "$2" = "/compact" ]; then
  if [ "$mode" = "sleep" ]; then : > "$log.ready"; sleep 30 & wait $!; fi
  if [ -n "\${FAKE_CLAUDE_COMPACTS_UNTIL:-}" ]; then
    echo $$ > "$log.compacting"
    until [ -e "$FAKE_CLAUDE_COMPACTS_UNTIL" ]; do sleep 0.05; done
    : > "$log.compacted"
  fi
  echo '{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual"}}'; exit 0
fi
if [ "$mode" = "early" ]; then exit 3; fi
pwd > "$log.cwd"
cat > "$log.stdin"
if [ -n "$resume" ] && [ "$resume" = "\${FAKE_CLAUDE_MISSING:-}" ]; then
  missing() {
    echo '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"'"$resume"'","errors":["No conversation found with session ID: '"$resume"'"]}'
    echo "No conversation found with session ID: $resume" >&2
    exit 1
  }
  # In sleep mode it answers only when stopped, so a cancel always comes first.
  if [ "$mode" = "sleep" ]; then trap missing TERM; : > "$log.ready"; sleep 30 & wait $!; fi
  missing
fi
if [ "$mode" = "extra" ]; then
  echo '{"type":"system","subtype":"init","session_id":"cli-sess-1","permissionMode":"dontAsk","tools":["mcp__devpit__agents_list"],"mcp_servers":[{"name":"devpit","status":"connected"},{"name":"plugin:docs:same","status":"connected"}]}'
  sleep 30
fi
echo '{"type":"system","subtype":"init","session_id":"'"\${FAKE_CLAUDE_SESSION:-cli-sess-1}"'","model":"claude-test","permissionMode":"dontAsk","tools":["mcp__devpit__agents_list"],"mcp_servers":[{"name":"devpit","status":"connected"}]}'
[ "$mode" = "bare" ] && [ "\${CLAUDE_CODE_SIMPLE:-}" != "0" ] && mode=nologin
case "$mode" in
  nologin)
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Not logged in · Please run /login"}]},"error":"authentication_failed"}'
    echo '{"type":"result","subtype":"success","is_error":true,"num_turns":1,"api_error":"no_credential","result":"Not logged in · Please run /login","session_id":"cli-sess-1"}'; exit 1;;
  sleep) echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"wait"}}}'; sleep 30;;
  deaf) trap '' TERM; echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"wait"}}}'; sleep 30; sleep 30;;
  tool)
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"mcp__devpit__agents_list","input":{}}]}}'
    url=$(grep -o 'http://127[^"]*/mcp' "$log.mcp.json" | head -1); auth=$(grep -o 'Bearer [^"]*' "$log.mcp.json" | head -1)
    curl -s -m 1 -o /dev/null -H "Authorization: $auth" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \\
      -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"agents_list","arguments":{},"_meta":{"claudecode/toolUseId":"tu1"}}}' "$url" &
    sleep 1
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":[{"type":"text","text":"[]"}],"is_error":false}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"cli-sess-1","usage":{"input_tokens":1,"output_tokens":1}}';;
  compact)
    echo '{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":150000}}'
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"mcp__composio__GMAIL_FETCH","input":{}}]}}'
    sleep 1
    echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"cli-sess-1","usage":{"input_tokens":1,"output_tokens":1}}';;
  mail)
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"mcp__composio__GMAIL_FETCH","input":{"query":"private question"}}]}}'
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":[{"type":"text","text":"private mail"}],"is_error":false}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"cli-sess-1","usage":{"input_tokens":1,"output_tokens":1}}';;
  garbage)
    echo 'not json at all'
    echo '{"type":"assistant","message":"oops"}'
    echo '[1,2,3]'
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"survived"}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"survived","session_id":"cli-sess-1","usage":{"input_tokens":1,"output_tokens":1}}';;
  badresult) printf '%s\\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"line one\\u0007\\nline two","session_id":"not a valid id!"}'; exit 1;;
  unreachable)
    [ "$(grep -c '^-p' "$log.calls")" -le "\${FAKE_CLAUDE_DOWN:-1}" ] || { echo '{"type":"result","subtype":"success","is_error":false,"result":"Back","session_id":"cli-sess-1"}'; exit 0; }
    [ -z "\${FAKE_CLAUDE_USED:-}" ] || echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"mcp__devpit__agents_list","input":{}}]}}'
    echo '{"type":"result","subtype":"success","is_error":true,"result":"API Error: Can'"'"'t reach the API server (EAI_AGAIN)","session_id":"cli-sess-1"}'; exit 1;;
  fail) echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom","session_id":"cli-sess-1"}'; exit 1;;
  limit) echo '{"type":"result","subtype":"success","is_error":true,"result":"You'"'"'ve hit your session limit","session_id":"cli-sess-1"}'; exit 1;;
  nomcp) echo '{"type":"system","subtype":"init","session_id":"cli-sess-1","permissionMode":"dontAsk","tools":[],"mcp_servers":[{"name":"devpit","status":"failed"}]}'; sleep 30;;
  burst)
    i=0
    while [ $i -lt 500 ]; do
      echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"ab"}}}'
      i=$((i+1))
    done
    echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"cli-sess-1","usage":{"input_tokens":1,"output_tokens":1}}';;
  *)
    echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}}'
    echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}}'
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"mcp__devpit__agents_list","input":{}}]}}'
    echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":[{"type":"text","text":"[]"}],"is_error":false}]}}'
    echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}]}}'
    echo '{"type":"result","subtype":"success","is_error":false,"result":"Hello","session_id":"'"\${FAKE_CLAUDE_SESSION:-cli-sess-1}"'","total_cost_usd":0.001,"usage":{"input_tokens":10,"output_tokens":2}}';;
esac`,
  );
}
