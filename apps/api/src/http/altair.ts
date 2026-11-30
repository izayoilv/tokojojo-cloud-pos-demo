import {
  getDistDirectory,
  isSandboxFrame,
  renderAltair,
  SANDBOX_FRAME_CSP,
} from "altair-static";
import express, { type Express } from "express";

export function mountAltair(app: Express): void {
  app.get(["/altair", "/altair/"], (request, response) => {
    if (!request.path.endsWith("/")) {
      response.redirect(301, "/altair/");
      return;
    }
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
  app.use(
    "/altair",
    express.static(getDistDirectory(), {
      index: false,
      setHeaders: (response, filePath) => {
        if (isSandboxFrame(filePath)) {
          response.setHeader("Content-Security-Policy", SANDBOX_FRAME_CSP);
        }
      },
    }),
  );
}
