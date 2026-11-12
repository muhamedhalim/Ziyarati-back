#!/usr/bin/env bash
# Pull a container image with a bounded retry.
#
# Why: `docker run` pulls implicitly and fails on the first registry hiccup. CI run #207 lost a whole
# e2e shard to "Head registry-1.docker.io ... auth.docker.io/token: context deadline exceeded" while the
# other five shards pulled the same image. A transient registry/network stall is not a test result, so
# retry it - but only the pull, only a few times, and still fail (non-zero) if the image never arrives.
#
# Usage: pull-image.sh <image> [attempts=4] [delay-seconds=10]
# Test seam: DOCKER_BIN (default `docker`, may be a command plus arguments), as in wait-for-redis.sh.
set -u
image="${1:?usage: pull-image.sh <image> [attempts] [delay-seconds]}"
attempts="${2:-4}"
delay="${3:-10}"
read -r -a DOCKER <<<"${DOCKER_BIN:-docker}"

for ((i = 1; i <= attempts; i++)); do
  if "${DOCKER[@]}" pull "${image}"; then
    exit 0
  fi
  if ((i < attempts)); then
    echo "::warning::pull of ${image} failed (attempt ${i}/${attempts}); retrying in $((delay * i))s"
    sleep "$((delay * i))"
  fi
done
echo "::error::could not pull ${image} after ${attempts} attempts"
exit 1
