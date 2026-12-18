import {
  Badge,
  Button,
  Field,
  Input,
  Modal,
  Select,
  Switch,
  Textarea,
  useToast,
} from "@tokojojo/ui";
import { Plus, Trash2 } from "lucide-solid";
import { createEffect, createSignal, For, Show } from "solid-js";

import { isMockDataSource } from "../../app/dataSource";
import { errorMessage } from "../../data/graphql/errors";
import {
  isUnknownOutcome,
  partialSaveCreated,
  partialSaveId,
} from "../../data/mutations";
import { repository } from "../../data/repository";
import type { Product, ProductUnit } from "../../data/types";
import {
  baseUnit,
  baseUnitCost,
  baseUnitPrice,
  isBaseUnit,
} from "../../lib/calc";
import {
  decimalToNumber,
  quantityCompare,
  quantityToNumber,
} from "../../lib/decimal";
import { validateProductInput } from "./productValidation";

let unitSequence = 1;

type FormState = {
  name: string;
  sku: string;
  barcode: string;
  category: string;
  brand: string;
  cost: string;
  price: string;
  minStock: string;
  minStoreStock: string;
  active: boolean;
};

export function ProductFormModal(props: {
  product: Product | null;
  categories: string[];
  canEdit: boolean;
  canViewCost: boolean;
  onClose: () => void;
  onSaved: () => void;
  onManageCategories?: () => void;
}) {
  const toast = useToast();
  const mockMode = isMockDataSource();
  const categoryOptions = () => {
    const options = [...props.categories];
    const current = props.product?.category;
    if (current && !options.includes(current)) options.push(current);
    return options;
  };
  const noCategories = () => categoryOptions().length === 0;
  const [saving, setSaving] = createSignal(false);
  const [persistedId, setPersistedId] = createSignal(props.product?.id ?? "");
  const [requiresUnitReload, setRequiresUnitReload] = createSignal(false);
  const [reloadingUnits, setReloadingUnits] = createSignal(false);
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const isEditMode = () => Boolean(props.product || persistedId());
  const [form, setForm] = createSignal<FormState>({
    name: props.product?.name ?? "",
    sku: props.product?.sku ?? "",
    barcode: props.product ? baseUnit(props.product).barcode : "",
    category: props.product?.category ?? categoryOptions()[0] ?? "",
    brand: props.product?.brand ?? "",
    cost: props.product ? String(baseUnitCost(props.product) ?? "") : "",
    price: String(props.product ? baseUnitPrice(props.product) : 0),
    minStock: props.product
      ? props.product.minStock === null
        ? ""
        : String(props.product.minStock)
      : "20",
    minStoreStock: props.product
      ? props.product.minStoreStock === null
        ? ""
        : String(props.product.minStoreStock)
      : "8",
    active: props.product?.active ?? true,
  });
  const [productUnits, setProductUnits] = createSignal<ProductUnit[]>(
    props.product?.units?.length
      ? props.product.units.map((unit) => ({ ...unit }))
      : [
          {
            id: `PU-NEW-${Date.now()}-${unitSequence++}`,
            name: props.product?.unit ?? "Pcs",
            conversionQty: 1,
            sellingPrice: props.product?.price ?? 0,
            barcode: props.product ? baseUnit(props.product).barcode : "",
            isBase: true,
          },
        ],
  );

  const hasTemporaryUnitIds = () =>
    productUnits().some((unit) => unit.id.startsWith("PU-NEW-"));
  const unitEditorLocked = () => saving() || requiresUnitReload();

  const reloadPersistedProduct = async (id: string): Promise<boolean> => {
    try {
      const products = await repository.listProducts();
      const persisted = products.find((product) => product.id === id);
      if (!persisted?.units?.length) return false;
      const units = persisted.units.map((unit) => ({ ...unit }));
      if (units.some((unit) => unit.id.startsWith("PU-NEW-"))) return false;
      setProductUnits(units);
      return true;
    } catch {
      // Keep the current form state; the caller decides whether to show it.
      return false;
    }
  };

  const retryUnitReload = async () => {
    if (!persistedId() || reloadingUnits() || saving()) return;
    setReloadingUnits(true);
    try {
      const reloaded = await reloadPersistedProduct(persistedId());
      if (!reloaded || hasTemporaryUnitIds()) {
        toast.notify(
          "Gagal memuat ulang satuan produk. Data terbaru belum dapat diambil; coba lagi.",
          "danger",
        );
        return;
      }
      setRequiresUnitReload(false);
      setErrors((current) => ({ ...current, units: "" }));
    } finally {
      setReloadingUnits(false);
    }
  };

  const update = (key: keyof FormState, value: string | boolean) => {
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: "" }));

    if (key === "barcode" && typeof value === "string") {
      setProductUnits((current) =>
        current.map((unit) =>
          isBaseUnit(unit) ? { ...unit, barcode: value } : unit,
        ),
      );
    }
  };

  createEffect(() => {
    const options = categoryOptions();
    if (options.length === 0) {
      if (form().category) update("category", "");
      return;
    }
    if (!options.includes(form().category)) {
      update("category", options[0]!);
    }
  });

  const updateUnit = (
    index: number,
    key: keyof ProductUnit,
    value: string | number,
  ) => {
    setProductUnits((current) =>
      current.map((unit, unitIndex) =>
        unitIndex === index
          ? {
              ...unit,
              [key]: value,
              ...(key === "conversionQty"
                ? { isBase: quantityCompare(value, 1) === 0 }
                : {}),
            }
          : unit,
      ),
    );
    setErrors((current) => ({ ...current, units: "" }));
  };

  const buildAddedUnit = (current: ProductUnit[]): ProductUnit => {
    const hasBase = current.some((unit) => isBaseUnit(unit));
    const usedNames = new Set(
      current.map((unit) => unit.name.trim().toLowerCase()),
    );
    let nameIndex = current.length + 1;
    let name = `Satuan ${nameIndex}`;
    while (usedNames.has(name.toLowerCase())) {
      nameIndex += 1;
      name = `Satuan ${nameIndex}`;
    }
    const usedConversions = new Set(current.map((unit) => unit.conversionQty));
    let conversionQty = hasBase ? 2 : 1;
    while (hasBase && usedConversions.has(conversionQty)) {
      conversionQty += 1;
    }
    return {
      id: `PU-NEW-${Date.now()}-${unitSequence++}`,
      name,
      conversionQty,
      sellingPrice: decimalToNumber(form().price, 2) * conversionQty,
      barcode: "",
      isBase: !hasBase,
    };
  };

  const addUnit = () => {
    if (unitEditorLocked() || !props.canEdit) return;
    setProductUnits((current) => [...current, buildAddedUnit(current)]);
    setErrors((current) => ({ ...current, units: "" }));
  };

  const removeUnit = (index: number) => {
    if (unitEditorLocked() || !props.canEdit) return;
    const current = productUnits();
    const unit = current[index];
    if (!unit) return;
    if (current.length <= 1) {
      setErrors((previous) => ({
        ...previous,
        units: "Minimal harus ada satu satuan.",
      }));
      return;
    }
    if (
      isBaseUnit(unit) &&
      !current.some(
        (other, otherIndex) => otherIndex !== index && isBaseUnit(other),
      )
    ) {
      setErrors((previous) => ({
        ...previous,
        units:
          "Satuan dasar tidak dapat dihapus tanpa pengganti. Ubah konversi satuan lain menjadi 1 terlebih dahulu.",
      }));
      return;
    }
    setProductUnits(current.filter((_, unitIndex) => unitIndex !== index));
    setErrors((previous) => ({ ...previous, units: "" }));
  };

  const save = async () => {
    const buildInput = () => {
      const values = form();
      const price = decimalToNumber(values.price, 2);
      const cost =
        values.cost.trim() === "" ? null : decimalToNumber(values.cost, 2);
      const units = productUnits().map((unit) =>
        isBaseUnit(unit)
          ? {
              ...unit,
              sellingPrice: price,
              barcode: values.barcode.trim(),
            }
          : unit,
      );
      const base = units.find(isBaseUnit);
      const minStockText = values.minStock.trim();
      const minStoreStockText = values.minStoreStock.trim();
      return {
        minStockText,
        minStoreStockText,
        input: {
          id: persistedId(),
          sku: values.sku.trim(),
          barcode: base?.barcode ?? values.barcode.trim(),
          name: values.name.trim(),
          category: values.category,
          brand: values.brand.trim() || "Umum",
          unit: base?.name ?? "Pcs",
          cost,
          price,
          warehouseStock: props.product?.warehouseStock ?? 0,
          storeStock: props.product?.storeStock ?? 0,
          minStock:
            minStockText === "" ? Number.NaN : quantityToNumber(minStockText),
          minStoreStock:
            minStoreStockText === ""
              ? Number.NaN
              : quantityToNumber(minStoreStockText),
          color: props.product?.color ?? "#0F766E",
          units,
          active: values.active,
        },
      };
    };
    if (saving()) return;
    if (noCategories()) {
      setErrors((current) => ({
        ...current,
        category: "Kategori produk wajib dipilih.",
      }));
      return;
    }
    if (persistedId() && requiresUnitReload()) {
      toast.notify(
        "Satuan produk belum berhasil dimuat ulang. Klik Muat ulang sebelum menyimpan.",
        "danger",
      );
      return;
    }
    setSaving(true);
    try {
      const built = buildInput();
      const existing = await repository.listProducts();
      const validate = () => {
        const next = validateProductInput(built.input, existing, persistedId());
        if (!built.minStockText) {
          next.minStock = "Stok minimum gudang wajib diisi.";
        }
        if (!built.minStoreStockText) {
          next.minStoreStock = "Stok minimum toko wajib diisi.";
        }
        setErrors(next);
        return Object.keys(next).length === 0;
      };
      if (!validate()) return;

      const saved = await repository.saveProduct(built.input);
      toast.notify(`Produk ${saved.name} tersimpan.`);
      props.onSaved();
      props.onClose();
    } catch (caught) {
      const savedId = partialSaveId(caught);
      if (partialSaveCreated(caught) && savedId) {
        setPersistedId(savedId);
        setRequiresUnitReload(true);
        const reloaded = await reloadPersistedProduct(savedId);
        if (reloaded) setRequiresUnitReload(false);
      }
      if (isUnknownOutcome(caught) || savedId) props.onSaved();
      toast.notify(errorMessage(caught, "Produk gagal disimpan."), "danger");
    } finally {
      setSaving(false);
    }
  };

  const readOnly = !props.canEdit;

  return (
    <Modal
      open
      onOpenChange={(open) => !open && props.onClose()}
      title={
        isEditMode()
          ? readOnly
            ? "Detail Produk"
            : "Edit Produk"
          : "Tambah Produk"
      }
      description={
        isEditMode()
          ? `${props.product?.name ?? form().name} · ${props.product?.sku ?? form().sku}`
          : "Tambahkan produk baru ke katalog."
      }
      size="lg"
      footer={
        readOnly ? (
          <Button onClick={props.onClose}>Tutup</Button>
        ) : (
          <>
            <Button onClick={props.onClose}>Batal</Button>
            <Button
              variant="primary"
              loading={saving()}
              disabled={noCategories()}
              onClick={() => void save()}
            >
              Simpan perubahan
            </Button>
          </>
        )
      }
    >
      <div class="space-y-4">
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Nama produk" required error={errors().name}>
            <Input
              value={form().name}
              disabled={readOnly}
              onInput={(event) => update("name", event.currentTarget.value)}
            />
          </Field>
          <Field label="Kategori" required error={errors().category}>
            <Show
              when={!noCategories()}
              fallback={
                <div class="flex flex-col items-start gap-2 rounded-[6px] border border-dashed border-line-control bg-subtle p-3">
                  <p class="text-xs text-ink-secondary">
                    Belum ada kategori produk. Tambahkan kategori terlebih
                    dahulu sebelum menyimpan produk.
                  </p>
                  <Show when={!readOnly && props.onManageCategories}>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => props.onManageCategories?.()}
                    >
                      Kelola kategori
                    </Button>
                  </Show>
                </div>
              }
            >
              <Select
                value={form().category}
                disabled={readOnly}
                onChange={(event) =>
                  update("category", event.currentTarget.value)
                }
              >
                <For each={categoryOptions()}>
                  {(item) => <option>{item}</option>}
                </For>
              </Select>
            </Show>
          </Field>
          <Field
            label="SKU"
            required
            error={errors().sku}
            hint={
              !mockMode && isEditMode()
                ? "SKU tidak dapat diubah lewat API."
                : undefined
            }
          >
            <Input
              class="font-mono"
              value={form().sku}
              disabled={readOnly || (!mockMode && isEditMode())}
              onInput={(event) => update("sku", event.currentTarget.value)}
            />
          </Field>
          <Field label="Barcode utama" required error={errors().barcode}>
            <Input
              class="font-mono"
              value={form().barcode}
              disabled={readOnly}
              onInput={(event) => update("barcode", event.currentTarget.value)}
            />
          </Field>
          <Field
            label="Merek"
            hint={
              mockMode ? undefined : "Merek tidak disimpan oleh server API."
            }
          >
            <Input
              value={form().brand}
              disabled={readOnly || !mockMode}
              onInput={(event) => update("brand", event.currentTarget.value)}
            />
          </Field>
          <Show when={props.canViewCost}>
            <Field
              label="HPP dasar"
              error={errors().cost}
              hint={
                mockMode ? undefined : "HPP dihitung server dari pembelian."
              }
            >
              <Input
                type="number"
                value={form().cost}
                disabled={readOnly || !mockMode}
                onInput={(event) => update("cost", event.currentTarget.value)}
              />
            </Field>
          </Show>
          <Field label="Harga jual dasar" required error={errors().price}>
            <Input
              type="number"
              value={form().price}
              disabled={readOnly}
              onInput={(event) => update("price", event.currentTarget.value)}
            />
          </Field>
          <Field label="Produk aktif">
            <div class="flex h-11 items-center">
              <Switch
                label="Produk aktif"
                checked={form().active}
                onChange={(checked) => update("active", checked)}
                disabled={readOnly}
              />
              <span class="ml-2 text-sm text-ink-secondary">
                {form().active ? "Aktif" : "Diarsipkan"}
              </span>
            </div>
          </Field>
        </div>

        <div class="rounded-[8px] border border-line">
          <div class="flex items-center justify-between border-b border-line px-3 py-2">
            <div>
              <h3 class="text-sm font-bold text-ink">Satuan</h3>
              <p class="text-xs text-ink-muted">
                Satuan dasar (konversi 1) memakai Harga jual dasar dan Barcode
                utama di atas. Satuan tambahan memakai harga dan barcode
                sendiri.
              </p>
            </div>
            <Show when={!readOnly}>
              <Button size="sm" disabled={unitEditorLocked()} onClick={addUnit}>
                <Plus size={14} /> Tambah satuan
              </Button>
            </Show>
          </div>
          <Show when={requiresUnitReload()}>
            <div class="flex flex-wrap items-center justify-between gap-2 border-b border-warning/20 bg-warning-soft px-3 py-2">
              <p class="text-xs font-medium text-ink">
                Satuan produk belum berhasil dimuat ulang. Editor satuan dikunci
                agar perubahan tidak hilang; muat ulang untuk melanjutkan.
              </p>
              <Button
                size="sm"
                variant="secondary"
                loading={reloadingUnits()}
                disabled={reloadingUnits() || saving()}
                onClick={() => void retryUnitReload()}
              >
                Muat ulang
              </Button>
            </div>
          </Show>
          <div class="space-y-2 p-3">
            <div class="hidden gap-2 px-2 text-xs font-semibold text-ink-secondary sm:grid sm:grid-cols-[1.2fr_80px_110px_1.3fr_44px]">
              <span>Nama satuan</span>
              <span>Konversi</span>
              <span>Harga jual</span>
              <span>Barcode</span>
              <span />
            </div>
            <For each={productUnits()}>
              {(unit, index) => (
                <div class="grid grid-cols-1 gap-2 rounded-[6px] bg-subtle p-2 sm:grid-cols-[1.2fr_80px_110px_1.3fr_44px] sm:items-center">
                  <label class="flex flex-col gap-1">
                    <span class="text-xs font-semibold text-ink-secondary sm:hidden">
                      Nama satuan
                    </span>
                    <Input
                      aria-label="Nama satuan"
                      value={unit.name}
                      disabled={readOnly || unitEditorLocked()}
                      onInput={(event) =>
                        updateUnit(index(), "name", event.currentTarget.value)
                      }
                    />
                  </label>
                  <label class="flex flex-col gap-1">
                    <span class="text-xs font-semibold text-ink-secondary sm:hidden">
                      Konversi
                    </span>
                    <Input
                      aria-label="Konversi"
                      type="number"
                      value={unit.conversionQty}
                      disabled={readOnly || unitEditorLocked()}
                      onInput={(event) =>
                        updateUnit(
                          index(),
                          "conversionQty",
                          quantityToNumber(event.currentTarget.value),
                        )
                      }
                    />
                  </label>
                  <label class="flex flex-col gap-1">
                    <span class="text-xs font-semibold text-ink-secondary sm:hidden">
                      Harga jual
                    </span>
                    <Input
                      aria-label="Harga jual satuan"
                      type="number"
                      value={
                        isBaseUnit(unit)
                          ? decimalToNumber(form().price, 2)
                          : unit.sellingPrice
                      }
                      disabled={
                        readOnly || unitEditorLocked() || isBaseUnit(unit)
                      }
                      onInput={(event) =>
                        updateUnit(
                          index(),
                          "sellingPrice",
                          decimalToNumber(event.currentTarget.value, 2),
                        )
                      }
                    />
                  </label>
                  <label class="flex flex-col gap-1">
                    <span class="text-xs font-semibold text-ink-secondary sm:hidden">
                      Barcode
                    </span>
                    <Input
                      aria-label="Barcode satuan"
                      class="font-mono"
                      value={isBaseUnit(unit) ? form().barcode : unit.barcode}
                      disabled={
                        readOnly || unitEditorLocked() || isBaseUnit(unit)
                      }
                      onInput={(event) =>
                        updateUnit(
                          index(),
                          "barcode",
                          event.currentTarget.value,
                        )
                      }
                    />
                  </label>
                  <Show when={!readOnly}>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label="Hapus satuan"
                      disabled={unitEditorLocked()}
                      onClick={() => removeUnit(index())}
                    >
                      <Trash2 size={15} />
                    </Button>
                  </Show>
                </div>
              )}
            </For>
            <Show when={errors().units}>
              <p class="text-xs font-semibold text-danger">{errors().units}</p>
            </Show>
          </div>
        </div>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Ambang stok gudang">
            <Input
              type="number"
              value={form().minStock}
              disabled={readOnly}
              onInput={(event) => update("minStock", event.currentTarget.value)}
            />
          </Field>
          <Field label="Ambang stok area toko">
            <Input
              type="number"
              value={form().minStoreStock}
              disabled={readOnly}
              onInput={(event) =>
                update("minStoreStock", event.currentTarget.value)
              }
            />
          </Field>
        </div>

        <Show when={props.product}>
          <div class="flex flex-wrap items-center gap-2 rounded-[6px] border border-line bg-subtle p-3 text-xs text-ink-secondary">
            <Badge tone="primary">Gudang {props.product?.warehouseStock}</Badge>
            <Badge tone="info">Toko {props.product?.storeStock}</Badge>
            <span class="text-ink-muted">
              Perubahan stok hanya melalui pembelian, mutasi, opname, atau
              penjualan.
            </span>
          </div>
          <Field
            label="Catatan internal"
            hint={mockMode ? undefined : "Catatan tidak disimpan server API."}
          >
            <Textarea placeholder="Opsional" disabled />
          </Field>
        </Show>
      </div>
    </Modal>
  );
}
