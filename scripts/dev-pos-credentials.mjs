import {
  ensureCredentials,
  resolveCredentialsDir,
} from "./lib/pos-dev-credentials.mjs";

try {
  const dir = resolveCredentialsDir();
  const { created } = ensureCredentials(dir);

  console.log(`POS dev credentials: ${dir}`);
  if (created.length === 0) {
    console.log("Existing credentials kept; nothing overwritten.");
  } else {
    console.log(`Created: ${created.join(", ")}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
