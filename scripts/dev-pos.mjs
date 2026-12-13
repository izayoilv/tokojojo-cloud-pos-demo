import { spawn } from "node:child_process";

import {
  ensureCredentials,
  resolveCredentialsDir,
} from "./lib/pos-dev-credentials.mjs";

const COMMAND = "pnpm";
const ARGS = ["--filter", "@tokojojo/pos", "tauri", "dev"];
const COMMAND_LINE = [COMMAND, ...ARGS].join(" ");
const WINDOWS_COMMAND_LINE = ["pnpm.cmd", ...ARGS].join(" ");

try {
  const dir = resolveCredentialsDir();
  ensureCredentials(dir);

  if (process.argv.includes("--dry-run")) {
    console.log(`POS_DEV_CREDENTIALS_DIR=${dir}`);
    console.log(COMMAND_LINE);
    process.exitCode = 0;
  } else {
    const isWindows = process.platform === "win32";
    const env = { ...process.env, POS_DEV_CREDENTIALS_DIR: dir };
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
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      process.exitCode = code ?? 1;
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
