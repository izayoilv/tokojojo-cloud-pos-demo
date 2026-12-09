import { makeClient, errorCode } from "./graphql.mjs";
import { newKey, signedHeaders, webCookieHeaders } from "./native.mjs";

export const WEB_PASSWORD = "tokojojo_dev";
export const SEED = {
  owner: "owner",
  admin: "admin",
  cashier: "kasir",
  warehouse: "gudang",
  categoryId: "00000000-0000-4000-8000-000000000201",
  supplierId: "00000000-0000-4000-8000-000000000501",
  productId: "00000000-0000-4000-8000-000000000301",
  productUnitId: "00000000-0000-4000-8000-000000000401",
};

export async function webLogin(baseUrl, username, password = WEB_PASSWORD) {
  const response = await fetch(new URL("/graphql", baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-platform": "WEB" },
    body: JSON.stringify({
      query:
        "mutation($input:LoginInput!){login(input:$input){user{id username role}}}",
      variables: { input: { username, password } },
    }),
  });
  const body = await response.json();
  if (body.errors)
    throw new Error(`web login ${username}: ${JSON.stringify(body.errors)}`);
  const cookies = webCookieHeaders(response.headers.getSetCookie());
  const headers = { "x-client-platform": "WEB", ...cookies };
  return {
    ...makeClient(baseUrl, headers),
    username,
    user: body.data.login.user,
    headers,
    csrf: cookies["x-csrf-token"],
  };
}

export async function enrollAndroid(baseUrl, username, name) {
  const client = makeClient(baseUrl, { "x-client-platform": "ANDROID" });
  const key = newKey("android");
  const enroll = await client.request(
    "mutation($input:EnrollDeviceInput!){enrollDevice(input:$input){device{id status platform} user{id role} accessToken}}",
    {
      input: {
        username,
        password: WEB_PASSWORD,
        name,
        platform: "ANDROID",
        keyId: key.keyId,
        publicKey: key.publicKey,
      },
    },
    { headers: { "x-client-platform": "ANDROID" } },
  );
  if (enroll.body.errors)
    throw new Error(`enroll: ${JSON.stringify(enroll.body.errors)}`);
  return {
    client,
    key,
    device: enroll.body.data.enrollDevice.device,
    user: enroll.body.data.enrollDevice.user,
  };
}

export async function approveDevice(owner, deviceId) {
  return owner.gql(
    "mutation($deviceId:ID!){approveDevice(deviceId:$deviceId){id status platform keys{keyId status}}}",
    { deviceId },
  );
}

export async function signedAndroidLogin(
  baseUrl,
  deviceId,
  key,
  username = "owner",
) {
  const client = makeClient(baseUrl, { "x-client-platform": "ANDROID" });
  const headers = await signedHeaders({
    api: baseUrl,
    operation: "login",
    payload: username,
    deviceId,
    keyId: key.keyId,
    privateKey: key.privateKey,
    platform: "ANDROID",
  });
  const result = await client.request(
    "mutation($input:LoginInput!){login(input:$input){accessToken refreshToken device{id status} user{id role}}}",
    { input: { username, password: WEB_PASSWORD } },
    { headers },
  );
  if (result.body.errors)
    throw new Error(`android login: ${JSON.stringify(result.body.errors)}`);
  const auth = result.body.data.login;
  return {
    ...client,
    headers: {
      "x-client-platform": "ANDROID",
      authorization: `Bearer ${auth.accessToken}`,
    },
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    deviceId,
    key,
    user: auth.user,
  };
}

export async function signedRefresh(
  android,
  refreshToken = android.refreshToken,
) {
  const headers = await signedHeaders({
    api: android.baseUrl,
    operation: "refresh",
    payload: refreshToken,
    deviceId: android.deviceId,
    keyId: android.key.keyId,
    privateKey: android.key.privateKey,
    platform: "ANDROID",
  });
  const result = await android.request(
    "mutation($input:RefreshInput!){refresh(input:$input){accessToken refreshToken}}",
    { input: { refreshToken } },
    { headers },
  );
  if (result.body.errors)
    throw new Error(`android refresh: ${JSON.stringify(result.body.errors)}`);
  const auth = result.body.data.refresh;
  android.accessToken = auth.accessToken;
  android.refreshToken = auth.refreshToken;
  android.headers.authorization = `Bearer ${auth.accessToken}`;
  return auth;
}

export async function rotateAndroidKey(android) {
  const next = newKey("android-rotated");
  const headers = await signedHeaders({
    api: android.baseUrl,
    operation: "rotateDeviceKey",
    payload: `${next.keyId}:${next.publicKey}`,
    deviceId: android.deviceId,
    keyId: android.key.keyId,
    privateKey: android.key.privateKey,
    platform: "ANDROID",
  });
  const result = await android.request(
    "mutation($input:RotateDeviceKeyInput!){rotateDeviceKey(input:$input){id status keys{keyId status}}}",
    {
      input: {
        deviceId: android.deviceId,
        keyId: next.keyId,
        publicKey: next.publicKey,
      },
    },
    { headers: { ...headers, authorization: `Bearer ${android.accessToken}` } },
  );
  if (result.body.errors)
    throw new Error(`rotate: ${JSON.stringify(result.body.errors)}`);
  android.key = next;
  return result.body.data.rotateDeviceKey;
}

export async function webMe(client) {
  const result = await client.request("{ me { id username role } }");
  return { result, code: errorCode(result) };
}
