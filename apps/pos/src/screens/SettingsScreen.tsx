import {
  Badge,
  Button,
  Select,
  Switch,
  type TextSize,
  type ThemeMode,
  usePreferences,
} from "@tokojojo/ui";
import {
  ArrowLeft,
  Info,
  Printer,
  Settings2,
  ShieldCheck,
  Smartphone,
  Wifi,
} from "lucide-solid";
import type { JSX } from "solid-js";
import { For, Show } from "solid-js";

import { usePos } from "../app/PosProvider";
import { StateChip } from "../components/StateChip";
import type { DeviceStatus, PaperSize } from "../data/types";
import { formatDateTime } from "../lib/format";

const themes: Array<{ value: ThemeMode; label: string }> = [
  { value: "light", label: "Terang" },
  { value: "dark", label: "Gelap" },
  { value: "system", label: "Sistem" },
];

const textSizes: Array<{ value: TextSize; label: string }> = [
  { value: "normal", label: "Normal" },
  { value: "large", label: "Besar" },
];

const shortcuts: Array<[string, string]> = [
  ["F2", "Bayar / selesaikan pembayaran"],
  ["F3", "Fokus ke pencarian produk"],
  ["F8", "Tahan keranjang"],
  ["F9", "Buka riwayat transaksi"],
  ["F12", "Kunci layar"],
  ["Esc", "Kembali atau batalkan input"],
];

const statusTone: Record<DeviceStatus, "success" | "warning" | "danger"> = {
  ACTIVE: "success",
  PENDING: "warning",
  REVOKED: "danger",
};

const statusLabel: Record<DeviceStatus, string> = {
  ACTIVE: "Aktif",
  PENDING: "Menunggu",
  REVOKED: "Dicabut",
};

export function SettingsScreen() {
  const pos = usePos();
  const preferences = usePreferences();

  const deviceStatus = () => pos.state.device().status;
  const lastSync = () =>
    pos.state.queue().lastSyncAt
      ? formatDateTime(pos.state.queue().lastSyncAt!)
      : "Belum pernah";

  return (
    <div class="h-full overflow-y-auto bg-canvas p-4">
      <div class="mx-auto flex w-full max-w-[960px] flex-col gap-3">
        <div class="flex flex-wrap items-start gap-3">
          <span class="flex size-10 shrink-0 items-center justify-center rounded-[9px] bg-primary-soft text-primary">
            <Settings2 size={21} />
          </span>
          <div class="min-w-0">
            <h1 class="text-lg font-extrabold text-ink">Pengaturan</h1>
            <p class="text-sm font-semibold text-ink-muted">
              Tampilan, printer, keamanan, dan diagnostik perangkat.
            </p>
          </div>
          <div class="ml-auto flex items-center gap-2">
            <StateChip connection={pos.state.connection()} />
            <Button
              variant="secondary"
              size="lg"
              onClick={() =>
                pos.actions.go(
                  pos.state.connection() === "LOCKED" ? "HARD_LOCK" : "SELL",
                )
              }
            >
              <ArrowLeft size={15} /> Kembali
            </Button>
          </div>
        </div>

        <Show when={pos.state.error()}>
          <p
            role="alert"
            class="rounded-[6px] bg-danger-soft px-3 py-2 text-sm font-bold text-danger"
          >
            {pos.state.error()}
          </p>
        </Show>

        <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <Section
            title="Tampilan"
            icon={<Smartphone size={17} />}
            description="Berlaku langsung di perangkat ini."
          >
            <FieldLabel text="Tema" />
            <Segment
              options={themes}
              value={preferences.theme()}
              onChange={(value) => preferences.setTheme(value as ThemeMode)}
            />
            <div class="mt-3">
              <FieldLabel text="Ukuran teks" />
              <Segment
                options={textSizes}
                value={preferences.textSize()}
                onChange={(value) => preferences.setTextSize(value as TextSize)}
              />
            </div>
            <p class="mt-2 rounded-[6px] bg-subtle px-2.5 py-1.5 text-sm font-semibold text-ink-secondary">
              Pratinjau teks{" "}
              {preferences.textSize() === "large" ? "Besar" : "Normal"} · Total
              Rp 166.500
            </p>
          </Section>

          <Section
            title="Printer & Struk"
            icon={<Printer size={17} />}
            description="Pratinjau dan auto-print struk."
          >
            <FieldLabel text="Ukuran kertas" />
            <Segment
              options={[
                { value: "MM58", label: "58 mm" },
                { value: "MM80", label: "80 mm" },
              ]}
              value={pos.state.settings().paperSize}
              onChange={(value) =>
                void pos.actions.updateSettings({
                  paperSize: value as PaperSize,
                })
              }
            />
            <div class="mt-3 flex items-center gap-3 rounded-[6px] border border-line px-2.5 py-2">
              <div class="min-w-0 flex-1">
                <div class="text-sm font-bold text-ink">Auto-print struk</div>
                <div class="text-sm font-semibold text-ink-muted">
                  Cetak otomatis setelah pembayaran selesai.
                </div>
              </div>
              <Switch
                checked={pos.state.settings().autoPrint}
                onChange={(value) =>
                  void pos.actions.updateSettings({ autoPrint: value })
                }
                label="Auto-print struk"
              />
            </div>
            <p class="mt-2 text-sm font-semibold text-ink-muted">
              Struk dicetak melalui dialog sistem perangkat.
            </p>
          </Section>

          <Section
            title="Pintasan"
            icon={<Info size={17} />}
            description="Keyboard-first saat layar Jual aktif."
          >
            <div class="space-y-1">
              <For each={shortcuts}>
                {([key, label]) => (
                  <div class="flex items-center gap-2">
                    <kbd class="min-w-9 rounded-[3px] border border-line bg-subtle px-1 py-0.5 text-center font-mono text-sm font-bold text-ink-secondary">
                      {key}
                    </kbd>
                    <span class="text-sm font-semibold text-ink-secondary">
                      {label}
                    </span>
                  </div>
                )}
              </For>
            </div>
            <p class="mt-2 text-sm font-semibold text-ink-muted">
              Pintasan diabaikan saat mengetik di kolom input, kecuali Esc.
            </p>
          </Section>

          <Section
            title="Keamanan"
            icon={<ShieldCheck size={17} />}
            description="PIN lokal dan kunci otomatis."
          >
            <div class="flex items-center gap-3 rounded-[6px] border border-line px-2.5 py-2">
              <ShieldCheck size={16} class="shrink-0 text-primary" />
              <div class="min-w-0 flex-1">
                <div class="text-sm font-bold text-ink">PIN lokal</div>
                <div class="text-sm font-semibold text-ink-muted">
                  {pos.state.pinSupportRequired()
                    ? "Terkunci: hubungi admin."
                    : "Dikelola oleh perangkat ini."}
                </div>
              </div>
            </div>
            <div class="mt-2">
              <FieldLabel text="Kunci otomatis" />
              <Select
                id="lock-timeout"
                aria-label="Kunci otomatis"
                style={{ height: "44px" }}
                value="5"
                disabled
              >
                <option value="5">5 menit</option>
              </Select>
            </div>
            <p class="mt-2 text-sm font-semibold text-ink-muted">
              PIN lokal hanya membuka sesi perangkat, bukan kredensial server.
              Perubahan PIN tersedia di alur keamanan perangkat.
            </p>
          </Section>

          <Section
            title="Perangkat & Sinkronisasi"
            icon={<Wifi size={17} />}
            description="Diagnostik tanpa menampilkan token."
          >
            <div class="space-y-1.5 text-sm">
              <Row
                label="Perangkat"
                value={pos.state.device().name ?? "Belum terdaftar"}
                mono
              />
              <div class="flex items-center justify-between gap-3">
                <span class="text-ink-muted">Status</span>
                <Show
                  when={deviceStatus()}
                  fallback={<span class="font-semibold text-ink-muted">—</span>}
                >
                  {(status) => (
                    <Badge tone={statusTone[status()]}>
                      {statusLabel[status()]}
                    </Badge>
                  )}
                </Show>
              </div>
              <Row label="Terakhir sinkron" value={lastSync()} />
              <Row
                label="Antrean"
                value={`${pos.state.queue().pending} transaksi`}
                mono
              />
              <Row label="Token offline" value="Tidak ditampilkan" />
            </div>
            <Button
              variant="secondary"
              size="lg"
              class="mt-2"
              onClick={() => pos.actions.go("SYNC")}
            >
              <Wifi size={14} /> Buka sinkronisasi
            </Button>
          </Section>

          <Section
            title="Tentang"
            icon={<Info size={17} />}
            description="Versi dan batasan build."
          >
            <div class="space-y-1 text-sm text-ink-secondary">
              <p class="font-bold text-ink">TokoJoJo POS · v0.1.0</p>
              <p>Tauri 2.13 · SolidJS · Vite · Tailwind CSS</p>
              <p>
                Design system Pandan/Kunyit · Plus Jakarta Sans + IBM Plex Mono.
              </p>
              <p class="font-semibold text-ink-muted">
                Perangkat menyimpan transaksi lokal dan menyinkronkannya ke
                server melalui antrean offline.
              </p>
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}

function Section(props: {
  title: string;
  icon: JSX.Element;
  description: string;
  children: JSX.Element;
}) {
  return (
    <section class="rounded-[10px] border border-line bg-surface">
      <div class="flex items-center gap-2 border-b border-line px-3 py-2">
        <span class="text-primary">{props.icon}</span>
        <div class="min-w-0">
          <h2 class="text-sm font-extrabold text-ink">{props.title}</h2>
          <p class="text-sm font-semibold text-ink-muted">
            {props.description}
          </p>
        </div>
      </div>
      <div class="px-3 py-2.5">{props.children}</div>
    </section>
  );
}

function FieldLabel(props: { text: string }) {
  return (
    <div class="mb-1 text-sm font-extrabold tracking-[0.08em] text-ink-muted uppercase">
      {props.text}
    </div>
  );
}

function Segment(props: {
  options: Array<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div class="flex gap-1 rounded-[6px] border border-line bg-subtle p-1">
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            aria-pressed={props.value === option.value}
            onClick={() => props.onChange(option.value)}
            class={`h-11 flex-1 cursor-pointer rounded-[4px] text-sm font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
              props.value === option.value
                ? "bg-surface text-primary shadow-sm"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            {option.label}
          </button>
        )}
      </For>
    </div>
  );
}

function Row(props: { label: string; value: string; mono?: boolean }) {
  return (
    <div class="flex items-center justify-between gap-3">
      <span class="text-ink-muted">{props.label}</span>
      <span
        class={`truncate font-semibold text-ink ${props.mono ? "font-mono text-sm" : ""}`}
      >
        {props.value}
      </span>
    </div>
  );
}
