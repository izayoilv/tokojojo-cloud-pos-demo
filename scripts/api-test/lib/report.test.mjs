import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Recorder, writeReports } from "./report.mjs";

const baseReport = (records, summary) => ({
  gitSha: "test",
  branch: "test",
  date: new Date().toISOString(),
  profile: "web",
  baseUrl: "http://127.0.0.1:3000",
  records,
  coverage: [],
  roleMatrix: [],
  errorCodes: [],
  summary,
  findings: [],
});

test("reports mask fake cookies and tokens in detail and failure", () => {
  const rec = new Recorder("web");
  rec.pass(
    "redact.detail",
    "report",
    "Set-Cookie: __Host-tokojojo_session=fake-session; token=v1.fake-token",
  );
  rec.fail(
    "redact.failure",
    "report",
    "Bearer fake-access-token",
    {
      cookie: "fake-cookie",
      message: "v1.fake-token",
      nested: { authorization: "Bearer fake-access-token" },
    },
    Date.now(),
  );

  const outDir = mkdtempSync(join(tmpdir(), "api-test-report-"));
  try {
    writeReports(outDir, baseReport(rec.records, rec.summary()));
    const json = readFileSync(join(outDir, "report.json"), "utf8");
    const markdown = readFileSync(join(outDir, "report.md"), "utf8");
    for (const output of [json, markdown]) {
      assert.doesNotMatch(
        output,
        /fake-session|fake-token|fake-access-token|fake-cookie/,
      );
      assert.match(output, /\[masked\]/);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("reports mask JSON-quoted cookies and v1 device signatures", () => {
  const rec = new Recorder("web");
  rec.pass(
    "redact.json",
    "report",
    '{"set-cookie":"fake-json-cookie","signature":"v1:fake-device-signature"}',
  );

  const outDir = mkdtempSync(join(tmpdir(), "api-test-report-"));
  try {
    writeReports(outDir, baseReport(rec.records, rec.summary()));
    const json = readFileSync(join(outDir, "report.json"), "utf8");
    const markdown = readFileSync(join(outDir, "report.md"), "utf8");
    for (const output of [json, markdown]) {
      assert.doesNotMatch(output, /fake-json-cookie|fake-device-signature/);
      assert.match(output, /\[masked\]/);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("report markdown renders - none when there are no failures", () => {
  const rec = new Recorder("web");
  rec.pass("pass.only", "report", "ok");

  const outDir = mkdtempSync(join(tmpdir(), "api-test-report-"));
  try {
    writeReports(outDir, baseReport(rec.records, rec.summary()));
    const markdown = readFileSync(join(outDir, "report.md"), "utf8");
    assert.match(markdown, /## Failures\n\n- none\n/);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
