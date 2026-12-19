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
  SearchInput,
  Select,
  Table,
  TableSkeleton,
  TableWrap,
  Tabs,
  Td,
  Textarea,
  Th,
  useToast,
} from "@tokojojo/ui";
import { Plus, Trash2 } from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  Show,
} from "solid-js";

import { useAuth } from "../../app/auth";
import { can } from "../../app/permissions";
import {
  invalidateMutation,
  isUnknownOutcome,
  partialSaveCreated,
  partialSaveId,
} from "../../data/mutations";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type {
  PaymentMethod,
  Product,
  Purchase,
  PurchaseItem,
  Supplier,
} from "../../data/types";
import { baseUnit, baseUnitCost, productUnits, unitById } from "../../lib/calc";
import {
  decimalToNumber,
  moneyCompare,
  moneyMultiplyByQuantity,
  moneySubtract,
  moneySum,
  quantityToNumber,
} from "../../lib/decimal";
import { formatDate, formatOptionalText, formatRupiah } from "../../lib/format";
import {
  type PurchaseDraft,
  validatePurchaseDraft,
} from "./purchaseValidation";

const emptyLine = (): PurchaseItem => ({
  productId: "",
  productName: "",
  productUnitId: "",
  unitName: "",
  quantity: 1,
  unitCost: 0,
  unitCostText: "",
});

const costPrefill = (
  product: Product | undefined,
  conversionQty: number,
): Pick<PurchaseItem, "unitCost" | "unitCostText"> => {
  const cost = product ? baseUnitCost(product) : null;
  if (cost === null) {
    return { unitCost: 0, unitCostText: "" };
  }

  const value = moneyMultiplyByQuantity(cost, conversionQty);
  return { unitCost: value, unitCostText: String(value) };
};

const emptyDraft = (): PurchaseDraft => ({
  supplierName: "",
  invoice: "",
  due: "",
  items: [emptyLine()],
});

const emptySupplierForm = () => ({
  name: "",
  phone: "",
  address: "",
  notes: "",
  active: true,
});

const purchaseOutstanding = (purchase: Purchase) =>
  purchase.outstanding ?? moneySubtract(purchase.total, purchase.paid);

type PurchasingTab = "PEMBELIAN" | "SUPPLIER" | "HUTANG";

export function PurchasingPage() {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const requestedTab = (): PurchasingTab => {
    const value = String(location.query.tab ?? "").toUpperCase();
    return value === "SUPPLIER" || value === "HUTANG" ? value : "PEMBELIAN";
  };
  const [tab, setTab] = createSignal<PurchasingTab>(requestedTab());

  createEffect(() => setTab(requestedTab()));
  const [search, setSearch] = createSignal("");
  const [modal, setModal] = createSignal<
    "purchase" | "supplier" | "payment" | null
  >(null);
  const [supplierForm, setSupplierForm] = createSignal(emptySupplierForm());
  const [editingSupplier, setEditingSupplier] = createSignal<Supplier | null>(
    null,
  );
  const [supplierToggling, setSupplierToggling] = createSignal<string | null>(
    null,
  );
  const [purchaseDraft, setPurchaseDraft] =
    createSignal<PurchaseDraft>(emptyDraft());
  const [purchaseError, setPurchaseError] = createSignal("");
  const [paymentTarget, setPaymentTarget] = createSignal<Purchase | null>(null);
  const [paymentAmount, setPaymentAmount] = createSignal("");
  const [paymentMethod, setPaymentMethod] =
    createSignal<PaymentMethod>("TUNAI");
  const [paymentError, setPaymentError] = createSignal("");
  const [cancelTarget, setCancelTarget] = createSignal<Purchase | null>(null);
  const [createdSupplierId, setCreatedSupplierId] = createSignal("");
  const [saving, setSaving] = createSignal(false);

  const purchasesQuery = createQuery(() => ({
    queryKey: queryKeys.purchases(auth.user()?.id),
    queryFn: () => repository.listPurchases(),
    enabled: can(auth.user()?.role, "purchases:read"),
  }));
  const suppliersQuery = createQuery(() => ({
    queryKey: queryKeys.suppliers(auth.user()?.id),
    queryFn: () => repository.listSuppliers(),
    enabled: can(auth.user()?.role, "suppliers:read"),
  }));
  const payablesQuery = createQuery(() => ({
    queryKey: queryKeys.payables(auth.user()?.id),
    queryFn: () => repository.listPayables(),
    enabled: can(auth.user()?.role, "purchases:read"),
  }));
  const productsQuery = createQuery(() => ({
    queryKey: queryKeys.products(auth.user()?.id),
    queryFn: () => repository.listProducts(),
    enabled: can(auth.user()?.role, "catalog:read"),
  }));

  const loading = () =>
    purchasesQuery.isPending ||
    suppliersQuery.isPending ||
    payablesQuery.isPending ||
    productsQuery.isPending;
  const failed = () =>
    purchasesQuery.isError ||
    suppliersQuery.isError ||
    payablesQuery.isError ||
    productsQuery.isError;

  const purchases = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return (purchasesQuery.data ?? []).filter(
      (purchase) =>
        !needle ||
        purchase.number.toLowerCase().includes(needle) ||
        purchase.supplierName.toLowerCase().includes(needle) ||
        purchase.invoice.toLowerCase().includes(needle),
    );
  });

  const suppliers = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return (suppliersQuery.data ?? []).filter(
      (supplier) =>
        !needle ||
        supplier.name.toLowerCase().includes(needle) ||
        supplier.phone.toLowerCase().includes(needle) ||
        supplier.address.toLowerCase().includes(needle) ||
        supplier.notes.toLowerCase().includes(needle),
    );
  });

  const payables = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return (payablesQuery.data ?? []).filter(
      (payable) =>
        !needle ||
        payable.supplierName.toLowerCase().includes(needle) ||
        payable.invoice.toLowerCase().includes(needle),
    );
  });

  const openSupplierEditor = (supplier: Supplier | null) => {
    setEditingSupplier(supplier);
    setCreatedSupplierId("");
    setSupplierForm({
      name: supplier?.name ?? "",
      phone: supplier?.phone ?? "",
      address: supplier?.address ?? "",
      notes: supplier?.notes ?? "",
      active: supplier?.active ?? true,
    });
    setModal("supplier");
  };

  const closeSupplierEditor = () => {
    setEditingSupplier(null);
    setCreatedSupplierId("");
    setSupplierForm(emptySupplierForm());
    setModal(null);
  };

  const saveSupplier = async () => {
    const values = supplierForm();
    if (!values.name.trim()) {
      toast.notify("Nama supplier wajib diisi.", "danger");
      return;
    }
    if (saving()) return;
    const existing = editingSupplier();
    const existingId = existing?.id ?? createdSupplierId();
    const isUpdate = Boolean(existingId);
    setSaving(true);
    try {
      await repository.saveSupplier({
        id: existingId,
        name: values.name.trim(),
        phone: values.phone.trim(),
        address: values.address.trim(),
        notes: values.notes.trim(),
        payable: existing?.payable ?? 0,
        active: values.active,
      });
      await invalidateMutation(
        queryClient,
        auth.user()?.id,
        isUpdate ? "updateSupplier" : "createSupplier",
      );
      closeSupplierEditor();
      toast.notify("Supplier tersimpan.");
    } catch (caught) {
      const savedId = partialSaveId(caught);
      if (partialSaveCreated(caught) && savedId) {
        setCreatedSupplierId(savedId);
      }
      if (isUnknownOutcome(caught) || savedId) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          isUpdate ? "updateSupplier" : "createSupplier",
        );
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Supplier gagal disimpan.",
        "danger",
      );
    } finally {
      setSaving(false);
    }
  };

  const toggleSupplierActive = async (supplier: Supplier) => {
    if (supplierToggling()) return;
    setSupplierToggling(supplier.id);
    try {
      await repository.setSupplierActive(supplier.id, !supplier.active);
      await invalidateMutation(
        queryClient,
        auth.user()?.id,
        "setSupplierActive",
      );
      toast.notify(
        supplier.active ? "Supplier dinonaktifkan." : "Supplier diaktifkan.",
      );
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          "setSupplierActive",
        );
      }
      toast.notify(
        caught instanceof Error
          ? caught.message
          : "Status supplier gagal diubah.",
        "danger",
      );
    } finally {
      setSupplierToggling(null);
    }
  };

  const invalidatePurchasing = async () => {
    await invalidateMutation(queryClient, auth.user()?.id, "createPurchase");
  };

  const openPurchase = () => {
    setPurchaseDraft(emptyDraft());
    setPurchaseError("");
    setModal("purchase");
  };

  const updateLine = (index: number, patch: Partial<PurchaseItem>) => {
    setPurchaseDraft((current) => ({
      ...current,
      items: current.items.map((item, itemIndex) =>
        itemIndex === index ? { ...item, ...patch } : item,
      ),
    }));
  };

  const addLine = () => {
    setPurchaseDraft((current) => ({
      ...current,
      items: [...current.items, emptyLine()],
    }));
  };

  const removeLine = (index: number) => {
    setPurchaseDraft((current) => ({
      ...current,
      items: current.items.filter((_, itemIndex) => itemIndex !== index),
    }));
  };

  const purchaseTotal = () =>
    moneySum(
      purchaseDraft().items.map((item) =>
        moneyMultiplyByQuantity(item.unitCost, item.quantity),
      ),
    );

  const savePurchase = async () => {
    if (saving()) return;
    const error = validatePurchaseDraft(purchaseDraft());

    if (error) {
      setPurchaseError(error);
      return;
    }

    setSaving(true);
    try {
      await repository.createPurchase(purchaseDraft());
      await invalidatePurchasing();
      setModal(null);
      toast.notify("Pembelian dibuat dan stok gudang bertambah.");
    } catch (caught) {
      if (isUnknownOutcome(caught)) await invalidatePurchasing();
      setPurchaseError(
        caught instanceof Error ? caught.message : "Pembelian gagal disimpan.",
      );
    } finally {
      setSaving(false);
    }
  };

  const openPayment = (purchase: Purchase) => {
    setPaymentTarget(purchase);
    setPaymentAmount(String(purchaseOutstanding(purchase)));
    setPaymentMethod("TUNAI");
    setPaymentError("");
    setModal("payment");
  };

  const savePayment = async () => {
    const target = paymentTarget();

    if (!target || saving()) return;

    setSaving(true);
    try {
      await repository.payPurchase(
        target.id,
        decimalToNumber(paymentAmount(), 2),
        paymentMethod(),
      );
      await invalidatePurchasing();
      setModal(null);
      toast.notify("Pembayaran tersimpan di arus kas.");
    } catch (caught) {
      if (isUnknownOutcome(caught)) await invalidatePurchasing();
      setPaymentError(
        caught instanceof Error ? caught.message : "Pembayaran gagal disimpan.",
      );
    } finally {
      setSaving(false);
    }
  };

  const cancelPurchase = async () => {
    const target = cancelTarget();

    if (!target || saving()) return;

    setSaving(true);
    try {
      await repository.cancelPurchase(target.id);
      await invalidatePurchasing();
      setCancelTarget(null);
      toast.notify(
        target.status === "RECEIVED"
          ? "Pembelian dibatalkan dan stok dikembalikan."
          : "Pembelian dibatalkan.",
        "warning",
      );
    } catch (caught) {
      if (isUnknownOutcome(caught)) await invalidatePurchasing();
      toast.notify(
        caught instanceof Error
          ? caught.message
          : "Pembelian gagal dibatalkan.",
        "danger",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Pembelian, supplier, dan hutang"
        title="Pembelian"
        subtitle="Penerimaan barang dari supplier dan kewajiban pembayaran."
        actions={
          <Button size="sm" variant="primary" onClick={openPurchase}>
            <Plus size={14} /> Buat Pembelian
          </Button>
        }
      />

      <Tabs
        value={tab()}
        onChange={(next) => {
          setTab(next);
          navigate(`/pembelian?tab=${next.toLowerCase()}`);
        }}
        items={[
          { value: "PEMBELIAN", label: "Pembelian", count: purchases().length },
          { value: "SUPPLIER", label: "Supplier", count: suppliers().length },
          { value: "HUTANG", label: "Hutang", count: payables().length },
        ]}
        label="Tampilan pembelian"
        id="purchasing-tabs"
        panelId="purchasing-panel"
        class="mb-3"
      />

      <div
        role="tabpanel"
        id="purchasing-panel"
        aria-labelledby={`purchasing-tabs-tab-${tab()}`}
      >
        <Show
          when={!failed()}
          fallback={
            <Panel>
              <ErrorState
                message="Data pembelian tidak dapat dimuat."
                onRetry={() => {
                  void purchasesQuery.refetch();
                  void suppliersQuery.refetch();
                  void payablesQuery.refetch();
                }}
              />
            </Panel>
          }
        >
          <Panel>
            <div class="border-b border-line p-4">
              <SearchInput
                aria-label="Cari pembelian"
                class="max-w-md"
                placeholder="Cari nomor, supplier, atau faktur..."
                value={search()}
                onInput={(event) => setSearch(event.currentTarget.value)}
              />
            </div>
            <Show
              when={!loading()}
              fallback={<TableSkeleton rows={7} cols={6} />}
            >
              <Show when={tab() === "PEMBELIAN"}>
                <Show
                  when={purchases().length > 0}
                  fallback={
                    <EmptyState
                      title="Belum ada pembelian"
                      description="Buat pembelian pertama dari supplier."
                    />
                  }
                >
                  <TableWrap>
                    <Table class="min-w-[980px]">
                      <thead>
                        <tr>
                          <Th>No. Dokumen</Th>
                          <Th>Supplier</Th>
                          <Th>Tanggal</Th>
                          <Th align="right">Total</Th>
                          <Th align="right">Terbayar</Th>
                          <Th align="right">Sisa</Th>
                          <Th>Status</Th>
                          <Th align="center">Aksi</Th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={purchases()}>
                          {(purchase) => (
                            <tr class="hover:bg-hover">
                              <Td>
                                <div class="font-mono text-xs">
                                  {purchase.number}
                                </div>
                                <div class="text-xs text-ink-muted">
                                  {purchase.status === "ORDERED"
                                    ? "Purchase order"
                                    : "Pembelian langsung"}
                                </div>
                              </Td>
                              <Td>
                                <b class="text-ink">{purchase.supplierName}</b>
                                <div class="text-xs text-ink-muted">
                                  Faktur {purchase.invoice}
                                </div>
                              </Td>
                              <Td>{formatDate(purchase.date)}</Td>
                              <Td align="right">
                                <b>{formatRupiah(purchase.total)}</b>
                              </Td>
                              <Td align="right">
                                {formatRupiah(purchase.paid)}
                              </Td>
                              <Td
                                align="right"
                                class={
                                  purchase.status === "CANCELLED"
                                    ? "text-ink-muted"
                                    : purchaseOutstanding(purchase) > 0
                                      ? "font-bold text-danger"
                                      : "text-success"
                                }
                              >
                                {purchase.status === "CANCELLED"
                                  ? "—"
                                  : formatRupiah(purchaseOutstanding(purchase))}
                              </Td>
                              <Td>
                                <Badge
                                  tone={
                                    purchase.status === "RECEIVED"
                                      ? "success"
                                      : purchase.status === "ORDERED"
                                        ? "info"
                                        : "neutral"
                                  }
                                >
                                  {purchase.status}
                                </Badge>
                              </Td>
                              <Td align="center">
                                <div class="flex justify-center gap-1">
                                  <Show
                                    when={
                                      purchase.status !== "CANCELLED" &&
                                      purchaseOutstanding(purchase) > 0
                                    }
                                    fallback={
                                      <span
                                        class={`self-center text-xs ${
                                          purchase.status === "CANCELLED"
                                            ? "text-ink-muted"
                                            : "text-success"
                                        }`}
                                      >
                                        {purchase.status === "CANCELLED"
                                          ? "Dibatalkan"
                                          : "Lunas"}
                                      </span>
                                    }
                                  >
                                    <Button
                                      size="sm"
                                      aria-label={`Bayar ${purchase.invoice}`}
                                      onClick={() => openPayment(purchase)}
                                    >
                                      Bayar
                                    </Button>
                                  </Show>
                                  <Show
                                    when={
                                      purchase.status !== "CANCELLED" &&
                                      moneyCompare(purchase.paid, 0) === 0
                                    }
                                  >
                                    <Button
                                      size="sm"
                                      variant="soft-danger"
                                      aria-label={`Batalkan ${purchase.invoice}`}
                                      onClick={() => setCancelTarget(purchase)}
                                    >
                                      Batalkan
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

              <Show when={tab() === "SUPPLIER"}>
                <div class="border-b border-line px-4 py-2">
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => openSupplierEditor(null)}
                  >
                    <Plus size={14} /> Tambah Supplier
                  </Button>
                </div>
                <TableWrap>
                  <Table class="min-w-[860px]">
                    <thead>
                      <tr>
                        <Th>Supplier</Th>
                        <Th>Telepon</Th>
                        <Th>Catatan</Th>
                        <Th align="right">Hutang</Th>
                        <Th>Status</Th>
                        <Th align="center">Aksi</Th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={suppliers()}>
                        {(supplier) => (
                          <tr class="hover:bg-hover">
                            <Td>
                              <b class="text-ink">{supplier.name}</b>
                              <div class="text-xs text-ink-muted">
                                {formatOptionalText(supplier.address)}
                              </div>
                            </Td>
                            <Td>{formatOptionalText(supplier.phone)}</Td>
                            <Td>
                              <span class="block max-w-[260px] truncate">
                                {formatOptionalText(supplier.notes)}
                              </span>
                            </Td>
                            <Td align="right">
                              {formatRupiah(supplier.payable)}
                            </Td>
                            <Td>
                              <Badge
                                tone={supplier.active ? "success" : "neutral"}
                              >
                                {supplier.active ? "Aktif" : "Nonaktif"}
                              </Badge>
                            </Td>
                            <Td align="center">
                              <div class="flex justify-center gap-1">
                                <Button
                                  size="sm"
                                  onClick={() => openSupplierEditor(supplier)}
                                >
                                  Edit
                                </Button>
                                <Button
                                  size="sm"
                                  variant={
                                    supplier.active ? "soft-danger" : "success"
                                  }
                                  loading={supplierToggling() === supplier.id}
                                  disabled={supplierToggling() !== null}
                                  onClick={() =>
                                    void toggleSupplierActive(supplier)
                                  }
                                >
                                  {supplier.active ? "Nonaktifkan" : "Aktifkan"}
                                </Button>
                              </div>
                            </Td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </Table>
                </TableWrap>
              </Show>

              <Show when={tab() === "HUTANG"}>
                <TableWrap>
                  <Table>
                    <thead>
                      <tr>
                        <Th>Supplier</Th>
                        <Th>Faktur</Th>
                        <Th>Jatuh tempo</Th>
                        <Th align="right">Total</Th>
                        <Th align="right">Terbayar</Th>
                        <Th align="right">Sisa</Th>
                        <Th>Status</Th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={payables()}>
                        {(payable) => (
                          <tr class="hover:bg-hover">
                            <Td>
                              <b class="text-ink">{payable.supplierName}</b>
                            </Td>
                            <Td class="font-mono text-xs">{payable.invoice}</Td>
                            <Td>{formatDate(payable.due)}</Td>
                            <Td align="right">{formatRupiah(payable.total)}</Td>
                            <Td align="right">{formatRupiah(payable.paid)}</Td>
                            <Td align="right" class="font-bold text-danger">
                              {formatRupiah(
                                payable.outstanding ??
                                  moneySubtract(payable.total, payable.paid),
                              )}
                            </Td>
                            <Td>
                              <Badge
                                tone={
                                  payable.status === "PAID"
                                    ? "success"
                                    : payable.status === "PARTIAL"
                                      ? "warning"
                                      : "danger"
                                }
                              >
                                {payable.status === "PAID"
                                  ? "Lunas"
                                  : payable.status === "PARTIAL"
                                    ? "Cicilan"
                                    : "Belum bayar"}
                              </Badge>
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
        </Show>

        <Show when={modal() === "purchase"}>
          <Modal
            open
            onOpenChange={(open) => !open && setModal(null)}
            title="Buat Pembelian"
            description="Penerimaan barang akan menambah stok gudang."
            footer={
              <>
                <Button onClick={() => setModal(null)}>Batal</Button>
                <Button
                  variant="primary"
                  loading={saving()}
                  onClick={() => void savePurchase()}
                >
                  Simpan pembelian
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <Field label="Supplier" required>
                <Select
                  value={purchaseDraft().supplierName}
                  onChange={(event) =>
                    setPurchaseDraft((current) => ({
                      ...current,
                      supplierName: event.currentTarget.value,
                    }))
                  }
                >
                  <option value="">Pilih supplier...</option>
                  <For each={suppliersQuery.data ?? []}>
                    {(supplier) => (
                      <option value={supplier.name}>{supplier.name}</option>
                    )}
                  </For>
                </Select>
              </Field>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="No. faktur supplier" required>
                  <Input
                    placeholder="INV-..."
                    value={purchaseDraft().invoice}
                    onInput={(event) =>
                      setPurchaseDraft((current) => ({
                        ...current,
                        invoice: event.currentTarget.value,
                      }))
                    }
                  />
                </Field>
                <Field label="Jatuh tempo" required>
                  <Input
                    type="date"
                    value={purchaseDraft().due}
                    onInput={(event) =>
                      setPurchaseDraft((current) => ({
                        ...current,
                        due: event.currentTarget.value,
                      }))
                    }
                  />
                </Field>
              </div>
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold text-ink-secondary">
                    Barang
                  </span>
                  <Button size="sm" variant="secondary" onClick={addLine}>
                    <Plus size={13} /> Tambah barang
                  </Button>
                </div>
                <Index each={purchaseDraft().items}>
                  {(item, index) => (
                    <div class="grid grid-cols-1 gap-2 rounded-[6px] border border-line p-2 sm:grid-cols-[1.5fr_105px_75px_115px_44px]">
                      <Select
                        aria-label="Produk"
                        value={item().productId}
                        onChange={(event) => {
                          const product = (productsQuery.data ?? []).find(
                            (entry) => entry.id === event.currentTarget.value,
                          );
                          const unit = product ? baseUnit(product) : null;
                          updateLine(index, {
                            productId: event.currentTarget.value,
                            productName: product?.name ?? "",
                            productUnitId: unit?.id ?? "",
                            unitName: unit?.name ?? "",
                            ...costPrefill(product, unit?.conversionQty ?? 1),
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
                      <Select
                        aria-label="Satuan"
                        value={item().productUnitId ?? ""}
                        disabled={!item().productId}
                        onChange={(event) => {
                          const product = (productsQuery.data ?? []).find(
                            (entry) => entry.id === item().productId,
                          );
                          if (!product) return;
                          const unit = unitById(
                            product,
                            event.currentTarget.value,
                          );
                          updateLine(index, {
                            productUnitId: unit.id,
                            unitName: unit.name,
                            ...costPrefill(product, unit.conversionQty),
                          });
                        }}
                      >
                        <option value="">Pilih satuan...</option>
                        <For
                          each={
                            (productsQuery.data ?? []).find(
                              (product) => product.id === item().productId,
                            )
                              ? productUnits(
                                  (productsQuery.data ?? []).find(
                                    (product) =>
                                      product.id === item().productId,
                                  )!,
                                )
                              : []
                          }
                        >
                          {(unit) => (
                            <option value={unit.id}>{unit.name}</option>
                          )}
                        </For>
                      </Select>
                      <Input
                        aria-label="Jumlah"
                        type="number"
                        min="1"
                        value={item().quantity}
                        onInput={(event) =>
                          updateLine(index, {
                            quantity: quantityToNumber(
                              event.currentTarget.value,
                            ),
                          })
                        }
                      />
                      <Input
                        aria-label="Harga satuan"
                        type="number"
                        min="0"
                        value={
                          item().unitCostText ??
                          (item().unitCost === 0 ? "" : String(item().unitCost))
                        }
                        placeholder="Harga satuan"
                        onInput={(event) => {
                          const raw = event.currentTarget.value;
                          updateLine(index, {
                            unitCostText: raw,
                            unitCost:
                              raw.trim() === "" ? 0 : decimalToNumber(raw, 2),
                          });
                        }}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label="Hapus barang"
                        disabled={purchaseDraft().items.length === 1}
                        onClick={() => removeLine(index)}
                      >
                        <Trash2 size={14} />
                      </Button>
                    </div>
                  )}
                </Index>
              </div>
              <div class="flex items-center justify-between border-t border-line pt-3 text-sm">
                <span class="text-ink-muted">Total pembelian</span>
                <b>{formatRupiah(purchaseTotal())}</b>
              </div>
              <Show when={purchaseError()}>
                <p role="alert" class="text-xs font-semibold text-danger">
                  {purchaseError()}
                </p>
              </Show>
            </div>
          </Modal>
        </Show>

        <Show when={modal() === "payment"}>
          <Modal
            open
            onOpenChange={(open) => !open && setModal(null)}
            title="Bayar Hutang"
            description={
              paymentTarget()
                ? `${paymentTarget()!.supplierName} · ${paymentTarget()!.invoice}`
                : "Pembayaran ini akan tercatat di arus kas."
            }
            footer={
              <>
                <Button onClick={() => setModal(null)}>Batal</Button>
                <Button
                  variant="success"
                  loading={saving()}
                  onClick={() => void savePayment()}
                >
                  Simpan pembayaran
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <Field label="Nominal" required>
                <Input
                  type="number"
                  min="1"
                  value={paymentAmount()}
                  onInput={(event) =>
                    setPaymentAmount(event.currentTarget.value)
                  }
                />
              </Field>
              <Field label="Metode">
                <Select
                  value={paymentMethod()}
                  onChange={(event) =>
                    setPaymentMethod(event.currentTarget.value as PaymentMethod)
                  }
                >
                  <option value="TUNAI">Tunai</option>
                  <option value="TRANSFER">Transfer</option>
                  <option value="QRIS">QRIS</option>
                  <option value="DEBIT">Debit</option>
                </Select>
              </Field>
              <Show when={paymentError()}>
                <p role="alert" class="text-xs font-semibold text-danger">
                  {paymentError()}
                </p>
              </Show>
            </div>
          </Modal>
        </Show>

        <Show when={cancelTarget()}>
          {(target) => (
            <Modal
              open
              onOpenChange={(open) => !open && setCancelTarget(null)}
              title="Batalkan pembelian?"
              description={`${target().supplierName} · ${target().invoice}`}
              footer={
                <>
                  <Button onClick={() => setCancelTarget(null)}>Tidak</Button>
                  <Button
                    variant="soft-danger"
                    loading={saving()}
                    onClick={() => void cancelPurchase()}
                  >
                    Batalkan
                  </Button>
                </>
              }
            >
              <p class="text-sm text-ink-secondary">
                Stok yang sudah diterima akan dikembalikan. Pembelian yang sudah
                dibayar tidak dapat dibatalkan.
              </p>
            </Modal>
          )}
        </Show>

        <Show when={modal() === "supplier"}>
          <Modal
            open
            onOpenChange={(open) => {
              if (!open) closeSupplierEditor();
            }}
            title={
              editingSupplier() || createdSupplierId()
                ? "Edit Supplier"
                : "Tambah Supplier"
            }
            footer={
              <>
                <Button onClick={closeSupplierEditor}>Batal</Button>
                <Button variant="primary" onClick={() => void saveSupplier()}>
                  Simpan
                </Button>
              </>
            }
          >
            <div class="space-y-3">
              <Field label="Nama supplier" required>
                <Input
                  value={supplierForm().name}
                  onInput={(event) =>
                    setSupplierForm((current) => ({
                      ...current,
                      name: event.currentTarget.value,
                    }))
                  }
                />
              </Field>
              <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Telepon">
                  <Input
                    value={supplierForm().phone}
                    onInput={(event) =>
                      setSupplierForm((current) => ({
                        ...current,
                        phone: event.currentTarget.value,
                      }))
                    }
                  />
                </Field>
                <Field label="Status">
                  <Select
                    value={supplierForm().active ? "active" : "inactive"}
                    onChange={(event) =>
                      setSupplierForm((current) => ({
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
              <Field label="Alamat">
                <Input
                  value={supplierForm().address}
                  onInput={(event) =>
                    setSupplierForm((current) => ({
                      ...current,
                      address: event.currentTarget.value,
                    }))
                  }
                />
              </Field>
              <Field label="Catatan">
                <Textarea
                  value={supplierForm().notes}
                  onInput={(event) =>
                    setSupplierForm((current) => ({
                      ...current,
                      notes: event.currentTarget.value,
                    }))
                  }
                />
              </Field>
            </div>
          </Modal>
        </Show>
      </div>
    </>
  );
}
