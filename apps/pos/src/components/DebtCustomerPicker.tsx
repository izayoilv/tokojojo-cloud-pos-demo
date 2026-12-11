import { Button, Input } from "@tokojojo/ui";
import { Plus, Search, UserCheck, X } from "lucide-solid";
import { createMemo, createSignal, For, Show } from "solid-js";

import { usePos } from "../app/PosProvider";
import { formatRupiah } from "../lib/posCalc";

export function DebtCustomerPicker() {
  const pos = usePos();
  const [query, setQuery] = createSignal("");
  const [createOpen, setCreateOpen] = createSignal(false);
  const [name, setName] = createSignal("");
  const [phone, setPhone] = createSignal("");
  const [address, setAddress] = createSignal("");
  const [notes, setNotes] = createSignal("");
  const [createError, setCreateError] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);

  const online = () => pos.state.connection() === "ONLINE";
  const selected = createMemo(() =>
    pos.state
      .customers()
      .find((customer) => customer.id === pos.state.selectedCustomerId()),
  );
  const filtered = createMemo(() => {
    const needle = query().trim().toLowerCase();
    const customers = pos.state
      .customers()
      .filter((customer) => customer.isActive);
    if (!needle) return customers;
    return customers.filter(
      (customer) =>
        customer.name.toLowerCase().includes(needle) ||
        (customer.phone ?? "").includes(needle),
    );
  });

  const createCustomer = async () => {
    setCreateError(null);
    if (!name().trim()) {
      setCreateError("Nama pelanggan wajib diisi.");
      return;
    }
    setCreating(true);
    const customer = await pos.actions.createCustomer({
      name: name().trim(),
      phone: phone().trim() || null,
      address: address().trim() || null,
      notes: notes().trim() || null,
    });
    setCreating(false);
    if (!customer) {
      setCreateError(pos.state.error() ?? "Pelanggan gagal dibuat.");
      return;
    }
    pos.actions.selectCustomer(customer.id);
    setCreateOpen(false);
    setName("");
    setPhone("");
    setAddress("");
    setNotes("");
    setQuery("");
  };

  return (
    <div class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <div class="text-sm font-extrabold tracking-[0.08em] text-ink-muted uppercase">
          Pelanggan hutang
        </div>
        <Show when={online()}>
          <Button
            variant="secondary"
            size="lg"
            onClick={() => setCreateOpen((open) => !open)}
          >
            <Plus size={14} /> Pelanggan baru
          </Button>
        </Show>
      </div>

      <Show when={selected()}>
        {(customer) => (
          <div class="flex items-center gap-2 rounded-[8px] border border-primary/40 bg-primary-soft/30 px-2.5 py-2">
            <UserCheck size={16} class="shrink-0 text-primary" />
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-bold text-ink">
                {customer().name}
              </div>
              <div class="text-sm font-semibold text-ink-muted">
                {customer().phone ?? "Tanpa telepon"} · Piutang{" "}
                {formatRupiah(customer().outstandingReceivable)}
              </div>
            </div>
            <button
              type="button"
              aria-label="Hapus pelanggan"
              onClick={() => pos.actions.selectCustomer(null)}
              class="flex h-11 cursor-pointer items-center gap-1 rounded-[4px] px-2 text-sm font-bold text-ink-muted hover:bg-subtle hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              <X size={13} /> Kosongkan
            </button>
          </div>
        )}
      </Show>

      <Show when={!selected()}>
        <div class="relative">
          <Search
            size={14}
            class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-muted"
          />
          <Input
            aria-label="Cari pelanggan"
            placeholder="Cari nama atau telepon pelanggan"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
            class="pl-9"
            style={{ height: "44px" }}
          />
        </div>
        <div class="max-h-52 space-y-1 overflow-y-auto">
          <Show
            when={filtered().length > 0}
            fallback={
              <p class="rounded-[6px] bg-subtle px-2.5 py-2 text-sm font-semibold text-ink-muted">
                Tidak ada pelanggan aktif yang cocok.
              </p>
            }
          >
            <For each={filtered()}>
              {(customer) => (
                <button
                  type="button"
                  data-customer-id={customer.id}
                  onClick={() => pos.actions.selectCustomer(customer.id)}
                  class="flex w-full cursor-pointer items-center gap-2 rounded-[6px] border border-line bg-surface px-2.5 py-2 text-left transition-colors hover:border-primary hover:bg-primary-soft/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  <span class="min-w-0 flex-1">
                    <span class="block truncate text-sm font-bold text-ink">
                      {customer.name}
                    </span>
                    <span class="block truncate text-sm font-semibold text-ink-muted">
                      {customer.phone ?? "Tanpa telepon"} · Piutang{" "}
                      {formatRupiah(customer.outstandingReceivable)}
                    </span>
                  </span>
                </button>
              )}
            </For>
          </Show>
        </div>
      </Show>

      <Show when={online() && createOpen()}>
        <div class="space-y-2 rounded-[8px] border border-line bg-subtle p-2.5">
          <div>
            <label
              for="new-customer-name"
              class="text-sm font-bold text-ink-secondary"
            >
              Nama pelanggan baru
            </label>
            <Input
              id="new-customer-name"
              aria-label="Nama pelanggan baru"
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
              class="mt-1"
              style={{ height: "44px" }}
            />
          </div>
          <div>
            <label
              for="new-customer-phone"
              class="text-sm font-bold text-ink-secondary"
            >
              Telepon pelanggan
            </label>
            <Input
              id="new-customer-phone"
              aria-label="Telepon pelanggan"
              inputmode="tel"
              value={phone()}
              onInput={(event) => setPhone(event.currentTarget.value)}
              class="mt-1"
              style={{ height: "44px" }}
            />
          </div>
          <div>
            <label
              for="new-customer-address"
              class="text-sm font-bold text-ink-secondary"
            >
              Alamat pelanggan
            </label>
            <Input
              id="new-customer-address"
              aria-label="Alamat pelanggan"
              value={address()}
              onInput={(event) => setAddress(event.currentTarget.value)}
              class="mt-1"
              style={{ height: "44px" }}
            />
          </div>
          <div>
            <label
              for="new-customer-notes"
              class="text-sm font-bold text-ink-secondary"
            >
              Catatan pelanggan
            </label>
            <Input
              id="new-customer-notes"
              aria-label="Catatan pelanggan"
              value={notes()}
              onInput={(event) => setNotes(event.currentTarget.value)}
              class="mt-1"
              style={{ height: "44px" }}
            />
          </div>
          <Show when={createError()}>
            <p role="alert" class="text-sm font-bold text-danger">
              {createError()}
            </p>
          </Show>
          <div class="flex gap-1.5">
            <Button
              variant="primary"
              size="lg"
              disabled={creating()}
              onClick={() => void createCustomer()}
            >
              {creating() ? "Menyimpan…" : "Simpan pelanggan"}
            </Button>
            <Button size="lg" onClick={() => setCreateOpen(false)}>
              Batal
            </Button>
          </div>
        </div>
      </Show>
    </div>
  );
}
