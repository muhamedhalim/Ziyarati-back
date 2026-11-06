#!/usr/bin/env bash
# Fails when a tracked text file still contains git merge-conflict markers.
#
# Why: merge commit 7192b72 was pushed to master with unresolved conflict markers in 449 files,
# including package.json, and nothing in CI looked for them. The build was broken and nobody was
# told by a gate (audit finding W1). This is the cheap, deterministic backstop.
#
#   bash scripts/ci/check-merge-markers.sh            # checks the current tree
#   bash scripts/ci/check-merge-markers.sh --self-test
#
# Only the two unambiguous markers are matched. A lone "=======" is NOT flagged: it is a valid
# setext heading in Markdown and appears in diff fixtures. A real conflict always has both ends.
# Binary files are skipped (git grep -I). CRLF files are handled ([[:space:]] covers the CR).
set -euo pipefail

# Built at runtime so this file does not match its own pattern.
OPEN="$(printf '%0.s<' 1 2 3 4 5 6 7)"
CLOSE="$(printf '%0.s>' 1 2 3 4 5 6 7)"
PATTERN="^(${OPEN}|${CLOSE})([[:space:]]|\$)"

# Reviewed exceptions: fixtures that must contain markers on purpose. Add a path only with a reason.
EXCLUDES=(
  ':(exclude)scripts/ci/check-merge-markers.sh'
)

find_offenders() {
  git grep -I -l -E "$PATTERN" -- . "${EXCLUDES[@]}" || true
}

if [[ "${1:-}" == "--self-test" ]]; then
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  git -C "$tmp" init -q
  mkdir -p "$tmp/src"
  printf 'a\n%s HEAD\nb\n=======\nc\n%s feature\n' "$OPEN" "$CLOSE" > "$tmp/src/conflicted.ts"
  printf 'a\r\n%s HEAD\r\nb\r\n' "$OPEN" > "$tmp/src/crlf.ts"
  printf '%s\n' "$CLOSE" > "$tmp/src/bare-end.ts"
  printf 'Title\n=======\ntext\n' > "$tmp/README.md"                      # setext heading: must NOT match
  printf 'const s = "%s";\n' "$OPEN" > "$tmp/src/inline.ts"                # not at line start: must NOT match
  printf '%s\n' "$OPEN-and-more" > "$tmp/src/no-space.ts"               # marker glued to text: must NOT match
  git -C "$tmp" add -A
  got="$(cd "$tmp" && find_offenders | sort | tr '\n' ' ')"
  want="src/bare-end.ts src/conflicted.ts src/crlf.ts "
  if [[ "$got" == "$want" ]]; then echo "self-test OK"; exit 0; fi
  echo "self-test FAILED: got '$got' want '$want'" >&2; exit 1
fi

offenders="$(find_offenders)"
if [[ -n "$offenders" ]]; then
  echo "::error::Unresolved merge-conflict markers are committed:" >&2
  printf '  %s\n' $offenders >&2
  echo "Resolve the conflicts, do not commit the markers. List lines: git grep -nE '${PATTERN}'" >&2
  exit 1
fi
echo "No merge-conflict markers are tracked."
