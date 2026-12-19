import { useBeforeLeave, useLocation, useNavigate } from "@solidjs/router";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import {
  Badge,
  Button,
  ErrorState,
  Field,
  Input,
  Modal,
  PageHeader,
  PageSkeleton,
  Panel,
  Select,
  Switch,
  Table,
  TableSkeleton,
  TableWrap,
  Tabs,
  Td,
  Textarea,
  Th,
  usePreferences,
  useToast,
} from "@tokojojo/ui";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";

import { useAuth } from "../../app/auth";
import { canManageSettings } from "../../app/rbac";
import { errorMessage } from "../../data/graphql/errors";
import { invalidateMutation, isUnknownOutcome } from "../../data/mutations";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type { WebSession } from "../../data/types";
import { formatDateTime, formatOptionalText } from "../../lib/format";
import { ForbiddenPage } from "../errors/ErrorPages";

type SettingsTab =
  "PROFIL" | "STRUK" | "STOK" | "PERANGKAT" | "AKUN" | "TAMPILAN";

const tabs: Array<{ value: SettingsTab; label: string }> = [
  { value: "PROFIL", label: "Profil Toko" },
  { value: "STRUK", label: "Struk" },
  { value: "STOK", label: "Stok" },
  { value: "PERANGKAT", label: "Perangkat & Sesi" },
  { value: "AKUN", label: "Akun" },
  { value: "TAMPILAN", label: "Tampilan" },
];

function SettingsRow(props: {
  label: string;
  description: string;
  children: import("solid-js").JSX.Element;
}) {
  return (
    <div class="flex min-h-16 flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 last:border-0">
      <div>
        <div class="text-sm font-semibold text-ink">{props.label}</div>
        <div class="text-xs text-ink-muted">{props.description}</div>
      </div>
      <div class="shrink-0">{props.children}</div>
    </div>
  );
}

export function SettingsPage() {
  const auth = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const preferences = usePreferences();
  const queryClient = useQueryClient();
  const manage = () =>
    auth.user() ? canManageSettings(auth.user()!.role) : false;
  const requestedTab = () =>
    typeof location.query.tab === "string"
      ? location.query.tab.toUpperCase()
      : "";
  const activeTab = createMemo<SettingsTab>(() => {
    const requested = requestedTab();
    const valid = tabs.find((tab) => tab.value === requested);
    if (valid) return valid.value;
    return manage() ? "PROFIL" : "TAMPILAN";
  });
  const forbidden = () =>
    !manage() && !["TAMPILAN", "AKUN", ""].includes(requestedTab());

  const [storeForm, setStoreForm] = createSignal({
    name: "",
    tagline: "",
    address: "",
    city: "",
    phone: "",
    taxId: "",
  });
  const [receiptForm, setReceiptForm] = createSignal({
    paperSize: "58mm" as "58mm" | "80mm",
    showPrice: true,
    footer: "",
    autoPrint: false,
  });
  const [lowStockGuidance, setLowStockGuidance] = createSignal("");
  const [defaultLocation, setDefaultLocation] = createSignal<
    "WH-BACK" | "STORE-FRONT"
  >("WH-BACK");
  const [storeBaseline, setStoreBaseline] = createSignal(storeForm());
  const [receiptBaseline, setReceiptBaseline] = createSignal(receiptForm());
  const [stockBaseline, setStockBaseline] = createSignal({
    lowStockGuidance: lowStockGuidance(),
    defaultLocation: defaultLocation(),
  });
  const [pendingTab, setPendingTab] = createSignal<SettingsTab | null>(null);
  const [discardOpen, setDiscardOpen] = createSignal(false);
  const [revokeTarget, setRevokeTarget] = createSignal<WebSession | null>(null);
  const [passwordForm, setPasswordForm] = createSignal({
    currentPassword: "",
    newPassword: "",
    confirmPassword: "",
  });
  const [passwordError, setPasswordError] = createSignal("");
  const [changingPassword, setChangingPassword] = createSignal(false);
  const updatePasswordField = (
    key: "currentPassword" | "newPassword" | "confirmPassword",
    value: string,
  ) => {
    setPasswordForm((current) => ({ ...current, [key]: value }));
    setPasswordError("");
  };
  const [saving, setSaving] = createSignal(false);
  const [hydrated, setHydrated] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  let leaveRetry: (() => void) | null = null;

  const dirty = createMemo(() => {
    if (activeTab() === "PROFIL") {
      return JSON.stringify(storeForm()) !== JSON.stringify(storeBaseline());
    }

    if (activeTab() === "STRUK") {
      return (
        JSON.stringify(receiptForm()) !== JSON.stringify(receiptBaseline())
      );
    }

    if (activeTab() === "STOK") {
      return (
        defaultLocation() !== stockBaseline().defaultLocation ||
        lowStockGuidance() !== stockBaseline().lowStockGuidance
      );
    }

    return false;
  });

  useBeforeLeave((event) => {
    if (!dirty() || event.defaultPrevented) return;

    event.preventDefault();
    leaveRetry = () => event.retry(true);
    setPendingTab(null);
    setDiscardOpen(true);
  });

  onMount(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (!dirty()) return;
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", handler);
    onCleanup(() => window.removeEventListener("beforeunload", handler));
  });

  const settingsQuery = createQuery(() => ({
    queryKey: queryKeys.settings(auth.user()?.id),
    queryFn: () => repository.getSettings(),
    enabled: manage(),
    refetchOnReconnect: false,
  }));
  const receiptQuery = createQuery(() => ({
    queryKey: queryKeys.receiptSettings(auth.user()?.id),
    queryFn: () => repository.getReceiptSettings(),
    enabled: manage(),
    refetchOnReconnect: false,
  }));
  const devicesQuery = createQuery(() => ({
    queryKey: queryKeys.devices(auth.user()?.id),
    queryFn: () => repository.listDevices(),
    enabled: manage(),
  }));
  const sessionsQuery = createQuery(() => ({
    queryKey: queryKeys.sessions(auth.user()?.id),
    queryFn: () => repository.listSessions(),
    enabled: manage(),
  }));

  createEffect(() => {
    if (!manage() || hydrated()) return;
    const settings = settingsQuery.data;
    const receipt = receiptQuery.data;
    if (!settings || !receipt) return;

    const next = {
      name: settings.name,
      tagline: settings.tagline,
      address: settings.address,
      city: settings.city,
      phone: settings.phone,
      taxId: settings.taxId,
    };
    setStoreForm(next);
    setStoreBaseline(next);
    setLowStockGuidance(settings.lowStockGuidance ?? "");
    setDefaultLocation(settings.defaultLocation);
    setStockBaseline({
      lowStockGuidance: settings.lowStockGuidance ?? "",
      defaultLocation: settings.defaultLocation,
    });
    setReceiptForm(receipt);
    setReceiptBaseline(receipt);
    setHydrated(true);
  });

  createEffect(() => {
    if (activeTab() !== "AKUN") {
      setPasswordForm({
        currentPassword: "",
        newPassword: "",
        confirmPassword: "",
      });
      setPasswordError("");
    }
  });

  const saveStore = async () => {
    const settings = settingsQuery.data;
    if (!settings) return;
    await repository.saveSettings({
      ...settings,
      ...storeForm(),
      lowStockGuidance: lowStockGuidance(),
      defaultLocation: defaultLocation(),
    });
    await invalidateMutation(
      queryClient,
      auth.user()?.id,
      "updateStoreSettings",
    );
    setStoreBaseline(storeForm());
    setStockBaseline({
      lowStockGuidance: lowStockGuidance(),
      defaultLocation: defaultLocation(),
    });
    toast.notify("Profil toko tersimpan.");
  };

  const saveReceipt = async () => {
    await repository.saveReceiptSettings(receiptForm());
    await invalidateMutation(
      queryClient,
      auth.user()?.id,
      "updateReceiptSettings",
    );
    setReceiptBaseline(receiptForm());
    toast.notify("Pengaturan struk tersimpan.");
  };

  const saveStock = async () => {
    const settings = settingsQuery.data;
    if (!settings) return;
    await repository.saveSettings({
      ...settings,
      lowStockGuidance: lowStockGuidance(),
      defaultLocation: defaultLocation(),
    });
    await invalidateMutation(
      queryClient,
      auth.user()?.id,
      "updateStoreSettings",
    );
    setStockBaseline({
      lowStockGuidance: lowStockGuidance(),
      defaultLocation: defaultLocation(),
    });
    toast.notify("Pengaturan stok tersimpan.");
  };

  const requestTab = (tab: SettingsTab) => {
    if (tab === activeTab()) return;

    if (dirty()) {
      setPendingTab(tab);
      setDiscardOpen(true);
      return;
    }

    navigate(`/pengaturan?tab=${tab.toLowerCase()}`);
  };

  const keepEditing = () => {
    setPendingTab(null);
    leaveRetry = null;
    setDiscardOpen(false);
  };

  const resetServerForms = () => {
    const settings = settingsQuery.data;

    if (settings) {
      const next = {
        name: settings.name,
        tagline: settings.tagline,
        address: settings.address,
        city: settings.city,
        phone: settings.phone,
        taxId: settings.taxId,
      };
      setStoreForm(next);
      setStoreBaseline(next);
      setLowStockGuidance(settings.lowStockGuidance ?? "");
      setDefaultLocation(settings.defaultLocation);
      setStockBaseline({
        lowStockGuidance: settings.lowStockGuidance ?? "",
        defaultLocation: settings.defaultLocation,
      });
    }

    const receipt = receiptQuery.data;
    if (receipt) {
      setReceiptForm(receipt);
      setReceiptBaseline(receipt);
    }

    setSaveError("");
  };

  const saveActive = async () => {
    if (!dirty() || saving()) return;

    setSaving(true);
    setSaveError("");

    try {
      if (activeTab() === "PROFIL") {
        await saveStore();
      } else if (activeTab() === "STRUK") {
        await saveReceipt();
      } else if (activeTab() === "STOK") {
        await saveStock();
      }
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          activeTab() === "STRUK"
            ? "updateReceiptSettings"
            : "updateStoreSettings",
        );
      }
      setSaveError(
        caught instanceof Error ? caught.message : "Perubahan gagal disimpan.",
      );
    } finally {
      setSaving(false);
    }
  };

  const discardChanges = () => {
    resetServerForms();
    setDiscardOpen(false);

    const tab = pendingTab();
    const retry = leaveRetry;
    setPendingTab(null);
    leaveRetry = null;

    if (tab) {
      navigate(`/pengaturan?tab=${tab.toLowerCase()}`);
    } else if (retry) {
      retry();
    }
  };

  const changeDevice = async (id: string, status: "APPROVED" | "REVOKED") => {
    try {
      await repository.setDeviceStatus(id, status);
      await invalidateMutation(
        queryClient,
        auth.user()?.id,
        status === "APPROVED" ? "approveDevice" : "revokeDevice",
      );
      toast.notify(
        status === "APPROVED" ? "Perangkat disetujui." : "Perangkat dicabut.",
        status === "APPROVED" ? "success" : "warning",
      );
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          status === "APPROVED" ? "approveDevice" : "revokeDevice",
        );
      }
      toast.notify(
        caught instanceof Error
          ? caught.message
          : "Status perangkat gagal diubah.",
        "danger",
      );
    }
  };

  const revokeSession = async (id: string) => {
    try {
      await repository.revokeSession(id);
      // Refreshing sessions also lets the global handler expire this session
      // if the admin revoked the one they are currently using.
      await invalidateMutation(queryClient, auth.user()?.id, "revokeSession");
      toast.notify("Sesi dicabut.", "warning");
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateMutation(queryClient, auth.user()?.id, "revokeSession");
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Sesi gagal dicabut.",
        "danger",
      );
    }
  };

  const confirmRevokeSession = async () => {
    const target = revokeTarget();
    if (!target) return;
    await revokeSession(target.id);
    setRevokeTarget(null);
  };

  const submitPasswordChange = async () => {
    if (changingPassword()) return;
    const values = passwordForm();
    if (!values.currentPassword.trim()) {
      setPasswordError("Password saat ini wajib diisi.");
      return;
    }
    if (!values.newPassword.trim()) {
      setPasswordError("Password baru wajib diisi.");
      return;
    }
    if (values.newPassword.length < 12) {
      setPasswordError("Password baru minimal 12 karakter.");
      return;
    }
    if (values.newPassword !== values.confirmPassword) {
      setPasswordError("Konfirmasi password baru tidak cocok.");
      return;
    }
    setChangingPassword(true);
    setPasswordError("");
    try {
      await repository.changePassword(
        values.currentPassword,
        values.newPassword,
      );
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        try {
          await invalidateMutation(
            queryClient,
            auth.user()?.id,
            "changePassword",
          );
        } catch {
          // Keep the password error visible even if refresh fails.
        }
      }
      setPasswordError(errorMessage(caught, "Password gagal diubah."));
      setChangingPassword(false);
      return;
    }
    setChangingPassword(false);
    setPasswordForm({
      currentPassword: "",
      newPassword: "",
      confirmPassword: "",
    });
    try {
      await invalidateMutation(queryClient, auth.user()?.id, "changePassword");
    } catch {
      // The password change already succeeded; keep success visible.
    }
    toast.notify("Password berhasil diubah. Sesi lain telah dicabut.");
  };

  return (
    <>
      <PageHeader
        eyebrow="Administrasi toko dan preferensi perangkat"
        title="Pengaturan"
        subtitle="Kelola profil toko, struk, stok, perangkat, dan tampilan."
      />

      <Show
        when={
          manage() &&
          ((settingsQuery.isError && !settingsQuery.data) ||
            (receiptQuery.isError && !receiptQuery.data))
        }
        fallback={
          <Show when={!manage() || hydrated()} fallback={<PageSkeleton />}>
            <Show when={!forbidden()} fallback={<ForbiddenPage />}>
              <Tabs
                value={activeTab()}
                onChange={requestTab}
                items={
                  manage()
                    ? tabs
                    : tabs.filter(
                        (tab) =>
                          tab.value === "AKUN" || tab.value === "TAMPILAN",
                      )
                }
                label="Bagian pengaturan"
                id="settings-tabs"
                panelId="settings-panel"
                class="mb-3"
              />

              <div
                role="tabpanel"
                id="settings-panel"
                aria-labelledby={`settings-tabs-tab-${activeTab()}`}
              >
                <Show when={activeTab() === "PROFIL" && manage()}>
                  <Panel>
                    <div class="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
                      <Field label="Nama toko">
                        <Input
                          value={storeForm().name}
                          onInput={(event) =>
                            setStoreForm((current) => ({
                              ...current,
                              name: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="Tagline">
                        <Input
                          value={storeForm().tagline}
                          onInput={(event) =>
                            setStoreForm((current) => ({
                              ...current,
                              tagline: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="Alamat" class="sm:col-span-2">
                        <Input
                          value={storeForm().address}
                          onInput={(event) =>
                            setStoreForm((current) => ({
                              ...current,
                              address: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="Kota">
                        <Input
                          value={storeForm().city}
                          onInput={(event) =>
                            setStoreForm((current) => ({
                              ...current,
                              city: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="Telepon">
                        <Input
                          value={storeForm().phone}
                          onInput={(event) =>
                            setStoreForm((current) => ({
                              ...current,
                              phone: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                      <Field label="NPWP">
                        <Input
                          class="font-mono"
                          value={storeForm().taxId}
                          onInput={(event) =>
                            setStoreForm((current) => ({
                              ...current,
                              taxId: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                    </div>
                  </Panel>
                </Show>

                <Show when={activeTab() === "STRUK" && manage()}>
                  <Panel>
                    <SettingsRow
                      label="Ukuran kertas"
                      description="Lebar kertas printer struk."
                    >
                      <Select
                        aria-label="Ukuran kertas"
                        value={receiptForm().paperSize}
                        onChange={(event) =>
                          setReceiptForm((current) => ({
                            ...current,
                            paperSize: event.currentTarget.value as
                              "58mm" | "80mm",
                          }))
                        }
                      >
                        <option value="58mm">58mm</option>
                        <option value="80mm">80mm</option>
                      </Select>
                    </SettingsRow>
                    <SettingsRow
                      label="Tampilkan harga"
                      description="Cetak harga satuan di struk."
                    >
                      <Switch
                        label="Tampilkan harga"
                        checked={receiptForm().showPrice}
                        onChange={(checked) =>
                          setReceiptForm((current) => ({
                            ...current,
                            showPrice: checked,
                          }))
                        }
                      />
                    </SettingsRow>
                    <SettingsRow
                      label="Cetak otomatis"
                      description="Buka dialog cetak setelah pembayaran."
                    >
                      <Switch
                        label="Cetak otomatis"
                        checked={receiptForm().autoPrint}
                        onChange={(checked) =>
                          setReceiptForm((current) => ({
                            ...current,
                            autoPrint: checked,
                          }))
                        }
                      />
                    </SettingsRow>
                    <div class="border-t border-line p-4">
                      <Field label="Footer struk">
                        <Textarea
                          value={receiptForm().footer}
                          onInput={(event) =>
                            setReceiptForm((current) => ({
                              ...current,
                              footer: event.currentTarget.value,
                            }))
                          }
                        />
                      </Field>
                    </div>
                  </Panel>
                </Show>

                <Show when={activeTab() === "STOK" && manage()}>
                  <Panel>
                    <SettingsRow
                      label="Lokasi default"
                      description="Untuk penerimaan dan opname."
                    >
                      <Select
                        aria-label="Lokasi default"
                        value={defaultLocation()}
                        onChange={(event) =>
                          setDefaultLocation(
                            event.currentTarget.value as
                              "WH-BACK" | "STORE-FRONT",
                          )
                        }
                      >
                        <option value="WH-BACK">Gudang belakang</option>
                        <option value="STORE-FRONT">Area toko</option>
                      </Select>
                    </SettingsRow>
                    <SettingsRow
                      label="Panduan stok menipis"
                      description="Teks bantuan yang ditampilkan saat stok menipis."
                    >
                      <Textarea
                        aria-label="Panduan stok menipis"
                        class="min-h-16 w-72"
                        placeholder="Mis. Segera restok sebelum habis."
                        value={lowStockGuidance()}
                        onInput={(event) =>
                          setLowStockGuidance(event.currentTarget.value)
                        }
                      />
                    </SettingsRow>
                  </Panel>
                </Show>

                <Show when={activeTab() === "PERANGKAT" && manage()}>
                  <div class="space-y-3">
                    <Panel>
                      <div class="border-b border-line px-4 py-3">
                        <h3 class="text-sm font-bold text-ink">Perangkat</h3>
                        <p class="text-xs text-ink-muted">
                          Setujui perangkat baru atau cabut akses.
                        </p>
                      </div>
                      <Show
                        when={!devicesQuery.isError}
                        fallback={
                          <ErrorState
                            message="Perangkat tidak dapat dimuat."
                            onRetry={() => void devicesQuery.refetch()}
                          />
                        }
                      >
                        <Show
                          when={!devicesQuery.isPending}
                          fallback={<TableSkeleton rows={4} cols={4} />}
                        >
                          <TableWrap>
                            <Table>
                              <thead>
                                <tr>
                                  <Th>Perangkat</Th>
                                  <Th>Platform</Th>
                                  <Th>Status</Th>
                                  <Th>Terakhir aktif</Th>
                                  <Th align="center">Aksi</Th>
                                </tr>
                              </thead>
                              <tbody>
                                <For each={devicesQuery.data ?? []}>
                                  {(device) => (
                                    <tr class="hover:bg-hover">
                                      <Td>
                                        <b class="text-ink">{device.name}</b>
                                      </Td>
                                      <Td>{device.platform}</Td>
                                      <Td>
                                        <Badge
                                          tone={
                                            device.status === "APPROVED"
                                              ? "success"
                                              : device.status === "PENDING"
                                                ? "warning"
                                                : "danger"
                                          }
                                        >
                                          {device.status}
                                        </Badge>
                                      </Td>
                                      <Td>{formatDateTime(device.lastSeen)}</Td>
                                      <Td align="center">
                                        <div class="flex justify-center gap-1">
                                          <Show
                                            when={device.status === "PENDING"}
                                          >
                                            <Button
                                              size="sm"
                                              variant="success"
                                              onClick={() =>
                                                void changeDevice(
                                                  device.id,
                                                  "APPROVED",
                                                )
                                              }
                                            >
                                              Setujui
                                            </Button>
                                          </Show>
                                          <Show
                                            when={device.status !== "REVOKED"}
                                          >
                                            <Button
                                              size="sm"
                                              variant="soft-danger"
                                              onClick={() =>
                                                void changeDevice(
                                                  device.id,
                                                  "REVOKED",
                                                )
                                              }
                                            >
                                              Cabut
                                            </Button>
                                          </Show>
                                        </div>
                                      </Td>
                                    </tr>
                                  )}
                                </For>
                              </tbody>
                            </Table>
                          </TableWrap>
                        </Show>
                      </Show>
                    </Panel>

                    <Panel>
                      <div class="border-b border-line px-4 py-3">
                        <h3 class="text-sm font-bold text-ink">Sesi Web</h3>
                        <p class="text-xs text-ink-muted">
                          Sesi aktif untuk akun web admin.
                        </p>
                      </div>
                      <Show
                        when={!sessionsQuery.isError}
                        fallback={
                          <ErrorState
                            message="Sesi tidak dapat dimuat."
                            onRetry={() => void sessionsQuery.refetch()}
                          />
                        }
                      >
                        <Show
                          when={!sessionsQuery.isPending}
                          fallback={<TableSkeleton rows={3} cols={4} />}
                        >
                          <TableWrap>
                            <Table>
                              <thead>
                                <tr>
                                  <Th>Perangkat</Th>
                                  <Th>Dibuat</Th>
                                  <Th>Terakhir aktif</Th>
                                  <Th align="center">Aksi</Th>
                                </tr>
                              </thead>
                              <tbody>
                                <For each={sessionsQuery.data ?? []}>
                                  {(session) => (
                                    <tr class="hover:bg-hover">
                                      <Td>
                                        {formatOptionalText(session.device)}
                                        <Show when={session.current === true}>
                                          <Badge tone="success" class="ml-2">
                                            Sesi ini
                                          </Badge>
                                        </Show>
                                        <Show when={session.current === null}>
                                          <Badge tone="neutral" class="ml-2">
                                            Sesi tidak ditandai server
                                          </Badge>
                                        </Show>
                                      </Td>
                                      <Td>{formatDateTime(session.created)}</Td>
                                      <Td>
                                        {formatDateTime(session.lastSeen)}
                                      </Td>
                                      <Td align="center">
                                        <Button
                                          size="sm"
                                          variant="soft-danger"
                                          onClick={() =>
                                            setRevokeTarget(session)
                                          }
                                        >
                                          Cabut
                                        </Button>
                                      </Td>
                                    </tr>
                                  )}
                                </For>
                              </tbody>
                            </Table>
                          </TableWrap>
                        </Show>
                      </Show>
                    </Panel>
                  </div>
                </Show>

                <Show when={activeTab() === "AKUN"}>
                  <Panel>
                    <div class="border-b border-line px-4 py-3">
                      <h3 class="text-sm font-bold text-ink">Ubah Password</h3>
                      <p class="text-xs text-ink-muted">
                        Gunakan password saat ini dan password baru minimal 12
                        karakter. Sesi lain dan token perangkat akan dicabut;
                        sesi ini tetap masuk.
                      </p>
                    </div>
                    <div class="grid max-w-xl grid-cols-1 gap-3 p-4">
                      <Field label="Password saat ini" required>
                        <Input
                          type="password"
                          autocomplete="current-password"
                          value={passwordForm().currentPassword}
                          onInput={(event) =>
                            updatePasswordField(
                              "currentPassword",
                              event.currentTarget.value,
                            )
                          }
                        />
                      </Field>
                      <Field
                        label="Password baru"
                        required
                        hint="Minimal 12 karakter dan bukan kata sandi demo."
                      >
                        <Input
                          type="password"
                          autocomplete="new-password"
                          value={passwordForm().newPassword}
                          onInput={(event) =>
                            updatePasswordField(
                              "newPassword",
                              event.currentTarget.value,
                            )
                          }
                        />
                      </Field>
                      <Field label="Konfirmasi password baru" required>
                        <Input
                          type="password"
                          autocomplete="new-password"
                          value={passwordForm().confirmPassword}
                          onInput={(event) =>
                            updatePasswordField(
                              "confirmPassword",
                              event.currentTarget.value,
                            )
                          }
                        />
                      </Field>
                      <Show when={passwordError()}>
                        <p
                          role="alert"
                          class="text-xs font-semibold text-danger"
                        >
                          {passwordError()}
                        </p>
                      </Show>
                      <div class="flex justify-end">
                        <Button
                          variant="primary"
                          loading={changingPassword()}
                          disabled={changingPassword()}
                          onClick={() => void submitPasswordChange()}
                        >
                          Simpan password
                        </Button>
                      </div>
                    </div>
                  </Panel>
                </Show>

                <Show when={activeTab() === "TAMPILAN"}>
                  <Panel>
                    <SettingsRow
                      label="Tema"
                      description="Terang, gelap, atau mengikuti sistem."
                    >
                      <div class="flex gap-1">
                        <For
                          each={
                            [
                              ["light", "Terang"],
                              ["dark", "Gelap"],
                              ["system", "Sistem"],
                            ] as const
                          }
                        >
                          {([value, label]) => (
                            <Button
                              size="sm"
                              variant={
                                preferences.theme() === value
                                  ? "primary"
                                  : "secondary"
                              }
                              onClick={() => preferences.setTheme(value)}
                            >
                              {label}
                            </Button>
                          )}
                        </For>
                      </div>
                    </SettingsRow>
                    <SettingsRow
                      label="Ukuran teks"
                      description="Normal atau Besar."
                    >
                      <div class="flex gap-1">
                        <For
                          each={
                            [
                              ["normal", "Normal"],
                              ["large", "Besar"],
                            ] as const
                          }
                        >
                          {([value, label]) => (
                            <Button
                              size="sm"
                              variant={
                                preferences.textSize() === value
                                  ? "primary"
                                  : "secondary"
                              }
                              onClick={() => preferences.setTextSize(value)}
                            >
                              {label}
                            </Button>
                          )}
                        </For>
                      </div>
                    </SettingsRow>
                    <div class="flex justify-end border-t border-line px-4 py-3">
                      <Button
                        onClick={() => {
                          preferences.setTheme("system");
                          preferences.setTextSize("normal");
                        }}
                      >
                        Kembalikan default
                      </Button>
                    </div>
                  </Panel>
                </Show>
              </div>

              <Show
                when={
                  manage() && ["PROFIL", "STRUK", "STOK"].includes(activeTab())
                }
              >
                <div class="sticky bottom-0 z-10 mt-3 flex flex-wrap items-center gap-3 rounded-[8px] border border-line bg-surface/95 px-4 py-3 shadow-dropdown backdrop-blur">
                  <span class="text-xs font-semibold text-ink-muted">
                    {dirty()
                      ? "Perubahan belum disimpan"
                      : "Semua perubahan tersimpan"}
                  </span>
                  <Show when={saveError()}>
                    <span
                      role="alert"
                      class="text-xs font-semibold text-danger"
                    >
                      {saveError()}
                    </span>
                  </Show>
                  <div class="ml-auto flex gap-2">
                    <Button
                      disabled={!dirty() || saving()}
                      onClick={resetServerForms}
                    >
                      Batal
                    </Button>
                    <Button
                      variant="primary"
                      loading={saving()}
                      disabled={!dirty() || saving()}
                      onClick={() => void saveActive()}
                    >
                      Simpan perubahan
                    </Button>
                  </div>
                </div>
              </Show>
            </Show>
          </Show>
        }
      >
        <ErrorState
          message="Pengaturan tidak dapat dimuat."
          onRetry={() => {
            void settingsQuery.refetch();
            void receiptQuery.refetch();
          }}
        />
      </Show>

      <Show when={revokeTarget()}>
        {(target) => (
          <Modal
            open
            onOpenChange={(open) => !open && setRevokeTarget(null)}
            title="Cabut sesi?"
            description="Sesi yang dicabut tidak dapat dipakai lagi."
            footer={
              <>
                <Button onClick={() => setRevokeTarget(null)}>Batal</Button>
                <Button
                  variant="soft-danger"
                  onClick={() => void confirmRevokeSession()}
                >
                  Cabut sesi
                </Button>
              </>
            }
          >
            <p class="text-sm text-ink-secondary">
              {target().current === false
                ? "Sesi ini bukan sesi yang sedang Anda pakai."
                : "Server belum dapat memastikan sesi mana yang sedang Anda pakai. Jika ini sesi aktif Anda, mencabutnya akan langsung mengeluarkan Anda."}
            </p>
          </Modal>
        )}
      </Show>

      <Modal
        open={discardOpen()}
        onOpenChange={(open) => {
          if (!open) keepEditing();
        }}
        title="Buang perubahan?"
        description="Perubahan yang belum disimpan akan hilang."
        footer={
          <>
            <Button onClick={keepEditing}>Batal</Button>
            <Button variant="soft-danger" onClick={discardChanges}>
              Tinggalkan
            </Button>
          </>
        }
      >
        <p class="text-sm text-ink-secondary">
          Simpan perubahan terlebih dahulu jika ingin mempertahankannya.
        </p>
      </Modal>
    </>
  );
}
