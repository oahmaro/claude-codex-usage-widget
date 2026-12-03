#!/bin/bash
# The native app may launch with a short PATH. Find Node in the usual Mac
# install locations, then the newest nvm version, and run fetch.mjs beside this
# script. Codex is spawned by that process, so it inherits the same PATH.
#
# CCU_NODE_BIN_DIRS and CCU_NVM_NODE_ROOT override the search roots. The app
# leaves both unset; tests point them at temporary directories.

widget_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 1
fetch="${widget_dir}/fetch.mjs"

bin_dirs="${CCU_NODE_BIN_DIRS:-${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin}"
export PATH="${bin_dirs}:${PATH:-/usr/bin:/bin}"

# v22.14.0 is newer than v22.9.0. Lexical sort gets that pair backwards.
version_newer() {
  local left=${1#v} right=${2#v}
  local IFS=.
  local -a left_parts right_parts
  read -r -a left_parts <<< "$left"
  read -r -a right_parts <<< "$right"
  local i=0 limit=${#left_parts[@]}
  [ "${#right_parts[@]}" -gt "$limit" ] && limit=${#right_parts[@]}
  while [ "$i" -lt "$limit" ]; do
    local left_num=${left_parts[$i]:-0} right_num=${right_parts[$i]:-0}
    left_num=${left_num%%[^0-9]*}
    right_num=${right_num%%[^0-9]*}
    left_num=${left_num:-0}
    right_num=${right_num:-0}
    if [ "$left_num" -gt "$right_num" ]; then return 0; fi
    if [ "$left_num" -lt "$right_num" ]; then return 1; fi
    i=$((i + 1))
  done
  return 1
}

node_bin=""
if command -v node >/dev/null 2>&1; then
  node_bin=$(command -v node)
fi

if [ -z "$node_bin" ]; then
  nvm_root="${CCU_NVM_NODE_ROOT:-${HOME}/.nvm/versions/node}"
  shopt -s nullglob
  for candidate in "$nvm_root"/*/bin/node; do
    [ -x "$candidate" ] || continue
    version=$(basename "$(dirname "$(dirname "$candidate")")")
    if [ -z "$node_bin" ] || version_newer "$version" "$(basename "$(dirname "$(dirname "$node_bin")")")"; then
      node_bin=$candidate
    fi
  done
  shopt -u nullglob
  if [ -n "$node_bin" ]; then
    export PATH="$(dirname "$node_bin"):${PATH}"
  fi
fi

if [ -z "$node_bin" ]; then
  now=$(date +%s)
  printf '%s\n' "{\"generated_at\":${now},\"claude\":{\"ok\":false,\"stale\":false,\"error\":\"node runtime missing\",\"bars\":[]},\"codex\":{\"ok\":false,\"stale\":false,\"error\":\"node runtime missing\",\"bars\":[]},\"token_activity\":null,\"live_sessions\":null,\"spend\":null}"
  exit 0
fi

exec "$node_bin" "$fetch" "$@"
