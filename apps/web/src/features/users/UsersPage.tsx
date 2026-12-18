import { createQuery, useQueryClient } from "@tanstack/solid-query";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Modal,
  PageHeader,
  Panel,
  SearchInput,
  Select,
  Table,
  TableSkeleton,
  TableWrap,
  Tabs,
  Td,
  Th,
  useToast,
} from "@tokojojo/ui";
import { KeyRound, Plus } from "lucide-solid";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";

import { useAuth } from "../../app/auth";
import { isMockDataSource } from "../../app/dataSource";
import { can } from "../../app/permissions";
import { assignableRoles, canAssignRole, roleMeta } from "../../app/rbac";
import {
  invalidateMutation,
  isUnknownOutcome,
  partialSaveCreated,
  partialSaveId,
} from "../../data/mutations";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type { Role, User } from "../../data/types";
import { formatDateTime, formatOptionalText } from "../../lib/format";

type UsersTab = "PENGGUNA" | "AUDIT";

export function UsersPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = createSignal<UsersTab>("PENGGUNA");
  const [search, setSearch] = createSignal("");
  const [editing, setEditing] = createSignal<User | null | undefined>();
  const [temporaryPassword, setTemporaryPassword] = createSignal<string | null>(
    null,
  );
  const [resetTarget, setResetTarget] = createSignal<User | null>(null);
  const [resetting, setResetting] = createSignal(false);
  const [newPassword, setNewPassword] = createSignal("");
  const [createdUserId, setCreatedUserId] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const mockMode = isMockDataSource();
  const isEditMode = () => Boolean(editing() || createdUserId());
  const [form, setForm] = createSignal({
    name: "",
    username: "",
    role: "CASHIER" as Role,
    email: "",
    phone: "",
    active: true,
  });

  const usersQuery = createQuery(() => ({
    queryKey: queryKeys.users(auth.user()?.id),
    queryFn: () => repository.listUsers(),
    enabled: can(auth.user()?.role, "users:read"),
  }));
  const auditQuery = createQuery(() => ({
    queryKey: queryKeys.audit(auth.user()?.id),
    queryFn: () => repository.listAuditEvents(),
    enabled: can(auth.user()?.role, "audit:read"),
  }));

  const users = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return (usersQuery.data ?? []).filter(
      (user) =>
        !needle ||
        user.name.toLowerCase().includes(needle) ||
        user.username.toLowerCase().includes(needle),
    );
  });

  const audit = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return (auditQuery.data ?? []).filter(
      (event) =>
        !needle ||
        event.actor.toLowerCase().includes(needle) ||
        event.event.toLowerCase().includes(needle) ||
        event.entity.toLowerCase().includes(needle),
    );
  });

  onCleanup(() => {
    setTemporaryPassword(null);
    setNewPassword("");
  });

  const confirmResetPassword = async () => {
    if (resetting()) return;
    const target = resetTarget();
    if (!target) return;
    const isSelf = target.id === auth.user()?.id;
    setResetting(true);
    let password: string;
    try {
      password = await repository.resetUserPassword(target.id);
    } catch (caught) {
      if (isUnknownOutcome(caught) && !isSelf) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          "resetUserPassword",
        );
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Password gagal direset.",
        "danger",
      );
      setResetting(false);
      return;
    }
    setResetTarget(null);
    setTemporaryPassword(password);
    setResetting(false);
    if (!isSelf) {
      try {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          "resetUserPassword",
        );
      } catch {
        // Keep the one-time password visible even if list refresh fails.
      }
    }
  };

  const openEditor = (user: User | null) => {
    setNewPassword("");
    setCreatedUserId(user?.id ?? "");
    setForm({
      name: user?.name ?? "",
      username: user?.username ?? "",
      role: user?.role ?? "CASHIER",
      email: user?.email ?? "",
      phone: user?.phone ?? "",
      active: user?.active ?? true,
    });
    setEditing(user);
  };

  const availableRoles = () => assignableRoles(auth.user()?.role ?? "CASHIER");

  const saveUser = async () => {
    if (saving()) return;
    if (!form().name.trim() || !form().username.trim()) {
      toast.notify("Nama dan username wajib diisi.", "danger");
      return;
    }
    if (!isEditMode() && !mockMode && !newPassword()) {
      toast.notify("Password awal wajib diisi.", "danger");
      return;
    }
    if (!canAssignRole(auth.user()?.role ?? "CASHIER", form().role)) {
      toast.notify(
        "Hanya OWNER yang dapat membuat atau menetapkan peran OWNER.",
        "danger",
      );
      return;
    }
    setSaving(true);
    try {
      await repository.saveUser(
        {
          id: editing()?.id ?? createdUserId(),
          name: form().name.trim(),
          username: form().username.trim().toLowerCase(),
          role: form().role,
          email: form().email.trim(),
          phone: form().phone.trim(),
          active: form().active,
          lastLogin: editing()?.lastLogin ?? new Date().toISOString(),
        },
        newPassword() || undefined,
      );
    } catch (caught) {
      const savedId = partialSaveId(caught);
      if (partialSaveCreated(caught) && savedId) setCreatedUserId(savedId);
      if (isUnknownOutcome(caught) || savedId) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          editing() ? "updateUser" : "createUser",
        );
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Pengguna gagal disimpan.",
        "danger",
      );
      return;
    } finally {
      setSaving(false);
    }
    await invalidateMutation(
      queryClient,
      auth.user()?.id,
      isEditMode() ? "updateUser" : "createUser",
    );
    setNewPassword("");
    setCreatedUserId("");
    setEditing(undefined);
    toast.notify("Pengguna tersimpan.");
  };

  return (
    <>
      <PageHeader
        eyebrow="Akses karyawan dan jejak audit"
        title="Pengguna & Audit"
        subtitle="Kelola akun dan tinjau aktivitas sistem."
        actions={
          <Show when={tab() === "PENGGUNA"}>
            <Button
              size="sm"
              variant="primary"
              onClick={() => openEditor(null)}
            >
              <Plus size={14} /> Tambah Pengguna
            </Button>
          </Show>
        }
      />

      <Tabs
        value={tab()}
        onChange={setTab}
        items={[
          { value: "PENGGUNA", label: "Pengguna", count: users().length },
          { value: "AUDIT", label: "Audit", count: audit().length },
        ]}
        label="Tampilan pengguna"
        id="users-tabs"
        panelId="users-panel"
        class="mb-3"
      />

      <div
        role="tabpanel"
        id="users-panel"
        aria-labelledby={`users-tabs-tab-${tab()}`}
      >
        <Panel>
          <div class="border-b border-line p-4">
            <SearchInput
              aria-label="Cari pengguna atau audit"
              class="max-w-md"
              placeholder={
                tab() === "PENGGUNA"
                  ? "Cari nama atau username..."
                  : "Cari aktor, event, atau entitas..."
              }
              value={search()}
              onInput={(event) => setSearch(event.currentTarget.value)}
            />
          </div>

          <Show
            when={tab() === "PENGGUNA"}
            fallback={
              <Show
                when={!auditQuery.isPending}
                fallback={<TableSkeleton rows={7} cols={5} />}
              >
                <TableWrap>
                  <Table class="min-w-[860px]">
                    <thead>
                      <tr>
                        <Th>Waktu</Th>
                        <Th>Aktor</Th>
                        <Th>Event</Th>
                        <Th>Entitas</Th>
                        <Th>Ringkasan</Th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={audit()}>
                        {(event) => (
                          <tr class="hover:bg-hover">
                            <Td>{formatDateTime(event.time)}</Td>
                            <Td>
                              <b class="text-ink">{event.actor}</b>
                              <div class="text-xs text-ink-muted">
                                {event.role}
                              </div>
                            </Td>
                            <Td>
                              <Badge tone="neutral">{event.event}</Badge>
                            </Td>
                            <Td>{event.entity}</Td>
                            <Td class="text-ink-secondary">{event.summary}</Td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </Table>
                </TableWrap>
                <Show when={audit().length === 0}>
                  <EmptyState
                    title="Belum ada event"
                    description="Audit log akan terisi setelah ada aktivitas."
                  />
                </Show>
              </Show>
            }
          >
            <Show
              when={!usersQuery.isError}
              fallback={
                <ErrorState
                  message="Pengguna tidak dapat dimuat."
                  onRetry={() => void usersQuery.refetch()}
                />
              }
            >
              <Show
                when={!usersQuery.isPending}
                fallback={<TableSkeleton rows={6} cols={5} />}
              >
                <TableWrap>
                  <Table class="min-w-[880px]">
                    <thead>
                      <tr>
                        <Th>Nama</Th>
                        <Th>Username</Th>
                        <Th>Kontak</Th>
                        <Th>Peran</Th>
                        <Th>Status</Th>
                        <Th>Login terakhir</Th>
                        <Th align="center">Aksi</Th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={users()}>
                        {(user) => {
                          return (
                            <tr class="hover:bg-hover">
                              <Td>
                                <b class="text-ink">{user.name}</b>
                              </Td>
                              <Td class="font-mono text-xs">{user.username}</Td>
                              <Td>
                                {formatOptionalText(user.email)}
                                <div class="text-xs text-ink-muted">
                                  {formatOptionalText(user.phone)}
                                </div>
                              </Td>
                              <Td>
                                <span
                                  class="rounded-full px-2 py-0.5 text-xs font-bold"
                                  style={{
                                    background: `${roleMeta[user.role].color}18`,
                                    color: roleMeta[user.role].color,
                                  }}
                                >
                                  {user.role}
                                </span>
                              </Td>
                              <Td>
                                <Badge
                                  tone={user.active ? "success" : "neutral"}
                                >
                                  {user.active ? "Aktif" : "Nonaktif"}
                                </Badge>
                              </Td>
                              <Td>{formatDateTime(user.lastLogin)}</Td>
                              <Td align="center">
                                <div class="flex justify-center gap-1">
                                  <Button
                                    size="sm"
                                    onClick={() => openEditor(user)}
                                  >
                                    Edit
                                  </Button>
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    aria-label={`Reset password ${user.name}`}
                                    disabled={resetting()}
                                    onClick={() => setResetTarget(user)}
                                  >
                                    <KeyRound size={14} />
                                  </Button>
                                </div>
                              </Td>
                            </tr>
                          );
                        }}
                      </For>
                    </tbody>
                  </Table>
                </TableWrap>
              </Show>
            </Show>
          </Show>
        </Panel>

        <Show when={editing() !== undefined}>
          <Modal
            open
            onOpenChange={(open) => {
              if (!open) {
                setNewPassword("");
                setCreatedUserId("");
                setEditing(undefined);
              }
            }}
            title={isEditMode() ? "Edit Pengguna" : "Tambah Pengguna"}
            description="Peran menentukan akses modul dan aksi."
            footer={
              <>
                <Button
                  onClick={() => {
                    setNewPassword("");
                    setCreatedUserId("");
                    setEditing(undefined);
                  }}
                >
                  Batal
                </Button>
                <Button
                  variant="primary"
                  loading={saving()}
                  onClick={() => void saveUser()}
                >
                  Simpan
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <Field label="Nama" required>
                <Input
                  value={form().name}
                  onInput={(event) =>
                    setForm((current) => ({
                      ...current,
                      name: event.currentTarget.value,
                    }))
                  }
                />
              </Field>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field
                  label="Username"
                  required
                  hint={
                    !mockMode && isEditMode()
                      ? "Username tidak dapat diubah lewat API."
                      : undefined
                  }
                >
                  <Input
                    value={form().username}
                    disabled={!mockMode && isEditMode()}
                    onInput={(event) =>
                      setForm((current) => ({
                        ...current,
                        username: event.currentTarget.value,
                      }))
                    }
                  />
                </Field>
                <Field label="Peran">
                  <Select
                    value={form().role}
                    onChange={(event) =>
                      setForm((current) => ({
                        ...current,
                        role: event.currentTarget.value as Role,
                      }))
                    }
                  >
                    <For each={availableRoles()}>
                      {(role) => <option>{role}</option>}
                    </For>
                  </Select>
                </Field>
                <Field
                  label="Email"
                  hint={mockMode ? undefined : "Email tidak disimpan server."}
                >
                  <Input
                    type="email"
                    value={form().email}
                    disabled={!mockMode}
                    onInput={(event) =>
                      setForm((current) => ({
                        ...current,
                        email: event.currentTarget.value,
                      }))
                    }
                  />
                </Field>
                <Field
                  label="Telepon"
                  hint={mockMode ? undefined : "Telepon tidak disimpan server."}
                >
                  <Input
                    value={form().phone}
                    disabled={!mockMode}
                    onInput={(event) =>
                      setForm((current) => ({
                        ...current,
                        phone: event.currentTarget.value,
                      }))
                    }
                  />
                </Field>
              </div>
              <Show when={!isEditMode() && !mockMode}>
                <Field label="Password awal" required>
                  <Input
                    type="password"
                    autocomplete="new-password"
                    value={newPassword()}
                    onInput={(event) =>
                      setNewPassword(event.currentTarget.value)
                    }
                  />
                </Field>
              </Show>
              <Field label="Status">
                <Select
                  value={form().active ? "active" : "inactive"}
                  onChange={(event) =>
                    setForm((current) => ({
                      ...current,
                      active: event.currentTarget.value === "active",
                    }))
                  }
                >
                  <option value="active">Aktif</option>
                  <option value="inactive">Nonaktif</option>
                </Select>
              </Field>
            </div>
          </Modal>
        </Show>

        <Show when={resetTarget()}>
          {(user) => (
            <Modal
              open
              onOpenChange={(open) => {
                if (!open && !resetting()) setResetTarget(null);
              }}
              title={`Reset password ${user().name}?`}
              description="Password saat ini akan diganti dan pengguna harus masuk kembali."
              footer={
                <>
                  <Button
                    onClick={() => setResetTarget(null)}
                    disabled={resetting()}
                  >
                    Batal
                  </Button>
                  <Button
                    variant="soft-danger"
                    loading={resetting()}
                    disabled={resetting()}
                    onClick={() => void confirmResetPassword()}
                  >
                    Reset password
                  </Button>
                </>
              }
            >
              <p class="text-sm text-ink-secondary">
                Password pengguna <b class="text-ink">{user().name}</b> (
                <span class="font-mono">{user().username}</span>) akan diganti
                dengan password sementara acak.
              </p>
              <p class="mt-2 text-sm text-ink-secondary">
                Sesi dan token pengguna ini akan dicabut sehingga ia harus masuk
                kembali dengan password baru. Tindakan ini tidak dapat
                dibatalkan.
              </p>
              <Show when={user().id === auth.user()?.id}>
                <p class="mt-2 text-sm font-semibold text-danger">
                  Ini adalah akun Anda sendiri. Setelah reset, sesi Anda akan
                  berakhir dan Anda harus masuk kembali dengan password
                  sementara tersebut.
                </p>
              </Show>
            </Modal>
          )}
        </Show>

        <Show when={temporaryPassword()}>
          {(password) => (
            <Modal
              open
              onOpenChange={(open) => !open && setTemporaryPassword(null)}
              title="Password sementara"
              description="Tampilkan sekali dan minta pengguna segera menggantinya."
              footer={
                <Button size="sm" onClick={() => setTemporaryPassword(null)}>
                  Tutup
                </Button>
              }
            >
              <p class="text-sm text-ink-secondary">
                Password ini hanya ditampilkan sekali. Salin dan kirimkan lewat
                kanal aman.
              </p>
              <div class="mt-3 flex gap-2">
                <Input
                  readOnly
                  aria-label="Password sementara"
                  value={password()}
                  class="font-mono"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={async () => {
                    try {
                      await navigator.clipboard?.writeText(password());
                      toast.notify("Password sementara disalin.", "success");
                    } catch {
                      toast.notify("Gagal menyalin password.", "danger");
                    }
                  }}
                >
                  Salin
                </Button>
              </div>
            </Modal>
          )}
        </Show>
      </div>
    </>
  );
}
