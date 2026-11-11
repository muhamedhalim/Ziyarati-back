#!/usr/bin/env bash
# Workflow supply-chain lint (Phase 4 / T-403, audit finding F-29).
#
#   1. every third-party `uses:` is pinned to a 40-hex commit SHA (local ./ and docker:// are exempt)
#   2. every workflow declares a top-level `permissions:` block (least privilege by default)
#   3. no `pull_request_target` trigger (runs with secrets against fork code)
#   4. the Dockerfile base image is pinned by digest
#
#   bash scripts/ci/check-workflow-security.sh              # checks .github/workflows + Dockerfile
#   bash scripts/ci/check-workflow-security.sh --self-test
set -euo pipefail

check_dir() { # $1 = workflows dir, $2 = Dockerfile
  local dir="$1" docker="$2" rc=0 f
  shopt -s nullglob
  for f in "$dir"/*.yml "$dir"/*.yaml; do
    while IFS= read -r line; do
      echo "UNPINNED action in $f: $line"; rc=1
    done < <(grep -nE '^\s*-?\s*uses:\s*[^./ ]' "$f" | grep -vE 'uses:\s*(docker://|\./)' | grep -vE '@[0-9a-f]{40}(\s|$)' || true)
    if ! grep -qE '^permissions:' "$f"; then
      echo "MISSING top-level permissions: in $f"; rc=1
    fi
    if grep -qE '^\s*pull_request_target\s*:?' "$f"; then
      echo "pull_request_target is not allowed: $f"; rc=1
    fi
  done
  if [ -f "$docker" ] && ! grep -qE '^ARG NODE_IMAGE=[^ ]+@sha256:[0-9a-f]{64}\s*$' "$docker"; then
    echo "Dockerfile NODE_IMAGE is not pinned by @sha256 digest"; rc=1
  fi
  return $rc
}

self_test() {
  local t; t="$(mktemp -d)"; trap 'rm -rf "$t"' RETURN
  mkdir -p "$t/good" "$t/bad"
  local sha=0123456789abcdef0123456789abcdef01234567
  printf 'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@%s # v4\n      - uses: ./.github/workflows/x.yml\n' "$sha" >"$t/good/a.yml"
  printf 'ARG NODE_IMAGE=node:24@sha256:%064d\n' 0 >"$t/Dockerfile.good"
  check_dir "$t/good" "$t/Dockerfile.good" || { echo "SELF-TEST FAIL: good fixture rejected"; return 1; }
  printf 'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n' >"$t/bad/tag.yml"
  ! check_dir "$t/bad" "$t/Dockerfile.good" >/dev/null || { echo "SELF-TEST FAIL: tag pin accepted"; return 1; }
  rm -f "$t/bad/tag.yml"
  printf 'jobs:\n  a:\n    steps:\n      - run: echo\n' >"$t/bad/noperm.yml"
  ! check_dir "$t/bad" "$t/Dockerfile.good" >/dev/null || { echo "SELF-TEST FAIL: missing permissions accepted"; return 1; }
  rm -f "$t/bad/noperm.yml"
  printf 'on:\n  pull_request_target:\npermissions:\n  contents: read\n' >"$t/bad/prt.yml"
  ! check_dir "$t/bad" "$t/Dockerfile.good" >/dev/null || { echo "SELF-TEST FAIL: pull_request_target accepted"; return 1; }
  rm -f "$t/bad/prt.yml"
  printf 'ARG NODE_IMAGE=node:24.22.1-alpine3.23\n' >"$t/Dockerfile.bad"
  ! check_dir "$t/good" "$t/Dockerfile.bad" >/dev/null || { echo "SELF-TEST FAIL: unpinned image accepted"; return 1; }
  echo "workflow-security self-test passed"
}

if [ "${1:-}" = "--self-test" ]; then self_test; exit $?; fi
cd "$(git rev-parse --show-toplevel)"
if check_dir .github/workflows Dockerfile; then echo "workflow security: OK"; else exit 1; fi
