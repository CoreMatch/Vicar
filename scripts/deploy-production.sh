#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: scripts/deploy-production.sh [--check|--apply]'
  printf '%s\n' 'Set VICAR_DEPLOY_SSH to override root@www.lan.'
  printf '%s\n' 'SSH can prompt for a password at a terminal. In CI, use an SSH key or set SSHPASS for sshpass.'
  printf '%s\n' 'Set ARMORIAL_CORE_DIR to override the sibling Core checkout.'
}

mode="${1:---check}"
case "$mode" in
  --help|-h) usage; exit 0 ;;
  --check|--apply) [[ $# -le 1 ]] || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${VICAR_DEPLOY_SSH:-root@www.lan}"
work="$(mktemp -d /tmp/vicar-deploy.XXXXXX)"
socket="$work/ssh"
transport=(ssh -S "$socket" -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
cleanup() {
  if [[ -S "$socket" ]]; then
    "${transport[@]}" -O exit -- "$target" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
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
transport+=(-o BatchMode=yes)

"${transport[@]}" -- "$target" '/www/server/panel/pyenv/bin/python - --check' < "$root/scripts/deploy-production.py"
[[ "$mode" == --apply ]] || exit 0

core="${ARMORIAL_CORE_DIR:-$root/../hrpauth/Armorial-Core}"

# Package only versions already published to the corresponding upstream branches.
git -C "$root" fetch --quiet origin main
git -C "$core" fetch --quiet origin main
git -C "$root" rev-parse FETCH_HEAD > "$work/vicar-revision"
git -C "$core" rev-parse FETCH_HEAD > "$work/core-revision"
git ls-remote --exit-code https://github.com/CoreMatch/Armorial-WebUI.git refs/heads/104 |
  cut -f1 > "$work/webui-revision"
git -C "$root" archive --format=tar "$(cat "$work/vicar-revision")" > "$work/vicar.tar"
mkdir "$work/core-source"
git -C "$core" archive "$(cat "$work/core-revision")" | tar -xf - -C "$work/core-source"
(
  cd "$work/core-source"
  go test ./...
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' -o "$work/Armorial" .
)
tar -C "$work" -cf - Armorial vicar.tar vicar-revision core-revision webui-revision |
  "${transport[@]}" -- "$target" '
    set -eu
    staging=$(mktemp -d)
    trap '\''rm -rf -- "$staging"'\'' EXIT
    tar -xf - -C "$staging"
    mkdir "$staging/source"
    tar -xf "$staging/vicar.tar" -C "$staging/source"
    /www/server/panel/pyenv/bin/python "$staging/source/scripts/deploy-production.py" --apply "$staging"
  '
