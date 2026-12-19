#!/usr/bin/env bash
# Workflow supply-chain lint (Phase 4 / T-403, audit finding F-29).
#
#   1. every third-party `uses:` is pinned to a 40-hex commit SHA (local ./ and docker:// are exempt)
#   2. every workflow declares a top-level `permissions:` block (least privilege by default)
#   3. no `pull_request_target` trigger (runs with secrets against fork code)
#   4. the Dockerfile base image is pinned by digest
#   5. every scanner container (aquasec/trivy, gitleaks/gitleaks) is pinned by @sha256 digest — these run with the
#      workspace mounted, and in March 2026 re-pointed Trivy tags ran credential-stealing code (specs/024 F11)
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
    # Each scanner image reference on its own (a line may hold more than one), so one pinned reference cannot hide
    # an unpinned one next to it.
    while IFS= read -r ref; do
      echo "UNPINNED scanner image in $f (needs @sha256:<digest>): $ref"; rc=1
    done < <(grep -noE '(aquasec/trivy|gitleaks/gitleaks):[^[:space:]"'"'"'\\]+' "$f" | grep -vE '@sha256:[0-9a-f]{64}$' || true)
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
  local dg; dg="$(printf '%064d' 0)"
  printf 'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: docker run -v "$PWD:/src" aquasec/trivy:0.57.1@sha256:%s config .\n      - run: image="ghcr.io/gitleaks/gitleaks:v8.21.2@sha256:%s"\n' "$dg" "$dg" >"$t/good/scan.yml"
  check_dir "$t/good" "$t/Dockerfile.good" || { echo "SELF-TEST FAIL: digest-pinned scanner images rejected"; return 1; }
  printf 'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: docker run -v "$PWD:/src" aquasec/trivy:0.57.1 config .\n' >"$t/bad/trivy.yml"
  ! check_dir "$t/bad" "$t/Dockerfile.good" >/dev/null || { echo "SELF-TEST FAIL: tag-pinned trivy image accepted"; return 1; }
  rm -f "$t/bad/trivy.yml"
  printf 'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: image="ghcr.io/gitleaks/gitleaks:v8.21.2"\n' >"$t/bad/gitleaks.yml"
  ! check_dir "$t/bad" "$t/Dockerfile.good" >/dev/null || { echo "SELF-TEST FAIL: tag-pinned gitleaks image accepted"; return 1; }
  rm -f "$t/bad/gitleaks.yml"
  printf 'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: echo aquasec/trivy:1@sha256:%s aquasec/trivy:0.57.1\n' "$dg" >"$t/bad/mixed.yml"
  ! check_dir "$t/bad" "$t/Dockerfile.good" >/dev/null || { echo "SELF-TEST FAIL: unpinned image hidden by a pinned one on the same line"; return 1; }
  rm -f "$t/bad/mixed.yml"
  printf 'ARG NODE_IMAGE=node:24.22.1-alpine3.23\n' >"$t/Dockerfile.bad"
  ! check_dir "$t/good" "$t/Dockerfile.bad" >/dev/null || { echo "SELF-TEST FAIL: unpinned image accepted"; return 1; }
  echo "workflow-security self-test passed"
}

if [ "${1:-}" = "--self-test" ]; then self_test; exit $?; fi
cd "$(git rev-parse --show-toplevel)"
if check_dir .github/workflows Dockerfile; then echo "workflow security: OK"; else exit 1; fi
