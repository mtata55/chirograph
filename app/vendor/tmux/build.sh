#!/bin/bash
# Build the tmux that ships inside Chirograph (D-052 phase 2), so agent sessions outlive the app (D-029) on a Mac
# with nothing installed. Output: app/src-tauri/binaries/tmux-<target triple>, linking only macOS's own libraries.
#
#   app/vendor/tmux/build.sh            build for this Mac's architecture
#
# Version 3.8a matches the tmux that has run Chirograph's server so far: a tmux client must match its server's
# protocol, so switching to this build never needs the running server killed. libevent and utf8proc are built in
# statically; ncurses and its terminal database (tmux-256color included) come from macOS. Sources are pinned by
# URL and SHA-256 (the same hashes Homebrew's formulas record). Needs Apple's compiler only to build, not to run.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd -P)
APP=$(cd "$HERE/../.." && pwd -P)
WORK="$HERE/.build"
ARCH=$(uname -m)                                   # arm64 or x86_64
TRIPLE=$([ "$ARCH" = arm64 ] && echo aarch64-apple-darwin || echo x86_64-apple-darwin)
OUT="$APP/src-tauri/binaries/tmux-$TRIPLE"
export MACOSX_DEPLOYMENT_TARGET=12.0               # runs on macOS 12 and later

TMUX_URL=https://github.com/tmux/tmux/releases/download/3.8a/tmux-3.8a.tar.gz
TMUX_SHA=fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9
EVENT_URL=https://github.com/libevent/libevent/releases/download/release-2.1.13-stable/libevent-2.1.13-stable.tar.gz
EVENT_SHA=f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c
UTF8_URL=https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v2.12.0.tar.gz
UTF8_SHA=f564011d38b2888d583d510b08e69ffa15aa117155db1b9b49ef1dfe1fa25111
# No jemalloc: linked statically on macOS it is not the default allocator early enough, so memory that macOS's own
# libraries allocated reaches jemalloc's free and the server crashes when a client goes (seen 28 Dec: SIGSEGV in
# je_free_default from server_client_lost). Homebrew links it as a dylib. Cost: a server that runs for days may keep
# memory it has freed.

fetch() {   # fetch <url> <sha256> <file>: download once, refuse anything whose hash differs
  local url=$1 sha=$2 file="$WORK/src/$3"
  [ -f "$file" ] || curl -fsSL --proto '=https' -o "$file.part" "$url" && { [ -f "$file" ] || mv "$file.part" "$file"; }
  local got; got=$(shasum -a 256 "$file" | cut -d' ' -f1)
  [ "$got" = "$sha" ] || { echo "checksum mismatch for $3: got $got" >&2; rm -f "$file"; exit 1; }
}

rm -rf "$WORK/build" "$WORK/prefix"
mkdir -p "$WORK/src" "$WORK/build" "$WORK/prefix" "$(dirname "$OUT")"
fetch "$TMUX_URL" "$TMUX_SHA" tmux.tar.gz
fetch "$EVENT_URL" "$EVENT_SHA" libevent.tar.gz
fetch "$UTF8_URL" "$UTF8_SHA" utf8proc.tar.gz
for t in tmux libevent utf8proc; do mkdir -p "$WORK/build/$t"; tar -xzf "$WORK/src/$t.tar.gz" -C "$WORK/build/$t" --strip-components 1; done


# Nothing from Homebrew or anywhere else may leak in: only our prefix and the macOS SDK.
P="$WORK/prefix"
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PKG_CONFIG_LIBDIR="$P/lib/pkgconfig" PKG_CONFIG_PATH="$P/lib/pkgconfig"
unset CPATH LIBRARY_PATH C_INCLUDE_PATH
# Compiler and SDK as one matched pair from the selected toolchain: a newer standalone SDK beside an older linker
# fails with "tapi error: malformed file".
export SDKROOT=$(/usr/bin/xcrun --sdk macosx --show-sdk-path)
export CC=$(/usr/bin/xcrun -f clang) CFLAGS="-O2 -arch $ARCH -isysroot $SDKROOT" LDFLAGS="-arch $ARCH -isysroot $SDKROOT"

( cd "$WORK/build/libevent" && ./configure --prefix="$P" --disable-shared --enable-static --disable-openssl \
    --disable-samples --disable-libevent-regress --disable-debug-mode >/dev/null && make -j8 >/dev/null && make install >/dev/null )
( cd "$WORK/build/utf8proc" && make -j8 libutf8proc.a CFLAGS="$CFLAGS" >/dev/null \
    && mkdir -p "$P/include" "$P/lib" && cp utf8proc.h "$P/include/" && cp libutf8proc.a "$P/lib/" )
# tmux's configure finds libevent through pkg-config (ours only); ncurses falls back to the SDK's.
( cd "$WORK/build/tmux" && ./configure --enable-utf8proc --disable-jemalloc --disable-dependency-tracking \
    CFLAGS="$CFLAGS -I$P/include" LDFLAGS="$LDFLAGS -L$P/lib" \
    LIBEVENT_CORE_CFLAGS="-I$P/include" LIBEVENT_CORE_LIBS="$P/lib/libevent_core.a" \
    LIBUTF8PROC_CFLAGS="-I$P/include" LIBUTF8PROC_LIBS="$P/lib/libutf8proc.a" >/dev/null && make -j8 >/dev/null )
cp "$WORK/build/tmux/tmux" "$OUT"
strip -x "$OUT"
codesign --force --sign - "$OUT" 2>/dev/null   # ad-hoc: Apple silicon runs only signed code

# Verify: the right version, and every library it loads is part of macOS.
"$OUT" -V
bad=$(otool -L "$OUT" | tail -n +2 | awk '{print $1}' | grep -vE '^/usr/lib/|^/System/' || true)
[ -z "$bad" ] || { echo "links outside macOS: $bad" >&2; exit 1; }
echo "built $OUT ($(du -h "$OUT" | cut -f1)), linking only macOS libraries"
