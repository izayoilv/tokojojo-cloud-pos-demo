import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const assetsDir = fileURLToPath(new URL("../dist/assets/", import.meta.url));

let files;
try {
  files = readdirSync(assetsDir, { recursive: true })
    .filter((file) => String(file).endsWith(".js"))
    .map(String);
} catch {
  console.error(
    `Production assets not found in ${assetsDir}; run the web build first.`,
  );
  process.exit(1);
}

if (files.length === 0) {
  console.error(`No production JS assets found in ${assetsDir}`);
  process.exit(1);
}

const bundle = files
  .map((file) => readFileSync(`${assetsDir}/${file}`, "utf8"))
  .join("\n");
const lowered = bundle.toLowerCase();
const forbidden = [
  "tokojojo123",
  "akun demo",
  "password demo",
  "hanya untuk demo",
  "sembunyikan akun demo",
  "ko jojo halim",
  "beras setra ramos",
  "inv-iap-88412",
];
const found = forbidden.filter((value) => lowered.includes(value));

if (found.length > 0) {
  console.error(`Demo strings found in production bundle: ${found.join(", ")}`);
  process.exit(1);
}

const totalBytes = files.reduce(
  (sum, file) => sum + statSync(`${assetsDir}/${file}`).size,
  0,
);
console.log(
  `Checked ${files.length} production JS assets (${Math.round(totalBytes / 1024)} KiB); no demo credentials or copy.`,
);
