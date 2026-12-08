import { describe, expect, it } from "vitest";

import { reportRangeBounds } from "./reportRange";

describe("Asia/Jakarta report range boundaries", () => {
  it("uses WIB midnight even when the browser timezone is still the previous day", () => {
    const now = new Date("2025-12-31T17:30:00.000Z"); // 2026-01-01 00:30 WIB
    const today = reportRangeBounds("TODAY", now);

    expect(today).toEqual({
      from: "2025-12-31T17:00:00.000Z",
      to: "2026-01-01T16:59:59.999Z",
    });

    const sevenDays = reportRangeBounds("7DAYS", now);
    expect(sevenDays?.from).toBe("2025-12-25T17:00:00.000Z");
    expect(sevenDays?.to).toBe("2026-01-01T16:59:59.999Z");
  });

  it("starts MONTH at WIB month start and treats ALL as unbounded", () => {
    const bounds = reportRangeBounds(
      "MONTH",
      new Date("2026-03-31T16:59:59.999Z"), // 2026-03-31 23:59 WIB
    );

    expect(bounds?.from).toBe("2026-02-28T17:00:00.000Z");
    expect(bounds?.to).toBe("2026-03-31T16:59:59.999Z");
    expect(reportRangeBounds("ALL")).toBeUndefined();
  });
});
