import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const caddyPath = join(dirname(fileURLToPath(import.meta.url)), "Caddyfile");
const source = readFileSync(caddyPath, "utf8");
const proxyTarget = "{$API_UPSTREAM:api:3000}";

function extractHandleBlock(matcher) {
  const escaped = matcher.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const opener = new RegExp(
    `^[\\t ]*handle\\s+${escaped}\\s*\\{`,
    "m",
  );
  const match = opener.exec(source);
  if (!match) return null;

  const openIndex = source.indexOf("{", match.index);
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

for (const route of ["/graphql*", "/auth/nonce"]) {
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

const nonceIndex = source.search(/^[\t ]*handle\s+\/auth\/nonce\s*\{/m);
const fallbackIndex = source.search(/^[\t ]*handle\s*\{/m);
if (
  nonceIndex === -1 ||
  fallbackIndex === -1 ||
  nonceIndex > fallbackIndex
) {
  console.error(
    "Caddyfile must define handle /auth/nonce before the SPA fallback handle block.",
  );
  failed = true;
}

if (failed) process.exit(1);

console.log(
  "Caddy native proxy routes present: /graphql*, /auth/nonce -> API upstream.",
);
