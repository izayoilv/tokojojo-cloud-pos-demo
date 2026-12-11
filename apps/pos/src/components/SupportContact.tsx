import { LifeBuoy } from "lucide-solid";
import { Show } from "solid-js";

export function SupportContact(props: {
  phone: string | null;
  qr: string | null;
  class?: string;
}) {
  return (
    <Show when={props.phone || props.qr}>
      <div
        class={`rounded-[8px] border border-line bg-subtle px-3 py-2.5 text-left ${props.class ?? ""}`}
      >
        <div class="flex items-center gap-1.5 text-sm font-extrabold tracking-[0.08em] text-ink-muted uppercase">
          <LifeBuoy size={14} class="text-primary" />
          Bantuan perangkat
        </div>
        <Show when={props.phone}>
          {(phone) => (
            <p class="mt-1 text-sm font-semibold text-ink-secondary">
              Telepon: <span class="font-mono text-ink">{phone()}</span>
            </p>
          )}
        </Show>
        <Show when={props.qr}>
          {(qr) => (
            <p class="mt-1 text-sm font-semibold break-words text-ink-secondary">
              QR dukungan:{" "}
              <span class="font-mono text-xs text-ink">{qr()}</span>
            </p>
          )}
        </Show>
      </div>
    </Show>
  );
}
