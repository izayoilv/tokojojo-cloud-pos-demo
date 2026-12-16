import { makeClient, errorCode, errorMessage } from "../lib/graphql.mjs";

export async function runHttpChecks(ctx) {
  const { baseUrl, rec, mutationsEnabled } = ctx;
  const start = (id) => Date.now();

  async function check(id, fn) {
    const at = start(id);
    try {
      const detail = await fn();
      rec.pass(id, "http", detail, at);
    } catch (error) {
      rec.fail(
        id,
        "http",
        error.message,
        error.result?.body ?? { message: error.message },
        at,
      );
    }
  }

  await check("http.healthz", async () => {
    const response = await fetch(`${baseUrl}/healthz`);
    if (!response.ok) throw new Error(`healthz ${response.status}`);
    return "200 ok";
  });

  await check("http.cors.allowed", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:5173",
        "x-client-platform": "WEB",
      },
      body: JSON.stringify({ query: "{ __typename }" }),
    });
    if (
      response.headers.get("access-control-allow-origin") !==
      "http://localhost:5173"
    ) {
      throw new Error(
        `missing ACAO: ${response.headers.get("access-control-allow-origin")}`,
      );
    }
    return "allowed origin echoed";
  });

  await check("http.cors.disallowed", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ query: "{ __typename }" }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status !== 403 || body.error?.code !== "FORBIDDEN") {
      throw new Error(
        `expected 403 FORBIDDEN, got ${response.status} ${JSON.stringify(body)}`,
      );
    }
    return "403 FORBIDDEN JSON";
  });

  await check("http.malformed-json", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    const body = await response.json().catch(() => ({}));
    if (response.status !== 400 || body.error?.code !== "VALIDATION_FAILED") {
      throw new Error(
        `expected 400 VALIDATION_FAILED, got ${response.status} ${JSON.stringify(body)}`,
      );
    }
    return "400 VALIDATION_FAILED";
  });

  await check("http.oversized", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: "{ __typename }",
        padding: "x".repeat(1_100_000),
      }),
    });
    if (response.status !== 413)
      throw new Error(`expected 413, got ${response.status}`);
    return "413";
  });

  await check("http.wrong-content-type", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ query: "{ __typename }" }),
    });
    if (![400, 415].includes(response.status))
      throw new Error(`expected 400/415, got ${response.status}`);
    return `status ${response.status}`;
  });

  await check("http.introspection", async () => {
    const result = await makeClient(baseUrl).request(
      "{ __schema { queryType { name } } }",
    );
    if (
      result.body.errors ||
      result.body.data?.__schema?.queryType?.name !== "Query"
    ) {
      throw new Error(`introspection failed: ${JSON.stringify(result.body)}`);
    }
    return "enabled in development";
  });

  await check("http.get-graphql", async () => {
    const response = await fetch(
      `${baseUrl}/graphql?query=${encodeURIComponent("{ __typename }")}`,
    );
    const body = await response.json().catch(() => null);
    const code =
      body?.errors?.[0]?.extensions?.code ?? body?.error?.code ?? null;
    // Observed API behavior (#81): Yoga executes GET queries and returns
    // HTTP 200 {"data":{"__typename":"Query"}}. GET /graphql must be rejected
    // for this showcase contract, so 200 is never accepted; require an
    // explicit 400/405 rejection with an error code.
    if (response.status === 200) {
      throw new Error(`GET /graphql executed with 200 ${JSON.stringify(body)}`);
    }
    if (![400, 405].includes(response.status) || !code) {
      throw new Error(
        `GET /graphql unexpected ${response.status} ${JSON.stringify(body)}`,
      );
    }
    return `GET rejected ${response.status} ${code}`;
  });

  await check("altair.redirect", async () => {
    const response = await fetch(`${baseUrl}/altair`, { redirect: "manual" });
    if (response.status !== 301)
      throw new Error(`expected 301, got ${response.status}`);
    return "301 /altair/";
  });

  await check("altair.page", async () => {
    const response = await fetch(`${baseUrl}/altair/`);
    const html = await response.text();
    if (response.status !== 200 || !html.includes("/graphql")) {
      throw new Error(`status ${response.status}, endpoint missing`);
    }
    return `200 HTML; CSP=${response.headers.get("content-security-policy") ?? "none"}`;
  });

  await check("altair.canned-query", async () => {
    const response = await fetch(`${baseUrl}/graphql`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-platform": "WEB",
      },
      body: JSON.stringify({ query: "{ __typename }", variables: {} }),
    });
    const body = await response.json();
    if (response.status !== 200 || body.data?.__typename !== "Query") {
      throw new Error(`unexpected ${response.status} ${JSON.stringify(body)}`);
    }
    return "plain POST query";
  });

  if (!mutationsEnabled) {
    rec.na(
      "auth.cookie-flags",
      "http",
      "read-only mode: authenticated login check skipped (no seed login or session changes)",
      "web",
    );
  } else {
    await check("auth.cookie-flags", async () => {
      const response = await fetch(`${baseUrl}/graphql`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client-platform": "WEB",
        },
        body: JSON.stringify({
          query: "mutation($input:LoginInput!){login(input:$input){user{id}}}",
          variables: {
            input: { username: "gudang", password: "tokojojo_dev" },
          },
        }),
      });
      const cookies = response.headers.getSetCookie();
      const session = cookies.find((c) =>
        c.startsWith("__Host-tokojojo_session="),
      );
      const csrf = cookies.find((c) => c.startsWith("__Host-tokojojo_csrf="));
      if (!session || !csrf) throw new Error("session/CSRF cookie missing");
      for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) {
        if (!session.includes(flag)) throw new Error(`session missing ${flag}`);
      }
      if (csrf.includes("HttpOnly"))
        throw new Error("CSRF cookie unexpectedly HttpOnly");
      return "HttpOnly+Secure+Lax session; readable CSRF";
    });
  }

  if (!mutationsEnabled) {
    rec.na(
      "auth.logout-invalidates",
      "http",
      "read-only mode: authenticated logout check skipped (no seed login or session changes)",
      "web",
    );
  } else {
    await check("auth.logout-invalidates", async () => {
      const web = await (
        await import("../lib/auth.mjs")
      ).webLogin(baseUrl, "gudang");
      const logout = await web.request("mutation { logout }", undefined, {
        headers: web.headers,
      });
      if (logout.body.errors) throw new Error(errorMessage(logout));
      const me = await web.request("{ me { id } }", undefined, {
        headers: web.headers,
      });
      if (errorCode(me) !== "UNAUTHENTICATED")
        throw new Error(`expected UNAUTHENTICATED, got ${errorCode(me)}`);
      return "logout invalidates session";
    });
  }

  if (!mutationsEnabled) {
    rec.na(
      "security.no-secret-in-errors",
      "http",
      "read-only mode: login attempt skipped (no seed login or session changes)",
      "web",
    );
  } else {
    await check("security.no-secret-in-errors", async () => {
      const client = makeClient(baseUrl, { "x-client-platform": "WEB" });
      const result = await client.request(
        "mutation($input:LoginInput!){login(input:$input){user{id}}}",
        { input: { username: "owner", password: "wrong-password" } },
      );
      const text = JSON.stringify(result.body);
      for (const secret of ["tokojojo_dev", "wrong-password"]) {
        if (text.includes(secret)) throw new Error(`error leaked ${secret}`);
      }
      return "no credential in error";
    });
  }
}
