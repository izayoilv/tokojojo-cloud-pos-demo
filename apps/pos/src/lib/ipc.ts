import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

import type { AppBootstrap } from "./bindings/AppBootstrap";
import type { AuthEvent } from "./bindings/AuthEvent";
import type { AuthOutcome } from "./bindings/AuthOutcome";
import type { CatalogEvent } from "./bindings/CatalogEvent";
import type { CatalogSyncOutcome } from "./bindings/CatalogSyncOutcome";
import type { CustomerInputView } from "./bindings/CustomerInputView";
import type { CustomerView } from "./bindings/CustomerView";
import type { DiscardPendingReturnView } from "./bindings/DiscardPendingReturnView";
import type { EnrollmentView } from "./bindings/EnrollmentView";
import type { LocalSettingsUpdateView } from "./bindings/LocalSettingsUpdateView";
import type { LocalSettingsView } from "./bindings/LocalSettingsView";
import type { PendingReturnView } from "./bindings/PendingReturnView";
import type { PosUserView } from "./bindings/PosUserView";
import type { ProductView } from "./bindings/ProductView";
import type { ReceiptPrintView } from "./bindings/ReceiptPrintView";
import type { RotatedKey } from "./bindings/RotatedKey";
import type { SaleEvent } from "./bindings/SaleEvent";
import type { SaleMutationOutcome } from "./bindings/SaleMutationOutcome";
import type { SaleOutcome } from "./bindings/SaleOutcome";
import type { SaleRequestView } from "./bindings/SaleRequestView";
import type { SaleReturnRequestView } from "./bindings/SaleReturnRequestView";
import type { SalesFilterView } from "./bindings/SalesFilterView";
import type { SalesPageView } from "./bindings/SalesPageView";
import type { SaleView } from "./bindings/SaleView";
import type { ShiftView } from "./bindings/ShiftView";
import type { StateEvent } from "./bindings/StateEvent";
import type { SyncEvent } from "./bindings/SyncEvent";
import type { SyncStatusView } from "./bindings/SyncStatusView";
import type { UnlockOutcome } from "./bindings/UnlockOutcome";

export const POS_EVENTS = {
  state: "pos://state",
  auth: "pos://auth",
  catalog: "pos://catalog",
  sale: "pos://sale",
  sync: "pos://sync",
} as const;

export type PosEventName = keyof typeof POS_EVENTS;

export type PosEventPayloads = {
  state: StateEvent;
  auth: AuthEvent;
  catalog: CatalogEvent;
  sale: SaleEvent;
  sync: SyncEvent;
};

/** Exact argument objects accepted by each registered Tauri command. */
export type IpcCommandArgs = {
  bootstrap: undefined;
  enroll: {
    adminUsername: string;
    adminPassword: string;
    deviceName: string;
    pin: string;
  };
  reset_local_enrollment: undefined;
  login: { username: string; password: string };
  unlock: { pin: string };
  lock: undefined;
  logout: undefined;
  rotate_key: undefined;
  change_pin: { oldPin: string; newPin: string };
  pos_users: undefined;
  select_user: { id: string };
  catalog_sync: undefined;
  products: { query?: string; limit?: number; offset?: number };
  customers: { query?: string; limit?: number; offset?: number };
  create_customer: { input: CustomerInputView };
  local_settings: undefined;
  update_settings: { update: LocalSettingsUpdateView };
  open_shift: { openingCash: string };
  current_shift: undefined;
  close_shift: { actualCash: string };
  create_sale: { request: SaleRequestView };
  create_sale_return: { request: SaleReturnRequestView };
  pending_return: { saleId: string };
  refresh_sale: { saleId: string };
  discard_pending_return: { saleId: string };
  void_sale: { clientOrderId: string; reason: string };
  receipt: { clientOrderId: string };
  sales: { filter?: SalesFilterView };
  history: { filter?: SalesFilterView };
  sync_status: undefined;
  sync_now: undefined;
  retry_quarantine: undefined;
};

export type IpcCommandResults = {
  bootstrap: AppBootstrap;
  enroll: EnrollmentView;
  reset_local_enrollment: string;
  login: AuthOutcome;
  unlock: UnlockOutcome;
  lock: void;
  logout: void;
  rotate_key: RotatedKey;
  change_pin: void;
  pos_users: PosUserView[];
  select_user: PosUserView;
  catalog_sync: CatalogSyncOutcome;
  products: ProductView[];
  customers: CustomerView[];
  create_customer: CustomerView;
  local_settings: LocalSettingsView;
  update_settings: LocalSettingsView;
  open_shift: ShiftView;
  current_shift: ShiftView | null;
  close_shift: ShiftView;
  create_sale: SaleOutcome;
  create_sale_return: SaleMutationOutcome;
  pending_return: PendingReturnView | null;
  refresh_sale: SaleView;
  discard_pending_return: DiscardPendingReturnView;
  void_sale: SaleMutationOutcome;
  receipt: ReceiptPrintView;
  sales: SalesPageView;
  history: SalesPageView;
  sync_status: SyncStatusView;
  sync_now: SyncStatusView;
  retry_quarantine: SyncStatusView;
};

export type IpcCommandName = keyof IpcCommandArgs;

export type Unlisten = () => void;

export class IpcError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "IpcError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function isIpcError(value: unknown): value is IpcError {
  return value instanceof IpcError;
}

/** Converts a Tauri rejection into the typed `{ code, message, retryable }` contract. */
export function toIpcError(value: unknown): IpcError {
  if (value instanceof IpcError) return value;

  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const code = typeof record.code === "string" ? record.code : "IPC_ERROR";
    const message =
      typeof record.message === "string"
        ? record.message
        : typeof value === "string"
          ? value
          : code;
    return new IpcError(code, message, record.retryable === true);
  }

  if (value instanceof Error) {
    return new IpcError("IPC_ERROR", value.message);
  }

  return new IpcError("IPC_ERROR", String(value));
}

export interface PosIpc {
  invoke<K extends IpcCommandName>(
    command: K,
    args?: IpcCommandArgs[K],
  ): Promise<IpcCommandResults[K]>;
  listen<K extends PosEventName>(
    event: K,
    handler: (payload: PosEventPayloads[K]) => void,
  ): Promise<Unlisten>;
}

/** Tauri-backed client. Importing this module never calls Tauri. */
export function createTauriIpc(): PosIpc {
  return {
    async invoke<K extends IpcCommandName>(
      command: K,
      args?: IpcCommandArgs[K],
    ): Promise<IpcCommandResults[K]> {
      try {
        return await tauriInvoke<IpcCommandResults[K]>(
          command,
          args as Record<string, unknown> | undefined,
        );
      } catch (error) {
        throw toIpcError(error);
      }
    },

    async listen<K extends PosEventName>(
      event: K,
      handler: (payload: PosEventPayloads[K]) => void,
    ): Promise<Unlisten> {
      return tauriListen<PosEventPayloads[K]>(POS_EVENTS[event], (payload) =>
        handler(payload.payload),
      );
    },
  };
}
