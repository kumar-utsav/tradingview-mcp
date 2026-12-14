#!/bin/zsh
# The default executes on the active tab's connected account, including live accounts.
set -eu
task_root="${0:A:h:h}"
task_node="${TV_ORDER_NODE:-}"
if [[ -z "$task_node" ]]; then
  task_node="$(command -v node || true)"
fi
if [[ -z "$task_node" ]]; then
  task_nodes=("$HOME"/.nvm/versions/node/*/bin/node(Nom))
  task_node="${task_nodes[1]:-}"
fi
if [[ ! -x "$task_node" ]]; then
  print -u2 'Node.js was not found. Install Node.js or set TV_ORDER_NODE to its executable path.'
  exit 1
fi
if (( $# == 0 )); then
  if status_out="$("$task_node" "$task_root/scripts/order-buttons.mjs" status 2>/dev/null)" && [[ "$status_out" == *'"mode": "auto"'* ]]; then
    print 'TradingView always-on order shortcuts are already running:'
    print "$status_out"
    exit 0
  fi
  set -- --auto
fi
print 'TradingView order shortcuts: orders go to the active tab'\''s connected account. Live accounts use real money.'
exec "$task_node" "$task_root/scripts/order-buttons.mjs" start "$@"
