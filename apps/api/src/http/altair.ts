import express, { type Express, type RequestHandler } from "express";

let staticMiddleware: RequestHandler | undefined;

async function getAltairStatic(): Promise<RequestHandler> {
  if (staticMiddleware) return staticMiddleware;

  const { getDistDirectory, isSandboxFrame, SANDBOX_FRAME_CSP } =
    await import("altair-static");
  staticMiddleware = express.static(getDistDirectory(), {
    index: false,
    setHeaders: (response, filePath) => {
      if (isSandboxFrame(filePath)) {
        response.setHeader("Content-Security-Policy", SANDBOX_FRAME_CSP);
      }
    },
  });
  return staticMiddleware;
}

export function mountAltair(app: Express): void {
  app.get(["/altair", "/altair/"], async (request, response) => {
    if (!request.path.endsWith("/")) {
      response.redirect(301, "/altair/");
      return;
    }
    const { renderAltair } = await import("altair-static");
    response.type("html").send(
      renderAltair({
        baseURL: "/altair/",
        endpointURL: "/graphql",
        initialHeaders: { "X-Client-Platform": "WEB" },
      }),
    );
  });
  app.get("/altair/index.html", (_request, response) => {
    response.redirect(301, "/altair/");
  });
  app.use("/altair", async (request, response, next) => {
    try {
      const middleware = await getAltairStatic();
      middleware(request, response, next);
    } catch (error) {
      next(error);
    }
  });
}
