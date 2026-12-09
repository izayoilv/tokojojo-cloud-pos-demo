import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";

export function newKey(label = "cli") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return {
    keyId: `${label}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    publicKey: jwk.x,
    privateKey,
  };
}

export function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export async function getNonce(api, deviceId, keyId) {
  const response = await fetch(new URL("/auth/nonce", api), {
    headers: { "x-device-id": deviceId, "x-device-key-id": keyId },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`nonce failed: ${JSON.stringify(body)}`);
  return body.nonce;
}

export async function signedHeaders({
  api,
  operation,
  payload,
  deviceId,
  keyId,
  privateKey,
  platform = "ANDROID",
}) {
  const clientTime = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nonce = await getNonce(api, deviceId, keyId);
  const canonical = [
    "v1",
    operation,
    deviceId,
    keyId,
    nonce,
    clientTime,
    sha256(payload),
  ].join("\n");
  const signature = sign(
    null,
    Buffer.from(canonical, "utf8"),
    privateKey,
  ).toString("base64url");
  return {
    "x-client-platform": platform,
    "x-device-id": deviceId,
    "x-device-key-id": keyId,
    "x-nonce": nonce,
    "x-client-time": clientTime,
    "x-device-signature": `v1:${signature}`,
  };
}

export function webCookieHeaders(setCookies) {
  const pick = (name) => {
    const raw = setCookies.find((value) => value.startsWith(`${name}=`));
    if (!raw) throw new Error(`missing cookie ${name}`);
    return decodeURIComponent(raw.slice(name.length + 1).split(";")[0]);
  };
  const session = pick("__Host-tokojojo_session");
  const csrf = pick("__Host-tokojojo_csrf");
  return {
    cookie: `__Host-tokojojo_session=${session}; __Host-tokojojo_csrf=${csrf}`,
    "x-csrf-token": csrf,
  };
}

export function newRunId(prefix = "showcase") {
  return `${prefix}-${new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14)}-${randomUUID().slice(0, 8)}`;
}
