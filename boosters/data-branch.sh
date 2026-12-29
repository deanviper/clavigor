#!/usr/bin/env bash
# The bot's memory lives on its own branch, "boosters-data", so nothing needs a server or a database.
#   data-branch.sh open    put that branch's files in ./data (an empty folder the very first time)
#   data-branch.sh save "message"    commit and push what changed
set -euo pipefail
BRANCH="${DATA_BRANCH:-boosters-data}"

case "${1:-}" in
  open)
    rc=0; git ls-remote --exit-code --heads origin "$BRANCH" >/dev/null || rc=$?
    if [ "$rc" = 0 ]; then
      git fetch --quiet --depth=1 origin "$BRANCH"
      git worktree add --quiet -B "$BRANCH" data FETCH_HEAD
    elif [ "$rc" = 2 ]; then
      # No such branch yet: the first run.
      git worktree add --quiet --detach data
      git -C data checkout --quiet --orphan "$BRANCH"
      git -C data rm -rfq .
    else
      echo "Could not ask GitHub for the data branch" >&2; exit "$rc"   # never start from zero because of a network error
    fi
    ;;
  save)
    git -C data add -A
    if git -C data diff --cached --quiet; then echo "Nothing changed"; exit 0; fi
    git -C data -c user.name="boosters-bot" -c user.email="boosters-bot@users.noreply.github.com" commit --quiet -m "${2:-update}"
    git -C data push --quiet origin "HEAD:$BRANCH"   # fails, and keeps both versions, if someone else wrote in between
    ;;
  *) echo "usage: data-branch.sh open|save" >&2; exit 2 ;;
esac
