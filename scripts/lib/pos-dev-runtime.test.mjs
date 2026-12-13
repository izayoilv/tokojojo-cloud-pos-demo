import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, describe, it } from "node:test";

import { ensureRuntimeDirs, resolveRuntimeDirs } from "./pos-dev-runtime.mjs";

const DIR_NAME = "tokojojo-cloud-pos-demo";
const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pos-dev-runtime-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("resolveRuntimeDirs", () => {
  it("prefers explicit POS_DATA_DIR and POS_RUNTIME_DIR over every default", () => {
    const dirs = resolveRuntimeDirs({
      env: {
        POS_DATA_DIR: "/tmp/explicit-data",
        POS_RUNTIME_DIR: "/tmp/explicit-runtime",
        XDG_DATA_HOME: "/xdg/data",
        XDG_RUNTIME_DIR: "/xdg/run",
      },
      platform: "linux",
      homedir: "/home/me",
      tmpdir: "/tmp",
      uid: 1000,
    });

    assert.deepEqual(dirs, {
      dataDir: "/tmp/explicit-data",
      runtimeDir: "/tmp/explicit-runtime",
    });
  });

  it("rejects relative explicit directories", () => {
    for (const variable of ["POS_DATA_DIR", "POS_RUNTIME_DIR"]) {
      assert.throws(
        () =>
          resolveRuntimeDirs({
            env: {
              [variable]: "relative/dir",
            },
            platform: "linux",
            homedir: "/home/me",
            tmpdir: "/tmp",
            uid: 1000,
          }),
        (error) =>
          error instanceof Error &&
          error.message.includes(variable) &&
          error.message.includes("absolute path"),
      );
    }
  });

  it("rejects explicit directories that start with a tilde", () => {
    for (const variable of ["POS_DATA_DIR", "POS_RUNTIME_DIR"]) {
      assert.throws(
        () =>
          resolveRuntimeDirs({
            env: { [variable]: "~/pos" },
            platform: "linux",
            homedir: "/home/me",
            tmpdir: "/tmp",
            uid: 1000,
          }),
        (error) =>
          error instanceof Error &&
          error.message.includes(variable) &&
          error.message.includes("absolute path") &&
          error.message.includes("not expanded"),
      );
    }
  });

  it("uses XDG_DATA_HOME and XDG_RUNTIME_DIR on Linux", () => {
    const dirs = resolveRuntimeDirs({
      env: {
        XDG_DATA_HOME: "/xdg/data",
        XDG_RUNTIME_DIR: "/xdg/run",
      },
      platform: "linux",
      homedir: "/home/me",
      tmpdir: "/tmp",
      uid: 1000,
    });

    assert.equal(dirs.dataDir, `/xdg/data/${DIR_NAME}`);
    assert.equal(dirs.runtimeDir, `/xdg/run/${DIR_NAME}`);
  });

  it("falls back to ~/.local/share and a per-user tmp runtime dir on Linux", () => {
    const dirs = resolveRuntimeDirs({
      env: {},
      platform: "linux",
      homedir: "/home/me",
      tmpdir: "/tmp",
      uid: 1001,
    });

    assert.equal(dirs.dataDir, `/home/me/.local/share/${DIR_NAME}`);
    assert.equal(dirs.runtimeDir, `/tmp/${DIR_NAME}-1001`);
  });

  it("uses LOCALAPPDATA and tmpdir on Windows", () => {
    const dirs = resolveRuntimeDirs({
      env: {
        LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
        APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      },
      platform: "win32",
      homedir: "C:\\Users\\me",
      tmpdir: "C:\\Users\\me\\AppData\\Local\\Temp",
      uid: undefined,
    });

    assert.equal(
      dirs.dataDir,
      win32.join("C:\\Users\\me\\AppData\\Local", DIR_NAME),
    );
    assert.equal(
      dirs.runtimeDir,
      win32.join("C:\\Users\\me\\AppData\\Local\\Temp", DIR_NAME),
    );
  });

  it("falls back to APPDATA or the home profile on Windows", () => {
    const appDataDirs = resolveRuntimeDirs({
      env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" },
      platform: "win32",
      homedir: "C:\\Users\\me",
      tmpdir: "C:\\Temp",
      uid: undefined,
    });
    const homeDirs = resolveRuntimeDirs({
      env: {},
      platform: "win32",
      homedir: "C:\\Users\\me",
      tmpdir: "C:\\Temp",
      uid: undefined,
    });

    assert.equal(
      appDataDirs.dataDir,
      win32.join("C:\\Users\\me\\AppData\\Roaming", DIR_NAME),
    );
    assert.equal(
      homeDirs.dataDir,
      win32.join("C:\\Users\\me\\AppData\\Local", DIR_NAME),
    );
  });
});

describe("ensureRuntimeDirs", () => {
  it("creates both directories with 0700 permissions", () => {
    const parent = makeTempDir();
    const dataDir = join(parent, "data");
    const runtimeDir = join(parent, "run");

    const result = ensureRuntimeDirs({ dataDir, runtimeDir });

    assert.deepEqual(result, { dataDir, runtimeDir });
    assert.ok(statSync(dataDir).isDirectory());
    assert.ok(statSync(runtimeDir).isDirectory());

    if (process.platform !== "win32") {
      assert.equal(statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(statSync(runtimeDir).mode & 0o777, 0o700);
    }
  });

  it("tightens existing directories to 0700", () => {
    if (process.platform === "win32") {
      return;
    }

    const parent = makeTempDir();
    const dataDir = join(parent, "data");
    const runtimeDir = join(parent, "run");

    for (const dir of [dataDir, runtimeDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      chmodSync(dir, 0o755);
      assert.equal(statSync(dir).mode & 0o777, 0o755);
    }

    ensureRuntimeDirs({ dataDir, runtimeDir });

    assert.equal(statSync(dataDir).mode & 0o777, 0o700);
    assert.equal(statSync(runtimeDir).mode & 0o777, 0o700);
  });
});
