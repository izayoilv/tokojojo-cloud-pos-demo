import { describe, expect, it } from "vitest";

/**
 * Optional live smoke test. It is skipped unless TOKOJOJO_API_URL points at a
 * local development API. Credentials come from the environment only; nothing
 * is printed or committed. Node keeps no cookie jar, so this test maintains a
 * tiny in-memory one.
 */
const baseUrl = process.env.TOKOJOJO_API_URL;
const username = process.env.TOKOJOJO_API_USERNAME;
const password = process.env.TOKOJOJO_API_PASSWORD;
const CSRF_COOKIE = "__Host-tokojojo_csrf";

function cookieJar() {
  const cookies = new Map<string, string>();

  return {
    store(response: Response) {
      for (const header of response.headers.getSetCookie?.() ?? []) {
        const [pair = "", ...attributes] = header.split(";");
        const separator = pair.indexOf("=");
        if (separator === -1) continue;
        const name = pair.slice(0, separator).trim();
        const value = pair.slice(separator + 1);
        const expired =
          value === "" ||
          attributes.some((attribute) => /^\s*max-age=0\s*$/i.test(attribute));
        if (expired) {
          cookies.delete(name);
        } else {
          cookies.set(name, value);
        }
      }
    },
    get(name: string): string | undefined {
      return cookies.get(name);
    },
    header(): string {
      return [...cookies.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");
    },
    clear() {
      cookies.clear();
    },
  };
}

async function graphql(
  jar: ReturnType<typeof cookieJar>,
  query: string,
  variables: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  const response = await fetch(new URL("/graphql", baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Client-Platform": "WEB",
      Origin: new URL(baseUrl!).origin,
      ...(jar.header() ? { Cookie: jar.header() } : {}),
      ...headers,
    },
    body: JSON.stringify({ query, variables }),
  });
  jar.store(response);
  return response;
}

describe.skipIf(!baseUrl)(
  "live API (skipped unless TOKOJOJO_API_URL is set)",
  () => {
    it("logs in, rejects a CSRF-less logout, logs out, and reads me as signed out", async () => {
      if (!username || !password) {
        throw new Error(
          "Set TOKOJOJO_API_USERNAME and TOKOJOJO_API_PASSWORD to run the live test.",
        );
      }
      const jar = cookieJar();

      const login = await graphql(
        jar,
        "mutation LiveLogin($input: LoginInput!) { login(input: $input) { user { id username role } } }",
        { input: { username, password } },
      );
      const loginBody = (await login.json()) as {
        data?: { login?: { user?: { id: string } } };
        errors?: unknown;
      };
      expect(login.status).toBe(200);
      expect(loginBody.errors).toBeUndefined();
      expect(loginBody.data?.login?.user?.id).toBeTruthy();

      const me = await graphql(
        jar,
        "query LiveMe { me { id username role } }",
        {},
      );
      const meBody = (await me.json()) as {
        data?: { me?: { id: string } };
        errors?: unknown;
      };
      expect(meBody.data?.me?.id).toBe(loginBody.data?.login?.user?.id);

      const rejected = await graphql(jar, "mutation LiveLogout { logout }", {});
      const rejectedBody = (await rejected.json()) as {
        errors?: Array<{ extensions?: { code?: string } }>;
      };
      expect(rejectedBody.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");

      const csrf = jar.get(CSRF_COOKIE);
      expect(csrf).toBeTruthy();
      const logout = await graphql(
        jar,
        "mutation LiveLogout { logout }",
        {},
        { "X-CSRF-Token": csrf! },
      );
      const logoutBody = (await logout.json()) as {
        data?: { logout?: boolean };
        errors?: unknown;
      };
      expect(logoutBody.errors).toBeUndefined();
      expect(logoutBody.data?.logout).toBe(true);

      const signedOut = await graphql(jar, "query LiveMe { me { id } }", {});
      const signedOutBody = (await signedOut.json()) as {
        data?: { me?: unknown };
        errors?: Array<{ extensions?: { code?: string } }>;
      };
      expect(signedOutBody.data?.me ?? null).toBeNull();
      expect(signedOutBody.errors?.[0]?.extensions?.code).toBe(
        "UNAUTHENTICATED",
      );

      jar.clear();
    });
  },
);
