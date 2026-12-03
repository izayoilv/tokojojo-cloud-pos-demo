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
    `Production assets not found in ${assetsDir}; run the POS build first.`,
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

const forbidden = [
  "4321",
  "PIN awal",
  "Hanya untuk demo",
  "Kata sandi tokojojo",
  "Aktifkan izin demo OWNER",
  "Izin demo OWNER",
  "demo UI",
  "Ubah status demo",
  "simulasi status",
  "Persetujuan admin disimulasikan",
];

const loweredBundle = bundle.toLowerCase();
const found = forbidden.filter((value) =>
  loweredBundle.includes(value.toLowerCase()),
);
const withoutKnownTokojojoTokens = loweredBundle
  .replaceAll("tokojojo.preferences", "")
  .replaceAll("admin@tokojojo.local", "")
  .replaceAll("tokojojo pos", "")
  .replaceAll("@tokojojo/", "");
if (withoutKnownTokojojoTokens.includes("tokojojo")) {
  found.push("demo password");
}

if (found.length > 0) {
  console.error(`Demo strings found in production bundle: ${found.join(", ")}`);
  process.exit(1);
}

const totalBytes = files.reduce(
  (sum, file) => sum + statSync(`${assetsDir}/${file}`).size,
  0,
);
console.log(
  `Checked ${files.length} production JS assets (${Math.round(totalBytes / 1024)} KiB); no demo strings.`,
);
