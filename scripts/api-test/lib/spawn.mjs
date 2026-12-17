import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const STOP_TIMEOUT_MS = 8000;
const KILL_TIMEOUT_MS = 5000;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signalProcessGroup(pid, signal) {
  try {
    if (process.platform === "win32") process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

function processGroupExists(pid) {
  try {
    if (process.platform === "win32") process.kill(pid, 0);
    else process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitForProcessGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processGroupExists(pid)) return true;
    await delay(100);
  }
  return !processGroupExists(pid);
}

export async function stopProcessGroup(child) {
  if (!child?.pid || !processGroupExists(child.pid)) return;
  signalProcessGroup(child.pid, "SIGTERM");
  if (await waitForProcessGroupExit(child.pid, STOP_TIMEOUT_MS)) return;
  signalProcessGroup(child.pid, "SIGKILL");
  if (!(await waitForProcessGroupExit(child.pid, KILL_TIMEOUT_MS))) {
    throw new Error(`process group ${child.pid} did not exit after SIGKILL`);
  }
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function run(command, args, options = {}) {
  try {
    return await exec(command, args, {
      maxBuffer: 20 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const detail = error.stderr || error.stdout || error.message;
    const wrapped = new Error(
      `${command} ${args.join(" ")} failed: ${String(detail).slice(-1200)}`,
    );
    wrapped.code = error.code;
    wrapped.killed = error.killed;
    wrapped.signal = error.signal;
    throw wrapped;
  }
}

async function resourceExists(runCommand, kind, name) {
  try {
    await runCommand("podman", [kind, "exists", name]);
    return true;
  } catch (error) {
    if (error && error.code === 1 && !error.killed && !error.signal) {
      return false;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`podman ${kind} exists failed: ${detail}`);
  }
}

export function watchSpawnErrors(child) {
  const state = { error: null };
  child.on("error", (error) => {
    state.error = error;
    console.error(
      `Failed to start API process: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return state;
}

export async function cleanupThrowawayResources({
  container,
  volume,
  stopApi = async () => {},
  endLog = () => {},
  runCommand = run,
  wait = delay,
  attempts = 50,
}) {
  let stopError = null;
  try {
    await stopApi();
  } catch (error) {
    stopError = error;
  }
  try {
    endLog();
  } catch {}
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await runCommand("podman", ["rm", "-f", container]);
    } catch (error) {
      console.error(
        `Cleanup podman rm failed (attempt ${attempt + 1}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      await runCommand("podman", ["volume", "rm", volume]);
    } catch (error) {
      console.error(
        `Cleanup podman volume rm failed (attempt ${attempt + 1}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const containerExists = await resourceExists(
      runCommand,
      "container",
      container,
    );
    const volumeExists = await resourceExists(runCommand, "volume", volume);
    if (!containerExists && !volumeExists) {
      if (stopError) throw stopError;
      return;
    }
    await wait(200);
  }
  throw new Error(
    `Cleanup could not remove podman container ${container} or volume ${volume}.`,
  );
}

export async function startThrowaway({ root, outDir, signal, onCleanupReady }) {
  const runId = `tokojojo-showcase-${process.pid}-${Date.now().toString(36)}`;
  const container = runId;
  const volume = `${runId}-data`;
  const dbPort = await freePort();
  const apiPort = await freePort();
  const dbUrl = `postgresql://tokojojo:tokojojo_dev@127.0.0.1:${dbPort}/tokojojo`;
  const env = {
    ...process.env,
    APP_ENV: "development",
    DATABASE_URL: dbUrl,
    PASSWORD_PEPPER: "tokojojo_development_pepper_change_me",
    PASSWORD_PEPPER_VERSION: "1",
    HOST: "127.0.0.1",
    PORT: String(apiPort),
  };
  let api = null;
  let log = null;
  let cleanupPromise = null;
  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = cleanupThrowawayResources({
        container,
        volume,
        stopApi: () => stopProcessGroup(api),
        endLog: () => {
          log?.end();
        },
      });
    }
    return cleanupPromise;
  };
  onCleanupReady?.(cleanup, { container, volume });
  const runStartup = (command, args, options = {}) =>
    run(command, args, { ...options, signal });

  try {
    signal?.throwIfAborted();
    await runStartup("podman", ["volume", "create", volume]);
    signal?.throwIfAborted();
    await runStartup("podman", [
      "run",
      "-d",
      "--name",
      container,
      "-e",
      "POSTGRES_USER=tokojojo",
      "-e",
      "POSTGRES_PASSWORD=tokojojo_dev",
      "-e",
      "POSTGRES_DB=tokojojo",
      "-p",
      `127.0.0.1:${dbPort}:5432`,
      "-v",
      `${volume}:/var/lib/postgresql`,
      "docker.io/library/postgres:19",
    ]);
    signal?.throwIfAborted();
    let ready = false;
    for (let i = 0; i < 90; i += 1) {
      try {
        await runStartup("podman", [
          "exec",
          container,
          "pg_isready",
          "-U",
          "tokojojo",
          "-d",
          "tokojojo",
        ]);
        // The image starts a temporary server for initdb, then restarts it.
        // Require two consecutive successful checks one second apart.
        await sleep(1000, undefined, { signal });
        await runStartup("podman", [
          "exec",
          container,
          "pg_isready",
          "-U",
          "tokojojo",
          "-d",
          "tokojojo",
        ]);
        ready = true;
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        await sleep(1000, undefined, { signal });
      }
    }
    signal?.throwIfAborted();
    if (!ready) throw new Error("PostgreSQL did not become ready");
    await runStartup("pnpm", ["--filter", "@tokojojo/api", "db:migrate"], {
      cwd: root,
      env,
    });
    signal?.throwIfAborted();
    await runStartup("pnpm", ["--filter", "@tokojojo/api", "db:seed"], {
      cwd: root,
      env,
    });
    signal?.throwIfAborted();
    mkdirSync(outDir, { recursive: true });
    log = createWriteStream(join(outDir, "api.log"));
    api = spawn(
      "pnpm",
      ["--filter", "@tokojojo/api", "exec", "tsx", "src/server.ts"],
      {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      },
    );
    const apiSpawn = watchSpawnErrors(api);
    api.stdout.pipe(log);
    api.stderr.pipe(log);
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    for (let i = 0; i < 120; i += 1) {
      signal?.throwIfAborted();
      if (apiSpawn.error) {
        throw new Error(
          `API process failed to start: ${apiSpawn.error instanceof Error ? apiSpawn.error.message : String(apiSpawn.error)}`,
        );
      }
      try {
        const response = await fetch(`${baseUrl}/healthz`, { signal });
        if (response.ok) {
          return {
            baseUrl,
            cleanup,
            container,
            volume,
            dbPort,
            apiPort,
            runId,
          };
        }
      } catch {
        if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
      }
      await sleep(500, undefined, { signal });
    }
    throw new Error("API did not become healthy");
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      console.error(
        `Cleanup failed during startup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
    throw error;
  }
}

export function isLocalUrl(value) {
  try {
    const url = new URL(value);
    return ["localhost", "127.0.0.1", "::1", "10.0.2.2"].includes(url.hostname);
  } catch {
    return false;
  }
}
