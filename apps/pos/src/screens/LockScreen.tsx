import { Button } from "@tokojojo/ui";
import { createSignal, onCleanup, onMount, Show } from "solid-js";

import { usePos } from "../app/PosProvider";
import { PinPad } from "../components/PinPad";

export function LockScreen() {
  const pos = usePos();
  const [pin, setPin] = createSignal("");
  const [now, setNow] = createSignal(Date.now());

  const remainingMs = () =>
    Math.max(0, (pos.state.pinLockedUntil() ?? 0) - now());
  const lockedOut = () => remainingMs() > 0 || pos.state.pinSupportRequired();

  const submitPin = (value: string) => {
    void pos.actions.unlock(value);
    setPin("");
  };

  const pushDigit = (digit: string) => {
    if (lockedOut()) return;
    setPin((current) => `${current}${digit}`.slice(0, 6));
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
      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        pushDigit(event.key);
      } else if (event.key === "Backspace") {
        event.preventDefault();
        setPin((current) => current.slice(0, -1));
      } else if (event.key === "Enter" && pin().length >= 4) {
        event.preventDefault();
        submitPin(pin());
      }
    };

    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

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

        <h1 class="mt-3 text-center text-xl font-extrabold text-ink">
          Masukkan PIN
        </h1>
        <p class="mt-0.5 text-center text-sm text-ink-muted">
          PIN lokal perangkat membuka sesi kasir.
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
              Coba lagi dalam {Math.floor(Math.ceil(remainingMs() / 1000) / 60)}
              :{String(Math.ceil(remainingMs() / 1000) % 60).padStart(2, "0")}
            </span>
          </Show>
          <Show when={remainingMs() === 0 && pos.state.pinError()}>
            <span class="text-sm font-bold text-danger">
              {pos.state.pinError()}
            </span>
          </Show>
        </div>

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
          disabled={lockedOut() || pin().length < 4}
          onClick={() => submitPin(pin())}
        >
          Buka
        </Button>

        <Show
          when={pos.state.pinAttempts() > 0 && !pos.state.pinSupportRequired()}
        >
          <p class="mt-2 text-center text-sm font-semibold text-ink-muted">
            {pos.state.pinAttemptsRemaining()} percobaan tersisa.
          </p>
        </Show>
      </div>
    </div>
  );
}
