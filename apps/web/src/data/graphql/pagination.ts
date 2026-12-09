export type PageInfoLike = {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

export type PageResult<T> = {
  items: T[];
  pageInfo: PageInfoLike;
};

export type FetchAllPagesResult<T> = {
  items: T[];
  truncated: boolean;
  duplicatesSeen: number;
};

export type FetchAllPagesOptions = {
  pageSize?: number;
  maxPages?: number;
};

/**
 * Sequentially loads every page. Callers pass an operation with an explicit
 * allow-listed sort; this helper never relies on an unspecified server order.
 */
export async function fetchAllPages<T>(
  loadPage: (page: number, pageSize: number) => Promise<PageResult<T>>,
  options: FetchAllPagesOptions = {},
): Promise<FetchAllPagesResult<T>> {
  const pageSize = Math.min(100, Math.max(1, options.pageSize ?? 100));
  const maxPages = Math.max(1, options.maxPages ?? 20);
  const items: T[] = [];
  const seen = new Set<string>();
  let duplicatesSeen = 0;
  let page = 1;
  let totalPages = 1;
  let pagesLoaded = 0;

  do {
    const result = await loadPage(page, pageSize);
    totalPages = Math.max(1, result.pageInfo.totalPages);
    pagesLoaded += 1;

    for (const item of result.items) {
      const id = (item as { id?: unknown }).id;
      const key = typeof id === "string" ? id : JSON.stringify(item);
      if (seen.has(key)) {
        duplicatesSeen += 1;
        continue;
      }
      seen.add(key);
      items.push(item);
    }

    if (result.items.length === 0) break;
    page += 1;
  } while (page <= totalPages && pagesLoaded < maxPages);

  return {
    items,
    truncated: totalPages > pagesLoaded,
    duplicatesSeen,
  };
}
