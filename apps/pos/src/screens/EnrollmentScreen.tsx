import { Badge, type BadgeTone, Button, Input, Modal } from "@tokojojo/ui";
import {
  ArrowRight,
  CircleX,
  MonitorSmartphone,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from "lucide-solid";
import { createSignal, Show } from "solid-js";
import { Dynamic } from "solid-js/web";

import { usePos } from "../app/PosProvider";
import { SupportContact } from "../components/SupportContact";
import type { DeviceStatus } from "../data/types";

const statusMeta: Record<
  DeviceStatus,
  {
    label: string;
    tone: BadgeTone;
    title: string;
    note: string;
    icon: typeof ShieldCheck;
  }
> = {
  PENDING: {
    label: "Menunggu persetujuan",
    tone: "warning",
    title: "Perangkat menunggu persetujuan admin.",
    note: "Penjualan offline baru aktif setelah perangkat disetujui dan masa berlaku offline diterbitkan.",
    icon: TriangleAlert,
  },
  ACTIVE: {
    label: "Perangkat aktif",
    tone: "success",
    title: "Perangkat aktif dan siap dipakai.",
    note: "Database lokal terenkripsi SQLCipher. PIN lokal hanya membuka sesi perangkat, bukan kredensial server.",
    icon: ShieldCheck,
  },
  REVOKED: {
    label: "Perangkat dicabut",
    tone: "danger",
    title: "Perangkat dicabut. Hubungi admin.",
    note: "Perangkat yang dicabut tidak dapat membuka shift atau membuat transaksi baru.",
    icon: CircleX,
  },
};

const pinPattern = /^\d{4,6}$/;

export function EnrollmentScreen() {
  const pos = usePos();
  const [adminUsername, setAdminUsername] = createSignal("");
  const [adminPassword, setAdminPassword] = createSignal("");
  const [pin, setPin] = createSignal("");
  const [confirmPin, setConfirmPin] = createSignal("");
  const [formError, setFormError] = createSignal<string | null>(null);
  const [statusNotice, setStatusNotice] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [resetConfirmOpen, setResetConfirmOpen] = createSignal(false);
  const [resetNotice, setResetNotice] = createSignal<string | null>(null);
  const [resetError, setResetError] = createSignal<string | null>(null);
  const [resetBusy, setResetBusy] = createSignal(false);

  const status = () => pos.state.device().status;
  const pendingWithoutStatus = () =>
    status() === null && pos.state.posState() === "PENDING";
  const effectiveStatus = () =>
    status() ?? (pendingWithoutStatus() ? "PENDING" : null);
  const meta = () =>
    effectiveStatus() ? statusMeta[effectiveStatus()!] : null;
  const notEnrolled = () => status() === null && !pendingWithoutStatus();
  const reconcileRequired = () => pos.state.enrollmentReconcileRequired();
  const displayDeviceName = () => pos.state.device().name ?? "Belum terdaftar";
  const canProceedToPin = () =>
    status() === "ACTIVE" &&
    pos.state.posState() !== "BLOCKED" &&
    pos.state.posState() !== "HARD_LOCK" &&
    !pos.state.pinSupportRequired();

  const updatePin = (value: string, setter: (pin: string) => void) => {
    setter(value.replace(/\D/g, ""));
  };

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (busy() || resetBusy()) return;
    setFormError(null);
    setStatusNotice(null);

    if (!adminUsername().trim() || !adminPassword()) {
      setFormError("Username dan kata sandi admin wajib diisi.");
      return;
    }
    if (!pinPattern.test(pin())) {
      setFormError("PIN harus 4–6 digit angka.");
      return;
    }
    if (pin() !== confirmPin()) {
      setFormError("Konfirmasi PIN tidak cocok.");
      return;
    }

    setBusy(true);
    const outcome = await pos.actions.enroll({
      adminUsername: adminUsername().trim(),
      adminPassword: adminPassword(),
      pin: pin(),
    });
    setBusy(false);
    if (outcome) {
      setPin("");
      setConfirmPin("");
      setResetNotice(null);
    }
  };

  const checkStatus = async () => {
    if (busy() || resetBusy()) return;
    setFormError(null);
    setStatusNotice(null);
    if (!adminUsername().trim() || !adminPassword()) {
      setFormError("Username dan kata sandi admin wajib diisi.");
      return;
    }
    setBusy(true);
    const outcome = await pos.actions.login(
      adminUsername().trim(),
      adminPassword(),
    );
    setBusy(false);
    if (outcome?.deviceStatus === "PENDING") {
      setStatusNotice("Status masih menunggu persetujuan admin.");
    }
  };

  const openResetConfirm = () => {
    if (busy() || resetBusy()) return;
    setResetError(null);
    setResetConfirmOpen(true);
  };

  const closeResetConfirm = () => {
    if (resetBusy()) return;
    setResetError(null);
    setResetConfirmOpen(false);
  };

  const confirmReset = async () => {
    if (resetBusy() || busy()) return;
    setResetError(null);
    setResetBusy(true);
    const quarantineDir = await pos.actions.resetLocalEnrollment();
    setResetBusy(false);
    if (!quarantineDir) {
      setResetError(pos.state.error() ?? "Reset local enrollment gagal.");
      return;
    }
    setResetConfirmOpen(false);
    setResetNotice(
      `Data lokal dipindahkan ke karantina: ${quarantineDir}. Jika server sempat membuat perangkat pending, minta admin revoke perangkat tersebut sebelum mendaftar ulang.`,
    );
  };

  return (
    <div class="flex h-full items-start justify-center overflow-y-auto bg-canvas p-4">
      <div class="my-auto w-full max-w-[560px] overflow-hidden rounded-[12px] border border-line bg-surface shadow-modal">
        <div class="flex items-center gap-3 border-b border-line px-5 py-4">
          <span class="relative flex size-9 shrink-0 items-center justify-center rounded-[8px] bg-primary text-xs font-extrabold text-on-primary">
            TJ
            <span class="absolute -top-1 -right-1 size-2 rounded-[2px] bg-accent" />
          </span>
          <div class="min-w-0">
            <div class="text-sm font-extrabold text-ink">TokoJoJo POS</div>
            <div class="text-sm font-bold tracking-[0.08em] text-ink-muted uppercase">
              Aktivasi perangkat
            </div>
          </div>
          <Show when={meta()}>
            {(current) => (
              <Badge tone={current().tone} class="ml-auto">
                {current().label}
              </Badge>
            )}
          </Show>
        </div>

        <div class="px-5 py-4">
          <div class="flex items-start gap-3">
            <span class="flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-primary-soft text-primary">
              <MonitorSmartphone size={22} />
            </span>
            <div class="min-w-0">
              <h1 class="text-lg font-extrabold text-ink">
                {notEnrolled() ? "Daftarkan perangkat" : "Aktivasi perangkat"}
              </h1>
              <p class="mt-1 text-sm font-semibold text-ink-secondary">
                {meta()
                  ? meta()!.title
                  : "Hubungkan perangkat ke server dengan akun admin toko."}
              </p>
            </div>
          </div>

          <Show when={meta()}>
            {(current) => (
              <div class="mt-4 flex items-start gap-2 rounded-[8px] border border-line bg-subtle px-3 py-2.5">
                <Dynamic
                  component={current().icon}
                  size={15}
                  class="mt-0.5 shrink-0 text-primary"
                />
                <p class="text-sm leading-relaxed text-ink-secondary">
                  {current().note}
                </p>
              </div>
            )}
          </Show>

          <Show when={notEnrolled()}>
            <Show when={reconcileRequired()}>
              <div
                role="alert"
                class="mt-4 rounded-[8px] border border-warning/20 bg-warning-soft px-3 py-3"
              >
                <p class="text-sm font-bold text-ink">
                  Hasil enrollment sebelumnya belum pasti.
                </p>
                <p class="mt-1 text-sm leading-relaxed text-ink-secondary">
                  Perangkat PENDING mungkin sudah dibuat di server. Minta admin
                  memeriksa dan revoke perangkat tersebut sebelum mendaftar
                  ulang dengan PIN baru.
                </p>
              </div>
            </Show>
            <form class="mt-4 space-y-2.5" onSubmit={submit}>
              <div>
                <label
                  for="enroll-username"
                  class="text-sm font-bold text-ink-secondary"
                >
                  Username admin
                </label>
                <Input
                  id="enroll-username"
                  aria-label="Username admin"
                  autocomplete="username"
                  value={adminUsername()}
                  onInput={(event) =>
                    setAdminUsername(event.currentTarget.value)
                  }
                  class="mt-1"
                  style={{ height: "44px" }}
                />
              </div>
              <div>
                <label
                  for="enroll-password"
                  class="text-sm font-bold text-ink-secondary"
                >
                  Kata sandi admin
                </label>
                <Input
                  id="enroll-password"
                  aria-label="Kata sandi admin"
                  type="password"
                  autocomplete="current-password"
                  value={adminPassword()}
                  onInput={(event) =>
                    setAdminPassword(event.currentTarget.value)
                  }
                  class="mt-1"
                  style={{ height: "44px" }}
                />
              </div>
              <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label
                    for="enroll-pin"
                    class="text-sm font-bold text-ink-secondary"
                  >
                    PIN baru
                  </label>
                  <Input
                    id="enroll-pin"
                    aria-label="PIN baru"
                    type="password"
                    inputmode="numeric"
                    autocomplete="new-password"
                    maxLength={6}
                    value={pin()}
                    onInput={(event) =>
                      updatePin(event.currentTarget.value, setPin)
                    }
                    class="mt-1 font-mono"
                    style={{ height: "44px" }}
                  />
                </div>
                <div>
                  <label
                    for="enroll-pin-confirm"
                    class="text-sm font-bold text-ink-secondary"
                  >
                    Konfirmasi PIN
                  </label>
                  <Input
                    id="enroll-pin-confirm"
                    aria-label="Konfirmasi PIN"
                    type="password"
                    inputmode="numeric"
                    autocomplete="new-password"
                    maxLength={6}
                    value={confirmPin()}
                    onInput={(event) =>
                      updatePin(event.currentTarget.value, setConfirmPin)
                    }
                    class="mt-1 font-mono"
                    style={{ height: "44px" }}
                  />
                </div>
              </div>
              <p class="text-sm font-semibold text-ink-muted">
                Nama perangkat dideteksi otomatis dari host. PIN 4–6 digit.
                Database lokal dienkripsi SQLCipher.
              </p>

              <Show when={formError()}>
                <p role="alert" class="text-sm font-bold text-danger">
                  {formError()}
                </p>
              </Show>
              <Show when={pos.state.error()}>
                <p role="alert" class="text-sm font-bold text-danger">
                  {pos.state.error()}
                </p>
              </Show>

              <Button
                variant="primary"
                size="lg"
                type="submit"
                disabled={busy() || resetBusy()}
                full
              >
                {busy() ? "Mendaftarkan…" : "Daftarkan perangkat"}
              </Button>
            </form>

            <Show when={pos.state.enrollmentResetAvailable()}>
              <div class="mt-4 rounded-[8px] border border-line bg-subtle px-3 py-3">
                <p class="text-sm font-bold text-ink">
                  Data enrollment lama yang belum lengkap terdeteksi.
                </p>
                <p class="mt-1 text-sm leading-relaxed text-ink-secondary">
                  Gunakan PIN yang sama dengan percobaan sebelumnya untuk
                  melanjutkan. Jika PIN sudah tidak tersedia, reset local
                  enrollment akan memindahkan data lokal ke karantina tanpa
                  menghapusnya.
                </p>
                <Button
                  variant="secondary"
                  size="md"
                  class="mt-3"
                  disabled={busy() || resetBusy()}
                  onClick={openResetConfirm}
                >
                  Reset local enrollment
                </Button>
              </div>
            </Show>

            <Show when={resetNotice()}>
              {(notice) => (
                <p class="mt-3 rounded-[6px] border border-line bg-subtle px-3 py-2 text-sm font-semibold text-ink-secondary">
                  {notice()}
                </p>
              )}
            </Show>
          </Show>

          <Show when={!notEnrolled()}>
            <dl class="mt-4 grid grid-cols-[132px_1fr] gap-x-4 gap-y-2 text-sm">
              <dt class="text-ink-muted">Nama perangkat</dt>
              <dd class="font-bold text-ink">{displayDeviceName()}</dd>
              <dt class="text-ink-muted">Status</dt>
              <dd class="font-semibold text-ink-secondary">
                {meta()?.label ?? "—"}
              </dd>
            </dl>

            <Show when={effectiveStatus() === "PENDING"}>
              <div class="mt-4 space-y-2.5">
                <div>
                  <label
                    for="pending-username"
                    class="text-sm font-bold text-ink-secondary"
                  >
                    Username admin
                  </label>
                  <Input
                    id="pending-username"
                    aria-label="Username admin"
                    autocomplete="username"
                    value={adminUsername()}
                    onInput={(event) =>
                      setAdminUsername(event.currentTarget.value)
                    }
                    class="mt-1"
                    style={{ height: "44px" }}
                  />
                </div>
                <div>
                  <label
                    for="pending-password"
                    class="text-sm font-bold text-ink-secondary"
                  >
                    Kata sandi admin
                  </label>
                  <Input
                    id="pending-password"
                    aria-label="Kata sandi admin"
                    type="password"
                    autocomplete="current-password"
                    value={adminPassword()}
                    onInput={(event) =>
                      setAdminPassword(event.currentTarget.value)
                    }
                    class="mt-1"
                    style={{ height: "44px" }}
                  />
                </div>
              </div>
            </Show>

            <Show when={formError()}>
              <p
                role="alert"
                class="mt-3 rounded-[6px] bg-danger-soft px-3 py-2 text-sm font-bold text-danger"
              >
                {formError()}
              </p>
            </Show>

            <Show when={pos.state.error()}>
              <p
                role="alert"
                class="mt-3 rounded-[6px] bg-danger-soft px-3 py-2 text-sm font-bold text-danger"
              >
                {pos.state.error()}
              </p>
            </Show>

            <Show when={statusNotice()}>
              <p
                role="status"
                class="mt-3 rounded-[6px] border border-line bg-subtle px-3 py-2 text-sm font-semibold text-ink-secondary"
              >
                {statusNotice()}
              </p>
            </Show>

            <div class="mt-5 flex flex-wrap items-center gap-2">
              <Show when={status() === "ACTIVE"}>
                <Button
                  variant="primary"
                  size="lg"
                  disabled={!canProceedToPin()}
                  onClick={() => pos.actions.go("LOCK")}
                >
                  Lanjutkan ke PIN <ArrowRight size={16} />
                </Button>
              </Show>

              <Show when={effectiveStatus() === "PENDING"}>
                <Button
                  variant="secondary"
                  size="lg"
                  disabled={busy() || resetBusy()}
                  onClick={() => void checkStatus()}
                >
                  <RefreshCw size={15} /> {busy() ? "Memeriksa…" : "Cek status"}
                </Button>
              </Show>
            </div>
          </Show>

          <SupportContact
            class="mt-4"
            phone={pos.state.supportPhone()}
            qr={pos.state.supportQr()}
          />
        </div>
      </div>

      <Modal
        open={resetConfirmOpen()}
        onOpenChange={(open) => {
          if (!open) closeResetConfirm();
        }}
        title="Reset local enrollment?"
        description="Tindakan ini tidak dapat dibatalkan dari aplikasi."
        size="sm"
        footer={
          <>
            <Button
              size="lg"
              disabled={resetBusy()}
              onClick={closeResetConfirm}
            >
              Batal
            </Button>
            <Button
              variant="danger"
              size="lg"
              disabled={resetBusy() || busy()}
              data-action="confirm-reset-local-enrollment"
              onClick={() => void confirmReset()}
            >
              {resetBusy() ? "Memindahkan…" : "Reset local enrollment"}
            </Button>
          </>
        }
      >
        <div class="space-y-2 text-sm text-ink-secondary">
          <Show when={resetError()}>
            <p
              role="alert"
              class="rounded-[6px] border border-danger/20 bg-danger-soft px-3 py-2 text-sm font-semibold text-danger"
            >
              {resetError()}
            </p>
          </Show>
          <p>
            Database lokal, WAL/SHM, dan <code>db-meta.json</code> dari
            percobaan enrollment sebelumnya akan dipindahkan ke folder karantina
            bertimestamp, bukan dihapus.
          </p>
          <p>
            Setelah itu Anda dapat mendaftar ulang dengan PIN baru. Jika
            percobaan sebelumnya sempat membuat perangkat PENDING di server,
            admin mungkin perlu revoke device pending tersebut terlebih dahulu.
          </p>
        </div>
      </Modal>
    </div>
  );
}
