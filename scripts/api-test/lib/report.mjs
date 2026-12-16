import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SECRET_KEYS =
  /password|token|cookie|nonce|signature|secret|pepper|authorization/i;

function maskString(value) {
  return value
    .replace(/("(?:set-)?cookie"\s*:\s*)("(?:[^"\\]|\\.)*")/gi, '$1"[masked]"')
    .replace(/("(?:set-)?cookie"\s*:\s*)\[[^\]]*\]/gi, '$1"[masked]"')
    .replace(/((?:set-)?cookie:\s*)[^\n]+/gi, "$1[masked]")
    .replace(/\b(v[0-9]+\.[A-Za-z0-9._~+/=-]+)/g, "[masked]")
    .replace(/\bv[0-9]+:[A-Za-z0-9._~+/=-]+/gi, "[masked]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[masked]")
    .replace(/(__Host-tokojojo_(?:session|csrf)=)[^;\s"',]+/gi, "$1[masked]");
}

export function mask(value, depth = 0) {
  if (depth > 4) return "[deep]";
  if (Array.isArray(value)) return value.map((item) => mask(item, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEYS.test(key) ? "[masked]" : mask(item, depth + 1);
    }
    return out;
  }
  if (typeof value === "string") return maskString(value);
  return value;
}

export class Recorder {
  constructor(profile) {
    this.profile = profile;
    this.records = [];
  }

  add(record) {
    this.records.push({
      id: record.id,
      area: record.area ?? "general",
      client: record.client ?? this.profile,
      status: record.status,
      detail: mask(record.detail ?? ""),
      durationMs: Math.round(record.durationMs ?? 0),
      failure: record.failure ? mask(record.failure) : undefined,
    });
  }

  pass(id, area, detail = "", start = Date.now(), client) {
    this.add({
      id,
      area,
      client,
      status: "PASS",
      detail,
      durationMs: Date.now() - start,
    });
  }

  fail(id, area, detail, failure, start = Date.now(), client) {
    this.add({
      id,
      area,
      client,
      status: "FAIL",
      detail,
      durationMs: Date.now() - start,
      failure,
    });
  }

  na(id, area, reason, client) {
    this.add({
      id,
      area,
      client,
      status: "NOT APPLICABLE",
      detail: reason,
      durationMs: 0,
    });
  }

  summary() {
    const counts = { PASS: 0, FAIL: 0, "NOT APPLICABLE": 0 };
    const byClient = {};
    for (const record of this.records) {
      counts[record.status] = (counts[record.status] ?? 0) + 1;
      const client = record.client ?? this.profile;
      byClient[client] ??= { PASS: 0, FAIL: 0, "NOT APPLICABLE": 0 };
      byClient[client][record.status] += 1;
    }
    return { ...counts, byClient };
  }
}

export function writeReports(outDir, meta) {
  mkdirSync(outDir, { recursive: true });
  const { records, coverage, roleMatrix, errorCodes, summary } = meta;
  const safeRecords = records.map((record) => ({
    ...record,
    detail: mask(record.detail ?? ""),
    failure: record.failure ? mask(record.failure) : undefined,
  }));
  const report = {
    ...meta,
    records: safeRecords,
    coverage,
    roleMatrix,
    errorCodes,
    summary,
  };
  writeFileSync(
    join(outDir, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );

  const failureLines = safeRecords
    .filter((r) => r.status === "FAIL")
    .map((r) => `- ${r.id}: ${r.detail}`);
  const lines = [
    "# API showcase report",
    "",
    `- Git: ${meta.gitSha} (${meta.branch})`,
    `- Date: ${meta.date}`,
    `- Profile: ${meta.profile}`,
    `- Base URL: ${meta.baseUrl}`,
    `- Result: ${summary.FAIL === 0 ? "PASS" : "FAIL"} — ${summary.PASS} passed, ${summary.FAIL} failed, ${summary["NOT APPLICABLE"]} not applicable`,
    `- Per client: ${Object.entries(summary.byClient)
      .map(
        ([name, counts]) =>
          `${name}=${counts.PASS}/${counts.FAIL}/${counts["NOT APPLICABLE"]}`,
      )
      .join(", ")}`,
    "",
    "## Failures",
    "",
    ...(failureLines.length > 0 ? failureLines : ["- none"]),
    "",
    "## Operation coverage",
    "",
    "| Operation | Kind | Status | Test | Reason |",
    "|---|---|---|---|---|",
    ...coverage.map(
      (row) =>
        `| ${row.operation} | ${row.kind} | ${row.status} | ${row.testId ?? "-"} | ${row.reason ?? ""} |`,
    ),
    "",
    "## Role matrix (web)",
    "",
    "| Operation | OWNER | ADMIN | CASHIER | WAREHOUSE |",
    "|---|---|---|---|---|",
    ...roleMatrix.map(
      (row) =>
        `| ${row.operation} | ${row.OWNER} | ${row.ADMIN} | ${row.CASHIER} | ${row.WAREHOUSE} |`,
    ),
    "",
    "## Error codes",
    "",
    "| Code | Test | Status | Reason |",
    "|---|---|---|---|",
    ...errorCodes.map(
      (row) =>
        `| ${row.code} | ${row.testId ?? "-"} | ${row.status} | ${row.reason ?? ""} |`,
    ),
    "",
    "## Findings",
    "",
    ...(meta.findings?.length
      ? meta.findings.map(
          (f) => `- **${f.id}** (${f.severity}): ${f.detail} — \`${f.file}\``,
        )
      : ["- none"]),
    "",
    "## Tests",
    "",
    "| ID | Area | Status | ms | Detail |",
    "|---|---|---|---|---|",
    ...safeRecords.map(
      (r) =>
        `| ${r.id} | ${r.area} | ${r.status} | ${r.durationMs} | ${r.detail.replaceAll("|", "\\|")} |`,
    ),
  ];
  writeFileSync(join(outDir, "report.md"), `${lines.join("\n")}\n`);
  return report;
}

export function printConsole(records, showcase) {
  if (!showcase) {
    for (const record of records) {
      console.log(
        `${record.status.padEnd(14)} ${record.id}${record.detail ? ` — ${record.detail}` : ""}`,
      );
    }
  }
  const counts = { PASS: 0, FAIL: 0, "NOT APPLICABLE": 0 };
  for (const record of records)
    counts[record.status] = (counts[record.status] ?? 0) + 1;
  const areas = new Map();
  for (const record of records) {
    const current = areas.get(record.area) ?? {
      PASS: 0,
      FAIL: 0,
      "NOT APPLICABLE": 0,
    };
    current[record.status] += 1;
    areas.set(record.area, current);
  }
  if (showcase) {
    for (const [area, value] of areas) {
      console.log(
        `${area.padEnd(16)} ${value.PASS} pass, ${value.FAIL} fail, ${value["NOT APPLICABLE"]} n/a`,
      );
    }
  }
  const failed = records.filter((r) => r.status === "FAIL");
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((r) => r.id).join(", ")}`);
  } else {
    console.log(
      `ALL API TESTS PASSED: ${counts.PASS}/${counts.PASS + counts["NOT APPLICABLE"]} (${counts["NOT APPLICABLE"]} not applicable)`,
    );
  }
  return failed.length === 0;
}
