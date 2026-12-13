import { Button } from "@tokojojo/ui";
import { ShieldCheck, UserX } from "lucide-solid";
import {
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";

import { usePos } from "../app/PosProvider";
import { PinPad } from "../components/PinPad";
import { SupportContact } from "../components/SupportContact";
import type { Role } from "../data/types";

const roleLabel: Record<Role, string> = {
  OWNER: "Owner",
  ADMIN: "Admin",
  CASHIER: "Kasir",
  WAREHOUSE: "Gudang",
};

const pinPattern = /^\d{4,6}$/;

export function LockScreen() {
  const pos = usePos();
  const [pin, setPin] = createSignal("");
  const [now, setNow] = createSignal(Date.now());
  const [selectingUser, setSelectingUser] = createSignal(false);
  const [reloading, setReloading] = createSignal(false);

  const showPicker = () =>
    pos.state.authUnlocked() &&
    pos.state.users().length > 0 &&
    pos.state.session() === null;
  const noCashier = () =>
    pos.state.authUnlocked() &&
    pos.state.users().length === 0 &&
    pos.state.session() === null;

  const remainingMs = () =>
    Math.max(0, (pos.state.pinLockedUntil() ?? 0) - now());
  const lockedOut = () => remainingMs() > 0 || pos.state.pinSupportRequired();
  const canSubmit = () => pinPattern.test(pin()) && !lockedOut();

  const submitPin = () => {
    if (!canSubmit()) return;
    void pos.actions.unlock(pin());
    setPin("");
  };

  const pushDigit = (digit: string) => {
    if (lockedOut()) return;
    setPin((current) => `${current}${digit}`.slice(0, 6));
  };

  const chooseUser = async (id: string) => {
    if (selectingUser()) return;
    setSelectingUser(true);
    await pos.actions.selectUser(id);
    setSelectingUser(false);
  };

  const reloadCashiers = async () => {
    if (reloading()) return;
    setReloading(true);
    await pos.actions.refresh();
    setReloading(false);
  };

  onMount(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => window.clearInterval(timer));

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === "Escape") {
        setPin("");
        return;
      }
      if (event.key === "Enter" && canSubmit()) {
        event.preventDefault();
        submitPin();
        return;
      }
      if (showPicker() || noCashier()) return;
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        pushDigit(event.key);
      } else if (event.key === "Backspace") {
        event.preventDefault();
        setPin((current) => current.slice(0, -1));
      }
    };

    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  const pinPanel = () => (
    <>
      <h1 class="mt-3 text-center text-xl font-extrabold text-ink">
        Masukkan PIN
      </h1>
      <p class="mt-0.5 text-center text-sm text-ink-muted">
        PIN 4–6 digit membuka sesi kasir.
      </p>

      <div
        class="mt-3 flex justify-center gap-2"
        aria-label={`PIN ${pin().length} digit`}
      >
        {[0, 1, 2, 3, 4, 5].map((index) => (
          <span
            class={`size-3.5 rounded-full border-2 ${
              index < pin().length
                ? "border-primary bg-primary"
                : "border-line-control bg-surface"
            } ${pos.state.pinError() ? "border-danger" : ""}`}
          />
        ))}
      </div>

      <div class="mt-1.5 min-h-5 text-center" role="alert">
        <Show when={remainingMs() > 0}>
          <span class="text-sm font-bold text-danger">
            Coba lagi dalam {Math.floor(Math.ceil(remainingMs() / 1000) / 60)}:
            {String(Math.ceil(remainingMs() / 1000) % 60).padStart(2, "0")}
          </span>
        </Show>
        <Show when={remainingMs() === 0 && pos.state.pinError()}>
          <span class="text-sm font-bold text-danger">
            {pos.state.pinError()}
          </span>
        </Show>
      </div>

      <Show when={pos.state.pinSupportRequired()}>
        <p
          role="alert"
          class="mb-2 rounded-[6px] bg-danger-soft px-3 py-2 text-center text-sm font-bold text-danger"
        >
          Batas PIN tercapai. Hubungi admin untuk membuka perangkat.
        </p>
      </Show>

      <PinPad
        disabled={lockedOut()}
        onDigit={pushDigit}
        onClear={() => setPin("")}
        onBackspace={() => setPin((current) => current.slice(0, -1))}
      />

      <Button
        variant="primary"
        size="lg"
        full
        class="mt-2"
        disabled={!canSubmit()}
        onClick={submitPin}
      >
        Buka
      </Button>

      <Show
        when={pos.state.pinAttempts() > 0 && !pos.state.pinSupportRequired()}
      >
        <p class="mt-2 text-center text-sm font-semibold text-ink-muted">
          {pos.state.pinAttempts()} percobaan gagal ·{" "}
          {pos.state.pinAttemptsRemaining()} percobaan tersisa.
        </p>
      </Show>

      <Show when={pos.state.pinSupportRequired()}>
        <SupportContact
          class="mt-2"
          phone={pos.state.supportPhone()}
          qr={pos.state.supportQr()}
        />
      </Show>
    </>
  );

  const pickerPanel = () => (
    <>
      <h1 class="mt-3 text-center text-xl font-extrabold text-ink">
        Pilih kasir
      </h1>
      <p class="mt-0.5 text-center text-sm text-ink-muted">
        Pilih pengguna lokal untuk sesi ini.
      </p>

      <div class="mt-3 space-y-1.5">
        <For each={pos.state.users()}>
          {(user) => (
            <button
              type="button"
              data-user-id={user.id}
              disabled={selectingUser()}
              onClick={() => void chooseUser(user.id)}
              class="flex w-full cursor-pointer items-center gap-2 rounded-[6px] border border-line bg-surface px-3 py-2.5 text-left transition-colors hover:border-primary hover:bg-primary-soft/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span class="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-bold text-primary">
                {user.name
                  .split(" ")
                  .map((part) => part[0])
                  .join("")
                  .slice(0, 2)
                  .toUpperCase()}
              </span>
              <span class="min-w-0 flex-1">
                <span class="block truncate text-sm font-bold text-ink">
                  {user.name}
                </span>
                <span class="block text-sm font-semibold text-ink-muted">
                  {roleLabel[user.role]} · {user.username}
                </span>
              </span>
              <ShieldCheck size={15} class="shrink-0 text-primary" />
            </button>
          )}
        </For>
      </div>
    </>
  );

  const noCashierPanel = () => (
    <>
      <span class="mx-auto mt-3 flex size-12 items-center justify-center rounded-full bg-warning-soft text-warning">
        <UserX size={24} />
      </span>
      <h1 class="mt-2 text-center text-xl font-extrabold text-ink">
        Tidak ada kasir aktif
      </h1>
      <p class="mt-1 text-center text-sm font-semibold text-ink-secondary">
        Belum ada pengguna kasir aktif di perangkat ini. Minta admin menambahkan
        kasir, lalu muat ulang.
      </p>
      <Button
        variant="primary"
        size="lg"
        full
        class="mt-3"
        disabled={reloading()}
        onClick={() => void reloadCashiers()}
      >
        {reloading() ? "Memuat…" : "Muat ulang kasir"}
      </Button>
      <SupportContact
        class="mt-2"
        phone={pos.state.supportPhone()}
        qr={pos.state.supportQr()}
      />
    </>
  );

  return (
    <div class="flex h-full items-start justify-center overflow-y-auto bg-canvas p-4">
      <div class="my-auto w-full max-w-[400px] rounded-[12px] border border-line bg-surface p-4 shadow-modal">
        <div class="flex items-center gap-2.5 border-b border-line pb-3">
          <span class="relative flex size-8 shrink-0 items-center justify-center rounded-[7px] bg-primary text-sm font-extrabold text-on-primary">
            TJ
            <span class="absolute -top-1 -right-1 size-2 rounded-[2px] bg-accent" />
          </span>
          <div class="min-w-0">
            <div class="text-xs font-extrabold tracking-[0.06em] text-ink">
              TOKO JOJO
            </div>
            <div class="text-sm font-semibold text-ink-muted">
              POS Terminal · Kasir
            </div>
          </div>
        </div>

        <Switch fallback={pinPanel()}>
          <Match when={noCashier()}>{noCashierPanel()}</Match>
          <Match when={showPicker()}>{pickerPanel()}</Match>
        </Switch>

        <Show when={pos.state.error()}>
          <p
            role="alert"
            class="mt-2 text-center text-sm font-bold text-danger"
          >
            {pos.state.error()}
          </p>
        </Show>
      </div>
    </div>
  );
}
