#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: scripts/deploy-production.sh [--check|--apply|--apply-vicar]'
  printf '%s\n' 'Set VICAR_DEPLOY_SSH to override root@www.lan.'
  printf '%s\n' 'SSH can prompt for a password at a terminal. In CI, use an SSH key or set SSHPASS for sshpass.'
  printf '%s\n' 'Set ARMORIAL_CORE_DIR to override the Core checkout in the HA workspace.'
  printf '%s\n' 'Go Vicar builds require a Linux amd64 runner with Go and a C compiler.'
}

mode="${1:---check}"
case "$mode" in
  --help|-h) usage; exit 0 ;;
  --check|--apply|--apply-vicar) [[ $# -le 1 ]] || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${VICAR_DEPLOY_SSH:-root@www.lan}"
work="$(mktemp -d /tmp/vicar-deploy.XXXXXX)"
shared_socket="${VICAR_DEPLOY_CONTROL_PATH:-}"
socket="${shared_socket:-$work/ssh}"
transport=(ssh -S "$socket" -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
cleanup() {
  if [[ -z "$shared_socket" && -S "$socket" ]]; then
    "${transport[@]}" -O exit -- "$target" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
if [[ -n "$shared_socket" ]]; then
  if ! "${transport[@]}" -O check -- "$target" >/dev/null 2>&1; then
    printf '%s\n' 'The shared production SSH connection is unavailable.' >&2
    exit 1
  fi
else
  connect=("${transport[@]}" -M -N -f)
  if [[ -n "${SSHPASS:-}" ]]; then
    command -v sshpass >/dev/null || { printf '%s\n' 'SSHPASS is set, but sshpass is unavailable.' >&2; exit 2; }
    connect=(sshpass -e "${connect[@]}" -o NumberOfPasswordPrompts=1)
  elif [[ ! -t 0 && ! -t 2 ]]; then
    connect+=(-o BatchMode=yes)
  fi
  if ! "${connect[@]}" -- "$target"; then
    printf '%s\n' 'SSH connection failed before building. Use a terminal for password login or configure an SSH key or SSHPASS for CI.' >&2
    exit 1
  fi
fi
transport+=(-o BatchMode=yes)

"${transport[@]}" -- "$target" '/www/server/panel/pyenv/bin/python - --check' < "$root/scripts/deploy-production.py"
[[ "$mode" != --check ]] || exit 0

core_default="$root/../hrpauth/Armorial-Core"
if [[ ! -d "$core_default" && -d "$root/../../HA/hrpauth/Armorial-Core" ]]; then
  core_default="$root/../../HA/hrpauth/Armorial-Core"
fi
core="${ARMORIAL_CORE_DIR:-$core_default}"

# Package only versions already published to the corresponding upstream branches.
git -C "$root" fetch --quiet origin main
git -C "$root" rev-parse FETCH_HEAD > "$work/vicar-revision"
mkdir "$work/source" "$work/bin"
git -C "$root" archive "$(cat "$work/vicar-revision")" scripts/deploy-production.py |
  tar -xf - -C "$work/source"

members=(bin source vicar-sdk.tar.gz vicar-revision ha-revision mc-revision bridge-revision)
if [[ "$mode" == --apply ]]; then
  git -C "$core" fetch --quiet origin main
  git -C "$core" rev-parse FETCH_HEAD > "$work/core-revision"
  git ls-remote --exit-code https://github.com/CoreMatch/Armorial-WebUI.git refs/heads/104 |
    cut -f1 > "$work/webui-revision"
  mkdir "$work/core-source"
  git -C "$core" archive "$(cat "$work/core-revision")" | tar -xf - -C "$work/core-source"
  (
    cd "$work/core-source"
    go test ./...
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' -o "$work/Armorial" .
  )
  members+=(Armorial core-revision webui-revision)
fi

for selection in 'Vicar-Armorial ha' 'Vicar-MC mc' 'Vicar-QQ bridge'; do
  read -r repo role <<< "$selection"
  checkout="$work/$repo"
  git clone --quiet --no-tags --depth=1 --branch main "https://github.com/CoreMatch/$repo.git" "$checkout"
  git -C "$checkout" rev-parse HEAD > "$work/$role-revision"
  package="./cmd/vicar-$role"
  if [[ "$role" == bridge ]]; then package=./cmd/vicar-qq; fi
  (
    cd "$checkout"
    go test ./...
    CGO_ENABLED=1 GOOS=linux GOARCH=amd64 go build -mod=readonly -trimpath -tags netgo,osusergo \
      -ldflags='-s -w' -o "$work/bin/$role" "$package"
  )
done

tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
  -czf "$work/vicar-sdk.tar.gz" -C "$work/Vicar-Armorial" manifest.json src
tar -C "$work" -cf - "${members[@]}" |
  "${transport[@]}" -- "$target" "MODE=$mode" '
    set -eu
    staging=$(mktemp -d)
    trap '\''rm -rf -- "$staging"'\'' EXIT
    tar -xf - -C "$staging"
    /www/server/panel/pyenv/bin/python "$staging/source/scripts/deploy-production.py" "$MODE" "$staging"
  '
