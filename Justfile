# liquivest — Cardano protocol project
# Cross-platform Justfile (Linux, macOS, and Windows PowerShell).

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# --- On-chain (Aiken) ---
build-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · building · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile build

test-on-chain:
    @echo '{{BOLD + CYAN}}▶ on-chain · testing · Aiken{{NORMAL}}'
    @just -f on-chain/Justfile test

# --- Off-chain (MeshJS) ---
build-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · building · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile build

test-off-chain:
    @echo '{{BOLD + CYAN}}▶ off-chain · testing · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile test

# --- Server (Hono + node:sqlite) ---
build-server:
    @echo '{{BOLD + CYAN}}▶ server · building · Hono{{NORMAL}}'
    @just -f server/Justfile build

test-server:
    @echo '{{BOLD + CYAN}}▶ server · testing · Hono{{NORMAL}}'
    @just -f server/Justfile test

# --- Devnet (Yaci DevKit) ---
test-integration:
    @echo '{{BOLD + CYAN}}▶ devnet · integration test · Yaci DevKit{{NORMAL}}'
    @just -f devnet/Justfile test

# --- Aggregate tasks ---
[windows]
build-frontend: build-off-chain
    @echo '{{BOLD + CYAN}}▶ frontend · building · Vite{{NORMAL}}'
    @if (-not (Test-Path 'frontend/node_modules')) { Push-Location frontend; npm install --no-fund --no-audit --loglevel=error; Pop-Location }
    Push-Location frontend; npm run --silent build; Pop-Location

[unix]
build-frontend: build-off-chain
    @echo '{{BOLD + CYAN}}▶ frontend · building · Vite{{NORMAL}}'
    cd frontend && npm ci --silent && npm run build

build: build-on-chain build-off-chain build-server build-frontend
    @echo '{{BOLD + GREEN}}✓ Build complete{{NORMAL}}'

# Build the blueprint first (consumers read ../blueprint/plutus.json), then run
# each component's tests in role order.
test: build-on-chain test-on-chain test-off-chain test-server test-integration
    @echo '{{BOLD + BLACK + BG_GREEN}}  ✓  All tests passed  {{NORMAL}}'

# One-command quickstart: build on-chain + off-chain and launch the Preprod dApp.
demo: build frontend

# --- Frontend (Vite + React) ---
[unix]
frontend:
    @if [ ! -d off-chain/dist ]; then just build; fi
    @if [ ! -d frontend/node_modules ]; then cd frontend && npm install --no-fund --no-audit --loglevel=error; fi
    cd frontend && npm run dev -- --host

[windows]
frontend:
    @if (-not (Test-Path 'off-chain/dist')) { just build }
    @if (-not (Test-Path 'frontend/node_modules')) { Push-Location frontend; npm install --no-fund --no-audit --loglevel=error; Pop-Location }
    Push-Location frontend; npm run dev -- --host; Pop-Location

[unix]
clean:
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    just -f devnet/Justfile clean
    rm -f blueprint/plutus.json
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'

[windows]
clean:
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    just -f devnet/Justfile clean
    @if (Test-Path 'blueprint/plutus.json') { Remove-Item -Force 'blueprint/plutus.json' }
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'
