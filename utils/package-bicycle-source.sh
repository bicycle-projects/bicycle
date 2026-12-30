#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || "$1" != *.tar.gz ]]; then
    printf 'Usage: %s OUTPUT.tar.gz\n' "$0" >&2
    exit 2
fi

repo=$(git -C "$(dirname -- "$0")" rev-parse --show-toplevel)
output=$(realpath -m -- "$1")
if [[ -e "$output" ]]; then
    printf 'Archive already exists: %s\n' "$output" >&2
    exit 1
fi
if [[ -n $(git -C "$repo" status --porcelain --ignore-submodules=none) ]]; then
    printf 'Commit the release source and clean the submodule trees before exporting.\n' >&2
    exit 1
fi

revision=$(git -C "$repo" rev-parse HEAD)
epoch=$(git -C "$repo" log -1 --format=%ct "$revision")
submodules=$(git -C "$repo" submodule status --recursive)
if grep -q '^[+-U]' <<< "$submodules"; then
    printf 'Initialize the pinned submodules before exporting.\n' >&2
    exit 1
fi

prefix="bicycle-${revision:0:9}"
stage=$(mktemp -d)
temporary_output=$(mktemp -- "$output.XXXXXXXX")
trap 'rm -rf -- "$stage"; rm -f -- "$temporary_output"' EXIT

git -C "$repo" archive --prefix="$prefix/" "$revision" | tar -x -C "$stage"
manifest="$stage/$prefix/SOURCE-REVISIONS"
printf '%s  Bicycle\n' "$revision" > "$manifest"
while read -r dependency directory unused; do
    [[ -n "$dependency" ]] || continue
    git -C "$repo/$directory" archive --prefix="$prefix/$directory/" "$dependency" | tar -x -C "$stage"
    printf '%s  %s\n' "$dependency" "$directory" >> "$manifest"
done <<< "$submodules"

tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner -C "$stage" -cf - "$prefix" |
    gzip -n > "$temporary_output"
chmod 0644 "$temporary_output"
ln -- "$temporary_output" "$output"
sha256sum "$output"
