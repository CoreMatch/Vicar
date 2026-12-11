#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' 'Usage: scripts/deploy-production.sh [--check|--apply]'
  printf '%s\n' 'Set VICAR_DEPLOY_SSH to override root@www.lan. SSH keys are used by default.'
  printf '%s\n' 'Set SSHPASS to use sshpass. Set ARMORIAL_CORE_DIR to override the sibling Core checkout.'
}

mode="${1:---check}"
case "$mode" in
  --help|-h) usage; exit 0 ;;
  --check|--apply) [[ $# -le 1 ]] || { usage >&2; exit 2; } ;;
  *) usage >&2; exit 2 ;;
esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
target="${VICAR_DEPLOY_SSH:-root@www.lan}"
transport=(ssh -o StrictHostKeyChecking=yes -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
if [[ -n "${SSHPASS:-}" ]]; then
  transport=(sshpass -e "${transport[@]}" -o NumberOfPasswordPrompts=1)
else
  transport+=(-o BatchMode=yes)
fi

if [[ "$mode" == --check ]]; then
  "${transport[@]}" -- "$target" '/www/server/panel/pyenv/bin/python - --check' < "$root/scripts/deploy-production.py"
  exit
fi

core="${ARMORIAL_CORE_DIR:-$root/../hrpauth/Armorial-Core}"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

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
