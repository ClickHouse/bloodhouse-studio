# Bloodhouse Studio

> [!WARNING]
> **Purely experimental.** Bloodhouse Studio is not a supported ClickHouse product. Expect bugs and
> breaking changes, and use it at your own risk.

Bloodhouse Studio is a Blood-native SQL workbench for PostgreSQL and ClickHouse. It includes:

- a PostgreSQL + ClickHouse execution API and MCP server,
- a zero-React GPU Studio UI written in Blood (`apps/studio_ui`),
- Studio Web (`apps/studio_web`, compiled to WASM32 and served by the Bloodhouse Studio server),
- Studio Desktop (`apps/studio_desktop`, a native app using `pkg/ui/app`).

See [GLOSSARY.md](GLOSSARY.md), [docs/adr](docs/adr), and [.project/notes.md](.project/notes.md)
for architecture decisions and current project status.

## Demo

[Watch the 60-second Bloodhouse Studio promo (MP4)](./Bloodhouse-Studio-Yellow.mp4)
— native SQL for macOS, direct PostgreSQL and ClickHouse connections, expression filters,
and ClickHouse-yellow neon.

## Charts and the public datasets

The **Chart** tab draws any result that has a number column. Above the chart it shows how much
ClickHouse read and how long it took. A chart uses at most the first 2,000 rows.

To try it on more than a billion rows, choose **Trillion Rows (public)** in the service menu and run
one of the four queries that open. They run on the public, read-only server at
[trillionrows.com](https://trillionrows.com/). Studio Desktop always lists this service. The server
lists it only when started with `--allow-runtime-dsn`.

## Install Studio Desktop (macOS and Linux)

On an Apple Silicon Mac (macOS 15+, Xcode Command Line Tools) or Linux (x86-64 or arm64):

```bash
curl -fsSL https://clickhouse.github.io/bloodhouse-studio/install.sh | sh
```

This builds the app from source. Run it again to update. macOS installs to `~/Applications`.
Linux installs to `~/.local/bin`, and uses `sudo` to install missing `apt` packages and
`wgpu-native` into `/usr/local`; OpenSSL is linked statically.

## Build from source

The repository is a Blood workspace pinned to toolchain `0.0.23`. All build commands below
run from the repository root.

### 1. Install the Blood toolchain

macOS 15+ on Apple Silicon and Linux on x86-64 or arm64 are supported by Blood. Linux needs
glibc 2.27+, Clang 16+, and an x86-64-v3 (Haswell/Zen+) or arm64 (Graviton 2 / Raspberry Pi
5 or newer) CPU; set `BLOOD_CPU=generic` when building for an older CPU.

```bash
curl -fsSLO https://github.com/anomalyco/blood/raw/v0.0.23/tools/install/install.sh
sh install.sh --version 0.0.23
export PATH="$HOME/.blood/bin:$PATH"
blood --version
```

### 2. Native prerequisites

#### macOS

```bash
xcode-select --install
brew install openssl@4 lld
```

OpenSSL 4.1.1 must be available at `/opt/homebrew/include` and `/opt/homebrew/lib`
(`brew link --force openssl@4` if Homebrew keeps it keg-only). For the local dev stack also
install Docker and ClickHouse (`brew install clickhouse`).

Studio Desktop requires macOS 15+ on Apple Silicon.

#### Linux (Ubuntu/Debian)

The commands below were verified on Ubuntu 26.04 (arm64) with Clang 21. The Linux native UI
needs Clang 19 or newer; if your distro's default `clang` is older, install Clang 19+ and set
`BLOOD_CC=clang-19`.

```bash
sudo apt-get update
sudo apt-get install -y \
  build-essential clang lld git curl ca-certificates pkg-config unzip \
  libwayland-dev libxkbcommon-dev libxcb1-dev libxcb-randr0-dev \
  libfreetype-dev libharfbuzz-dev libfontconfig-dev libdbus-1-dev \
  mesa-vulkan-drivers
```

`build-essential`, `clang`, `lld`, `curl`, `ca-certificates`, and `pkg-config` cover the
server and Studio Web build. The Wayland/XCB/text libraries, `mesa-vulkan-drivers`, and
`wgpu-native` below are needed for Studio Desktop on Linux.

Build and install OpenSSL 4.1.1, which `pkg/pqc` and the server require:

```bash
curl -fLO https://github.com/openssl/openssl/releases/download/openssl-4.1.1/openssl-4.1.1.tar.gz
tar -xzf openssl-4.1.1.tar.gz
cd openssl-4.1.1
./config --prefix=/usr/local --openssldir=/etc/ssl shared no-tests
make -j"$(nproc)" build_sw
sudo make install_sw
sudo ldconfig
cd ..
```

Install `wgpu-native` v29 for Studio Desktop's native Linux UI (Wayland/X11 + Vulkan):

```bash
arch=$(uname -m) # x86_64 or aarch64
curl -fsSL "https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-${arch}-release.zip" -o /tmp/wgpu.zip
unzip -q /tmp/wgpu.zip -d /tmp/wgpu
sudo cp -r /tmp/wgpu/include/webgpu /usr/local/include/
sudo cp /tmp/wgpu/lib/libwgpu_native.so /usr/local/lib/
sudo ldconfig
```

For the local dev stack on Linux, install Docker Engine, ClickHouse (with `clickhouse` on
`PATH` or `BLOODHOUSE_STUDIO_CH_BIN` set), `curl`, and `lsof`.

### 3. Fetch locked dependencies

Blood downloads pinned workspace dependencies from `package.lock`:

```bash
blood pkg fetch
```

### 4. Build the server

```bash
blood build apps/server -o bloodhouse-studio-server
./bloodhouse-studio-server --self-check
```

`--self-check` verifies the OpenSSL 4.1 `X25519MLKEM768` / `ML-DSA-65` path and prints the
seeded in-memory query result.

### 5. Build Studio Web

`wasm-ld` comes from `lld`. On macOS with Homebrew it is at
`/opt/homebrew/opt/lld/bin/wasm-ld`; on Linux it is usually `/usr/bin/wasm-ld`.

```bash
# macOS
BLOOD_WASM_LD=/opt/homebrew/opt/lld/bin/wasm-ld \
  blood build apps/studio_web --target wasm32-unknown-unknown --emit cdylib \
  -o apps/studio_web/host/studio.wasm
BLOOD_WASM_LD=/opt/homebrew/opt/lld/bin/wasm-ld \
  blood build apps/studio_web_worker --target wasm32-unknown-unknown --emit cdylib \
  -o apps/studio_web/host/results.wasm

# Linux
BLOOD_WASM_LD=/usr/bin/wasm-ld \
  blood build apps/studio_web --target wasm32-unknown-unknown --emit cdylib \
  -o apps/studio_web/host/studio.wasm
BLOOD_WASM_LD=/usr/bin/wasm-ld \
  blood build apps/studio_web_worker --target wasm32-unknown-unknown --emit cdylib \
  -o apps/studio_web/host/results.wasm
```

### 6. Build Studio Desktop

#### macOS

```bash
blood build apps/studio_desktop -o apps/studio_desktop/bloodhouse-studio
```

That build links against Homebrew OpenSSL on the build Mac. For a portable standalone binary
with OpenSSL 4.1.1 statically linked:

```bash
scripts/build-studio-desktop-portable.sh [output-path]
```

With no argument, the portable script writes `apps/studio_desktop/bloodhouse-studio`. The
portable build has no Homebrew runtime dependency and runs on Apple Silicon macOS 15+.

The portable script builds the standalone executable; it does not create a `.app` bundle,
sign it, or notarize it. See [Signing and notarizing a macOS app](#signing-and-notarizing-a-macos-app)
for packaging and distribution.

#### Linux

Linux desktop requirements are Clang 19+, OpenSSL 4.1.1, `wgpu-native` v29 in `/usr/local`,
the Wayland/XCB/text development packages listed above, and a Vulkan driver. The app uses
`pkg/ui`'s Wayland/X11 + Vulkan backend on Linux; the macOS-only AppKit right-click shim is
not compiled there.

Blood `0.0.23` passes `-fno-gnu-inline-asm` to C sources, while `pkg/ui`'s Linux `.deplibs`
header emits GNU inline assembly. Use a `BLOOD_CC` wrapper that removes only that flag:

```bash
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/blood-cc-linux" <<'EOF'
#!/usr/bin/env bash
args=()
for arg in "$@"; do
    if [ "$arg" = "-fno-gnu-inline-asm" ]; then continue; fi
    args+=("$arg")
done
exec clang "${args[@]}"
EOF
chmod +x "$HOME/.local/bin/blood-cc-linux"

BLOOD_CC="$HOME/.local/bin/blood-cc-linux" \
  blood build apps/studio_desktop -o apps/studio_desktop/bloodhouse-studio
./apps/studio_desktop/bloodhouse-studio
```

The desktop binary links against `/usr/local/lib/libssl.so.4` and `libwgpu_native.so`, so run
it on a machine where OpenSSL 4.1.1 and `wgpu-native` are installed (as above).

## Quick start: local dev stack

The dev stack runs PostgreSQL (Docker), ClickHouse (local binary), the Bloodhouse Studio server, and
Studio Web on loopback.

Requirements:

- Blood toolchain `0.0.23` on `PATH` (or `~/.blood/bin/blood`)
- Docker
- `clickhouse` on `PATH` (or `BLOODHOUSE_STUDIO_CH_BIN` pointing to the binary)
- `wasm-ld` from `lld` on `PATH`, or `BLOOD_WASM_LD` set (macOS default is
  `/opt/homebrew/opt/lld/bin/wasm-ld`; Linux is usually `/usr/bin/wasm-ld`)
- `curl` and `lsof`
- OpenSSL 4.1.1 available to the compiler (see the platform setup above)

```bash
blood pkg fetch
scripts/dev-stack.sh start
scripts/dev-stack.sh status
```

Then open:

- Studio Web: <http://127.0.0.1:18080/>
- API: `http://127.0.0.1:18080/api/v1/` (OpenAPI at `/api/v1/openapi.json`)
- MCP HTTP: `http://127.0.0.1:18080/mcp`
- Health check: `http://127.0.0.1:18080/healthz`

Other commands:

```bash
scripts/dev-stack.sh logs
scripts/dev-stack.sh restart
scripts/dev-stack.sh stop
```

On Linux, pass `BLOOD_WASM_LD=/usr/bin/wasm-ld` if `wasm-ld` is not found automatically.

See [.agents/skills/dev-stack/SKILL.md](.agents/skills/dev-stack/SKILL.md) for ports,
credentials, environment overrides, and operational notes.

## Studio Web vs Studio Desktop

**Studio Web** runs in the browser with WebGPU/WebGL2 and needs no native app install. It is
the easiest way to use Studio remotely or on a managed corporate Mac. Open the dev-stack URL
(`http://127.0.0.1:18080/` by default) or the deployment where the Bloodhouse Studio server is
running. Query results are kept in the browser's private storage while their tab is open, so it needs
Chrome 108, Firefox 111, Safari 16.4 or later, over HTTPS or localhost.

**Studio Desktop** is a native app that connects directly to PostgreSQL/ClickHouse, without
the HTTP server or WASM. It is currently packaged for macOS (macOS 15+ on Apple Silicon); the
same shared UI also builds on Linux with the native dependencies above.

## Running Studio Desktop on another Mac

A locally built executable runs normally on the Mac where it was built because it was not
downloaded and has no quarantine flag. Copying it to another Mac normally triggers Gatekeeper
because current release builds are **ad-hoc signed and not notarized**.

On a non-managed Mac, a downloaded build can be opened with **System Settings → Privacy &
Security → Open Anyway**, or by removing the quarantine attribute:

```bash
xattr -dr com.apple.quarantine "/Applications/Bloodhouse Studio.app"
open "/Applications/Bloodhouse Studio.app"
```

Those steps often fail on company-managed Macs where MDM disables Gatekeeper overrides. A
notarized Developer ID build is the supported solution; if corporate policy only permits App
Store apps, even notarization may not be enough and an MDM allowlist exception or Mac App
Store distribution is required.

## Signing and notarizing a macOS app

Notarization requires an Apple Developer Program membership and a **Developer ID Application**
certificate. An end user cannot notarize an already-downloaded app; the publisher must do it
before distribution.

### 1. Install the signing identity

Create/download a **Developer ID Application** certificate in the Apple Developer portal or
Xcode, then confirm it is available:

```bash
security find-identity -v -p codesigning
```

The output should include:

```text
"Developer ID Application: Your Name (TEAMID)"
```

### 2. Store notarization credentials

With an Apple ID and an app-specific password:

```bash
xcrun notarytool store-credentials bloodhouse-studio-notary \
  --apple-id "you@example.com" \
  --team-id "TEAMID" \
  --password "xxxx-xxxx-xxxx-xxxx"
```

Or with an App Store Connect API key:

```bash
xcrun notarytool store-credentials bloodhouse-studio-notary \
  --key /path/to/AuthKey_XXXXXXXXXX.p8 \
  --key-id "XXXXXXXXXX" \
  --issuer "YOUR-ISSUER-UUID"
```

### 3. Create the app bundle

After building the portable executable, assemble a standard `.app` bundle:

```text
Bloodhouse Studio.app/
  Contents/
    Info.plist
    MacOS/bloodhouse-studio
    Resources/AppIcon.icns
    Resources/OpenSSL-LICENSE.txt
```

`Info.plist` must identify the bundle, executable, and version; update the version values for
the release, for example:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key><string>en</string>
    <key>CFBundleDisplayName</key><string>Bloodhouse Studio</string>
    <key>CFBundleExecutable</key><string>bloodhouse-studio</string>
    <key>CFBundleIconFile</key><string>AppIcon</string>
    <key>CFBundleIdentifier</key><string>com.github.clickhouse.bloodhouse-studio.studio</string>
    <key>CFBundleName</key><string>Bloodhouse Studio</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>0.1.6</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>LSMinimumSystemVersion</key><string>15.0</string>
    <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
```

Copy the icon from `assets/AppIcon.icns`. After editing its source, `assets/app-icon.svg`,
regenerate it (needs `brew install librsvg`):

```bash
iconset="$(mktemp -d)/AppIcon.iconset" && mkdir "$iconset"
for s in 16 32 128 256 512; do
  rsvg-convert -w $s -h $s assets/app-icon.svg -o "$iconset/icon_${s}x${s}.png"
  rsvg-convert -w $((s * 2)) -h $((s * 2)) assets/app-icon.svg -o "$iconset/icon_${s}x${s}@2x.png"
done
iconutil -c icns "$iconset" -o assets/AppIcon.icns
```

Copy the OpenSSL license from the OpenSSL source tree at
`$BLOODHOUSE_STUDIO_OPENSSL_BUILD_DIR/openssl-4.1.1/LICENSE.txt` (default build directory is
`${TMPDIR:-/tmp}/bloodhouse-studio-portable/openssl-4.1.1`).

### 4. Sign with hardened runtime

```bash
codesign --force --options runtime --timestamp \
  --sign "Developer ID Application: Your Name (TEAMID)" \
  "Bloodhouse Studio.app"

codesign --verify --deep --strict --verbose=2 "Bloodhouse Studio.app"
```

### 5. Notarize, staple, and package

```bash
ditto -c -k --keepParent "Bloodhouse Studio.app" Bloodhouse-Studio.zip

xcrun notarytool submit Bloodhouse-Studio.zip \
  --keychain-profile bloodhouse-studio-notary --wait

xcrun stapler staple "Bloodhouse Studio.app"
```

Verify Gatekeeper accepts the stapled app:

```bash
spctl --assess --type execute --verbose=4 "Bloodhouse Studio.app"
```

Expected result: `accepted` with `source=Notarized Developer ID`. Then package the stapled app
for release:

```bash
ditto -c -k --keepParent "Bloodhouse Studio.app" bloodhouse-studio-macos-arm64.zip
```

Upload that zip rather than the pre-stapling archive.

## Development checks

From the repository root:

```bash
blood test
blood check
blood lint
```

The main package areas are:

- `pkg/domain` — shared domain types and `EngineKind`
- `pkg/result_session` — query results of one browser tab: streaming, storage, paging and search
- `pkg/result_view` — SQL view wrapping, sorts, parameterized filters, and expression filters
- `pkg/engine`, `pkg/engine_pg`, `pkg/engine_ch` — engine adapters and view execution
- `pkg/api`, `pkg/mcp_srv`, `apps/server` — HTTP/MCP execution proxy
- `apps/studio_ui` — shared Studio state, layout, and interactions
- `apps/studio_web` — browser WASM host and DOM glue
- `apps/studio_web_worker` — web worker that stores and reads query results in the browser
- `apps/studio_desktop` — native app and direct PostgreSQL/ClickHouse backends

## License

[Apache License 2.0](LICENSE)
