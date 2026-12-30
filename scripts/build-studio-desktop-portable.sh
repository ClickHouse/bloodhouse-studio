#!/usr/bin/env bash
# Build a self-contained Apple Silicon Studio executable with OpenSSL 4.1.1
# statically linked, so the result has no Homebrew runtime dependency.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/apps/studio_desktop/bloodhouse-studio}"
work="${BLOODHOUSE_STUDIO_OPENSSL_BUILD_DIR:-${TMPDIR:-/tmp}/bloodhouse-studio-portable/openssl-4.1.1}"
version="4.1.1"
archive="$work/openssl-$version.tar.gz"
source_dir="$work/openssl-$version"
url="https://github.com/openssl/openssl/releases/download/openssl-$version/openssl-$version.tar.gz"
sha_url="$url.sha256"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
    echo "This packaging script requires an Apple Silicon macOS host." >&2
    exit 1
fi

mkdir -p "$work"

if [[ ! -f "$source_dir/libssl.a" || ! -f "$source_dir/libcrypto.a" ]]; then
    if [[ ! -f "$archive" ]]; then
        curl -fLSs "$url" -o "$archive"
        curl -fLSs "$sha_url" -o "$archive.sha256"
        expected="$(awk '{print $1; exit}' "$archive.sha256")"
        actual="$(shasum -a 256 "$archive" | awk '{print $1}')"
        if [[ "$expected" != "$actual" ]]; then
            echo "OpenSSL archive checksum mismatch." >&2
            exit 1
        fi
    fi
    tar -xzf "$archive" -C "$work"
    (
        cd "$source_dir"
        MACOSX_DEPLOYMENT_TARGET=15.0 ./Configure darwin64-arm64-cc shared no-tests \
            --prefix="$work/openssl-target" --openssldir=/etc/ssl -mmacosx-version-min=15.0
        MACOSX_DEPLOYMENT_TARGET=15.0 make -j"$(sysctl -n hw.logicalcpu)" build_sw
    )
fi

wrapper="$(mktemp "${TMPDIR:-/tmp}/bloodhouse-studio-clang.XXXXXX")"
trap 'rm -f "$wrapper"' EXIT
cat > "$wrapper" <<EOF
#!/usr/bin/env python3
import os
import sys

args = sys.argv[1:]
if "-lssl" not in args or "-lcrypto" not in args:
    os.execv("/usr/bin/clang", ["/usr/bin/clang", "-I$source_dir/include", *args])
filtered = [a for a in args if a not in ("-lssl", "-lcrypto", "-L/opt/homebrew/lib")]
idx = filtered.index("-o")
filtered[idx:idx] = [
    "$source_dir/libssl.a",
    "$source_dir/libcrypto.a",
    "-framework", "CoreFoundation",
    "-framework", "Security",
]
os.execv("/usr/bin/clang", ["/usr/bin/clang", *filtered])
EOF
chmod +x "$wrapper"

mkdir -p "$(dirname "$out")"
BLOOD_CC="$wrapper" blood build "$root/apps/studio_desktop" -o "$out"
if otool -L "$out" | grep -Eq '/opt/homebrew|/usr/local|libssl\.4\.dylib|libcrypto\.4\.dylib'; then
    echo "Portable build still has an external OpenSSL or Homebrew dependency." >&2
    exit 1
fi
echo "Portable Studio executable: $out"
