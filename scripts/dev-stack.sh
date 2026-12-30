#!/usr/bin/env bash
# Bloodhouse Studio local dev stack: PostgreSQL + ClickHouse + Bloodhouse Studio server.
#
# Usage: scripts/dev-stack.sh <start|stop|restart|status|logs>
#
# Idempotent: start skips anything already healthy; stop is safe when already down.
# All tunables can be overridden via environment variables (see defaults below).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOODHOUSE_STUDIO_HOME="${BLOODHOUSE_STUDIO_HOME:-$HOME/.local/share/bloodhouse-studio}"

# --- PostgreSQL (Docker) ---
PG_CONTAINER="${BLOODHOUSE_STUDIO_PG_CONTAINER:-bloodhouse-studio-postgres}"
PG_IMAGE="${BLOODHOUSE_STUDIO_PG_IMAGE:-postgres:17}"
PG_PORT="${BLOODHOUSE_STUDIO_PG_PORT:-5432}"
PG_USER="${BLOODHOUSE_STUDIO_PG_USER:-bloodhouse-studio}"
PG_PASSWORD="${BLOODHOUSE_STUDIO_PG_PASSWORD:-bloodhouse-studio}"
PG_DB="${BLOODHOUSE_STUDIO_PG_DB:-bloodhouse-studio}"

# --- ClickHouse (local binary) ---
CH_DIR="${BLOODHOUSE_STUDIO_CH_DIR:-$BLOODHOUSE_STUDIO_HOME/clickhouse-server}"
CH_HTTP_PORT="${BLOODHOUSE_STUDIO_CH_HTTP_PORT:-8123}"
CH_TCP_PORT="${BLOODHOUSE_STUDIO_CH_TCP_PORT:-9000}"
CH_PID_FILE="$CH_DIR/clickhouse.pid"
CH_BIN="${BLOODHOUSE_STUDIO_CH_BIN:-}"

# --- Bloodhouse Studio server ---
# 8080 is intentionally not the default here: it is commonly occupied by unrelated
# dev servers on workstations. Override with BLOODHOUSE_STUDIO_PORT if you want 8080.
SERVER_PORT="${BLOODHOUSE_STUDIO_PORT:-18080}"
SERVER_BIN="${BLOODHOUSE_STUDIO_SERVER_BIN:-$BLOODHOUSE_STUDIO_HOME/bin/bloodhouse-studio-server}"
RUN_DIR="$BLOODHOUSE_STUDIO_HOME/run"
LOG_DIR="$BLOODHOUSE_STUDIO_HOME/logs"
SERVER_PID_FILE="$RUN_DIR/server.pid"
SERVER_LOG="$LOG_DIR/server.log"
BUILD_LOG="$LOG_DIR/build.log"
STUDIO_DIR="$ROOT/apps/studio_web/host"
STUDIO_WASM="$STUDIO_DIR/studio.wasm"
RESULTS_WASM="$STUDIO_DIR/results.wasm"
SKIP_BUILD="${BLOODHOUSE_STUDIO_SKIP_BUILD:-0}"
SIGNING_KEY_PATH="${BLOODHOUSE_STUDIO_SIGNING_KEY_PATH:-$BLOODHOUSE_STUDIO_HOME/keys/query-signing-mldsa65.bbks}"
# Local-dev sealed-key mode: stores the ML-KEM master key in a separate 0700 directory so the
# ML-DSA signing keyfile is always envelope-sealed. Note: on a single dev machine this does not
# replace an external KMS/secret mount for production at-rest threat models.
MASTER_KEM_KEY_PATH="${BLOODHOUSE_STUDIO_MASTER_KEM_KEY_PATH:-$BLOODHOUSE_STUDIO_HOME/master/master-mlkem768.bbks}"
DEFAULT_ENGINE="${BLOODHOUSE_STUDIO_DEFAULT_ENGINE:-postgres}"
# Local loopback dev stack defaults:
# - When REQUIRE_ADMIN_FOR_SWITCH=0 and OIDC_ISSUER is empty, enables runtime DSN + Services
#   for loopback local development (`--allow-runtime-dsn --allow-local-dev-dsn`) along with
#   local HTTP/private upstream allowances for local ClickHouse/PostgreSQL hosts.
# - Production or OIDC deployments MUST set BLOODHOUSE_STUDIO_REQUIRE_ADMIN_FOR_SWITCH=1 and configure
#   BLOODHOUSE_STUDIO_OIDC_ISSUER + BLOODHOUSE_STUDIO_OIDC_AUDIENCE with trusted IdP admin role claims.
REQUIRE_ADMIN_FOR_SWITCH="${BLOODHOUSE_STUDIO_REQUIRE_ADMIN_FOR_SWITCH:-0}"
OIDC_ISSUER="${BLOODHOUSE_STUDIO_OIDC_ISSUER:-}"
OIDC_AUDIENCE="${BLOODHOUSE_STUDIO_OIDC_AUDIENCE:-}"
if [ "$REQUIRE_ADMIN_FOR_SWITCH" = "0" ] && [ -z "$OIDC_ISSUER" ]; then
    ALLOW_RUNTIME_DSN="${BLOODHOUSE_STUDIO_ALLOW_RUNTIME_DSN:-1}"
    ALLOW_LOCAL_DEV_DSN="${BLOODHOUSE_STUDIO_ALLOW_LOCAL_DEV_DSN:-1}"
    LOCAL_UPSTREAM_DEFAULT=1
else
    ALLOW_RUNTIME_DSN="${BLOODHOUSE_STUDIO_ALLOW_RUNTIME_DSN:-0}"
    ALLOW_LOCAL_DEV_DSN="${BLOODHOUSE_STUDIO_ALLOW_LOCAL_DEV_DSN:-0}"
    LOCAL_UPSTREAM_DEFAULT=0
fi
ALLOW_HTTP_UPSTREAM="${BLOODHOUSE_STUDIO_ALLOW_HTTP_UPSTREAM-$LOCAL_UPSTREAM_DEFAULT}"
ALLOW_PRIVATE_UPSTREAM_IPS="${BLOODHOUSE_STUDIO_ALLOW_PRIVATE_UPSTREAM_IPS-$LOCAL_UPSTREAM_DEFAULT}"

# ---------- helpers ----------

log()  { printf '==> %s\n' "$*"; }
ok()   { printf '  ok: %s\n' "$*"; }
warn() { printf '  warn: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

port_in_use() {
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

pid_alive() {
    local pid_file="$1"
    [ -f "$pid_file" ] || return 1
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    [ -n "$pid" ] || return 1
    kill -0 "$pid" 2>/dev/null
}

wait_for() {
    # wait_for <description> <timeout_seconds> <command...>
    local desc="$1" timeout="$2"
    shift 2
    local i=0
    while [ "$i" -lt "$timeout" ]; do
        if "$@" >/dev/null 2>&1; then
            return 0
        fi
        sleep 1
        i=$((i + 1))
    done
    return 1
}

find_blood() {
    if command -v blood >/dev/null 2>&1; then
        command -v blood
    elif [ -x "$HOME/.blood/bin/blood" ]; then
        printf '%s\n' "$HOME/.blood/bin/blood"
    else
        return 1
    fi
}

find_clickhouse() {
    if [ -n "$CH_BIN" ] && [ -x "$CH_BIN" ]; then
        printf '%s\n' "$CH_BIN"
    elif command -v clickhouse >/dev/null 2>&1; then
        command -v clickhouse
    elif [ -x /opt/homebrew/bin/clickhouse ]; then
        printf '%s\n' /opt/homebrew/bin/clickhouse
    else
        return 1
    fi
}

# ---------- PostgreSQL ----------

pg_container_exists() {
    docker inspect "$PG_CONTAINER" >/dev/null 2>&1
}

pg_container_running() {
    [ "$(docker inspect -f '{{.State.Running}}' "$PG_CONTAINER" 2>/dev/null || echo false)" = "true" ]
}

pg_ready() {
    docker exec "$PG_CONTAINER" pg_isready -h 127.0.0.1 -U "$PG_USER" -d "$PG_DB" >/dev/null 2>&1
}

start_pg() {
    log "PostgreSQL ($PG_CONTAINER)"
    command -v docker >/dev/null 2>&1 || die "docker not found on PATH"
    docker info >/dev/null 2>&1 || die "Docker daemon is not running (start Docker Desktop and retry)"

    if pg_container_exists; then
        if pg_container_running; then
            ok "container already running"
        else
            log "  starting existing container"
            docker start "$PG_CONTAINER" >/dev/null
        fi
    else
        if port_in_use "$PG_PORT"; then
            die "host port $PG_PORT is already in use; set BLOODHOUSE_STUDIO_PG_PORT to a free port"
        fi
        log "  creating container from $PG_IMAGE"
        docker run -d --name "$PG_CONTAINER" \
            -e POSTGRES_USER="$PG_USER" \
            -e POSTGRES_PASSWORD="$PG_PASSWORD" \
            -e POSTGRES_DB="$PG_DB" \
            -p "127.0.0.1:${PG_PORT}:5432" \
            "$PG_IMAGE" >/dev/null
    fi

    wait_for "postgres readiness" 30 pg_ready || die "PostgreSQL did not become ready (check: docker logs $PG_CONTAINER)"
    ok "ready on 127.0.0.1:$PG_PORT"
    ok "dsn: postgres://$PG_USER@127.0.0.1:$PG_PORT/$PG_DB"
}

stop_pg() {
    log "PostgreSQL ($PG_CONTAINER)"
    if ! command -v docker >/dev/null 2>&1; then
        warn "docker not found; skipping"
        return 0
    fi
    if ! pg_container_exists; then
        ok "container does not exist; nothing to stop"
        return 0
    fi
    if pg_container_running; then
        docker stop "$PG_CONTAINER" >/dev/null
        ok "stopped (container preserved; data kept)"
    else
        ok "already stopped"
    fi
}

status_pg() {
    if ! command -v docker >/dev/null 2>&1; then
        printf '  postgres:   docker not found\n'
        return 1
    fi
    if ! docker info >/dev/null 2>&1; then
        printf '  postgres:   down (docker daemon not running)\n'
        return 1
    fi
    if pg_container_exists && pg_container_running && pg_ready; then
        printf '  postgres:   up (postgres://%s@127.0.0.1:%s/%s)\n' "$PG_USER" "$PG_PORT" "$PG_DB"
        return 0
    fi
    if pg_container_exists && pg_container_running; then
        printf '  postgres:   container running but not ready\n'
        return 1
    fi
    printf '  postgres:   down\n'
    return 1
}

# ---------- ClickHouse ----------

ch_ping() {
    [ "$(curl -sf --max-time 2 "http://127.0.0.1:$CH_HTTP_PORT/ping" 2>/dev/null || true)" = "Ok." ]
}

ch_write_config() {
    mkdir -p "$CH_DIR/data" "$CH_DIR/tmp" "$CH_DIR/log" "$CH_DIR/user_files" "$CH_DIR/format_schemas"
    cat > "$CH_DIR/config.xml" <<EOF
<clickhouse>
    <logger>
        <level>warning</level>
        <console>true</console>
        <log>$CH_DIR/log/clickhouse-server.log</log>
        <errorlog>$CH_DIR/log/clickhouse-server.err.log</errorlog>
    </logger>
    <http_port>$CH_HTTP_PORT</http_port>
    <tcp_port>$CH_TCP_PORT</tcp_port>
    <listen_host>127.0.0.1</listen_host>
    <path>$CH_DIR/data/</path>
    <tmp_path>$CH_DIR/tmp/</tmp_path>
    <user_files_path>$CH_DIR/user_files/</user_files_path>
    <format_schema_path>$CH_DIR/format_schemas/</format_schema_path>
    <users_config>$CH_DIR/users.xml</users_config>
    <default_profile>default</default_profile>
    <default_database>default</default_database>
</clickhouse>
EOF
    cat > "$CH_DIR/users.xml" <<'EOF'
<clickhouse>
    <profiles>
        <default>
            <max_memory_usage>10000000000</max_memory_usage>
        </default>
    </profiles>
    <users>
        <default>
            <password></password>
            <networks>
                <ip>::/0</ip>
            </networks>
            <profile>default</profile>
            <quota>default</quota>
            <access_management>1</access_management>
        </default>
    </users>
    <quotas>
        <default>
            <interval>
                <duration>3600</duration>
                <queries>0</queries>
                <errors>0</errors>
                <result_rows>0</result_rows>
                <read_rows>0</read_rows>
                <execution_time>0</execution_time>
            </interval>
        </default>
    </quotas>
</clickhouse>
EOF
}

start_ch() {
    log "ClickHouse (local binary)"
    if ch_ping; then
        if pid_alive "$CH_PID_FILE"; then
            ok "already running (pid $(cat "$CH_PID_FILE"), http://127.0.0.1:$CH_HTTP_PORT)"
        else
            ok "already running (unmanaged, http://127.0.0.1:$CH_HTTP_PORT)"
        fi
        return 0
    fi

    local ch
    ch="$(find_clickhouse)" || die "clickhouse binary not found (install ClickHouse, or set BLOODHOUSE_STUDIO_CH_BIN)"

    if pid_alive "$CH_PID_FILE"; then
        # Stale/unhealthy managed process: stop it before restarting.
        warn "pid file exists but ping failed; stopping stale process"
        stop_ch >/dev/null 2>&1 || true
    fi

    if port_in_use "$CH_HTTP_PORT"; then
        die "host port $CH_HTTP_PORT is already in use by another process; set BLOODHOUSE_STUDIO_CH_HTTP_PORT"
    fi
    if port_in_use "$CH_TCP_PORT"; then
        die "host port $CH_TCP_PORT is already in use by another process; set BLOODHOUSE_STUDIO_CH_TCP_PORT"
    fi

    ch_write_config
    mkdir -p "$CH_DIR/log"
    nohup "$ch" server --config-file="$CH_DIR/config.xml" > "$CH_DIR/log/stdout.log" 2>&1 < /dev/null &
    echo $! > "$CH_PID_FILE"

    wait_for "ClickHouse readiness" 30 ch_ping || {
        tail -n 20 "$CH_DIR/log/stdout.log" >&2 || true
        die "ClickHouse failed to start on http://127.0.0.1:$CH_HTTP_PORT (logs: $CH_DIR/log/)"
    }
    ok "ready (pid $(cat "$CH_PID_FILE"), http://127.0.0.1:$CH_HTTP_PORT, tcp $CH_TCP_PORT)"
}

stop_ch() {
    log "ClickHouse"
    if pid_alive "$CH_PID_FILE"; then
        local pid
        pid="$(cat "$CH_PID_FILE")"
        kill "$pid" 2>/dev/null || true
        local i=0
        while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 20 ]; do
            sleep 0.5
            i=$((i + 1))
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill -9 "$pid" 2>/dev/null || true
        fi
        rm -f "$CH_PID_FILE"
        ok "stopped (pid $pid)"
    elif ch_ping; then
        warn "ClickHouse responds on port $CH_HTTP_PORT but was not started by this script; leaving it running"
    else
        rm -f "$CH_PID_FILE"
        ok "already stopped"
    fi
}

status_ch() {
    if ch_ping; then
        local pid_note="unmanaged"
        if pid_alive "$CH_PID_FILE"; then
            pid_note="pid $(cat "$CH_PID_FILE")"
        fi
        printf '  clickhouse: up (http://127.0.0.1:%s, tcp %s, %s)\n' "$CH_HTTP_PORT" "$CH_TCP_PORT" "$pid_note"
        return 0
    fi
    printf '  clickhouse: down\n'
    return 1
}

# ---------- Bloodhouse Studio server ----------

server_health() {
    curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/healthz" >/dev/null 2>&1
}

server_needs_build() {
    [ ! -x "$SERVER_BIN" ] && return 0
    [ "$ROOT/workspace.blood" -nt "$SERVER_BIN" ] && return 0
    [ "$ROOT/package.lock" -nt "$SERVER_BIN" ] && return 0
    if find "$ROOT/pkg" "$ROOT/apps/server" -name '*.blood' -newer "$SERVER_BIN" -print -quit | grep -q .; then
        return 0
    fi
    return 1
}

studio_needs_build() {
    [ ! -f "$STUDIO_WASM" ] && return 0
    [ ! -f "$RESULTS_WASM" ] && return 0
    [ "$ROOT/workspace.blood" -nt "$STUDIO_WASM" ] && return 0
    [ "$ROOT/package.lock" -nt "$STUDIO_WASM" ] && return 0
    if find "$ROOT/pkg" "$ROOT/apps/studio_ui" "$ROOT/apps/studio_web/src" "$ROOT/apps/studio_web_worker/src" \
        -name '*.blood' -newer "$STUDIO_WASM" -print -quit | grep -q .; then
        return 0
    fi
    return 1
}

build_server() {
    mkdir -p "$(dirname "$SERVER_BIN")" "$LOG_DIR"
    local blood
    blood="$(find_blood)" || die "blood toolchain not found (expected on PATH or ~/.blood/bin/blood)"

    if [ "$SKIP_BUILD" = "1" ]; then
        if [ ! -x "$SERVER_BIN" ]; then
            die "BLOODHOUSE_STUDIO_SKIP_BUILD=1 but $SERVER_BIN does not exist"
        fi
        if [ ! -f "$STUDIO_WASM" ]; then
            die "BLOODHOUSE_STUDIO_SKIP_BUILD=1 but $STUDIO_WASM does not exist"
        fi
        return 0
    fi

    if server_needs_build; then
        log "Building Bloodhouse Studio server (API + MCP + static UI host) -> $SERVER_BIN"
        if ! (cd "$ROOT" && "$blood" build apps/server -o "$SERVER_BIN") > "$BUILD_LOG" 2>&1; then
            tail -n 30 "$BUILD_LOG" >&2 || true
            die "blood build apps/server failed (full log: $BUILD_LOG)"
        fi
        ok "server binary built"
    fi

    if studio_needs_build; then
        local wasm_ld="${BLOOD_WASM_LD:-}"
        if [ -z "$wasm_ld" ]; then
            if [ -x /opt/homebrew/opt/lld/bin/wasm-ld ]; then
                wasm_ld="/opt/homebrew/opt/lld/bin/wasm-ld"
            else
                wasm_ld="$(command -v wasm-ld 2>/dev/null || true)"
            fi
        fi
        [ -n "$wasm_ld" ] && [ -x "$wasm_ld" ] || die "wasm-ld not found (install lld, or set BLOOD_WASM_LD)"
        log "Building Studio GPU UI WASM -> $STUDIO_WASM"
        if ! (cd "$ROOT" && BLOOD_WASM_LD="$wasm_ld" \
            "$blood" build apps/studio_web --target wasm32-unknown-unknown --emit cdylib \
            -o "$STUDIO_WASM") >> "$BUILD_LOG" 2>&1; then
            tail -n 30 "$BUILD_LOG" >&2 || true
            die "blood build apps/studio_web failed (full log: $BUILD_LOG)"
        fi
        log "Building Studio results worker WASM -> $RESULTS_WASM"
        if ! (cd "$ROOT" && BLOOD_WASM_LD="$wasm_ld" \
            "$blood" build apps/studio_web_worker --target wasm32-unknown-unknown --emit cdylib \
            -o "$RESULTS_WASM") >> "$BUILD_LOG" 2>&1; then
            tail -n 30 "$BUILD_LOG" >&2 || true
            die "blood build apps/studio_web_worker failed (full log: $BUILD_LOG)"
        fi
        ok "studio wasm built"
    fi
}

# --- endpoint probes (API REST, MCP HTTP, Studio UI) ---

api_ok() {
    curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/api/v1/openapi.json" >/dev/null 2>&1 \
        && curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/api/v1/connection" >/dev/null 2>&1
}

mcp_ok() {
    local resp
    resp="$(curl -sf --max-time 2 -X POST "http://127.0.0.1:$SERVER_PORT/mcp" \
        -H 'content-type: application/json' \
        -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' 2>/dev/null || true)"
    case "$resp" in
        *'"result"'*) return 0 ;;
        *) return 1 ;;
    esac
}

ui_ok() {
    local html
    html="$(curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/" 2>/dev/null || true)"
    case "$html" in
        *gpu-canvas*) ;;
        *) return 1 ;;
    esac
    curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/host.js" >/dev/null 2>&1 || return 1
    curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/studio.wasm" >/dev/null 2>&1 || return 1
    curl -sf --max-time 2 "http://127.0.0.1:$SERVER_PORT/results.wasm" >/dev/null 2>&1 || return 1
    return 0
}

start_server() {
    log "Bloodhouse Studio server"
    if server_health; then
        if pid_alive "$SERVER_PID_FILE"; then
            ok "already running (pid $(cat "$SERVER_PID_FILE"), http://127.0.0.1:$SERVER_PORT)"
        else
            ok "already running (unmanaged, http://127.0.0.1:$SERVER_PORT)"
        fi
        return 0
    fi

    if pid_alive "$SERVER_PID_FILE"; then
        warn "pid file exists but /healthz failed; stopping stale process"
        stop_server >/dev/null 2>&1 || true
    fi

    build_server

    if port_in_use "$SERVER_PORT"; then
        die "host port $SERVER_PORT is already in use by another process; set BLOODHOUSE_STUDIO_PORT to a free port"
    fi

    mkdir -p "$RUN_DIR" "$LOG_DIR"
    mkdir -p -m 0700 "$(dirname "$SIGNING_KEY_PATH")" "$(dirname "$MASTER_KEM_KEY_PATH")"
    local server_args=(
        --port "$SERVER_PORT"
        --studio-dir "$STUDIO_DIR"
        --default-engine "$DEFAULT_ENGINE"
        --signing-key-path "$SIGNING_KEY_PATH"
        --master-kem-key-path "$MASTER_KEM_KEY_PATH"
    )
    if [ "$ALLOW_RUNTIME_DSN" = "1" ] || [ "$ALLOW_RUNTIME_DSN" = "true" ]; then
        server_args+=(--allow-runtime-dsn)
    fi
    if [ "$ALLOW_LOCAL_DEV_DSN" = "1" ] || [ "$ALLOW_LOCAL_DEV_DSN" = "true" ]; then
        server_args+=(--allow-local-dev-dsn)
    fi
    if [ "$REQUIRE_ADMIN_FOR_SWITCH" = "1" ] || [ "$REQUIRE_ADMIN_FOR_SWITCH" = "true" ]; then
        server_args+=(--require-admin-for-switch)
    fi
    if [ -n "$OIDC_ISSUER" ]; then
        server_args+=(--oidc-issuer "$OIDC_ISSUER")
    fi
    if [ -n "$OIDC_AUDIENCE" ]; then
        server_args+=(--oidc-audience "$OIDC_AUDIENCE")
    fi
    BLOODHOUSE_STUDIO_PG_URL="${BLOODHOUSE_STUDIO_PG_URL:-postgres://$PG_USER:$PG_PASSWORD@127.0.0.1:$PG_PORT/$PG_DB}" \
    BLOODHOUSE_STUDIO_CH_URL="${BLOODHOUSE_STUDIO_CH_URL:-http://127.0.0.1:$CH_HTTP_PORT}" \
    BLOODHOUSE_STUDIO_ALLOW_HTTP_UPSTREAM="$ALLOW_HTTP_UPSTREAM" \
    BLOODHOUSE_STUDIO_ALLOW_PRIVATE_UPSTREAM_IPS="$ALLOW_PRIVATE_UPSTREAM_IPS" \
    nohup "$SERVER_BIN" "${server_args[@]}" \
        > "$SERVER_LOG" 2>&1 < /dev/null &
    echo $! > "$SERVER_PID_FILE"

    wait_for "Bloodhouse Studio server readiness" 20 server_health || {
        tail -n 20 "$SERVER_LOG" >&2 || true
        die "Bloodhouse Studio server failed to start on port $SERVER_PORT (log: $SERVER_LOG)"
    }
    ok "ready (pid $(cat "$SERVER_PID_FILE"), http://127.0.0.1:$SERVER_PORT)"

    api_ok || die "REST API probe failed (GET /api/v1/openapi.json); see $SERVER_LOG"
    mcp_ok || die "MCP HTTP probe failed (POST /mcp initialize); see $SERVER_LOG"
    ui_ok  || die "Studio UI probe failed (GET / /host.js /studio.wasm); see $SERVER_LOG"

    ok "REST API:   http://127.0.0.1:$SERVER_PORT/api/v1/  (openapi: /api/v1/openapi.json)"
    ok "MCP HTTP:   http://127.0.0.1:$SERVER_PORT/mcp  (stdio: $SERVER_BIN --mcp-stdio)"
    ok "Studio UI:  http://127.0.0.1:$SERVER_PORT/"
    ok "Health:     http://127.0.0.1:$SERVER_PORT/healthz"
}

stop_server() {
    log "Bloodhouse Studio server"
    if pid_alive "$SERVER_PID_FILE"; then
        local pid
        pid="$(cat "$SERVER_PID_FILE")"
        kill "$pid" 2>/dev/null || true
        local i=0
        while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 20 ]; do
            sleep 0.25
            i=$((i + 1))
        done
        if kill -0 "$pid" 2>/dev/null; then
            kill -9 "$pid" 2>/dev/null || true
        fi
        rm -f "$SERVER_PID_FILE"
        ok "stopped (pid $pid)"
    elif server_health; then
        warn "port $SERVER_PORT responds but the server was not started by this script; leaving it running"
    else
        rm -f "$SERVER_PID_FILE"
        ok "already stopped"
    fi
}

status_server() {
    if server_health; then
        local pid_note="unmanaged"
        if pid_alive "$SERVER_PID_FILE"; then
            pid_note="pid $(cat "$SERVER_PID_FILE")"
        fi
        printf '  server:     up (http://127.0.0.1:%s, %s)\n' "$SERVER_PORT" "$pid_note"
        local rc=0
        if api_ok; then printf '  api:        up (GET /api/v1/openapi.json)\n'; else printf '  api:        FAILING\n'; rc=1; fi
        if mcp_ok; then printf '  mcp:        up (POST /mcp)\n'; else printf '  mcp:        FAILING\n'; rc=1; fi
        if ui_ok;  then printf '  ui:         up (http://127.0.0.1:%s/)\n' "$SERVER_PORT"; else printf '  ui:         FAILING\n'; rc=1; fi
        return "$rc"
    fi
    printf '  server:     down\n'
    return 1
}

# ---------- commands ----------

cmd_start() {
    start_pg
    start_ch
    start_server
    log "Stack is up."
}

cmd_stop() {
    stop_server
    stop_ch
    stop_pg
    log "Stack is stopped (Postgres container preserved)."
}

cmd_restart() {
    cmd_stop
    cmd_start
}

cmd_status() {
    local rc=0
    status_pg || rc=1
    status_ch || rc=1
    status_server || rc=1
    return "$rc"
}

cmd_logs() {
    log "PostgreSQL (container $PG_CONTAINER, last 50 lines)"
    if command -v docker >/dev/null 2>&1 && pg_container_exists; then
        docker logs --tail 50 "$PG_CONTAINER" 2>&1 || true
    else
        printf '  (no container)\n'
    fi
    log "ClickHouse ($CH_DIR/log/stdout.log, last 50 lines)"
    tail -n 50 "$CH_DIR/log/stdout.log" 2>/dev/null || printf '  (no log)\n'
    log "Bloodhouse Studio server ($SERVER_LOG, last 50 lines)"
    tail -n 50 "$SERVER_LOG" 2>/dev/null || printf '  (no log)\n'
}

usage() {
    cat <<EOF
Usage: $(basename "$0") <command>

Commands:
  start      Build (if stale) and start Postgres, ClickHouse, and the Bloodhouse Studio server
             serving REST API + MCP HTTP + Studio GPU UI (skips healthy components)
  stop       Stop the Bloodhouse Studio server, ClickHouse, and the PostgreSQL container
  restart    Stop then start the whole stack
  status     Show health of Postgres, ClickHouse, server, API, MCP, UI
             (exits non-zero if anything is down)
  logs       Tail recent logs for all components

Environment overrides:
  BLOODHOUSE_STUDIO_PG_CONTAINER (default bloodhouse-studio-postgres), BLOODHOUSE_STUDIO_PG_PORT (5432)
  BLOODHOUSE_STUDIO_PG_USER/PASSWORD/DB (bloodhouse-studio), BLOODHOUSE_STUDIO_PG_IMAGE (postgres:17)
  BLOODHOUSE_STUDIO_CH_DIR ($BLOODHOUSE_STUDIO_HOME/clickhouse-server), BLOODHOUSE_STUDIO_CH_HTTP_PORT (8123)
  BLOODHOUSE_STUDIO_CH_TCP_PORT (9000), BLOODHOUSE_STUDIO_CH_BIN (auto-detected)
  BLOODHOUSE_STUDIO_PORT (18080), BLOODHOUSE_STUDIO_SERVER_BIN ($BLOODHOUSE_STUDIO_HOME/bin/bloodhouse-studio-server)
  BLOODHOUSE_STUDIO_SKIP_BUILD (0)
EOF
}

main() {
    local cmd="${1:-}"
    case "$cmd" in
        start)   cmd_start ;;
        stop)    cmd_stop ;;
        restart) cmd_restart ;;
        status)  cmd_status ;;
        logs)    cmd_logs ;;
        ""|-h|--help|help) usage ;;
        *) usage >&2; exit 2 ;;
    esac
}

main "$@"
