#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 3 ]]; then
  printf 'Usage: %s <new-output-directory> <Vicar-Armorial-checkout> <Vicar-MC-checkout>\n' "$0" >&2
  exit 2
fi

die() { printf '%s\n' "$*" >&2; exit 1; }

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
output_parent="$(cd -- "$(dirname -- "$1")" && pwd -P)"
output="$output_parent/$(basename -- "$1")"
armorial="$(cd -- "$2" && pwd -P)"
mc="$(cd -- "$3" && pwd -P)"
[[ ! -e "$output" && ! -L "$output" ]] || die "Output already exists: $output"

repositories=("$root" "$armorial" "$mc" "$root/../Vicar-QQ" "$root/../Vicar-Discord" "$root/../Vicar-Telegram")
modules=(Vicar Vicar-Armorial Vicar-MC Vicar-QQ Vicar-Discord Vicar-Telegram)
for i in "${!repositories[@]}"; do
  repo="$(cd -- "${repositories[i]}" && pwd -P)"
  module="github.com/CoreMatch/${modules[i]}"
  [[ "$(git -C "$repo" rev-parse --show-toplevel)" == "$repo" ]] || die "Expected a Git checkout for $module"
  [[ "$(awk '$1 == "module" {print $2; exit}' "$repo/go.mod")" == "$module" ]] || die "Unexpected Go module in $repo"
  [[ "$output_parent/" != "$repo/"* ]] || die "Use an output directory outside the input checkouts"
  repositories[i]="$repo"
done

# Keep package resolution in the local Go cache and use a fresh workspace.
export GOENV=off GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GONOPROXY=none GOFLAGS=-mod=readonly
[[ "$(go env GOHOSTOS)/$(go env GOHOSTARCH)" == linux/amd64 ]] || die "The candidate build needs a Linux amd64 host and a C compiler"
export GOOS=linux GOARCH=amd64 CGO_ENABLED=1
unset VICAR_TEST_REDIS_URL
work="$(mktemp -d -- "$output_parent/.vicar-local.XXXXXX")"
trap 'find "$work" -depth -delete' EXIT
mkdir "$work/bundle" "$work/bundle/bin" "$work/bundle/examples"
GOWORK=off go -C "$work" work init "${repositories[@]}"
export GOWORK="$work/go.work"

checkout_hash() {
  local repo="$1" name file
  git -C "$repo" ls-files --cached --others --exclude-standard --deduplicate -z |
    LC_ALL=C sort -z |
    while IFS= read -r -d '' name; do
      file="$repo/$name"
      printf '%s\0' "$name"
      if [[ -L "$file" ]]; then
        readlink -- "$file"
      elif [[ -f "$file" ]]; then
        stat -c '%a' -- "$file"
        sha256sum < "$file"
      else
        printf 'missing\n'
      fi
    done | sha256sum | cut -d ' ' -f 1
}

head=()
hash=()
{
  printf 'kind\tlocal-candidate\n'
  printf 'toolchain\t%s\n' "$(go version)"
  printf 'module\thead\tcheckout\tworktree_sha256\n'
  for i in "${!repositories[@]}"; do
    repo="${repositories[i]}"
    head[i]="$(git -C "$repo" rev-parse HEAD)"
    hash[i]="$(checkout_hash "$repo")"
    state=clean
    if [[ -n "$(git -C "$repo" status --porcelain)" ]]; then state=dirty; fi
    printf 'github.com/CoreMatch/%s\t%s\t%s\t%s\n' "${modules[i]}" "${head[i]}" "$state" "${hash[i]}"
  done
} > "$work/bundle/provenance.tsv"

for repo in "${repositories[@]}"; do
  go -C "$repo" test -count=1 ./...
done

entries=(vicar-ha vicar-mc vicar-qq vicar-discord vicar-telegram)
examples=(ha.example.json mc.example.json vicar.example.json vicar.example.json vicar.example.json)
for i in "${!entries[@]}"; do
  repo="${repositories[i+1]}"
  binary="${entries[i]}"
  go -C "$repo" build -buildvcs=false -trimpath -tags netgo,osusergo -ldflags='-s -w' \
    -o "$work/bundle/bin/$binary" "./cmd/$binary"
  cp -- "$repo/config/${examples[i]}" "$work/bundle/examples/$binary.json"
done

# Package the SDK inputs from the checkout's Git file set. Ignored files,
# repository metadata and the operator's runtime configuration stay outside.
git -C "$armorial" ls-files --cached --others --exclude-standard --deduplicate -z -- manifest.json src |
  LC_ALL=C sort -z |
  tar -C "$armorial" --null --no-recursion --files-from=- --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - |
  gzip -n > "$work/bundle/vicar-sdk.tar.gz"

for i in "${!repositories[@]}"; do
  repo="${repositories[i]}"
  [[ "$(git -C "$repo" rev-parse HEAD)" == "${head[i]}" && "$(checkout_hash "$repo")" == "${hash[i]}" ]] ||
    die "A checkout changed during the build: $repo"
done

(
  cd "$work/bundle"
  LC_ALL=C sha256sum bin/* examples/* provenance.tsv vicar-sdk.tar.gz > SHA256SUMS
  sha256sum --check SHA256SUMS
)
mv -T --no-clobber -- "$work/bundle" "$output"
[[ ! -e "$work/bundle" ]] || die "Output appeared during the build: $output"
printf 'Local candidate: %s\n' "$output"
