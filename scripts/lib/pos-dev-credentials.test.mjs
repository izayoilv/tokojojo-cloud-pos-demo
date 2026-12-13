import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  CONFIG_FILE,
  DEFAULT_API_BASE_URL,
  PEPPER_FILE,
  ensureCredentials,
  resolveCredentialsDir,
} from "./pos-dev-credentials.mjs";

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "pos-dev-credentials-"));
  tempDirs.push(dir);
  return dir;
}

function seedCredentialFiles(dir, apiBaseUrl = DEFAULT_API_BASE_URL) {
  writeFileSync(join(dir, PEPPER_FILE), Buffer.alloc(32, 7));
  writeFileSync(
    join(dir, CONFIG_FILE),
    JSON.stringify({ api_base_url: apiBaseUrl }),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("resolveCredentialsDir", () => {
  it("prefers POS_DEV_CREDENTIALS_DIR over every platform default", () => {
    const dir = resolveCredentialsDir({
      env: {
        POS_DEV_CREDENTIALS_DIR: "/tmp/explicit-credentials",
        XDG_CONFIG_HOME: "/xdg/config",
        APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      },
      platform: "linux",
      homedir: "/home/me",
    });

    assert.equal(dir, "/tmp/explicit-credentials");
  });

  it("rejects a relative POS_DEV_CREDENTIALS_DIR", () => {
    assert.throws(
      () =>
        resolveCredentialsDir({
          env: { POS_DEV_CREDENTIALS_DIR: "relative/credentials" },
          platform: "linux",
          homedir: "/home/me",
        }),
      (error) =>
        error instanceof Error &&
        error.message.includes("POS_DEV_CREDENTIALS_DIR") &&
        error.message.includes("absolute path"),
    );
  });

  it("rejects a POS_DEV_CREDENTIALS_DIR that starts with a tilde", () => {
    assert.throws(
      () =>
        resolveCredentialsDir({
          env: { POS_DEV_CREDENTIALS_DIR: "~/credentials" },
          platform: "linux",
          homedir: "/home/me",
        }),
      (error) =>
        error instanceof Error && error.message.includes("absolute path"),
    );
  });

  it("uses XDG_CONFIG_HOME on Linux", () => {
    const dir = resolveCredentialsDir({
      env: { XDG_CONFIG_HOME: "/xdg/config" },
      platform: "linux",
      homedir: "/home/me",
    });

    assert.equal(dir, "/xdg/config/tokojojo-cloud-pos-demo");
  });

  it("falls back to ~/.config on Linux", () => {
    const dir = resolveCredentialsDir({
      env: {},
      platform: "linux",
      homedir: "/home/me",
    });

    assert.equal(dir, "/home/me/.config/tokojojo-cloud-pos-demo");
  });

  it("uses APPDATA and win32 paths on Windows", () => {
    const dir = resolveCredentialsDir({
      env: { APPDATA: "C:\\Users\\me\\AppData\\Roaming" },
      platform: "win32",
      homedir: "C:\\Users\\me",
    });

    assert.equal(
      dir,
      win32.join("C:\\Users\\me\\AppData\\Roaming", "tokojojo-cloud-pos-demo"),
    );
    assert.equal(
      dir,
      "C:\\Users\\me\\AppData\\Roaming\\tokojojo-cloud-pos-demo",
    );
  });
});

describe("ensureCredentials", () => {
  it("creates a 32-byte pepper and default config on first bootstrap", () => {
    const previousBaseUrl = process.env.POS_DEV_API_BASE_URL;
    const parent = makeTempDir();
    const dir = join(parent, "credentials");

    if (process.platform !== "win32") {
      mkdirSync(dir, { mode: 0o755 });
      chmodSync(dir, 0o755);
      assert.equal(statSync(dir).mode & 0o777, 0o755);
    }

    try {
      delete process.env.POS_DEV_API_BASE_URL;

      const result = ensureCredentials(dir);

      assert.equal(result.dir, dir);
      assert.equal(result.pepperPath, join(dir, PEPPER_FILE));
      assert.equal(result.configPath, join(dir, CONFIG_FILE));
      assert.deepEqual(result.created, [PEPPER_FILE, CONFIG_FILE]);
      assert.equal(readFileSync(result.pepperPath).length, 32);
      assert.deepEqual(JSON.parse(readFileSync(result.configPath, "utf8")), {
        api_base_url: DEFAULT_API_BASE_URL,
      });

      if (process.platform !== "win32") {
        assert.equal(statSync(dir).mode & 0o777, 0o700);
        assert.equal(statSync(result.pepperPath).mode & 0o777, 0o600);
        assert.equal(statSync(result.configPath).mode & 0o777, 0o600);
      }
    } finally {
      if (previousBaseUrl === undefined) {
        delete process.env.POS_DEV_API_BASE_URL;
      } else {
        process.env.POS_DEV_API_BASE_URL = previousBaseUrl;
      }
    }
  });

  it("keeps existing files on a second bootstrap", () => {
    const dir = makeTempDir();
    const first = ensureCredentials(dir);
    const pepperBefore = readFileSync(first.pepperPath);
    const configBefore = readFileSync(first.configPath, "utf8");

    const second = ensureCredentials(dir, {
      apiBaseUrl: "http://elsewhere.example:3000/graphql",
    });

    assert.deepEqual(second.created, []);
    assert.deepEqual(readFileSync(second.pepperPath), pepperBefore);
    assert.equal(readFileSync(second.configPath, "utf8"), configBefore);
  });

  it("tightens pre-existing credential files to 0600 on POSIX", () => {
    if (process.platform === "win32") {
      return;
    }

    const dir = makeTempDir();
    seedCredentialFiles(dir);

    for (const name of [PEPPER_FILE, CONFIG_FILE]) {
      const path = join(dir, name);
      chmodSync(path, 0o644);
      assert.equal(statSync(path).mode & 0o777, 0o644);
    }

    const result = ensureCredentials(dir);

    assert.deepEqual(result.created, []);
    assert.equal(statSync(result.pepperPath).mode & 0o777, 0o600);
    assert.equal(statSync(result.configPath).mode & 0o777, 0o600);
  });

  it("uses POS_DEV_API_BASE_URL for new configs and never rewrites existing ones", () => {
    const dir = makeTempDir();
    const previous = process.env.POS_DEV_API_BASE_URL;

    try {
      process.env.POS_DEV_API_BASE_URL = "http://192.168.1.10:3000/graphql";

      const first = ensureCredentials(dir);
      assert.deepEqual(JSON.parse(readFileSync(first.configPath, "utf8")), {
        api_base_url: "http://192.168.1.10:3000/graphql",
      });

      const configBefore = readFileSync(first.configPath, "utf8");
      process.env.POS_DEV_API_BASE_URL = "http://other.example:3000/graphql";

      const second = ensureCredentials(dir);
      assert.deepEqual(second.created, []);
      assert.equal(readFileSync(second.configPath, "utf8"), configBefore);
    } finally {
      if (previous === undefined) {
        delete process.env.POS_DEV_API_BASE_URL;
      } else {
        process.env.POS_DEV_API_BASE_URL = previous;
      }
    }
  });

  it("rejects a pepper that is not exactly 32 bytes without regenerating it", () => {
    const dir = makeTempDir();
    const pepperPath = join(dir, PEPPER_FILE);
    writeFileSync(pepperPath, Buffer.alloc(31, 7));

    assert.throws(
      () => ensureCredentials(dir),
      (error) =>
        error instanceof Error &&
        error.message.includes(pepperPath) &&
        error.message.includes("32 bytes"),
    );
    assert.equal(readFileSync(pepperPath).length, 31);
  });

  it("rejects a config that is not valid JSON without rewriting it", () => {
    const dir = makeTempDir();
    const pepperPath = join(dir, PEPPER_FILE);
    const configPath = join(dir, CONFIG_FILE);
    writeFileSync(pepperPath, Buffer.alloc(32, 7));
    writeFileSync(configPath, "{not json");

    assert.throws(
      () => ensureCredentials(dir),
      (error) =>
        error instanceof Error &&
        error.message.includes(configPath) &&
        error.message.includes("valid JSON"),
    );
    assert.equal(readFileSync(configPath, "utf8"), "{not json");
  });

  it("rejects a config with a blank api_base_url", () => {
    const dir = makeTempDir();
    const pepperPath = join(dir, PEPPER_FILE);
    const configPath = join(dir, CONFIG_FILE);
    writeFileSync(pepperPath, Buffer.alloc(32, 7));
    writeFileSync(configPath, JSON.stringify({ api_base_url: "   " }));

    assert.throws(
      () => ensureCredentials(dir),
      (error) =>
        error instanceof Error &&
        error.message.includes(configPath) &&
        error.message.includes("api_base_url"),
    );
  });
});

describe("ensureCredentials api_base_url validation", () => {
  const invalidConfigs = [
    ["an invalid URL", "not a url", "valid URL"],
    ["a missing scheme", "localhost:3000/graphql", "http or https"],
    [
      "embedded credentials",
      "http://user:pass@localhost:3000/graphql",
      "credentials",
    ],
    ["a query", "http://localhost:3000/graphql?tenant=1", "query or fragment"],
    ["a fragment", "http://localhost:3000/graphql#debug", "query or fragment"],
  ];

  for (const [label, value, expected] of invalidConfigs) {
    it(`rejects an existing config with ${label}`, () => {
      const dir = makeTempDir();
      const configPath = join(dir, CONFIG_FILE);
      seedCredentialFiles(dir, value);

      assert.throws(
        () => ensureCredentials(dir),
        (error) =>
          error instanceof Error &&
          error.message.includes(configPath) &&
          error.message.includes("api_base_url") &&
          error.message.includes(expected),
      );
    });
  }

  it("rejects an invalid new config before writing any files", () => {
    const dir = makeTempDir();

    assert.throws(
      () => ensureCredentials(dir, { apiBaseUrl: "not a url" }),
      (error) =>
        error instanceof Error &&
        error.message.includes("api_base_url") &&
        error.message.includes("valid URL"),
    );
    assert.equal(existsSync(join(dir, PEPPER_FILE)), false);
    assert.equal(existsSync(join(dir, CONFIG_FILE)), false);
  });
});
