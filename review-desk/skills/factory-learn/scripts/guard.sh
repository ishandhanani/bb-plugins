#!/bin/bash
# PreToolUse hook for a replay reviewer: local git only. The answers to a replay are on the pull request's page, so
# everything that reads it is refused, and so are builds and the network. Listing other pull requests is allowed: the
# review prompt asks for it (gh pr list --search <path>), and the replayed one is merged, so it is not in the list.
# Reads the hook's JSON on stdin; exit 2 refuses the command.
input=$(cat)
cmd=$(printf '%s' "$input" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("tool_input",{}).get("command",""))' 2>/dev/null) || cmd=$input
rest=$(printf '%s' "$cmd" | sed -E 's/(^|[;&(`[:space:]])gh[[:space:]]+(pr[[:space:]]+list|search[[:space:]]+prs)([[:space:]]|$)/\1listed-prs\3/g')
# Only at the start of a command: a git grep for "cargo doc" is a search, not a build.
if printf '%s' "$rest" | grep -Eq '(^|[;&(`[:space:]])(gh|cargo[[:space:]]+(test|build|check|doc|clippy|run|rustc|bench)|mci|maturin|curl|wget|mssh|git[[:space:]]+(fetch|push|pull|ls-remote|clone))([[:space:]]|$)'; then
  echo 'Offline replay: local git only (gh pr list --search is allowed).' >&2
  exit 2
fi
