#!/bin/sh
# The parts the app ships (D-052, D-058): the compiled helper and tmux, as Tauri sidecars named for this machine's
# target. Run before every dev start and build. The helper ships as `chirograph-helper` because the app's own
# executable is `Chirograph` and macOS file names ignore case.
set -e
cd "$(dirname "$0")/.."
TRIPLE=$(rustc -vV | sed -n 's/^host: //p')
(cd ../hooks && cargo build --release -q)
cp ../hooks/target/release/chirograph "src-tauri/binaries/chirograph-helper-$TRIPLE"
[ -f "src-tauri/binaries/tmux-$TRIPLE" ] || sh vendor/tmux/build.sh
