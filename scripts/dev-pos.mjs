import { spawn } from "node:child_process";

import {
  ensureCredentials,
  resolveCredentialsDir,
} from "./lib/pos-dev-credentials.mjs";
import {
  ensureRuntimeDirs,
  resolveRuntimeDirs,
} from "./lib/pos-dev-runtime.mjs";

const COMMAND = "pnpm";
const ARGS = ["--filter", "@tokojojo/pos", "tauri", "dev"];
const COMMAND_LINE = [COMMAND, ...ARGS].join(" ");
const WINDOWS_COMMAND_LINE = ["pnpm.cmd", ...ARGS].join(" ");

try {
  const credentialsDir = resolveCredentialsDir();
  ensureCredentials(credentialsDir);
  const { dataDir, runtimeDir } = ensureRuntimeDirs(resolveRuntimeDirs());

  if (process.argv.includes("--dry-run")) {
    console.log(`POS_DEV_CREDENTIALS_DIR=${credentialsDir}`);
    console.log(`POS_DATA_DIR=${dataDir}`);
    console.log(`POS_RUNTIME_DIR=${runtimeDir}`);
    console.log(COMMAND_LINE);
    process.exitCode = 0;
  } else {
    const isWindows = process.platform === "win32";
    const env = {
      ...process.env,
      POS_DEV_CREDENTIALS_DIR: credentialsDir,
      POS_DATA_DIR: dataDir,
      POS_RUNTIME_DIR: runtimeDir,
    };
    // shell:true concatenates file and args unescaped, which Node deprecates
    // (DEP0190); a single command string keeps Windows on the shell path.
    const child = isWindows
      ? spawn(WINDOWS_COMMAND_LINE, { stdio: "inherit", shell: true, env })
      : spawn(COMMAND, ARGS, { stdio: "inherit", env });

    child.on("error", (error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });

    child.on("exit", (code, signal) => {
      if (!signal) {
        process.exitCode = code ?? 1;
        return;
      }
      try {
        process.kill(process.pid, signal);
      } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
      }
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
