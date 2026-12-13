import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

export const PEPPER_FILE = "tokojojo-device-pepper";
export const CONFIG_FILE = "tokojojo-config";
export const DEFAULT_API_BASE_URL = "http://localhost:3000/graphql";

const CREDENTIALS_DIR_NAME = "tokojojo-cloud-pos-demo";
const PEPPER_BYTES = 32;

export function resolveCredentialsDir(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? osHomedir();

  const explicit = env.POS_DEV_CREDENTIALS_DIR?.trim();
  if (explicit) {
    if (explicit.startsWith("~")) {
      throw new Error(
        `POS_DEV_CREDENTIALS_DIR must be an absolute path; "~" is not expanded: ${explicit}`,
      );
    }
    if (!(platform === "win32" ? win32.isAbsolute : isAbsolute)(explicit)) {
      throw new Error(
        `POS_DEV_CREDENTIALS_DIR must be an absolute path: ${explicit}`,
      );
    }
    return explicit;
  }

  if (platform === "win32") {
    const appData =
      env.APPDATA?.trim() || win32.join(home, "AppData", "Roaming");
    return win32.join(appData, CREDENTIALS_DIR_NAME);
  }

  const base = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(base, CREDENTIALS_DIR_NAME);
}

export function ensureCredentials(dir, options = {}) {
  const apiBaseUrl =
    options.apiBaseUrl?.trim() ||
    process.env.POS_DEV_API_BASE_URL?.trim() ||
    DEFAULT_API_BASE_URL;
  const pepperPath = join(dir, PEPPER_FILE);
  const configPath = join(dir, CONFIG_FILE);

  validateApiBaseUrl(apiBaseUrl, configPath);

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tightenDirectoryMode(dir);

  const created = [];

  if (writeNewFile(pepperPath, randomBytes(PEPPER_BYTES))) {
    created.push(PEPPER_FILE);
  }

  const pepper = readFileSync(pepperPath);
  if (pepper.length !== PEPPER_BYTES) {
    throw new Error(
      `${pepperPath} must contain exactly ${PEPPER_BYTES} bytes; found ${pepper.length}`,
    );
  }

  if (writeNewFile(configPath, JSON.stringify({ api_base_url: apiBaseUrl }))) {
    created.push(CONFIG_FILE);
  }

  const configText = readFileSync(configPath, "utf8");
  let config;
  try {
    config = JSON.parse(configText);
  } catch {
    throw new Error(`${configPath} must be valid JSON`);
  }

  if (typeof config?.api_base_url !== "string" || !config.api_base_url.trim()) {
    throw new Error(
      `${configPath} must define a non-empty string api_base_url`,
    );
  }

  validateApiBaseUrl(config.api_base_url, configPath);
  tightenFileMode(pepperPath);
  tightenFileMode(configPath);

  return { dir, pepperPath, configPath, created };
}

function validateApiBaseUrl(value, configPath) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(
      `${configPath}: api_base_url must be a valid URL: ${value}`,
    );
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `${configPath}: api_base_url must use http or https: ${value}`,
    );
  }

  if (!url.hostname) {
    throw new Error(`${configPath}: api_base_url must include a host`);
  }

  if (url.username || url.password) {
    throw new Error(`${configPath}: api_base_url must not embed credentials`);
  }

  if (value.includes("?") || value.includes("#")) {
    throw new Error(
      `${configPath}: api_base_url must not contain a query or fragment`,
    );
  }
}

function tightenFileMode(path) {
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    if (process.platform !== "win32") {
      throw error;
    }
  }
}

function writeNewFile(path, contents) {
  try {
    writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    throw error;
  }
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
