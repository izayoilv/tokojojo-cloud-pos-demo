import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

import { createApp } from "../src/app.ts";

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startServer(nodeEnv?: string): Promise<TestServer> {
  const app = createApp({ checkDatabase: async () => {}, nodeEnv });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Altair UI is served outside production", async () => {
  const server = await startServer();
  try {
    const redirect = await fetch(`${server.baseUrl}/altair`, {
      redirect: "manual",
    });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get("location"), "/altair/");

    const page = await fetch(`${server.baseUrl}/altair/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    const html = await page.text();
    assert.match(html, /<title>Altair<\/title>/);
    assert.match(html, /<base href="\/altair\/">/);
    assert.match(html, /X-Client-Platform['"]?:\s*`WEB`/);

    const source = /<script[^>]+src="([^"]+\.js)"/.exec(html)?.[1];
    assert.ok(source);
    const asset = await fetch(`${server.baseUrl}/altair/${source}`);
    assert.equal(asset.status, 200);

    const indexRedirect = await fetch(`${server.baseUrl}/altair/index.html`, {
      redirect: "manual",
    });
    assert.equal(indexRedirect.status, 301);
    assert.equal(indexRedirect.headers.get("location"), "/altair/");

    const directory = await fetch(`${server.baseUrl}/altair/assets/`);
    assert.equal(directory.status, 404);

    const sandbox = await fetch(
      `${server.baseUrl}/altair/iframe-sandbox/index.html`,
    );
    assert.equal(sandbox.status, 200);
    assert.equal(
      sandbox.headers.get("content-security-policy"),
      "sandbox allow-scripts",
    );
  } finally {
    await server.close();
  }
});

test("Altair UI is disabled in production", async () => {
  const server = await startServer("production");
  try {
    for (const path of [
      "/altair",
      "/altair/",
      "/altair/index.html",
      "/altair/polyfills.js",
    ]) {
      const page = await fetch(`${server.baseUrl}${path}`, {
        redirect: "manual",
      });
      assert.equal(page.status, 404, path);
    }
  } finally {
    await server.close();
  }
});
