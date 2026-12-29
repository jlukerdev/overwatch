#!/usr/bin/env bash
# Starts a built server image through docker/compose.yml with a throwaway key and volume, checks what
# must be true of every image, and removes all of it. CI runs it on the amd64 image, and a release on
# the published image, on both CPUs.
#
#   docker/smoke-test.sh <image>
set -euo pipefail

image=${1:?usage: docker/smoke-test.sh <image>}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)

export OVERWATCH_IMAGE=$image
export OVERWATCH_HOSTS=localhost
export OVERWATCH_HTTPS_PORT=${OVERWATCH_HTTPS_PORT:-18443}
export OVERWATCH_KEY_PATH=$work/overwatch_key
origin=https://localhost:$OVERWATCH_HTTPS_PORT

# --env-file: a developer's own docker/.env must not reach this.
compose() { docker compose --env-file /dev/null -f "$here/compose.yml" -p overwatch-dev-smoke "$@"; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo '--- server log ---'
    # Without the setup code: it is printed at first start, and CI logs are public.
    compose logs --no-color 2>&1 | sed -E 's/[2-9A-Z]{4}-[2-9A-Z]{4}/****-****/g' || true
  fi
  compose down --volumes --timeout 5 >/dev/null 2>&1 || true
  rm -rf "$work" 2>/dev/null || sudo rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }
# -k: the certificate comes from the server's own new authority.
http_status() { curl -ks -o /dev/null -w '%{http_code}' --max-time 5 "$@"; }

# The documented commands, ownership included.
(umask 077; set -C; head -c 32 /dev/urandom | base64 > "$OVERWATCH_KEY_PATH")
if [ "$(uname)" = Linux ] && [ "$(id -u)" != 1000 ]; then
  chmod 711 "$work"
  sudo chown 1000 "$OVERWATCH_KEY_PATH"
fi

compose up --detach --no-build --wait --wait-timeout 60 || fail 'did not become healthy'
ok 'healthy'

code=$(http_status "$origin/healthz") || true
[ "$code" = 200 ] || fail "/healthz answered $code"
ok '/healthz answers'

code=$(http_status -X POST -H "Origin: $origin" -H 'Content-Type: application/json' \
  --data '{"channel":"vp:app/state"}' "$origin/api/call") || true
[ "$code" = 401 ] || fail "/api/call without pairing answered $code, not 401"
ok '/api/call refuses an unpaired browser'

uid=$(compose exec -T overwatch id -u)
[ "$uid" != 0 ] || fail 'the server runs as root'
ok "runs as uid $uid"

if compose exec -T overwatch sh -c 'touch /app/x' 2>/dev/null; then fail '/app is writable'; fi
ok 'the program files are read-only'

# Survives a new container (an update), which must also not need the first one's files.
before=$(compose exec -T overwatch sh -c 'ls -A /data | sort')
[ -n "$before" ] || fail '/data is empty after start'
compose up --detach --no-build --force-recreate --wait --wait-timeout 60 || fail 'did not restart'
after=$(compose exec -T overwatch sh -c 'ls -A /data | sort')
missing=$(comm -23 <(echo "$before") <(echo "$after"))
[ -z "$missing" ] || fail "lost from /data by a new container: $missing"
ok '/data is kept by a new container'

id=$(compose ps --quiet overwatch)
start=$(date +%s)
compose stop --timeout 30 >/dev/null 2>&1
took=$(($(date +%s) - start))
[ "$took" -le 10 ] || fail "took ${took}s to stop"
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$id")
[ "$exit_code" = 0 ] || fail "stopped with exit code $exit_code"
ok "stopped in ${took}s"
