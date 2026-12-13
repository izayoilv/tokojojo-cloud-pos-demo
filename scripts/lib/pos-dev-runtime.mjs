import { chmodSync, mkdirSync } from "node:fs";
import { homedir as osHomedir, tmpdir as osTmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

const DIR_NAME = "tokojojo-cloud-pos-demo";
const DATA_DIR_ENV = "POS_DATA_DIR";
const RUNTIME_DIR_ENV = "POS_RUNTIME_DIR";

export function resolveRuntimeDirs(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? osHomedir();
  const tmp = options.tmpdir ?? osTmpdir();
  const uid = options.uid ?? process.getuid?.();

  return {
    dataDir:
      explicitDir(env[DATA_DIR_ENV], DATA_DIR_ENV, platform) ??
      defaultDataDir(env, platform, home),
    runtimeDir:
      explicitDir(env[RUNTIME_DIR_ENV], RUNTIME_DIR_ENV, platform) ??
      defaultRuntimeDir(env, platform, tmp, uid),
  };
}

export function ensureRuntimeDirs(dirs) {
  const resolved = { dataDir: dirs.dataDir, runtimeDir: dirs.runtimeDir };

  for (const dir of [resolved.dataDir, resolved.runtimeDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    tightenDirectoryMode(dir);
  }

  return resolved;
}

function explicitDir(value, variable, platform) {
  const explicit = value?.trim();
  if (!explicit) {
    return undefined;
  }
  if (explicit.startsWith("~")) {
    throw new Error(
      `${variable} must be an absolute path; "~" is not expanded: ${explicit}`,
    );
  }
  if (!(platform === "win32" ? win32.isAbsolute : isAbsolute)(explicit)) {
    throw new Error(`${variable} must be an absolute path: ${explicit}`);
  }
  return explicit;
}

function defaultDataDir(env, platform, home) {
  if (platform === "win32") {
    const base =
      nonEmpty(env.LOCALAPPDATA) ||
      nonEmpty(env.APPDATA) ||
      win32.join(home, "AppData", "Local");
    return win32.join(base, DIR_NAME);
  }

  const base = nonEmpty(env.XDG_DATA_HOME) || join(home, ".local", "share");
  return join(base, DIR_NAME);
}

function defaultRuntimeDir(env, platform, tmp, uid) {
  if (platform === "win32") {
    return win32.join(tmp, DIR_NAME);
  }

  const xdgRuntime = nonEmpty(env.XDG_RUNTIME_DIR);
  if (xdgRuntime) {
    return join(xdgRuntime, DIR_NAME);
  }

  return join(tmp, `${DIR_NAME}-${uid}`);
}

function nonEmpty(value) {
  return value?.trim() || undefined;
}

function tightenDirectoryMode(dir) {
  try {
    chmodSync(dir, 0o700);
  } catch (error) {
    if (process.platform !== "win32") {
      throw error;
    }
  }
}
