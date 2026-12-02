import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|css)$/.test(entry.name) ? [path] : [];
  });
}

describe("web typography guard", () => {
  it("does not use essential text below 12px", () => {
    const files = sourceFiles(sourceRoot);
    expect(files.length).toBeGreaterThan(0);

    const pattern = /text-\[(?:0?\.\d+rem|(?:[0-9]|10|11)px)\]/;
    const offenders = files
      .flatMap((file) =>
        pattern.test(readFileSync(file, "utf8")) ? [file] : [],
      )
      .map((file) => file.replace(`${sourceRoot}/`, ""));

    expect(offenders).toEqual([]);
  });
});
