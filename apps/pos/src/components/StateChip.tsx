import { Clock3, ShieldAlert, Wifi, WifiOff } from "lucide-solid";
import type { Component } from "solid-js";
import { Dynamic } from "solid-js/web";

import type { PosConnection } from "../data/types";

type StateMeta = {
  label: string;
  tone: string;
  icon: Component<{ size?: number | string; class?: string }>;
  description: string;
};

const states: Record<PosConnection, StateMeta> = {
  ONLINE: {
    label: "Online",
    tone: "bg-success-soft text-success",
    icon: Wifi,
    description: "Tersambung ke server",
  },
  OFFLINE: {
    label: "Offline",
    tone: "bg-warning-soft text-warning",
    icon: WifiOff,
    description: "Transaksi masuk antrean",
  },
  GRACE: {
    label: "Masa tenggang",
    tone: "bg-warning-soft text-warning",
    icon: Clock3,
    description: "Tunai saja, ditandai",
  },
  LOCKED: {
    label: "Terkunci",
    tone: "bg-danger-soft text-danger",
    icon: ShieldAlert,
    description: "Transaksi baru diblokir",
  },
};

export function StateChip(props: {
  connection: PosConnection;
  class?: string;
}) {
  const meta = () => states[props.connection];

  return (
    <span
      role="status"
      class={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-bold whitespace-nowrap ${meta().tone} ${props.class ?? ""}`}
    >
      <Dynamic component={meta().icon} size={13} />
      {meta().label}
    </span>
  );
}
