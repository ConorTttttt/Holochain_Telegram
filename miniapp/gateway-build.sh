#!/usr/bin/env bash
# Builds the gateway from its published source. Takes 10-20 minutes.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
commit=cab242d32c988fe5e4e9fd06ebc82ed043541aa2
source_dir="$here/.gateway-source"
if [ ! -d "$source_dir/.git" ]; then
  git clone https://github.com/Holo-Host/h2hc-linker "$source_dir"
fi
git -C "$source_dir" checkout --quiet --detach "$commit"
cargo build --release --locked --bin h2hc-linker --manifest-path "$source_dir/Cargo.toml"
mkdir -p "$here/bin"
cp "$source_dir/target/release/h2hc-linker" "$here/bin/"
echo "Built $here/bin/h2hc-linker"
