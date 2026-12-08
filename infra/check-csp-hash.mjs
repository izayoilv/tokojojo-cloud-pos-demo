import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = join(root, "apps/web/index.html");
const caddyPath = join(root, "infra/Caddyfile");

const html = readFileSync(htmlPath, "utf8");
const caddy = readFileSync(caddyPath, "utf8");

// Hash every inline script. The built Vite bundle keeps the theme bootstrap
// inline, so a mismatch here means the Caddy CSP would block it in production.
const inlineScripts = [
  ...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi),
]
  .filter(
    (match) => !/\ssrc\s*=/i.test(match[0].slice(0, match[0].indexOf(">"))),
  )
  .map((match) => match[1]);

if (inlineScripts.length === 0) {
  console.error(`No inline <script> blocks found in ${htmlPath}.`);
  process.exit(1);
}

const expectedHashes = inlineScripts.map(
  (script) =>
    `sha256-${createHash("sha256").update(script, "utf8").digest("base64")}`,
);

const cspMatch = caddy.match(/Content-Security-Policy\s+"([^"]+)"/);
if (!cspMatch) {
  console.error(`No Content-Security-Policy directive found in ${caddyPath}.`);
  process.exit(1);
}

const configuredHashes = new Set(
  [...cspMatch[1].matchAll(/sha256-[A-Za-z0-9+/=]+/g)].map((match) => match[0]),
);

const missing = expectedHashes.filter((hash) => !configuredHashes.has(hash));
if (missing.length > 0) {
  console.error("Caddy CSP is missing inline-script hash(es):");
  for (const hash of missing) console.error(`  ${hash}`);
  console.error("Update the Content-Security-Policy in infra/Caddyfile.");
  process.exit(1);
}

const extra = [...configuredHashes].filter(
  (hash) => !expectedHashes.includes(hash),
);
if (extra.length > 0) {
  console.warn("Caddy CSP has hash(es) not present in apps/web/index.html:");
  for (const hash of extra) console.warn(`  ${hash}`);
}

console.log(
  `Caddy CSP inline-script hash matches apps/web/index.html: ${expectedHashes.join(", ")}`,
);
