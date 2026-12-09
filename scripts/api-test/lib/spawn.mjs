import { execFile, spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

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

async function run(command, args, options) {
  try {
    return await exec(command, args, {
      maxBuffer: 20 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const detail = error.stderr || error.stdout || error.message;
    throw new Error(
      `${command} ${args.join(" ")} failed: ${String(detail).slice(-1200)}`,
    );
  }
}

export async function startThrowaway({ root, outDir }) {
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
  let api;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (api && !api.killed) {
      api.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (!api.killed) api.kill("SIGKILL");
          resolve();
        }, 8000);
        api.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await run("podman", ["rm", "-f", container]).catch(() => {});
    await run("podman", ["volume", "rm", volume]).catch(() => {});
  };

  try {
    await run("podman", ["volume", "create", volume]);
    await run("podman", [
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
    let ready = false;
    for (let i = 0; i < 90; i += 1) {
      try {
        await run("podman", [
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
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await run("podman", [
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
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (!ready) throw new Error("PostgreSQL did not become ready");
    await run("pnpm", ["--filter", "@tokojojo/api", "db:migrate"], {
      cwd: root,
      env,
    });
    await run("pnpm", ["--filter", "@tokojojo/api", "db:seed"], {
      cwd: root,
      env,
    });
    mkdirSync(outDir, { recursive: true });
    const log = createWriteStream(join(outDir, "api.log"));
    api = spawn(
      "pnpm",
      ["--filter", "@tokojojo/api", "exec", "tsx", "src/server.ts"],
      {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    api.stdout.pipe(log);
    api.stderr.pipe(log);
    const baseUrl = `http://127.0.0.1:${apiPort}`;
    for (let i = 0; i < 120; i += 1) {
      try {
        const response = await fetch(`${baseUrl}/healthz`);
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
        // wait
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("API did not become healthy");
  } catch (error) {
    await cleanup();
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
