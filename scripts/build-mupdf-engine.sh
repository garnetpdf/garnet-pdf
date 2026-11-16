#!/bin/bash
# Rebuilds vendor/mupdf-1.28.6-secure-random from source: MuPDF 1.28.6 (the source of the npm package "mupdf"
# 1.28.6) with patches/mupdf/1.28.6-random-getentropy.patch, built the way MuPDF builds its own package
# (platform/wasm, Emscripten 4.0.8). Without the patch the same steps give files identical to the npm package.
# Needs git, Node.js 22 and about 3 GB of free disk.
#
#   bash scripts/build-mupdf-engine.sh <empty work folder>
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WORK=${1:?usage: bash scripts/build-mupdf-engine.sh <empty work folder>}
VERSION=1.28.6
EMSDK_VERSION=4.0.8

mkdir -p "$WORK"
WORK=$(cd "$WORK" && pwd)
cd "$WORK"
git clone --quiet --depth 1 https://github.com/emscripten-core/emsdk.git emsdk
./emsdk/emsdk install "$EMSDK_VERSION"
./emsdk/emsdk activate "$EMSDK_VERSION"
git clone --quiet --depth 1 --branch "$VERSION" --recurse-submodules --shallow-submodules \
  https://github.com/ArtifexSoftware/mupdf.git mupdf
git -C mupdf apply "$ROOT/patches/mupdf/$VERSION-random-getentropy.patch"
cd mupdf/platform/wasm
npm install --silent
EMSDK="$WORK/emsdk" bash tools/build.sh
for f in mupdf-wasm.wasm mupdf-wasm.js; do
  if cmp -s "dist/$f" "$ROOT/vendor/mupdf-$VERSION-secure-random/$f"; then
    echo "$f: identical to vendor/mupdf-$VERSION-secure-random/$f"
  else
    echo "$f: differs from vendor/mupdf-$VERSION-secure-random/$f"
  fi
done
echo "Check the keys: node $ROOT/scripts/mupdf-engine-probe.mjs dist 1700000000000 (twice; the two lines must differ)"
