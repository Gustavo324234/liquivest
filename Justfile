# liquivest — Cardano protocol project
# Cross-platform Justfile (Linux, macOS, and Windows PowerShell).
#
# Devnet integration tests are required by default (`CARDANO_INIT_REQUIRE_DEVNET=1`).
# To skip devnet locally when Docker/yaci-devkit is unavailable, run:
#   CARDANO_INIT_REQUIRE_DEVNET="" just test    (Unix)
#   $env:CARDANO_INIT_REQUIRE_DEVNET=""; just test  (PowerShell)

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

export CARDANO_INIT_REQUIRE_DEVNET := env("CARDANO_INIT_REQUIRE_DEVNET", "1")

default:
    @just --list

# --- Static & version checks ---
check-versions:
    @echo '{{BOLD + CYAN}}▶ repo · checking pinned dependency versions{{NORMAL}}'
    @node scripts/check-versions.mjs

fmt-check:
    @echo '{{BOLD + CYAN}}▶ on-chain · checking Aiken formatting{{NORMAL}}'
    @just -f on-chain/Justfile fmt-check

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

# Package tests need the blueprint, so they build it first: it is a build
# artifact and is absent in a fresh checkout (CI) until someone builds.
test-off-chain: build-on-chain
    @echo '{{BOLD + CYAN}}▶ off-chain · testing · MeshJS{{NORMAL}}'
    @just -f off-chain/Justfile test

# --- Server (Hono + node:sqlite) ---
build-server:
    @echo '{{BOLD + CYAN}}▶ server · building · Hono{{NORMAL}}'
    @just -f server/Justfile build

test-server: build-on-chain
    @echo '{{BOLD + CYAN}}▶ server · testing · Hono{{NORMAL}}'
    @just -f server/Justfile test

# --- Frontend (Vite + React) ---
build-frontend: build-off-chain
    @echo '{{BOLD + CYAN}}▶ frontend · building · Vite{{NORMAL}}'
    @just -f frontend/Justfile build

test-frontend: build-on-chain build-off-chain
    @echo '{{BOLD + CYAN}}▶ frontend · testing · Vitest{{NORMAL}}'
    @just -f frontend/Justfile test

# --- Devnet (Yaci DevKit) ---
test-integration:
    @echo '{{BOLD + CYAN}}▶ devnet · integration test · Yaci DevKit{{NORMAL}}'
    @just -f devnet/Justfile test

# --- Aggregate tasks ---
build: build-on-chain build-off-chain build-server build-frontend
    @echo '{{BOLD + GREEN}}✓ Build complete{{NORMAL}}'

# All non-devnet checks and unit tests.
test-unit: check-versions fmt-check build-on-chain test-on-chain test-off-chain test-server test-frontend
    @echo '{{BOLD + GREEN}}✓ Unit tests and static checks passed{{NORMAL}}'

# Full gate: version checks, formatting, all unit tests, and devnet integration tests.
test: test-unit test-integration
    @echo '{{BOLD + BLACK + BG_GREEN}}  ✓  All tests passed  {{NORMAL}}'

# One-command quickstart: build on-chain + off-chain and launch the Preprod dApp.
demo: build frontend

# --- Frontend dev server ---
frontend:
    @just -f frontend/Justfile dev

[unix]
clean:
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    just -f server/Justfile clean
    just -f frontend/Justfile clean
    just -f devnet/Justfile clean
    rm -f blueprint/plutus.json
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'

[windows]
clean:
    just -f on-chain/Justfile clean
    just -f off-chain/Justfile clean
    just -f server/Justfile clean
    just -f frontend/Justfile clean
    just -f devnet/Justfile clean
    @if (Test-Path 'blueprint/plutus.json') { Remove-Item -Force 'blueprint/plutus.json' }
    @echo '{{BOLD + GREEN}}✓ Clean complete{{NORMAL}}'
