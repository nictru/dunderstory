#!/usr/bin/env bash
# Maintainer-only refresh. Normal extension builds copy the checked-in Node/WASM pair.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(wasm-bindgen --version)" != 'wasm-bindgen 0.2.117' ]]; then
  echo "Install wasm-bindgen-cli 0.2.117 to match Complexipy's Cargo.lock." >&2
  exit 1
fi
root="$PWD"
checkout="$root/.build/complexipy"
if [[ ! -d "$checkout" ]]; then
  git clone --depth 1 --branch 9.0.0 https://github.com/rohaquinlop/complexipy.git "$checkout"
fi
cd "$checkout"
test "$(git rev-parse HEAD)" = c8a9cf3080bd0b57632ebf574c0001d49e90234d
git diff --quiet HEAD
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"$'\x1f'"--remap-path-prefix=$checkout=/complexipy"
cargo build --locked --release --target wasm32-unknown-unknown -p complexipy-wasm
wasm-bindgen --target nodejs --no-typescript --out-dir "$root/vendor/complexipy" \
  target/wasm32-unknown-unknown/release/complexipy_wasm.wasm
cp LICENSE "$root/vendor/complexipy/LICENSE"
