#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";

import { loadSchema, operationList } from "./lib/graphql.mjs";
import { webLogin } from "./lib/auth.mjs";
import { newRunId } from "./lib/native.mjs";
import { isLocalUrl, startThrowaway } from "./lib/spawn.mjs";
import { Recorder, printConsole, writeReports } from "./lib/report.mjs";
import { runWebFlow } from "./tests/web.mjs";
import { runAndroidFlow } from "./tests/android.mjs";
import { runRoleMatrix } from "./tests/matrix.mjs";
import { runUnauthenticatedProbes } from "./tests/unauth.mjs";
import { runHttpChecks } from "./tests/http.mjs";
import { runErrorChecks } from "./tests/errors.mjs";
import { checkCoverage } from "./tests/coverage.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const args = process.argv.slice(2);
const value = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(name);
const clientProfile = value("--client", "all");
if (!["web", "android", "all"].includes(clientProfile)) {
  console.error(`invalid --client ${clientProfile}; use web, android, or all`);
  process.exit(2);
}
const baseUrlArg = value("--base-url", "http://localhost:3000");
const allowThrowawayMutations = flag("--allow-throwaway-mutations");
const mutationsEnabled = flag("--spawn") || allowThrowawayMutations;
if (!isLocalUrl(baseUrlArg) && !flag("--i-know-this-is-not-production")) {
  console.error(
    "refusing non-local --base-url without --i-know-this-is-not-production",
  );
  process.exit(2);
}
if (
  flag("--spawn") &&
  !isLocalUrl(baseUrlArg) &&
  baseUrlArg !== "http://localhost:3000"
) {
  console.error("--spawn cannot be combined with a non-local --base-url");
  process.exit(2);
}
if (allowThrowawayMutations && !flag("--spawn")) {
  console.warn(
    "WARNING: --allow-throwaway-mutations is enabled. This writes to the target API/database; use it only against a disposable throwaway environment, never a shared dev/staging/production API.",
  );
}
if (!mutationsEnabled) {
  console.warn(
    "Read-only mode: no seed login, no mutations, and no session changes. Only anonymous checks run; use --spawn or --allow-throwaway-mutations against a throwaway API/database for authenticated flows.",
  );
}

const stamp = new Date()
  .toISOString()
  .replace(/[-:.TZ]/g, "")
  .slice(0, 15);
const outDir = join(root, "scripts/api-test/out", stamp);
mkdirSync(outDir, { recursive: true });
const rec = new Recorder(clientProfile);
const runId = newRunId("showcase");
const abortController = new AbortController();
let spawned = null;
let spawnedCleanup = null;
let spawnedResources = null;
let startPromise = null;
let cleanupPromise = null;
let exitCode = 1;

function cleanupAll() {
  const cleanup = spawned?.cleanup ?? spawnedCleanup;
  if (!cleanup) return Promise.resolve();
  if (!cleanupPromise) cleanupPromise = cleanup();
  return cleanupPromise;
}

function remainingResourceCommands() {
  const container = spawned?.container ?? spawnedResources?.container;
  const volume = spawned?.volume ?? spawnedResources?.volume;
  const lines = [
    "Forced exit; cleanup may still be running. Possible remaining resources:",
  ];
  if (container) {
    lines.push(
      `- container: ${container}`,
      `  cleanup: podman rm -f ${container}`,
    );
  }
  if (volume) {
    lines.push(`- volume: ${volume}`, `  cleanup: podman volume rm ${volume}`);
  }
  if (!container && !volume) {
    lines.push("- no podman container/volume recorded yet");
  }
  lines.push(
    "- API process (if running): pgrep -af 'tsx src/server.ts'",
    "  cleanup: pkill -f 'tsx src/server.ts'",
  );
  return lines.join("\n");
}

let signalHandled = false;
let signalExitCode = null;
let signalExitPromise = null;
function handleSignal(signal, code) {
  if (signalHandled) {
    console.error(
      `Received second ${signal}; forcing exit with code ${code} without waiting for cleanup.`,
    );
    console.error(remainingResourceCommands());
    process.exit(code);
  }
  signalHandled = true;
  signalExitCode = code;
  console.error(
    `Received ${signal}; cleaning up spawned processes and podman resources...`,
  );
  abortController.abort(new Error(`Received ${signal}`));
  signalExitPromise = (async () => {
    if (startPromise) await startPromise.catch(() => {});
    await cleanupAll();
    process.exit(code);
  })().catch((error) => {
    console.error(
      `Cleanup failed after ${signal}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(code);
  });
}
process.on("SIGINT", () => handleSignal("SIGINT", 130));
process.on("SIGTERM", () => handleSignal("SIGTERM", 143));

try {
  let baseUrl = baseUrlArg;
  if (flag("--spawn")) {
    console.log("Starting throwaway PostgreSQL and API...");
    startPromise = startThrowaway({
      root,
      outDir,
      signal: abortController.signal,
      onCleanupReady: (cleanup, resources) => {
        spawnedCleanup = cleanup;
        spawnedResources = resources;
      },
    });
    spawned = await startPromise;
    baseUrl = spawned.baseUrl;
  }
  const health = await fetch(`${baseUrl}/healthz`);
  if (!health.ok) throw new Error(`healthz returned ${health.status}`);

  const schema = loadSchema(root);
  const operations = operationList(schema);
  const clients = mutationsEnabled
    ? {
        owner: await webLogin(baseUrl, "owner"),
        admin: await webLogin(baseUrl, "admin"),
        cashier: await webLogin(baseUrl, "kasir"),
        warehouse: await webLogin(baseUrl, "gudang"),
      }
    : null;
  const ctx = {
    root,
    baseUrl,
    schema,
    operations,
    clients,
    rec,
    profile: clientProfile,
    covered: new Set(),
    failedOps: new Set(),
    skippedOps: new Set(),
    errorReached: new Set(),
    mutationsEnabled,
    ids: {},
    runId,
    errorCodes: [],
    roleMatrix: [],
  };

  if (clientProfile === "web" || clientProfile === "all") {
    if (!mutationsEnabled) {
      rec.na(
        "flow.web",
        "flow",
        "read-only mode: authenticated web flow skipped (no seed login or mutations); use --spawn or --allow-throwaway-mutations",
        "web",
      );
    } else {
      try {
        await runWebFlow(ctx);
        // The logout test rotates the gudang session; restore the warehouse client
        // before the role matrix uses it.
        ctx.clients.warehouse = await webLogin(baseUrl, "gudang");
        rec.pass("flow.web", "flow", "web business flow completed", Date.now());
      } catch (error) {
        rec.fail(
          "flow.web",
          "flow",
          "web flow crashed",
          { message: error.message },
          Date.now(),
        );
      }
    }
  }
  if (clientProfile === "android" || clientProfile === "all") {
    if (!mutationsEnabled) {
      rec.na(
        "flow.android",
        "flow",
        "read-only mode: authenticated Android flow skipped (no seed login or device mutations); use --spawn or --allow-throwaway-mutations",
        "android",
      );
    } else {
      try {
        await runAndroidFlow(ctx);
        rec.pass(
          "flow.android",
          "flow",
          "android flow completed",
          Date.now(),
          "android",
        );
      } catch (error) {
        rec.fail(
          "flow.android",
          "flow",
          "android flow crashed",
          { message: error.message },
          Date.now(),
          "android",
        );
      }
    }
  }

  if (!mutationsEnabled) {
    rec.na(
      "role.matrix",
      "matrix",
      "read-only mode: authenticated role matrix skipped (no seed login); use --spawn or --allow-throwaway-mutations",
      "web",
    );
  } else {
    await runRoleMatrix(ctx);
  }
  await runUnauthenticatedProbes(ctx);
  await runHttpChecks(ctx);
  await runErrorChecks(ctx);

  const coverage = checkCoverage(ctx);
  const summary = rec.summary();
  const meta = {
    gitSha: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    branch:
      execFileSync("git", ["branch", "--show-current"], {
        cwd: root,
        encoding: "utf8",
      }).trim() || "(detached)",
    date: new Date().toISOString(),
    profile: clientProfile,
    baseUrl,
    mutationsEnabled,
    records: rec.records,
    coverage,
    roleMatrix: ctx.roleMatrix,
    errorCodes: ctx.errorCodes,
    summary,
    findings: [
      {
        id: "API-1",
        severity: "tracked in #78 (owner decision)",
        detail:
          "createPurchase accepts unitCost 0; the service rejects only values < 0; tracked in #78",
        file: "apps/api/src/purchasing/service.ts:384",
      },
    ],
    outDir,
  };
  writeReports(outDir, meta);
  const green = printConsole(rec.records, flag("--showcase"));
  console.log(`report: ${outDir}/report.json`);
  exitCode =
    green &&
    summary.FAIL === 0 &&
    coverage.every((row) => row.status !== "FAIL")
      ? 0
      : 1;
} catch (error) {
  if (!signalHandled) {
    console.error(`FATAL: ${error.message}`);
    console.error(error.stack);
    try {
      const fallback = {
        gitSha: "unknown",
        branch: "unknown",
        date: new Date().toISOString(),
        profile: clientProfile,
        baseUrl: baseUrlArg,
        mutationsEnabled,
        records: rec.records,
        coverage: [],
        roleMatrix: [],
        errorCodes: [],
        summary: rec.summary(),
        outDir,
      };
      writeReports(outDir, fallback);
    } catch {}
  }
  exitCode = 1;
} finally {
  if (signalHandled) {
    await signalExitPromise;
    process.exit(signalExitCode ?? 1);
  }
  await cleanupAll();
}
process.exit(exitCode);
