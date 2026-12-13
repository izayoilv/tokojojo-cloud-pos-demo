import { Button, Input } from "@tokojojo/ui";
import { History, LockKeyhole, RefreshCw, ShieldAlert } from "lucide-solid";
import { createSignal, Show } from "solid-js";

import { usePos } from "../app/PosProvider";
import { SupportContact } from "../components/SupportContact";
import { formatDateTime } from "../lib/format";

export function HardLockScreen() {
  const pos = usePos();
  const queue = () => pos.state.queue();
  const blocked = () => pos.state.posState() === "BLOCKED";
  const authRequired = () => pos.state.posState() === "AUTH_REQUIRED";
  const [username, setUsername] = createSignal("");
  const [password, setPassword] = createSignal("");
  const [loginError, setLoginError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  const submitLogin = async (event: SubmitEvent) => {
    event.preventDefault();
    setLoginError(null);
    if (!username().trim() || !password()) {
      setLoginError("Username dan kata sandi perangkat wajib diisi.");
      return;
    }
    setBusy(true);
    const outcome = await pos.actions.login(username().trim(), password());
    setBusy(false);
    if (!outcome) {
      setLoginError(pos.state.error() ?? "Login perangkat gagal.");
      return;
    }
    setPassword("");
  };

  const title = () => {
    if (blocked()) return "Terkunci: terminal diblokir";
    if (authRequired()) return "Login perangkat diperlukan";
    return "POS terkunci";
  };

  const description = () => {
    if (blocked()) {
      return "Terminal diblokir. Penjualan baru tidak dapat dilakukan sampai admin membuka perangkat.";
    }
    if (authRequired()) {
      return "Sesi perangkat berakhir. Masuk dengan akun perangkat untuk memulihkan akses.";
    }
    return "Masa tenggang offline sudah berakhir. Masuk dengan akun perangkat untuk kembali online.";
  };

  return (
    <div class="flex h-full items-center justify-center overflow-y-auto bg-canvas p-4">
      <div class="w-full max-w-[480px] rounded-[12px] border border-line bg-surface p-6 text-center shadow-modal">
        <span
          class={`mx-auto flex size-14 items-center justify-center rounded-full ${
            blocked()
              ? "bg-danger-soft text-danger"
              : "bg-warning-soft text-warning"
          }`}
        >
          {blocked() ? <LockKeyhole size={28} /> : <ShieldAlert size={28} />}
        </span>

        <h1 class="mt-4 text-xl font-extrabold text-ink">{title()}</h1>
        <p class="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-ink-secondary">
          {description()}
        </p>
        {pos.state.stateReason() && (
          <p class="mx-auto mt-2 max-w-sm rounded-[6px] bg-danger-soft px-3 py-2 text-sm font-semibold text-danger">
            {pos.state.stateReason()}
          </p>
        )}

        <dl class="mt-5 space-y-1.5 rounded-[8px] border border-line bg-subtle px-3 py-2.5 text-left text-sm">
          <div class="flex justify-between gap-3">
            <dt class="text-ink-muted">Sinkronisasi terakhir</dt>
            <dd class="font-semibold text-ink">
              {queue().lastSyncAt
                ? formatDateTime(queue().lastSyncAt!)
                : "Belum pernah"}
            </dd>
          </div>
          <div class="flex justify-between gap-3">
            <dt class="text-ink-muted">Antrean</dt>
            <dd class="font-mono font-semibold text-ink tabular-nums">
              {queue().pending} transaksi
            </dd>
          </div>
          <div class="flex justify-between gap-3">
            <dt class="text-ink-muted">Perangkat</dt>
            <dd class="font-semibold text-ink">
              {pos.state.device().name ?? "Belum terdaftar"}
            </dd>
          </div>
        </dl>

        <Show when={!blocked()}>
          <form class="mt-4 space-y-2 text-left" onSubmit={submitLogin}>
            <div>
              <label
                for="device-username"
                class="text-sm font-bold text-ink-secondary"
              >
                Username perangkat
              </label>
              <Input
                id="device-username"
                aria-label="Username perangkat"
                autocomplete="username"
                value={username()}
                onInput={(event) => setUsername(event.currentTarget.value)}
                class="mt-1"
                style={{ height: "44px" }}
              />
            </div>
            <div>
              <label
                for="device-password"
                class="text-sm font-bold text-ink-secondary"
              >
                Kata sandi perangkat
              </label>
              <Input
                id="device-password"
                aria-label="Kata sandi perangkat"
                type="password"
                autocomplete="current-password"
                value={password()}
                onInput={(event) => setPassword(event.currentTarget.value)}
                class="mt-1"
                style={{ height: "44px" }}
              />
            </div>
            <Show when={loginError() ?? pos.state.error()}>
              <p role="alert" class="text-sm font-bold text-danger">
                {loginError() ?? pos.state.error()}
              </p>
            </Show>
            <Button
              variant="primary"
              size="lg"
              type="submit"
              disabled={busy()}
              full
            >
              {busy() ? "Masuk…" : "Masuk"}
            </Button>
          </form>
        </Show>

        <Show when={blocked()}>
          <p class="mt-3 rounded-[6px] bg-danger-soft px-3 py-2 text-left text-sm font-semibold text-danger">
            Penjualan dan login PIN dinonaktifkan. Hubungi admin atau gunakan
            bantuan perangkat di bawah.
          </p>
        </Show>

        <div class="mt-4 flex flex-col gap-2">
          <Button
            variant="secondary"
            size="lg"
            data-action="hard-lock-online"
            onClick={() => void pos.actions.refresh()}
          >
            <RefreshCw size={16} /> Cek status perangkat
          </Button>
          <Button
            variant="secondary"
            size="lg"
            onClick={() => pos.actions.go("HISTORY")}
          >
            <History size={16} /> Lihat riwayat & cetak ulang
          </Button>
        </div>

        <SupportContact
          class="mt-4"
          phone={pos.state.supportPhone()}
          qr={pos.state.supportQr()}
        />

        <p class="mt-3 text-sm font-semibold text-ink-muted">
          Riwayat dan antrean tetap tersimpan di perangkat.
        </p>
      </div>
    </div>
  );
}
