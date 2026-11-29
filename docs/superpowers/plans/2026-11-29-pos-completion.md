# POS #26 Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the remaining #26 acceptance gaps in the POS UI mock: idle lock, reversal reasons, history date filters, printer/receipt states, shift summary print, sync retry/quarantine actions, and small state/touch polish.

**Architecture:** Extend the existing Solid store with pure, testable actions; keep screens as thin renderers of store state. Every new behavior gets a store/lib unit test first, then a screen wiring test only where the screen is the contract (shift summary, printer status, reversal reason input).

**Tech Stack:** SolidJS, TypeScript, Vitest + happy-dom, `@tokojojo/ui`, Tailwind.

**Spec:** `/home/rice/tokojojo-full-ui-guide-2026-11-27/FULL-UI-FUNCTIONALITY-GUIDE.md` §8 and `/home/rice/tokojojo-full-ui-guide-2026-11-27/ui/screens.md` POS sections (Lock, Struk, Riwayat, Tutup Shift, Offline, Pengaturan).

## Global Constraints

- UI-only. No Rust, Tauri commands, auth, SQLite, GraphQL, or sync wiring.
- No demo controls or demo credentials in the normal flow; dev-only controls stay behind `demo.build`.
- Keep the comfortable POS type scale and 44px minimum interactive targets.
- Offline: cash only; returns/voids/sync require `ONLINE`.
- Return/void remain ADMIN/OWNER only; void only when no payments/returns exist.
- Expected cash may go negative; never clamp it.
- All money is integer rupiah; all timestamps are ISO strings.
- `pnpm --filter @tokojojo/pos typecheck`, `lint`, `test`, `build` and repo Prettier must pass.

## Review Focus

- Idle lock must not fire while already locked, during enrollment, or on the hard-lock screen.
- A reversal without a reason must be rejected, and a rejected reversal must not mutate the sale.
- Date filters must include both the from and to dates in Asia/Jakarta, not UTC.
- Printer-unavailable must disable printing everywhere (receipt, settings test print) with a visible reason.
- Quarantine actions must be admin-gated and must not silently drop an item.

---

### Task 1: Idle lock timeout

**Files:**

- Modify: `apps/pos/src/app/store.ts`
- Modify: `apps/pos/src/App.tsx`
- Test: `apps/pos/src/app/store.test.ts`

**Interfaces:**

- Produces: `actions.noteActivity(): void`, `actions.checkIdleLock(now?: number): boolean`, `state.lastActivityAt(): number`.

- [ ] **Step 1: Write the failing tests**

```ts
it("locks after the configured idle timeout", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T10:00:00+07:00"));
  try {
    const store = unlockedStore();
    store.actions.saveSettings({ lockTimeoutMinutes: 5 });
    store.actions.noteActivity();
    vi.advanceTimersByTime(5 * 60_000 + 1);

    expect(store.actions.checkIdleLock()).toBe(true);
    expect(store.state.screen()).toBe("LOCK");
    expect(store.state.session()).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("does not idle-lock while already locked or after fresh activity", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T10:00:00+07:00"));
  try {
    const store = unlockedStore();
    store.actions.saveSettings({ lockTimeoutMinutes: 1 });
    expect(store.actions.checkIdleLock()).toBe(false);
    vi.advanceTimersByTime(59_000);
    expect(store.actions.checkIdleLock()).toBe(false);
    store.actions.noteActivity();
    vi.advanceTimersByTime(59_000);
    expect(store.actions.checkIdleLock()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/app/store.test.ts -t "idle"`
Expected: FAIL because `checkIdleLock`/`noteActivity` do not exist.

- [ ] **Step 3: Implement in the store**

Add `const [lastActivityAt, setLastActivityAt] = createSignal(Date.now());` and:

```ts
const noteActivity = () => setLastActivityAt(Date.now());

const checkIdleLock = (now = Date.now()) => {
  if (!session()) return false;
  const current = screen();
  if (
    current === "LOCK" ||
    current === "ENROLLMENT" ||
    current === "HARD_LOCK"
  ) {
    return false;
  }
  const timeout = posSettings().lockTimeoutMinutes * 60_000;
  if (timeout <= 0 || now - lastActivityAt() < timeout) return false;
  lock();
  return true;
};
```

Export `noteActivity`, `checkIdleLock`, and `lastActivityAt`. Call `noteActivity()` from `beginSession` and `go` so navigation counts as activity.

- [ ] **Step 4: Wire the interval in `App.tsx`**

Use `onMount`/`onCleanup`: call `pos.actions.noteActivity()` on window `pointerdown` and `keydown`, and run `window.setInterval(() => pos.actions.checkIdleLock(), 15_000)`.

- [ ] **Step 5: Run tests**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/app/store.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/pos/src/app/store.ts apps/pos/src/App.tsx apps/pos/src/app/store.test.ts
git commit -m "feat(pos): enforce idle lock timeout"
```

### Task 2: Reversal reasons and history date range

**Files:**

- Modify: `apps/pos/src/data/types.ts`
- Modify: `apps/pos/src/app/store.ts`
- Modify: `apps/pos/src/lib/history.ts`
- Modify: `apps/pos/src/screens/HistoryScreen.tsx`
- Test: `apps/pos/src/app/store.test.ts`, `apps/pos/src/lib/history.test.ts`

**Interfaces:**

- Produces: `SaleReversal { type: "RETURN" | "VOID"; reason: string; at: string; by: string; amount?: number }`; `PosSale.reversal?: SaleReversal`; `returnSale(saleId, refundAmount?, reason?)`; `voidSale(saleId, reason?)`; `filterSales(sales, query, method, status, range?: { from?: string; to?: string })`.

- [ ] **Step 1: Write the failing tests**

In `store.test.ts`:

```ts
it("requires and records a reason for returns and voids", () => {
  const store = unlockedStore();
  store.actions.setSessionRole("OWNER");

  store.actions.selectPaymentMethod("DEBT"); // or HUTANG, then void
  store.actions.setPaymentReference("Warung Bu Sari");
  store.actions.completeSale();
  const sale = store.state.receipt()!;

  store.actions.voidSale(sale.id);
  expect(store.state.error()).toContain("Alasan");

  store.actions.voidSale(sale.id, "Salah input pelanggan");
  const voided = store.state.sales().find((item) => item.id === sale.id)!;
  expect(voided.status).toBe("VOIDED");
  expect(voided.reversal).toMatchObject({
    type: "VOID",
    reason: "Salah input pelanggan",
    by: "Dewi Lestari",
  });
});
```

Use `HUTANG` for the debt sale. Add a paid-sale return case asserting `reversal.type === "RETURN"` and `amount`.

In `history.test.ts`:

```ts
it("filters by an inclusive WIB date range", () => {
  expect(
    ids(
      filterSales(initialSales, "", "ALL", "ALL", {
        from: "2026-11-27",
        to: "2026-11-27",
      }),
    ),
  ).toEqual(["SALE-003"]);
});
```

Use the actual date of `SALE-003` from the fixture (adjust to its WIB date).

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/app/store.test.ts src/lib/history.test.ts`
Expected: FAIL on missing parameter/type and filter behavior.

- [ ] **Step 3: Implement types, store, and filter**

- Add `SaleReversal` and `PosSale.reversal`.
- In `returnSale`, after the Hutang guard, reject an empty `reason` with `"Alasan retur wajib diisi."` and store `reversal` on the updated sale.
- In `voidSale`, reject an empty `reason` with `"Alasan void wajib diisi."` and store `reversal` (amount omitted).
- In `history.ts`, add `saleDate(sale)` using `Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(new Date(sale.time))`, then filter inclusive `range.from`/`range.to`.

- [ ] **Step 4: Wire `HistoryScreen`**

- Add `fromDate`/`toDate` signals, two `<input type="date">` controls (44px), pass them to `filterSales`, clear them in `resetFilters`.
- Add a required reason input (`#reversal-reason`) in the return/void modal; pass it to the actions; show the store error inline on failure.
- Show `sale.reversal` in the detail panel: type, reason, by, time.

- [ ] **Step 5: Run tests**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/app/store.test.ts src/lib/history.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/pos/src/data/types.ts apps/pos/src/app/store.ts apps/pos/src/lib/history.ts apps/pos/src/screens/HistoryScreen.tsx apps/pos/src/app/store.test.ts apps/pos/src/lib/history.test.ts
git commit -m "feat(pos): capture reversal reasons and history date filters"
```

### Task 3: Receipt printer status and auto-print states

**Files:**

- Modify: `apps/pos/src/data/types.ts`
- Modify: `apps/pos/src/data/mock.ts`
- Modify: `apps/pos/src/screens/ReceiptScreen.tsx`
- Modify: `apps/pos/src/screens/SettingsScreen.tsx`
- Test: `apps/pos/src/App.test.tsx`

**Interfaces:**

- Produces: `PosSettings.printerStatus: "READY" | "UNAVAILABLE"`.

- [ ] **Step 1: Write the failing test**

```ts
it("shows printer status and blocks printing when unavailable", () => {
  const { root, store } = mount();
  openSell(root);
  click(findButton(root, "Bayar")!);
  click(findButton(root, "Selesaikan & Cetak Struk")!);

  expect(findButton(root, "Cetak Struk")).toBeDefined();

  store.actions.saveSettings({ printerStatus: "UNAVAILABLE" });
  expect(root.textContent).toContain("Printer tidak tersedia.");
  expect(findButton(root, "Cetak Struk")!.disabled).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/App.test.tsx -t "printer"`
Expected: FAIL because the setting and disabled state do not exist.

- [ ] **Step 3: Implement**

- Add `printerStatus` to `PosSettings` and `settings` in `mock.ts` (`"READY"`).
- `ReceiptScreen`: compute `printerReady`; disable the print button when false; show `"Printer tidak tersedia."`; on mount, if `autoPrint` and ready show `"Auto-print aktif: struk dikirim ke printer."`, otherwise show the unavailable message.
- `SettingsScreen`: show a status badge; in dev builds only, add a segmented control to switch READY/UNAVAILABLE; disable "Tes cetak" when unavailable and show the reason.

- [ ] **Step 4: Run test**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/App.test.tsx -t "printer"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pos/src/data/types.ts apps/pos/src/data/mock.ts apps/pos/src/screens/ReceiptScreen.tsx apps/pos/src/screens/SettingsScreen.tsx apps/pos/src/App.test.tsx
git commit -m "feat(pos): surface receipt printer status"
```

### Task 4: Shift summary print preview

**Files:**

- Modify: `apps/pos/src/screens/CloseShiftScreen.tsx`
- Test: `apps/pos/src/App.test.tsx`

**Interfaces:**

- Consumes: `Shift` fields and `expectedCash`.

- [ ] **Step 1: Write the failing test**

```ts
it("shows a printable shift summary before closing", () => {
  const { root } = mount();
  openSell(root);
  click(findButton(root, "Tutup shift")!);

  const input = root.querySelector<HTMLInputElement>("#actual-cash")!;
  input.value = "666500";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  click(findButton(root, "Tutup shift")!);
  click(findButton(root, "Cetak ringkasan")!);

  expect(root.textContent).toContain("Ringkasan Shift");
  expect(root.textContent).toContain("Uang seharusnya");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/App.test.tsx -t "shift summary"`
Expected: FAIL because the summary modal does not exist.

- [ ] **Step 3: Implement**

- Add `summaryOpen` signal.
- Replace the `printNotice` handler on "Cetak ringkasan" with `setSummaryOpen(true)`.
- Render a second `Modal` titled `"Ringkasan Shift"` with store header, shift id, cashier, opened time, opening cash, cash sales, refunds, expected cash, actual cash, difference, and a "Cetak" button that sets the printer notice and closes.

- [ ] **Step 4: Run test**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/App.test.tsx -t "shift summary"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/pos/src/screens/CloseShiftScreen.tsx apps/pos/src/App.test.tsx
git commit -m "feat(pos): add shift summary print preview"
```

### Task 5: Sync quarantine actions

**Files:**

- Modify: `apps/pos/src/app/store.ts`
- Modify: `apps/pos/src/screens/SyncScreen.tsx`
- Test: `apps/pos/src/app/store.test.ts`

**Interfaces:**

- Produces: `retryQuarantine(id): void`, `dismissQuarantine(id): void`.

- [ ] **Step 1: Write the failing tests**

```ts
it("re-queues and dismisses quarantine items for admins only", () => {
  const store = createPosStore();
  store.actions.approveDevice();
  store.actions.unlockPin("4321");
  const item = store.state.queue().quarantine[0]!;

  store.actions.retryQuarantine(item.id);
  expect(store.state.error()).toContain("admin");
  expect(store.state.queue().quarantine).toHaveLength(1);

  store.actions.setSessionRole("ADMIN");
  store.actions.retryQuarantine(item.id);
  expect(store.state.error()).toBeNull();
  expect(store.state.queue().quarantine).toHaveLength(0);
  expect(store.state.queue().pending).toBe(1);
});
```

Add a separate dismissal case asserting `rejected` increments and the item is removed.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/app/store.test.ts -t "quarantine"`
Expected: FAIL because the actions do not exist.

- [ ] **Step 3: Implement**

```ts
const requireAdmin = () => {
  const role = session()?.role;
  if (role !== "ADMIN" && role !== "OWNER") {
    setError("Minta admin untuk meninjau transaksi karantina.");
    return false;
  }
  return true;
};
```

`retryQuarantine` removes the item, adds 1 to `pending`, clears error. `dismissQuarantine` removes the item, adds 1 to `rejected`, clears error.

- [ ] **Step 4: Wire `SyncScreen`**

Each quarantine row gets 44px "Coba ulang" and "Abaikan" buttons; when the session role is CASHIER, render them disabled with `title="Minta admin"`. Show a success notice after each action.

- [ ] **Step 5: Run tests**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/app/store.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/pos/src/app/store.ts apps/pos/src/screens/SyncScreen.tsx apps/pos/src/app/store.test.ts
git commit -m "feat(pos): add sync quarantine retry and dismissal"
```

### Task 6: State polish, full-return label, docs, gates

**Files:**

- Modify: `apps/pos/src/components/ProductTile.tsx`
- Modify: `apps/pos/src/lib/history.ts`
- Modify: `apps/pos/src/screens/HistoryScreen.tsx`
- Modify: `apps/pos/README.md`
- Test: `apps/pos/src/lib/history.test.ts`

**Interfaces:**

- Produces: `saleStatusText(sale): string` returning `"Retur penuh"` when `refundedAmount === total`, otherwise the existing status label.

- [ ] **Step 1: Write the failing test**

```ts
it("labels a full refund as a full return", () => {
  const sale = {
    ...initialSales[0]!,
    status: "PARTIAL_RETURN",
    refundedAmount: initialSales[0]!.total,
  };
  expect(saleStatusText(sale)).toBe("Retur penuh");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @tokojojo/pos exec vitest --run src/lib/history.test.ts -t "full return"`
Expected: FAIL because `saleStatusText` does not exist.

- [ ] **Step 3: Implement and wire**

- Add `saleStatusText`; use it in the history status chip and detail.
- `ProductTile`: when `0 < stock <= 5`, show a `"Stok rendah"` warning badge; keep the existing `"Habis"` badge.
- `apps/pos/README.md`: document the completed #26 flows (idle lock, reversal reasons, date filters, printer status, shift summary, quarantine actions) and the test command/count.

- [ ] **Step 4: Run all gates**

Run: `pnpm --filter @tokojojo/pos typecheck && pnpm --filter @tokojojo/pos lint && pnpm --filter @tokojojo/pos test && pnpm --filter @tokojojo/pos build && pnpm format:check`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add apps/pos/src/components/ProductTile.tsx apps/pos/src/lib/history.ts apps/pos/src/screens/HistoryScreen.tsx apps/pos/src/lib/history.test.ts apps/pos/README.md
git commit -m "feat(pos): polish low-stock and full-return states"
```
