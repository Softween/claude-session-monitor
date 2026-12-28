#!/bin/bash
# Stages the build in dist/ on the named computers (ssh aliases) and then on this one, each checked before the next:
#   npm run build && npm run smoke && bash scripts/rollout.sh [host ...]
# A computer where something got worse goes back to its previous build by itself, and the rollout stops there.
# Exit: 0 every window runs it and was checked, 1 taken back or not staged, 2 a window has not taken it or could not be
# checked, 3 a window is gone (closed or crashed: the rollout stops there), any other: a computer did not answer (ssh, scp).
set -euo pipefail
cd "$(dirname "$0")/.."
npx --no-install esbuild src/stageCli.ts --bundle --platform=node --format=cjs --outfile=dist/stage.cjs --log-level=warning
there=.cache/claude-session-monitor-stage
late=0
check() { # name, command...
  local name=$1 code=0; shift
  "$@" 2>&1 | sed "s/^/$name: /" || code=${PIPESTATUS[0]}
  [ "$code" = 2 ] && late=2 && return 0
  return "$code"
}
for host in "$@"; do
  ssh -o ConnectTimeout=10 "$host" "mkdir -p $there/dist"
  scp -q package.json "$host:$there/"
  scp -q dist/runtime.js dist/stage.cjs "$host:$there/dist/"
  check "$host" ssh "$host" "export PATH=/opt/homebrew/bin:/usr/local/bin:\$PATH; cd $there && node dist/stage.cjs --verify"
done
check here node dist/stage.cjs --verify
exit "$late"
