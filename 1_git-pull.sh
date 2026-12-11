#!/bin/bash

set -euo pipefail

# Run from anywhere, this acts on this checkout: from another directory it used to
# work on whatever repository (or module) was there — and the pull/push scripts, whose
# failed "source gittoken" did not stop them, pushed that repository here.
cd "$(dirname "$(readlink -f "$0")")"

set -o allexport
# ./ — a bare name is looked up along PATH first.
source ./gittoken
set +o allexport

# As root, pull as the owner of this checkout (the service user on the server): root's
# umask 077 made every rewritten file root-only, and the build, run by the service user,
# then "could not find" those files.
as_owner=()
owner="$(stat -c %U .)"
if [ "$(id -u)" = 0 ] && [ "$owner" != root ] && [ "$owner" != UNKNOWN ]; then
  home="$(getent passwd "$owner" | cut -d: -f6)"
  # HOME — otherwise git reads root's ~/.gitconfig and stops on "Permission denied".
  as_owner=(runuser -u "$owner" -- env HOME="${home:-/nonexistent}")
  # Earlier pulls as root left root-owned files and directories behind (in .git/objects first of
  # all): the owner cannot write there — "insufficient permission for adding an object". Hand them
  # back. Not touched: node_modules and the local files with credentials, whose owner is set on purpose.
  find . \( -path ./node_modules -o -path ./config.ini -o -path ./gittoken -o -path ./.mcp.json \) -prune \
    -o ! -user "$owner" -exec chown -h "$owner" {} +
  echo "git pull as $owner"
fi

"${as_owner[@]}" git pull  https://barlone:${GITTOKEN}@github.com/barlone/ruleaks-foottracker.git
       