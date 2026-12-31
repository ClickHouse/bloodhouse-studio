#!/usr/bin/env bash
# Build Studio Desktop on Linux with OpenSSL 4.1.1 linked statically, so it
# does not need to be installed system-wide. wgpu-native v29 must already be in
# /usr/local: blood does not let pkg/ui include headers from a private prefix.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/apps/studio_desktop/bloodhouse-studio}"
work="${BLOODHOUSE_STUDIO_OPENSSL_BUILD_DIR:-${TMPDIR:-/tmp}/bloodhouse-studio-portable/openssl-4.1.1}"
version="4.1.1"
archive="$work/openssl-$version.tar.gz"
source_dir="$work/openssl-$version"
url="https://github.com/openssl/openssl/releases/download/openssl-$version/openssl-$version.tar.gz"
# The native UI needs Clang 19 or newer (C23 #embed).
clang=""
for candidate in ${BLOODHOUSE_STUDIO_CLANG:-clang clang-23 clang-22 clang-21 clang-20 clang-19}; do
    if command -v "$candidate" >/dev/null 2>&1 &&
        [[ "$("$candidate" -dumpversion | cut -d. -f1)" -ge 19 ]]; then
        clang="$(command -v "$candidate")"
        break
    fi
done
if [[ -z "$clang" ]]; then
    echo "Clang 19 or newer is required." >&2
    exit 1
fi

verify() {
    if ! echo "$1  $2" | sha256sum -c --status; then
        echo "Checksum mismatch for $2." >&2
        rm -f "$2"
        exit 1
    fi
}

mkdir -p "$work"

if [[ ! -f "$source_dir/libssl.a" || ! -f "$source_dir/libcrypto.a" ]]; then
    curl -fLSs "$url" -o "$archive"
    curl -fLSs "$url.sha256" -o "$archive.sha256"
    verify "$(awk '{print $1; exit}' "$archive.sha256")" "$archive"
    tar -xzf "$archive" -C "$work"
    (
        cd "$source_dir"
        ./config --prefix="$work/openssl-target" --openssldir=/etc/ssl no-shared no-tests
        make -j"$(nproc)" build_sw
    )
fi

wrapper="$(mktemp "${TMPDIR:-/tmp}/bloodhouse-studio-clang.XXXXXX")"
trap 'rm -f "$wrapper"' EXIT
cat > "$wrapper" <<'EOF'
#!/usr/bin/env bash
args=()
ssl=0
for arg in "$@"; do
    case "$arg" in
        # pkg/ui emits GNU inline assembly, which this flag of blood's rejects.
        -fno-gnu-inline-asm) ;;
        -lssl) ssl=1 ;;
        -lcrypto) ;;
        *) args+=("$arg") ;;
    esac
done
extra=()
if [[ "$ssl" == 1 ]]; then
    extra=("$STUDIO_SSL/libssl.a" "$STUDIO_SSL/libcrypto.a" -ldl -pthread)
fi
exec "$STUDIO_CLANG" "-I$STUDIO_SSL/include" "${args[@]}" "${extra[@]}"
EOF
chmod +x "$wrapper"

mkdir -p "$(dirname "$out")"
STUDIO_CLANG="$clang" STUDIO_SSL="$source_dir" BLOOD_CC="$wrapper" \
    blood build "$root/apps/studio_desktop" -o "$out"

libs="$(ldd "$out")"
if grep -Eq 'libssl|libcrypto|not found' <<<"$libs" || ! grep -q libwgpu_native <<<"$libs"; then
    echo "Build has unexpected library dependencies:" >&2
    echo "$libs" >&2
    exit 1
fi
echo "Studio executable: $out"
