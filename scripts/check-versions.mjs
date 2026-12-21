// Verifies that shared protocol/SDK dependency pins stay aligned across
// on-chain (Aiken), off-chain (Node/TS), and frontend (Vite/React).
// Exits 0 on exact match, 1 with diagnostics on any drift.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function stripV(version) {
  return String(version).trim().replace(/^v/, "");
}

function readTomlDepVersions(path, depName) {
  const text = readFileSync(path, "utf-8");
  const escaped = depName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `name\\s*=\\s*"${escaped}"[\\s\\S]{0,160}?version\\s*=\\s*"([^"]+)"`,
    "g",
  );
  const matches = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    matches.push(m[1]);
  }
  return matches;
}

function readPackageJsonDep(path, depName) {
  const pkg = JSON.parse(readFileSync(path, "utf-8"));
  return (
    pkg.dependencies?.[depName] ??
    pkg.devDependencies?.[depName] ??
    null
  );
}

function readLockfileDep(path, depName) {
  if (!existsSync(path)) return null;
  const lock = JSON.parse(readFileSync(path, "utf-8"));
  return lock.packages?.[`node_modules/${depName}`]?.version ?? null;
}

const checks = [];

function record(group, source, version) {
  checks.push({ group, source, raw: version, normalized: version ? stripV(version) : null });
}

// 1. contracts-library alignment across Aiken and MeshJS packages
const aikenToml = resolve(root, "on-chain/aiken.toml");
const aikenLock = resolve(root, "on-chain/aiken.lock");
const offChainPkg = resolve(root, "off-chain/package.json");
const offChainLock = resolve(root, "off-chain/package-lock.json");
const frontendPkg = resolve(root, "frontend/package.json");
const frontendLock = resolve(root, "frontend/package-lock.json");

for (const v of readTomlDepVersions(aikenToml, "input-output-hk/contracts-library-aiken")) {
  record("contracts-library", "on-chain/aiken.toml", v);
}
for (const v of readTomlDepVersions(aikenLock, "input-output-hk/contracts-library-aiken")) {
  record("contracts-library", "on-chain/aiken.lock", v);
}
record(
  "contracts-library",
  "off-chain/package.json",
  readPackageJsonDep(offChainPkg, "@contracts-library/meshjs"),
);
const offChainClLock = readLockfileDep(offChainLock, "@contracts-library/meshjs");
if (offChainClLock) {
  record("contracts-library", "off-chain/package-lock.json", offChainClLock);
}
const frontendClLock = readLockfileDep(frontendLock, "@contracts-library/meshjs");
if (frontendClLock) {
  record("contracts-library", "frontend/package-lock.json", frontendClLock);
}

// 2. @meshsdk/core alignment across off-chain and frontend
record(
  "@meshsdk/core",
  "off-chain/package.json",
  readPackageJsonDep(offChainPkg, "@meshsdk/core"),
);
record(
  "@meshsdk/core",
  "frontend/package.json",
  readPackageJsonDep(frontendPkg, "@meshsdk/core"),
);

let failed = false;
const groups = [...new Set(checks.map((c) => c.group))];
for (const group of groups) {
  const entries = checks.filter((c) => c.group === group);
  const missing = entries.filter((e) => !e.normalized);
  const distinct = [...new Set(entries.map((e) => e.normalized).filter(Boolean))];
  const ok = missing.length === 0 && distinct.length === 1;
  console.log(`${ok ? "OK" : "FAIL"}  ${group}`);
  for (const e of entries) {
    console.log(`      - ${e.source}: ${e.raw ?? "<missing>"}`);
  }
  if (!ok) {
    failed = true;
    if (missing.length > 0) {
      console.error(`      Error: missing version entry in ${missing.map((m) => m.source).join(", ")}`);
    }
    if (distinct.length > 1) {
      console.error(`      Error: mismatched versions (${distinct.join(" vs ")})`);
    }
  }
}

if (failed) {
  process.exit(1);
}
console.log("\nAll pinned versions are aligned.");
