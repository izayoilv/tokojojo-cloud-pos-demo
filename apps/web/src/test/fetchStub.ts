export type StubRequest = {
  url: string;
  method: string;
  headers: Headers;
  signal: AbortSignal;
  body: {
    operationName?: string;
    query?: string;
    variables?: Record<string, unknown>;
  } | null;
};

export type FetchHandler = (
  request: StubRequest,
) => Response | Promise<Response>;

export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

export function graphqlData(data: unknown): Response {
  return jsonResponse({ data });
}

export function graphqlFailure(
  code: string,
  message = "server failure",
): Response {
  return jsonResponse({
    data: null,
    errors: [{ message, extensions: { code } }],
  });
}

export function originRejection(): Response {
  return jsonResponse(
    {
      error: { code: "FORBIDDEN", message: "Origin is not allowed." },
      requestId: "test-request",
    },
    403,
  );
}

export function stubFetch(handler: FetchHandler) {
  const original = globalThis.fetch;
  const calls: StubRequest[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.clone().text();
    let body: StubRequest["body"] = null;

    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }

    const call: StubRequest = {
      url: request.url,
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      body,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;

  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

export function setCsrfCookie(value: string | null): void {
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get: () => (value ? `__Host-tokojojo_csrf=${value}` : ""),
  });
}

export function resetCsrfCookie(): void {
  Reflect.deleteProperty(document, "cookie");
}
