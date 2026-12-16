#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
if [[ $# -gt 1 ]] || [[ $# -eq 1 && -z "$1" ]]; then
  echo "Usage: $0 [out_dir]" >&2
  exit 2
fi
if [[ $# -eq 1 ]]; then
  mkdir -p -- "$1"
  out_dir=$(cd -- "$1" && pwd)
else
  out_dir="$root/dist"
  rm -rf -- "$out_dir"
  mkdir -p -- "$out_dir"
fi

cd -- "$root"

for entry in hook cli; do
  rm -f -- "${out_dir}/${entry}.mjs"
  bun build --target=node --format=esm --outfile="${out_dir}/${entry}.mjs" "src/${entry}.ts"
done
