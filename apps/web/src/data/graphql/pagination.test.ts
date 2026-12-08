import { describe, expect, it } from "vitest";

import { fetchAllPages } from "./pagination";

const page = (items: Array<{ id: string }>, totalPages: number) => ({
  items,
  pageInfo: { page: 1, pageSize: 100, total: totalPages * 100, totalPages },
});

describe("fetchAllPages", () => {
  it("loads sequentially and stops at maxPages with a truncation signal", async () => {
    const pages: number[] = [];
    const result = await fetchAllPages(
      async (pageNumber) => {
        pages.push(pageNumber);
        return page([{ id: `row-${pageNumber}` }], 3);
      },
      { pageSize: 100, maxPages: 2 },
    );

    expect(pages).toEqual([1, 2]);
    expect(result.items).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.duplicatesSeen).toBe(0);
  });

  it("dedupes by id and reports duplicate rows", async () => {
    const result = await fetchAllPages(async (pageNumber) =>
      page(
        pageNumber === 1
          ? [{ id: "same" }, { id: "first" }]
          : [{ id: "same" }, { id: "second" }],
        2,
      ),
    );

    expect(result.items.map((item) => item.id)).toEqual([
      "same",
      "first",
      "second",
    ]);
    expect(result.duplicatesSeen).toBe(1);
    expect(result.truncated).toBe(false);
  });
});
