[private]
default:
    @just --list

# Install locked dependencies and initialize Git hooks via the prepare lifecycle.
prepare:
    #!/usr/bin/env bash
    set -e
    shopt -s nullglob
    stamp=".prepare-ts"
    changed=false
    for file in pnpm-lock.yaml pnpm-workspace.yaml package.json \
        contracts/out/proto-desktop-ts/package.json contracts/out/proto-gateway-ts/package.json \
        contracts/out/proto-mobile-ts/package.json \
        gateway/ts/package.json gateway/tests/package.json desktop/package.json \
        mobile/package.json packages/*/package.json crates/*/napi/package.json; do
        if [ ! -f "$stamp" ] || [ "$file" -nt "$stamp" ]; then
            changed=true
            break
        fi
    done
    if [ "$changed" = false ] && [ -f node_modules/.modules.yaml ] && [ -f .husky/_/pre-commit ]; then
        echo "Dependencies unchanged, skipping prepare"
        exit 0
    fi
    pnpm install --frozen-lockfile
    touch "$stamp"

# Switch the shared desktop development instance to this workspace.
start:
    #!/usr/bin/env bash
    set -e
    just prepare
    pidfile="$HOME/.xiaowei/.dev.pid"
    mkdir -p "$(dirname "$pidfile")"
    kill_tree() {
        local pid i alive
        local root_pid=$1
        # Production allows six seconds per TERM phase; tests may shorten the poll count.
        local grace_polls=${2:-30}
        local -a graceful_pids=()
        local -a dev_pids=()
        collect_tree() {
            local pid=$1 child
            # Freeze supervisors before collecting children so they cannot respawn them.
            kill -STOP "$pid" 2>/dev/null || return 0
            dev_pids+=("$pid")
            for child in $(pgrep -P "$pid" 2>/dev/null); do
                collect_tree "$child"
            done
        }
        snapshot_tree() {
            local pid=$1 child
            kill -0 "$pid" 2>/dev/null || return 0
            graceful_pids+=("$pid")
            for child in $(pgrep -P "$pid" 2>/dev/null); do
                snapshot_tree "$child"
            done
        }
        snapshot_tree "$root_pid"
        # Let dev.mjs use the same IPC shutdown path as terminal Ctrl+C.
        kill -TERM "$root_pid" 2>/dev/null || true
        for ((i=0; i<grace_polls; i++)); do
            alive=false
            for pid in "${graceful_pids[@]}"; do
                if kill -0 "$pid" 2>/dev/null; then alive=true; fi
            done
            if [ "$alive" = false ]; then return 0; fi
            sleep 0.2
        done
        # Legacy launchers or stalled shutdowns still need descendant cleanup.
        for pid in "${graceful_pids[@]}"; do
            collect_tree "$pid"
        done
        for ((i=${#dev_pids[@]}-1; i>=0; i--)); do
            pid=${dev_pids[$i]}
            kill -TERM "$pid" 2>/dev/null || true
            kill -CONT "$pid" 2>/dev/null || true
        done
        # Keep the snapshot: descendants may be reparented after their supervisor exits.
        for ((i=0; i<grace_polls+20; i++)); do
            alive=false
            for pid in "${dev_pids[@]}"; do
                if kill -0 "$pid" 2>/dev/null; then alive=true; fi
            done
            if [ "$alive" = false ]; then return 0; fi
            if [ "$i" -eq "$grace_polls" ]; then
                for pid in "${dev_pids[@]}"; do
                    kill -KILL "$pid" 2>/dev/null || true
                done
            fi
            sleep 0.2
        done
        echo "Previous dev processes did not exit; cancelling startup." >&2
        return 1
    }
    if [ -f "$pidfile" ]; then
        old_pid=$(cat "$pidfile")
        if [[ "$old_pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$old_pid" 2>/dev/null; then
            echo "Killing previous dev instance (pid $old_pid)..."
            kill_tree "$old_pid"
        fi
    fi
    # Record dev.mjs itself: with pnpm dev, $! identifies pnpm, not the shutdown coordinator.
    # Send SIGTERM directly to dev.mjs so it uses the Ctrl+C IPC cleanup path without pnpm forwarding.
    node scripts/dev/dev.mjs <&0 &
    child_pid=$!
    echo "$child_pid" > "$pidfile"
    cleanup() {
        kill_tree "$child_pid"
        if [ "$(cat "$pidfile" 2>/dev/null)" = "$child_pid" ]; then
            rm -f "$pidfile"
        fi
    }
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP
    wait "$child_pid"

# Restart this workspace's running desktop app.
rs:
    touch desktop/.rs

# Inspect or operate this workspace's running app through the paired Rust CLI.
[positional-arguments]
inspect *args:
    cargo run --quiet --locked --manifest-path "{{justfile_directory()}}/Cargo.toml" \
        -p xiaowei-inspect -- --workspace "{{justfile_directory()}}" "$@"

# Preview UI components independently of Electron.
storybook:
    pnpm --dir desktop storybook

# Start the interactive Go development server.
server:
    node scripts/dev/server.mjs

# Manage the shared PostgreSQL container: start, stop, restart, status.
[positional-arguments]
db *args:
    node scripts/dev/pgsql.mjs "$@"

# Generate contracts and their Rust Gateway bindings.
gen: prepare
    pnpm contracts:generate
    pnpm gateway:generate

# Format source files explicitly.
format:
    pnpm exec biome check --write .
    cargo fmt --all
    cd server && go fmt ./...
    cd contracts/out/proto-server-go && go fmt ./...
    cd contracts/out/proto-gateway-go && go fmt ./...
    cd gateway/go && go fmt ./...

# Check without changing source or the Git index.
check:
    cargo fmt --all --check
    cargo check -p xw-gateway --no-default-features --locked
    cargo check -p xiaowei-inspect --locked
    cargo check -p xiaowei-server-agent --locked
    pnpm check
    cd server && test -z "$(gofmt -l .)"
    cd server && go vet ./...
    cd contracts/out/proto-server-go && test -z "$(gofmt -l .)"
    cd contracts/out/proto-server-go && go vet ./...
    cd contracts/out/proto-gateway-go && test -z "$(gofmt -l .)"
    cd contracts/out/proto-gateway-go && go vet ./...
    cd gateway/go && test -z "$(gofmt -l .)"
    cd gateway/go && go vet ./...

# Run regression tests.
test:
    cargo test --workspace --locked
    pnpm test
    pnpm contracts:test
    cd server && go test ./...

# Build desktop bundles and Go server.
build:
    pnpm build
    cd server && go build -trimpath -o bin/xiaowei-server ./cmd/server

# Clean build outputs; the main workspace also cleans its linked worktrees/ workspaces.
clean:
    node scripts/clean.mjs

# Run the mobile app on an iOS device or simulator.
[positional-arguments]
ios target="": prepare
    @node scripts/mobile/dev.mjs ios "$1"

# Run the mobile app on an Android device or emulator.
[positional-arguments]
android target="": prepare
    @node scripts/mobile/dev.mjs android "$1"

# Run Go integration tests with a freshly built Rust Agent on private Unix sockets.
test-server-agent:
    cargo build --locked --target-dir target -p xiaowei-server-agent
    XIAOWEI_TEST_AGENT_BIN="$PWD/target/debug/xiaowei-server-agent" \
        go -C server test -race -count=1 ./internal/assistant ./internal/llm
