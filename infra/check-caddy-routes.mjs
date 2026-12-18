import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const caddyPath = join(dirname(fileURLToPath(import.meta.url)), "Caddyfile");
const source = readFileSync(caddyPath, "utf8");
const proxyTarget = "{$API_UPSTREAM:api:3000}";
const proxyRoutes = ["/graphql*", "/auth/nonce"];

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function handleBlockIndex(matcher) {
  return source.search(
    new RegExp(`^[\\t ]*handle\\s+${escapeRegex(matcher)}\\s*\\{`, "m"),
  );
}

function extractHandleBlock(matcher) {
  const matchIndex = handleBlockIndex(matcher);
  if (matchIndex === -1) return null;

  const openIndex = source.indexOf("{", matchIndex);
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, index);
    }
  }
  return null;
}

let failed = false;

for (const route of proxyRoutes) {
  const block = extractHandleBlock(route);
  if (!block) {
    console.error(`Caddyfile is missing a handle block for ${route}.`);
    failed = true;
    continue;
  }
  if (!block.includes(`reverse_proxy ${proxyTarget}`)) {
    console.error(
      `Caddyfile handle ${route} must proxy to ${proxyTarget}; otherwise the SPA fallback answers it with index.html.`,
    );
    failed = true;
  }
}

const fallbackIndex = source.search(/^[\t ]*handle\s*\{/m);
if (fallbackIndex === -1) {
  console.error("Caddyfile is missing the SPA fallback handle block.");
  failed = true;
} else {
  for (const route of proxyRoutes) {
    const routeIndex = handleBlockIndex(route);
    if (routeIndex === -1 || routeIndex > fallbackIndex) {
      console.error(
        `Caddyfile must define handle ${route} before the SPA fallback handle block.`,
      );
      failed = true;
    }
  }
}

if (failed) process.exit(1);

console.log(
  "Caddy native proxy routes present: /graphql*, /auth/nonce -> API upstream.",
);
