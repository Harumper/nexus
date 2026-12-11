#!/bin/sh
# Project rule (CLAUDE.md): no commit message carries a Co-Authored-By trailer
# (a `Co-Authored-By:` line).
# One check, two callers:
#   --file <msg-file>        the commit-msg hook (scripts/git-hooks/commit-msg)
#   --range <rev-list args>  the CI job commit-message-check (the commits of a push)
# Comment lines and everything below git's scissors line are ignored, as git
# drops them from the message.
set -eu

hits_in() { # stdin: a message; stdout: offending lines, numbered
  # a TRAILER line (`Co-Authored-By: …`, any case, leading blanks); mentioning
  # the word in prose (e.g. this rule's own commit subject) is fine
  sed -e '/^# -* >8 -*$/,$d' -e '/^#/d' | grep -i -n -E '^[[:space:]]*co-authored-by[[:space:]]*:' || true
}

case "${1:-}" in
  --file)
    [ $# -eq 2 ] || { echo "usage: $0 --file <commit-msg-file>" >&2; exit 2; }
    hits="$(hits_in < "$2")"
    if [ -n "$hits" ]; then
      echo "Commit refused: the message carries a Co-Authored-By trailer (project rule, CLAUDE.md):" >&2
      echo "$hits" >&2
      exit 1
    fi
    ;;
  --range)
    shift
    [ $# -ge 1 ] || { echo "usage: $0 --range <git rev-list arguments>" >&2; exit 2; }
    bad=0
    n=0
    for c in $(git rev-list "$@"); do
      n=$((n + 1))
      hits="$(git log -1 --format=%B "$c" | hits_in)"
      if [ -n "$hits" ]; then
        echo "$(git log -1 --format='%h %s' "$c"): Co-Authored-By trailer" >&2
        bad=1
      fi
    done
    [ "$bad" = 0 ] || { echo "Refused: remove the Co-Authored-By trailers (git commit --amend / reword), then push again." >&2; exit 1; }
    echo "$n commit message(s) checked: no Co-Authored-By trailer."
    ;;
  *)
    echo "usage: $0 --file <commit-msg-file> | --range <git rev-list arguments>" >&2
    exit 2
    ;;
esac
