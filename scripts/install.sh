#!/bin/sh
# Build Bloodhouse Studio Desktop from source and install it (macOS and Linux).
#
#   curl -fsSL https://clickhouse.github.io/bloodhouse-studio/install.sh | sh
#
# Optional environment variables:
#   BLOODHOUSE_STUDIO_REF       branch or tag to build (default: main)
#   BLOODHOUSE_STUDIO_REPO      git URL to build from
#   BLOODHOUSE_STUDIO_APP_DIR   macOS: where to put the app (default: ~/Applications)
#   BLOODHOUSE_STUDIO_CACHE     source and build cache (default: ~/.cache/bloodhouse-studio)
set -eu

say() { printf '==> %s\n' "$*"; }
die() { printf 'bloodhouse-studio install: %s\n' "$*" >&2; exit 1; }

check_macos() {
    [ "$(uname -m)" = "arm64" ] || die "only Apple Silicon Macs are supported."
    [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 15 ] || die "macOS 15 or newer is required."
    if ! xcode-select -p >/dev/null 2>&1; then
        die "Xcode Command Line Tools are required. Run 'xcode-select --install', then run this again."
    fi
}

# Prints the newest usable Clang major version, or fails.
clang_major() {
    for candidate in clang clang-23 clang-22 clang-21 clang-20 clang-19; do
        command -v "$candidate" >/dev/null 2>&1 || continue
        major="$("$candidate" -dumpversion | cut -d. -f1)"
        if [ "$major" -ge 19 ]; then
            echo "$major"
            return 0
        fi
    done
    return 1
}

linux_missing() {
    for tool in git curl unzip make perl pkg-config cc ld.lld; do
        command -v "$tool" >/dev/null 2>&1 || printf ' %s' "$tool"
    done
    clang_major >/dev/null || printf ' clang>=19'
    for lib in wayland-client xkbcommon xcb xcb-randr freetype2 harfbuzz fontconfig dbus-1; do
        pkg-config --exists "$lib" 2>/dev/null || printf ' %s' "$lib"
    done
    ls /usr/share/vulkan/icd.d/*.json >/dev/null 2>&1 || printf ' vulkan-driver'
}

install_linux_packages() {
    sudo=""
    [ "$(id -u)" -eq 0 ] || sudo="sudo"
    missing="$(linux_missing)"
    [ -n "$missing" ] || return 0
    command -v apt-get >/dev/null 2>&1 ||
        die "install these with your package manager, then run this again:$missing"

    [ -z "$sudo" ] || command -v sudo >/dev/null 2>&1 || die "sudo is needed to install:$missing"
    say "Installing system packages with apt-get (missing:$missing)"
    $sudo apt-get update </dev/null

    # Use the distro's default clang when it is new enough, else the versioned one.
    clang=clang
    lld=lld
    default="$(apt-cache depends clang | sed -n 's/.*Depends: clang-\([0-9]*\)$/\1/p' | head -n 1)"
    if ! clang_major >/dev/null && [ "${default:-0}" -lt 19 ]; then
        clang="clang clang-19"
        lld="lld lld-19"
    fi
    # shellcheck disable=SC2086 # word splitting is intended
    $sudo apt-get install -y --no-install-recommends \
        build-essential $clang $lld git curl ca-certificates pkg-config unzip perl \
        libwayland-dev libxkbcommon-dev libxcb1-dev libxcb-randr0-dev \
        libfreetype-dev libharfbuzz-dev libfontconfig-dev libdbus-1-dev \
        mesa-vulkan-drivers </dev/null

    missing="$(linux_missing)"
    [ -z "$missing" ] || die "still missing after installing packages:$missing"
}

# blood only accepts these headers from a system location, hence /usr/local.
install_wgpu() {
    if [ -f /usr/local/include/webgpu/wgpu.h ] && [ -f /usr/local/lib/libwgpu_native.so ]; then
        return 0
    fi
    case "$(uname -m)" in
        x86_64) sha=95a4d90c071005a98d03eab348beaa6b07e16eb00d1dcdb9f8348f75eb97ec5a ;;
        aarch64) sha=015fcdf1dbae82e614a783cc38017e5399ae0927a889fe9b69c9b664bc61b47a ;;
        *) die "unsupported architecture: $(uname -m)" ;;
    esac
    say "Installing wgpu-native into /usr/local"
    tmp="$(mktemp -d)"
    curl -fLSs "https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-$(uname -m)-release.zip" \
        -o "$tmp/wgpu.zip"
    echo "$sha  $tmp/wgpu.zip" | sha256sum -c --status || die "wgpu-native checksum mismatch."
    unzip -q "$tmp/wgpu.zip" -d "$tmp"
    $sudo mkdir -p /usr/local/include/webgpu /usr/local/lib
    $sudo install -m 644 "$tmp"/include/webgpu/*.h /usr/local/include/webgpu/
    $sudo install -m 755 "$tmp/lib/libwgpu_native.so" /usr/local/lib/
    $sudo ldconfig
    rm -rf "$tmp"
}

install_macos_app() {
    app_dir="${BLOODHOUSE_STUDIO_APP_DIR:-$HOME/Applications}"
    say "Creating the app"
    version="$(awk -F'"' '/^[[:space:]]*version:/ { print $2; exit }' "$src/apps/studio_desktop/package.blood")"
    app="$cache/Bloodhouse Studio.app"
    rm -rf "$app"
    mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
    cp "$cache/bloodhouse-studio" "$app/Contents/MacOS/bloodhouse-studio"
    cp "$openssl_dir"/openssl-*/LICENSE.txt "$app/Contents/Resources/OpenSSL-LICENSE.txt"
    # Refs older than the icon do not have this file.
    [ ! -f "$src/assets/AppIcon.icns" ] || cp "$src/assets/AppIcon.icns" "$app/Contents/Resources/"
    cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key><string>en</string>
    <key>CFBundleDisplayName</key><string>Bloodhouse Studio</string>
    <key>CFBundleExecutable</key><string>bloodhouse-studio</string>
    <key>CFBundleIconFile</key><string>AppIcon</string>
    <key>CFBundleIdentifier</key><string>com.github.clickhouse.bloodhouse-studio.studio</string>
    <key>CFBundleName</key><string>Bloodhouse Studio</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>$version</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>LSMinimumSystemVersion</key><string>15.0</string>
    <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
EOF
    codesign --force --sign - "$app"

    mkdir -p "$app_dir"
    rm -rf "$app_dir/Bloodhouse Studio.app"
    mv "$app" "$app_dir/"
    say "Installed $app_dir/Bloodhouse Studio.app"
    printf 'Open it with: open "%s/Bloodhouse Studio.app"\n' "$app_dir"
}

install_linux_app() {
    bin="$HOME/.local/bin/bloodhouse-studio"
    apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    mkdir -p "$HOME/.local/bin" "$apps"
    # Remove first: overwriting a running binary fails.
    rm -f "$bin"
    cp "$cache/bloodhouse-studio" "$bin"
    mkdir -p "$HOME/.local/share/bloodhouse-studio"
    cp "$openssl_dir"/openssl-*/LICENSE.txt "$HOME/.local/share/bloodhouse-studio/OpenSSL-LICENSE.txt"
    cat > "$apps/bloodhouse-studio.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Bloodhouse Studio
Comment=SQL workbench for PostgreSQL and ClickHouse
Exec="$bin"
Terminal=false
Categories=Development;Database;
EOF
    say "Installed $bin"
    printf 'Open it from your app menu, or run: %s\n' "$bin"
}

# Everything runs from main so that a partially downloaded script does nothing.
main() {
    repo="${BLOODHOUSE_STUDIO_REPO:-https://github.com/ClickHouse/bloodhouse-studio.git}"
    ref="${BLOODHOUSE_STUDIO_REF:-main}"
    cache="${BLOODHOUSE_STUDIO_CACHE:-$HOME/.cache/bloodhouse-studio}"
    src="$cache/source"

    os="$(uname -s)"
    case "$os" in
        Darwin) check_macos; build_script=build-studio-desktop-portable.sh ;;
        Linux) install_linux_packages; install_wgpu; build_script=build-studio-desktop-linux.sh ;;
        *) die "only macOS and Linux are supported." ;;
    esac

    say "Fetching source ($ref)"
    mkdir -p "$cache"
    [ -d "$src/.git" ] || git init -q "$src"
    git -C "$src" fetch -q --depth 1 "$repo" "$ref"
    git -C "$src" checkout -q --force --detach FETCH_HEAD

    toolchain="$(awk -F'"' '/^[[:space:]]*toolchain:/ { print $2; exit }' "$src/workspace.blood")"
    [ -n "$toolchain" ] || die "no toolchain version found in workspace.blood."
    blood_dir="$HOME/.blood/toolchains/v$toolchain"
    if [ ! -x "$blood_dir/blood" ]; then
        say "Installing Blood $toolchain into ~/.blood"
        curl -fsSL "https://github.com/anomalyco/blood/raw/v$toolchain/tools/install/install.sh" \
            -o "$cache/blood-install.sh"
        # --no-default leaves any toolchain you already use as the default.
        sh "$cache/blood-install.sh" --version "$toolchain" --no-default
    fi
    PATH="$blood_dir:$PATH"
    export PATH

    # blood refuses to build a package from inside a different checkout.
    cd "$src"

    say "Fetching dependencies"
    blood pkg fetch

    say "Building (the first run also compiles OpenSSL and takes several minutes)"
    openssl_dir="$cache/openssl"
    BLOODHOUSE_STUDIO_OPENSSL_BUILD_DIR="$openssl_dir" \
        bash "$src/scripts/$build_script" "$cache/bloodhouse-studio"

    case "$os" in
        Darwin) install_macos_app ;;
        Linux) install_linux_app ;;
    esac
}

main "$@"
