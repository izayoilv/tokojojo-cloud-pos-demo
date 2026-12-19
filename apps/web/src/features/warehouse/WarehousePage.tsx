import { useLocation, useNavigate } from "@solidjs/router";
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
  Select,
  Table,
  TableSkeleton,
  TableWrap,
  Tabs,
  Td,
  Th,
  useToast,
} from "@tokojojo/ui";
import { Plus } from "lucide-solid";
import { createEffect, createSignal, For, Index, Show } from "solid-js";

import { useAuth } from "../../app/auth";
import { can } from "../../app/permissions";
import { canReviewOpname } from "../../app/rbac";
import {
  invalidateMutation,
  isUnknownOutcome,
  type MutationName,
} from "../../data/mutations";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type {
  LocationCode,
  Opname,
  Transfer,
  TransferItem,
} from "../../data/types";
import { baseUnit, productUnits, unitById } from "../../lib/calc";
import {
  quantityAdd,
  quantityCompare,
  quantityDivideFloor,
  quantityMultiply,
  quantitySubtract,
  quantityToNumber,
} from "../../lib/decimal";
import { formatDateTime } from "../../lib/format";
import {
  opnameDifference,
  opnameDifferenceSign,
  validateOpnameDraft,
  validateTransferDraft,
} from "./warehouseValidation";

type WarehouseTab = "MUTASI" | "OPNAME";

export function WarehousePage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const requestedTab = (): WarehouseTab =>
    location.query.tab === "opname" ? "OPNAME" : "MUTASI";
  const [tab, setTab] = createSignal<WarehouseTab>(requestedTab());

  createEffect(() => setTab(requestedTab()));
  const [createOpen, setCreateOpen] = createSignal(false);
  const [from, setFrom] = createSignal<LocationCode>("WH-BACK");
  const [to, setTo] = createSignal<LocationCode>("STORE-FRONT");
  const [productId, setProductId] = createSignal("");
  const [unitId, setUnitId] = createSignal("");
  const [qty, setQty] = createSignal("1");
  const [createError, setCreateError] = createSignal("");
  const [transferAction, setTransferAction] = createSignal<{
    type: "complete" | "cancel";
    transfer: Transfer;
  } | null>(null);
  const [opnameOpen, setOpnameOpen] = createSignal(false);
  const [editingOpname, setEditingOpname] = createSignal<Opname | null>(null);
  const [opnameLocation, setOpnameLocation] =
    createSignal<LocationCode>("STORE-FRONT");
  const [opnameRows, setOpnameRows] = createSignal<
    Array<{ productId: string; physicalQty: number }>
  >([{ productId: "", physicalQty: 0 }]);
  const [opnameError, setOpnameError] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [submittingOpname, setSubmittingOpname] = createSignal<string | null>(
    null,
  );
  const [decidingOpname, setDecidingOpname] = createSignal(false);
  const [opnameDecision, setOpnameDecision] = createSignal<{
    opname: { id: string; number: string };
    status: "APPROVED" | "REJECTED";
  } | null>(null);

  const transfersQuery = createQuery(() => ({
    queryKey: queryKeys.transfers(auth.user()?.id),
    queryFn: () => repository.listTransfers(),
    enabled: can(auth.user()?.role, "stock:documents:read"),
  }));
  const opnamesQuery = createQuery(() => ({
    queryKey: queryKeys.opnames(auth.user()?.id),
    queryFn: () => repository.listOpnames(),
    enabled: can(auth.user()?.role, "stock:documents:read"),
  }));
  const productsQuery = createQuery(() => ({
    queryKey: queryKeys.products(auth.user()?.id),
    queryFn: () => repository.listProducts(),
    enabled: can(auth.user()?.role, "stock:read"),
  }));

  const loading = () =>
    transfersQuery.isPending ||
    opnamesQuery.isPending ||
    productsQuery.isPending;
  const failed = () =>
    transfersQuery.isError || opnamesQuery.isError || productsQuery.isError;

  const invalidateWarehouse = (mutation: MutationName) =>
    invalidateMutation(queryClient, auth.user()?.id, mutation);

  const mutate = async (
    action: () => Promise<unknown>,
    message: string,
    mutation: MutationName,
  ) => {
    await action();
    await invalidateWarehouse(mutation);
    toast.notify(message);
  };

  const selectedProduct = () =>
    (productsQuery.data ?? []).find((product) => product.id === productId());
  const selectedUnit = () => {
    const product = selectedProduct();
    return product ? unitById(product, unitId()) : null;
  };
  const availableBase = () => {
    const product = selectedProduct();
    if (!product) return 0;
    const reserved = (transfersQuery.data ?? [])
      .filter(
        (transfer) => transfer.status === "PENDING" && transfer.from === from(),
      )
      .flatMap((transfer) => transfer.items ?? [])
      .filter((item) => item.productId === productId())
      .reduce(
        (sum, item) =>
          quantityAdd(
            sum,
            quantityMultiply(
              item.quantity,
              item.productUnitId
                ? unitById(product, item.productUnitId).conversionQty
                : 1,
            ),
          ),
        0,
      );

    return quantitySubtract(
      from() === "WH-BACK" ? product.warehouseStock : product.storeStock,
      reserved,
    );
  };
  const availableStock = () => {
    const unit = selectedUnit();
    if (!unit) return 0;
    const available = quantityDivideFloor(availableBase(), unit.conversionQty);
    return quantityCompare(available, 0) > 0 ? available : 0;
  };

  const createTransfer = async () => {
    if (saving()) return;
    const product = selectedProduct();
    const quantity = quantityToNumber(qty());
    const error = validateTransferDraft({
      from: from(),
      to: to(),
      productId: productId(),
      unitId: unitId(),
      quantity,
      products: productsQuery.data ?? [],
    });

    if (error) {
      setCreateError(error);
      return;
    }

    if (!product) return;

    const unit = unitById(product, unitId());
    const item: TransferItem = {
      productId: product.id,
      productName: product.name,
      productUnitId: unit.id,
      unit: unit.name,
      quantity,
    };

    setSaving(true);
    try {
      await mutate(
        () => repository.createTransfer(from(), to(), [item]),
        "Mutasi dibuat — menunggu serah terima.",
        "createTransfer",
      );
      setCreateOpen(false);
    } catch (caught) {
      if (isUnknownOutcome(caught)) await invalidateWarehouse("createTransfer");
      setCreateError(
        caught instanceof Error ? caught.message : "Mutasi gagal dibuat.",
      );
    } finally {
      setSaving(false);
    }
  };

  const openTransfer = () => {
    setCreateError("");
    setCreateOpen(true);
  };

  const confirmTransferAction = async () => {
    const action = transferAction();
    if (!action || saving()) return;

    setSaving(true);
    try {
      await mutate(
        () =>
          action.type === "complete"
            ? repository.completeTransfer(action.transfer.id)
            : repository.cancelTransfer(action.transfer.id),
        action.type === "complete"
          ? "Mutasi selesai. Stok sudah dipindahkan."
          : "Mutasi dibatalkan.",
        action.type === "complete" ? "completeTransfer" : "cancelTransfer",
      );
      setTransferAction(null);
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateWarehouse(
          action.type === "complete" ? "completeTransfer" : "cancelTransfer",
        );
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Mutasi gagal diproses.",
        "danger",
      );
    } finally {
      setSaving(false);
    }
  };

  const stockAt = (location: LocationCode, id: string) => {
    const product = (productsQuery.data ?? []).find((item) => item.id === id);
    if (!product) return 0;
    return location === "WH-BACK" ? product.warehouseStock : product.storeStock;
  };

  const systemQty = (id: string) => stockAt(opnameLocation(), id);

  const decideOpname = async (
    opname: { id: string; number: string },
    status: "APPROVED" | "REJECTED",
    message: string,
  ) => {
    if (decidingOpname()) return;

    setDecidingOpname(true);
    try {
      await mutate(
        () => repository.setOpnameStatus(opname.id, status),
        message,
        status === "APPROVED" ? "approveOpname" : "rejectOpname",
      );
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateWarehouse(
          status === "APPROVED" ? "approveOpname" : "rejectOpname",
        );
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Opname gagal diproses.",
        "danger",
      );
    } finally {
      setDecidingOpname(false);
    }
  };

  const updateOpnameRow = (
    index: number,
    patch: Partial<{ productId: string; physicalQty: number }>,
  ) => {
    setOpnameRows((current) =>
      current.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  };

  const addOpnameRow = () => {
    setOpnameRows((current) => [...current, { productId: "", physicalQty: 0 }]);
  };

  const removeOpnameRow = (index: number) => {
    setOpnameRows((current) =>
      current.filter((_, rowIndex) => rowIndex !== index),
    );
  };

  const openOpname = () => {
    setEditingOpname(null);
    setOpnameLocation("STORE-FRONT");
    setOpnameRows([{ productId: "", physicalQty: 0 }]);
    setOpnameError("");
    setOpnameOpen(true);
  };

  const openEditOpname = (opname: Opname) => {
    setEditingOpname(opname);
    setOpnameLocation(opname.location);
    setOpnameRows(
      opname.items.map((item) => ({
        productId: item.productId,
        physicalQty: item.physicalQty,
      })),
    );
    setOpnameError("");
    setOpnameOpen(true);
  };

  const closeOpname = () => {
    setEditingOpname(null);
    setOpnameOpen(false);
    setOpnameError("");
  };

  const saveOpname = async () => {
    if (saving()) return;
    const error = validateOpnameDraft({
      location: opnameLocation(),
      items: opnameRows(),
    });

    if (error) {
      setOpnameError(error);
      return;
    }

    const editing = editingOpname();
    setSaving(true);
    try {
      await mutate(
        () =>
          editing
            ? repository.updateOpname(editing.id, opnameRows())
            : repository.createOpname({
                location: opnameLocation(),
                items: opnameRows(),
              }),
        editing
          ? "Draf opname diperbarui."
          : "Opname dibuat — menunggu review.",
        editing ? "updateOpname" : "createOpname",
      );
      setEditingOpname(null);
      setOpnameOpen(false);
    } catch (caught) {
      // Refresh so a failed submit leaves the recoverable DRAFT row visible.
      await invalidateWarehouse(editing ? "updateOpname" : "createOpname");
      setOpnameError(
        caught instanceof Error ? caught.message : "Opname gagal dibuat.",
      );
    } finally {
      setSaving(false);
    }
  };

  const submitDraftOpname = async (opname: Opname) => {
    if (submittingOpname()) return;
    setSubmittingOpname(opname.id);
    try {
      await mutate(
        () => repository.submitOpname(opname.id),
        "Opname diajukan — menunggu review.",
        "submitOpname",
      );
    } catch (caught) {
      await invalidateWarehouse("submitOpname");
      toast.notify(
        caught instanceof Error ? caught.message : "Opname gagal diajukan.",
        "danger",
      );
    } finally {
      setSubmittingOpname(null);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Mutasi stok dan persetujuan opname"
        title="Gudang"
        subtitle="Mutasi dipindahkan saat selesai; opname disetujui di sini."
        actions={
          <>
            <Show when={tab() === "MUTASI"}>
              <Button size="sm" variant="primary" onClick={openTransfer}>
                <Plus size={14} /> Buat Mutasi
              </Button>
            </Show>
            <Show when={tab() === "OPNAME"}>
              <Button size="sm" variant="primary" onClick={openOpname}>
                <Plus size={14} /> Buat Opname
              </Button>
            </Show>
          </>
        }
      />

      <Tabs
        value={tab()}
        onChange={(next) => {
          setTab(next);
          navigate(`/gudang?tab=${next.toLowerCase()}`);
        }}
        items={[
          {
            value: "MUTASI",
            label: "Mutasi",
            count: transfersQuery.data?.length ?? 0,
          },
          {
            value: "OPNAME",
            label: "Opname",
            count: opnamesQuery.data?.length ?? 0,
          },
        ]}
        label="Tampilan gudang"
        id="warehouse-tabs"
        panelId="warehouse-panel"
        class="mb-3"
      />

      <div
        role="tabpanel"
        id="warehouse-panel"
        aria-labelledby={`warehouse-tabs-tab-${tab()}`}
      >
        <Show
          when={!failed()}
          fallback={
            <Panel>
              <ErrorState
                message="Data gudang tidak dapat dimuat."
                onRetry={() => {
                  void transfersQuery.refetch();
                  void opnamesQuery.refetch();
                  void productsQuery.refetch();
                }}
              />
            </Panel>
          }
        >
          <Show
            when={!loading()}
            fallback={
              <Panel>
                <TableSkeleton rows={7} cols={6} />
              </Panel>
            }
          >
            <Show when={tab() === "MUTASI"}>
              <Panel>
                <Show
                  when={(transfersQuery.data ?? []).length > 0}
                  fallback={
                    <EmptyState
                      title="Belum ada mutasi"
                      description="Buat mutasi pertama dari gudang ke area toko."
                    />
                  }
                >
                  <TableWrap>
                    <Table class="min-w-[920px]">
                      <thead>
                        <tr>
                          <Th>No. Mutasi</Th>
                          <Th>Dari</Th>
                          <Th>Ke</Th>
                          <Th>Dibuat</Th>
                          <Th align="center">Item</Th>
                          <Th>Status</Th>
                          <Th align="center">Aksi</Th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={transfersQuery.data ?? []}>
                          {(transfer) => (
                            <tr class="hover:bg-hover">
                              <Td class="font-mono text-xs">
                                {transfer.number}
                              </Td>
                              <Td>{transfer.from}</Td>
                              <Td>{transfer.to}</Td>
                              <Td>
                                {transfer.createdBy}
                                <div class="text-xs text-ink-muted">
                                  {formatDateTime(transfer.created)}
                                </div>
                              </Td>
                              <Td align="center">{transfer.itemCount}</Td>
                              <Td>
                                <Badge
                                  tone={
                                    transfer.status === "COMPLETED"
                                      ? "success"
                                      : transfer.status === "CANCELLED"
                                        ? "neutral"
                                        : "warning"
                                  }
                                >
                                  {transfer.status}
                                </Badge>
                              </Td>
                              <Td align="center">
                                <Show when={transfer.status === "PENDING"}>
                                  <div class="flex justify-center gap-1">
                                    <Button
                                      size="sm"
                                      variant="success"
                                      onClick={() =>
                                        setTransferAction({
                                          type: "complete",
                                          transfer,
                                        })
                                      }
                                    >
                                      Selesaikan
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="soft-danger"
                                      onClick={() =>
                                        setTransferAction({
                                          type: "cancel",
                                          transfer,
                                        })
                                      }
                                    >
                                      Batal
                                    </Button>
                                  </div>
                                </Show>
                              </Td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </Table>
                  </TableWrap>
                </Show>
              </Panel>
            </Show>

            <Show when={tab() === "OPNAME"}>
              <div class="space-y-3">
                <For each={opnamesQuery.data ?? []}>
                  {(opname) => (
                    <Panel>
                      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
                        <div>
                          <div class="flex items-center gap-2">
                            <b class="font-mono text-sm text-ink">
                              {opname.number}
                            </b>
                            <Badge
                              tone={
                                opname.status === "APPROVED"
                                  ? "success"
                                  : opname.status === "REJECTED"
                                    ? "danger"
                                    : opname.status === "DRAFT"
                                      ? "neutral"
                                      : "warning"
                              }
                            >
                              {opname.status === "PENDING_REVIEW"
                                ? "Menunggu review"
                                : opname.status === "APPROVED"
                                  ? "Disetujui"
                                  : opname.status === "DRAFT"
                                    ? "Draf"
                                    : "Ditolak"}
                            </Badge>
                          </div>
                          <div class="text-xs text-ink-muted">
                            {opname.location} · {opname.items.length} produk ·{" "}
                            {opname.createdBy}
                          </div>
                        </div>
                        <Show
                          when={
                            opname.status === "DRAFT" &&
                            can(auth.user()?.role, "stock:opname")
                          }
                        >
                          <div class="flex gap-2">
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={`Edit opname ${opname.number}`}
                              disabled={submittingOpname() !== null}
                              onClick={() => openEditOpname(opname)}
                            >
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="primary"
                              aria-label={`Ajukan opname ${opname.number}`}
                              loading={submittingOpname() === opname.id}
                              disabled={submittingOpname() !== null}
                              onClick={() => void submitDraftOpname(opname)}
                            >
                              Ajukan
                            </Button>
                          </div>
                        </Show>
                        <Show
                          when={
                            opname.status === "PENDING_REVIEW" &&
                            canReviewOpname(auth.user()?.role ?? "WAREHOUSE")
                          }
                        >
                          <div class="flex gap-2">
                            <Button
                              size="sm"
                              variant="success"
                              aria-label={`Setujui opname ${opname.number}`}
                              loading={decidingOpname()}
                              onClick={() =>
                                setOpnameDecision({
                                  opname,
                                  status: "APPROVED",
                                })
                              }
                            >
                              Setujui
                            </Button>
                            <Button
                              size="sm"
                              variant="soft-danger"
                              aria-label={`Tolak opname ${opname.number}`}
                              loading={decidingOpname()}
                              onClick={() =>
                                setOpnameDecision({
                                  opname,
                                  status: "REJECTED",
                                })
                              }
                            >
                              Tolak
                            </Button>
                          </div>
                        </Show>
                      </div>
                      <TableWrap>
                        <Table class="min-w-[560px]">
                          <thead>
                            <tr>
                              <Th>Produk</Th>
                              <Th align="right">Sistem</Th>
                              <Th align="right">Fisik</Th>
                              <Th align="right">Selisih</Th>
                            </tr>
                          </thead>
                          <tbody>
                            <For each={opname.items}>
                              {(item) => (
                                <tr>
                                  <Td>{item.productName}</Td>
                                  <Td align="right">{item.systemQty}</Td>
                                  <Td align="right">{item.physicalQty}</Td>
                                  <Td
                                    align="right"
                                    class={
                                      opnameDifferenceSign(
                                        item.physicalQty,
                                        item.systemQty,
                                      ) < 0
                                        ? "font-bold text-danger"
                                        : "font-bold text-success"
                                    }
                                  >
                                    {opnameDifferenceSign(
                                      item.physicalQty,
                                      item.systemQty,
                                    ) > 0
                                      ? "+"
                                      : ""}
                                    {opnameDifference(
                                      item.physicalQty,
                                      item.systemQty,
                                    )}
                                  </Td>
                                </tr>
                              )}
                            </For>
                          </tbody>
                        </Table>
                      </TableWrap>
                    </Panel>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </Show>

        <Modal
          open={createOpen()}
          onOpenChange={(open) => {
            setCreateOpen(open);
            if (!open) setCreateError("");
          }}
          title="Buat Mutasi"
          description="Mutasi pending harus diselesaikan agar stok berpindah."
          footer={
            <>
              <Button onClick={() => setCreateOpen(false)}>Batal</Button>
              <Button variant="primary" onClick={() => void createTransfer()}>
                Buat mutasi
              </Button>
            </>
          }
        >
          <div class="space-y-3">
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Dari">
                <Select
                  value={from()}
                  onChange={(event) =>
                    setFrom(event.currentTarget.value as LocationCode)
                  }
                >
                  <option value="WH-BACK">Gudang belakang</option>
                  <option value="STORE-FRONT">Area toko</option>
                </Select>
              </Field>
              <Field label="Ke">
                <Select
                  value={to()}
                  onChange={(event) =>
                    setTo(event.currentTarget.value as LocationCode)
                  }
                >
                  <option value="STORE-FRONT">Area toko</option>
                  <option value="WH-BACK">Gudang belakang</option>
                </Select>
              </Field>
            </div>
            <Field label="Produk">
              <Select
                value={productId()}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setProductId(next);
                  const product = (productsQuery.data ?? []).find(
                    (entry) => entry.id === next,
                  );
                  setUnitId(product ? baseUnit(product).id : "");
                  setCreateError("");
                }}
              >
                <option value="">Pilih produk...</option>
                <For each={productsQuery.data ?? []}>
                  {(product) => (
                    <option value={product.id}>{product.name}</option>
                  )}
                </For>
              </Select>
            </Field>
            <Field label="Satuan">
              <Select
                value={unitId()}
                disabled={!productId()}
                onChange={(event) => {
                  setUnitId(event.currentTarget.value);
                  setCreateError("");
                }}
              >
                <option value="">Pilih satuan...</option>
                <For
                  each={
                    selectedProduct()
                      ? productUnits(selectedProduct()!)
                      : ([] as ReturnType<typeof productUnits>)
                  }
                >
                  {(unit) => <option value={unit.id}>{unit.name}</option>}
                </For>
              </Select>
            </Field>
            <Field label="Jumlah">
              <Input
                type="number"
                min="1"
                value={qty()}
                onInput={(event) => {
                  setQty(event.currentTarget.value);
                  setCreateError("");
                }}
              />
            </Field>
            <p class="text-xs text-ink-muted">
              Stok tersedia di lokasi asal: <b>{availableStock()}</b>{" "}
              {selectedUnit()?.name ?? ""}
            </p>
            <Show when={createError()}>
              <p role="alert" class="text-xs font-semibold text-danger">
                {createError()}
              </p>
            </Show>
          </div>
        </Modal>

        <Show when={transferAction()}>
          {(action) => (
            <Modal
              open
              onOpenChange={(open) => !open && setTransferAction(null)}
              title={
                action().type === "complete"
                  ? "Selesaikan mutasi?"
                  : "Batalkan mutasi?"
              }
              description={`${action().transfer.number} · ${action().transfer.from} → ${action().transfer.to}`}
              footer={
                <>
                  <Button onClick={() => setTransferAction(null)}>Tidak</Button>
                  <Button
                    variant={
                      action().type === "complete" ? "success" : "soft-danger"
                    }
                    onClick={() => void confirmTransferAction()}
                  >
                    {action().type === "complete" ? "Selesaikan" : "Batalkan"}
                  </Button>
                </>
              }
            >
              <p class="text-sm text-ink-secondary">
                {action().type === "complete"
                  ? "Stok akan dipindahkan dari lokasi asal ke lokasi tujuan."
                  : "Mutasi pending akan dibatalkan tanpa memindahkan stok."}
              </p>
            </Modal>
          )}
        </Show>

        <Show when={opnameDecision()}>
          {(decision) => (
            <Modal
              open
              onOpenChange={(open) => !open && setOpnameDecision(null)}
              title={
                decision().status === "APPROVED"
                  ? "Setujui opname ini?"
                  : "Tolak opname ini?"
              }
              description={decision().opname.number}
              footer={
                <>
                  <Button onClick={() => setOpnameDecision(null)}>Batal</Button>
                  <Button
                    variant={
                      decision().status === "APPROVED"
                        ? "success"
                        : "soft-danger"
                    }
                    loading={decidingOpname()}
                    onClick={() => {
                      const next = decision();
                      setOpnameDecision(null);
                      void decideOpname(
                        next.opname,
                        next.status,
                        next.status === "APPROVED"
                          ? "Opname disetujui. Selisih diterapkan."
                          : "Opname ditolak.",
                      );
                    }}
                  >
                    {decision().status === "APPROVED" ? "Setujui" : "Tolak"}
                  </Button>
                </>
              }
            >
              <p class="text-sm text-ink-secondary">
                {decision().status === "APPROVED"
                  ? "Selisih akan diterapkan ke stok lokasi opname."
                  : "Stok tidak berubah. Opname ditandai ditolak."}
              </p>
            </Modal>
          )}
        </Show>

        <Show when={opnameOpen()}>
          <Modal
            open
            onOpenChange={(open) => {
              if (!open) closeOpname();
            }}
            title={editingOpname() ? "Edit Opname" : "Buat Opname"}
            description={
              editingOpname()
                ? "Perbarui jumlah fisik draf sebelum diajukan untuk review."
                : "Masukkan jumlah fisik hasil hitung. Selisih menunggu review OWNER/ADMIN."
            }
            footer={
              <>
                <Button onClick={closeOpname}>Batal</Button>
                <Button variant="primary" onClick={() => void saveOpname()}>
                  {editingOpname() ? "Simpan draf" : "Simpan opname"}
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <Field label="Lokasi">
                <Select
                  value={opnameLocation()}
                  disabled={Boolean(editingOpname())}
                  onChange={(event) => {
                    const next = event.currentTarget.value as LocationCode;
                    setOpnameLocation(next);
                    setOpnameRows((current) =>
                      current.map((row) =>
                        row.productId
                          ? {
                              ...row,
                              physicalQty: stockAt(next, row.productId),
                            }
                          : row,
                      ),
                    );
                  }}
                >
                  <option value="STORE-FRONT">Area toko</option>
                  <option value="WH-BACK">Gudang belakang</option>
                </Select>
              </Field>
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold text-ink-secondary">
                    Produk
                  </span>
                  <Button size="sm" variant="secondary" onClick={addOpnameRow}>
                    <Plus size={13} /> Tambah produk
                  </Button>
                </div>
                <Index each={opnameRows()}>
                  {(row, index) => (
                    <div class="grid grid-cols-1 gap-2 rounded-[6px] border border-line p-2 sm:grid-cols-[1.6fr_80px_36px]">
                      <Select
                        aria-label="Produk opname"
                        value={row().productId}
                        onChange={(event) => {
                          const id = event.currentTarget.value;
                          updateOpnameRow(index, {
                            productId: id,
                            physicalQty: stockAt(opnameLocation(), id),
                          });
                        }}
                      >
                        <option value="">Pilih produk...</option>
                        <For each={productsQuery.data ?? []}>
                          {(product) => (
                            <option value={product.id}>{product.name}</option>
                          )}
                        </For>
                      </Select>
                      <Input
                        aria-label="Jumlah fisik"
                        type="number"
                        min="0"
                        value={row().physicalQty}
                        onInput={(event) =>
                          updateOpnameRow(index, {
                            physicalQty: quantityToNumber(
                              event.currentTarget.value,
                            ),
                          })
                        }
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="Hapus produk opname"
                        disabled={opnameRows().length === 1}
                        onClick={() => removeOpnameRow(index)}
                      >
                        ×
                      </Button>
                      <span class="text-xs text-ink-muted sm:col-span-3">
                        Stok sistem: {systemQty(row().productId)}
                      </span>
                    </div>
                  )}
                </Index>
              </div>
              <Show when={opnameError()}>
                <p role="alert" class="text-xs font-semibold text-danger">
                  {opnameError()}
                </p>
              </Show>
            </div>
          </Modal>
        </Show>
      </div>
    </>
  );
}
