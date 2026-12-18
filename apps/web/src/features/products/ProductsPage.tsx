import { useLocation } from "@solidjs/router";
import { createQuery, useQueryClient } from "@tanstack/solid-query";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorState,
  Modal,
  PageHeader,
  Pagination,
  Panel,
  SearchInput,
  Select,
  Table,
  TableSkeleton,
  TableWrap,
  Td,
  Th,
  useToast,
} from "@tokojojo/ui";
import { Download, PackagePlus, Pencil } from "lucide-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  Show,
} from "solid-js";

import { useAuth } from "../../app/auth";
import { can } from "../../app/permissions";
import { canViewCost } from "../../app/rbac";
import { invalidateMutation } from "../../data/mutations";
import { queryKeys } from "../../data/queryKeys";
import { repository } from "../../data/repository";
import type { Product } from "../../data/types";
import {
  baseUnit,
  baseUnitCost,
  baseUnitPrice,
  productUnits,
  stockStatus,
} from "../../lib/calc";
import { formatRupiah } from "../../lib/format";
import { CategoryManagerModal } from "./CategoryManagerModal";
import { downloadCsv, productsToCsv } from "./productCsv";
import {
  matchesLocationFilter,
  type ProductLocationFilter,
} from "./productFilters";
import { ProductFormModal } from "./ProductFormModal";

const statusLabel = {
  AMAN: "Aman",
  MENIPIS: "Menipis",
  HABIS: "Habis",
} as const;

export function ProductsPage() {
  const auth = useAuth();
  const toast = useToast();
  const location = useLocation();
  const queryClient = useQueryClient();
  const queryParam = () =>
    typeof location.query.q === "string" ? location.query.q : "";

  const [search, setSearch] = createSignal(queryParam());
  const [category, setCategory] = createSignal("");
  const [status, setStatus] = createSignal("SEMUA");
  const [locationFilter, setLocationFilter] =
    createSignal<ProductLocationFilter>("SEMUA");
  const [page, setPage] = createSignal(1);
  const [showArchived, setShowArchived] = createSignal(false);
  const [archiveConfirm, setArchiveConfirm] = createSignal(false);
  const [archiving, setArchiving] = createSignal(false);
  const [restoring, setRestoring] = createSignal<ReadonlySet<string>>(
    new Set(),
  );
  const [selected, setSelected] = createSignal<string[]>([]);
  const [editing, setEditing] = createSignal<{
    product: Product | null;
  } | null>(null);
  const [categoryManagerOpen, setCategoryManagerOpen] = createSignal(false);

  createEffect(
    on(queryParam, (value) => {
      setSearch(value);
      setPage(1);
    }),
  );

  const productsQuery = createQuery(() => ({
    queryKey: queryKeys.products(auth.user()?.id),
    queryFn: () => repository.listProducts(),
    enabled: can(auth.user()?.role, "catalog:read"),
  }));
  const categoriesQuery = createQuery(() => ({
    queryKey: queryKeys.categories(auth.user()?.id),
    queryFn: () => repository.listCategories(),
    enabled: can(auth.user()?.role, "catalog:read"),
  }));

  const products = () => productsQuery.data ?? [];
  const activeCount = () =>
    products().filter((product) => product.active).length;
  const archivedCount = () =>
    products().filter((product) => !product.active).length;
  const categories = createMemo(() => [
    ...new Set([
      ...(categoriesQuery.data ?? []),
      ...products().map((product) => product.category),
    ]),
  ]);
  createEffect(() => {
    if (category() && !categories().includes(category())) {
      setCategory("");
      setPage(1);
    }
  });
  const canEdit = () =>
    auth.user()?.role === "OWNER" || auth.user()?.role === "ADMIN";
  const canSeeCost = () => {
    const role = auth.user()?.role;
    return role ? canViewCost(role) : false;
  };

  const filtered = createMemo(() => {
    const needle = search().trim().toLowerCase();
    return products().filter((product) => {
      const matchesSearch =
        !needle ||
        product.name.toLowerCase().includes(needle) ||
        product.sku.toLowerCase().includes(needle) ||
        product.barcode.includes(needle) ||
        productUnits(product).some((unit) => unit.barcode.includes(needle));
      const matchesCategory =
        category() === "" || product.category === category();
      const matchesStatus =
        status() === "SEMUA" || stockStatus(product) === status();
      const matchesLocation = matchesLocationFilter(product, locationFilter());
      const matchesArchive = product.active || showArchived();
      return (
        matchesSearch &&
        matchesCategory &&
        matchesStatus &&
        matchesLocation &&
        matchesArchive
      );
    });
  });

  createEffect(() => {
    const activeIds = new Set(
      products()
        .filter((product) => product.active)
        .map((product) => product.id),
    );
    setSelected((current) => {
      const next = current.filter((id) => activeIds.has(id));
      return next.length === current.length ? current : next;
    });
  });

  const pageSize = 8;
  const paged = createMemo(() =>
    filtered().slice((page() - 1) * pageSize, page() * pageSize),
  );
  const selectable = () => paged().filter((product) => product.active);
  const allSelected = () =>
    selectable().length > 0 &&
    selectable().every((product) => selected().includes(product.id));

  const toggleAll = (checked: boolean) => {
    setSelected((current) =>
      checked
        ? [
            ...new Set([
              ...current,
              ...selectable().map((product) => product.id),
            ]),
          ]
        : current.filter(
            (id) => !selectable().some((product) => product.id === id),
          ),
    );
  };

  const reset = () => {
    setSearch("");
    setCategory("");
    setStatus("SEMUA");
    setLocationFilter("SEMUA");
    setShowArchived(false);
    setPage(1);
  };

  const exportCsv = () => {
    downloadCsv(
      `produk-tokojojo-${new Date().toISOString().slice(0, 10)}.csv`,
      productsToCsv(filtered(), { includeCost: canSeeCost() }),
    );
    toast.notify(`Ekspor CSV: ${filtered().length} produk diunduh.`);
  };

  const archiveSelected = async () => {
    if (archiving()) return;
    const activeIds = new Set(
      products()
        .filter((product) => product.active)
        .map((product) => product.id),
    );
    const ids = selected().filter((id) => activeIds.has(id));
    if (ids.length === 0) {
      setArchiveConfirm(false);
      return;
    }
    setArchiving(true);
    try {
      const results = await Promise.allSettled(
        ids.map((id) => repository.setProductActive(id, false)),
      );
      const failedIds = ids.filter(
        (_, index) => results[index]?.status === "rejected",
      );
      const succeeded = ids.length - failedIds.length;
      await invalidateMutation(
        queryClient,
        auth.user()?.id,
        "setProductActive",
      );
      setArchiveConfirm(false);
      if (failedIds.length === 0) {
        setSelected([]);
        toast.notify("Produk terpilih diarsipkan.", "warning");
        return;
      }
      const failedNames = products()
        .filter((product) => failedIds.includes(product.id))
        .map((product) => product.name);
      setSelected(failedIds);
      toast.notify(
        succeeded > 0
          ? `${succeeded} produk diarsipkan; ${failedIds.length} gagal: ${failedNames.join(", ") || `${failedIds.length} produk`}.`
          : `Gagal mengarsipkan ${failedIds.length} produk: ${failedNames.join(", ") || `${failedIds.length} produk`}.`,
        succeeded > 0 ? "warning" : "danger",
      );
    } finally {
      setArchiving(false);
    }
  };

  const restoreProduct = async (id: string) => {
    if (restoring().has(id)) return;
    setRestoring((current) => new Set(current).add(id));
    try {
      await repository.setProductActive(id, true);
      await invalidateMutation(
        queryClient,
        auth.user()?.id,
        "setProductActive",
      );
      toast.notify("Produk dipulihkan.");
    } catch (caught) {
      await invalidateMutation(
        queryClient,
        auth.user()?.id,
        "setProductActive",
      );
      toast.notify(
        caught instanceof Error
          ? `Gagal memulihkan produk: ${caught.message}`
          : "Gagal memulihkan produk.",
        "danger",
      );
    } finally {
      setRestoring((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <>
      <PageHeader
        eyebrow="Katalog barang — multi-satuan dan harga jual"
        title={`Master Produk (${activeCount()} aktif${
          archivedCount() > 0 ? ` · ${archivedCount()} arsip` : ""
        })`}
        subtitle="Satuan dasar ditampilkan; produk multi-satuan menampilkan jumlah satuan."
        actions={
          <>
            <Button size="sm" onClick={exportCsv}>
              <Download size={14} /> Ekspor CSV
            </Button>
            <Show when={canEdit()}>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setCategoryManagerOpen(true)}
              >
                Kelola Kategori
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => setEditing({ product: null })}
              >
                <PackagePlus size={14} /> Tambah Produk
              </Button>
            </Show>
          </>
        }
      />

      <Panel>
        <div class="border-b border-line p-4">
          <div class="grid grid-cols-1 items-end gap-3 sm:grid-cols-2 xl:grid-cols-[1.5fr_1fr_1fr_1fr_auto]">
            <div class="flex flex-col gap-1.5">
              <span class="text-xs font-semibold text-ink-secondary">Cari</span>
              <SearchInput
                aria-label="Cari produk"
                placeholder="Nama, SKU, barcode"
                value={search()}
                onInput={(event) => {
                  setSearch(event.currentTarget.value);
                  setPage(1);
                }}
              />
            </div>
            <div class="flex flex-col gap-1.5">
              <span class="text-xs font-semibold text-ink-secondary">
                Kategori
              </span>
              <Select
                aria-label="Kategori"
                value={category()}
                onChange={(event) => {
                  setCategory(event.currentTarget.value);
                  setPage(1);
                }}
              >
                <option value="">Semua</option>
                <For each={categories()}>
                  {(item) => <option value={item}>{item}</option>}
                </For>
              </Select>
            </div>
            <div class="flex flex-col gap-1.5">
              <span class="text-xs font-semibold text-ink-secondary">
                Status
              </span>
              <Select
                aria-label="Status"
                value={status()}
                onChange={(event) => {
                  setStatus(event.currentTarget.value);
                  setPage(1);
                }}
              >
                <option value="SEMUA">Semua</option>
                <option value="AMAN">Aman</option>
                <option value="MENIPIS">Menipis</option>
                <option value="HABIS">Habis</option>
              </Select>
            </div>
            <div class="flex flex-col gap-1.5">
              <span class="text-xs font-semibold text-ink-secondary">
                Lokasi
              </span>
              <Select
                aria-label="Lokasi"
                value={locationFilter()}
                onChange={(event) => {
                  setLocationFilter(
                    event.currentTarget.value as ProductLocationFilter,
                  );
                  setPage(1);
                }}
              >
                <option value="SEMUA">Semua</option>
                <option value="GUDANG">Gudang belakang</option>
                <option value="TOKO">Area toko</option>
              </Select>
            </div>
            <Button size="sm" variant="ghost" onClick={reset}>
              Reset
            </Button>
          </div>
          <div class="mt-3 flex flex-wrap items-center gap-3">
            <Checkbox
              label="Tampilkan arsip"
              checked={showArchived()}
              onChange={setShowArchived}
            />
            <span class="text-xs text-ink-muted">
              Termasuk produk yang sudah diarsipkan.
            </span>
          </div>
          <Show when={selected().length > 0 && canEdit()}>
            <div class="mt-3 flex items-center gap-2 rounded-[6px] bg-primary-soft px-3 py-2 text-sm text-primary">
              <b>{selected().length} produk dipilih</b>
              <Button
                size="sm"
                variant="soft-danger"
                class="ml-auto"
                disabled={archiving()}
                onClick={() => setArchiveConfirm(true)}
              >
                Arsipkan
              </Button>
            </div>
          </Show>
        </div>

        <Show
          when={!productsQuery.isError}
          fallback={
            <ErrorState
              message="Katalog produk tidak dapat dimuat."
              onRetry={() => void productsQuery.refetch()}
            />
          }
        >
          <Show
            when={!productsQuery.isPending}
            fallback={<TableSkeleton rows={8} cols={6} />}
          >
            <Show
              when={paged().length > 0}
              fallback={
                <EmptyState
                  title="Tidak ada produk cocok"
                  description="Ubah kata kunci atau filter produk."
                  action={
                    <Button size="sm" onClick={reset}>
                      Reset filter
                    </Button>
                  }
                />
              }
            >
              <TableWrap>
                <Table class="min-w-[1120px]">
                  <thead>
                    <tr>
                      <Th class="w-10">
                        <Checkbox
                          label="Pilih semua"
                          showLabel={false}
                          checked={allSelected()}
                          onChange={toggleAll}
                        />
                      </Th>
                      <Th>SKU</Th>
                      <Th>Produk</Th>
                      <Th>Kategori</Th>
                      <Th>Satuan</Th>
                      <Show when={canSeeCost()}>
                        <Th align="right">HPP</Th>
                      </Show>
                      <Th align="right">Harga</Th>
                      <Th align="right">Gudang</Th>
                      <Th align="right">Toko</Th>
                      <Th>Status</Th>
                      <Th align="center">Aksi</Th>
                    </tr>
                  </thead>
                  <tbody>
                    <For each={paged()}>
                      {(product) => (
                        <tr class="hover:bg-hover">
                          <Td>
                            <Checkbox
                              label={`Pilih ${product.name}`}
                              showLabel={false}
                              checked={selected().includes(product.id)}
                              disabled={!product.active}
                              onChange={(checked) =>
                                setSelected((current) =>
                                  checked
                                    ? [...current, product.id]
                                    : current.filter((id) => id !== product.id),
                                )
                              }
                            />
                          </Td>
                          <Td class="font-mono text-xs whitespace-nowrap">
                            {product.sku}
                          </Td>
                          <Td>
                            <b class="block max-w-[260px] truncate text-ink">
                              {product.name}
                            </b>
                            <span class="font-mono text-xs text-ink-muted">
                              {baseUnit(product).barcode}
                            </span>
                          </Td>
                          <Td>{product.category}</Td>
                          <Td>
                            {baseUnit(product).name}
                            <Show when={productUnits(product).length > 1}>
                              <Badge tone="neutral" class="ml-1">
                                {productUnits(product).length} satuan
                              </Badge>
                            </Show>
                          </Td>
                          <Show when={canSeeCost()}>
                            <Td align="right">
                              {baseUnitCost(product) === null
                                ? "—"
                                : formatRupiah(baseUnitCost(product)!)}
                            </Td>
                          </Show>
                          <Td align="right">
                            <b>{formatRupiah(baseUnitPrice(product))}</b>
                          </Td>
                          <Td align="right">{product.warehouseStock}</Td>
                          <Td align="right">{product.storeStock}</Td>
                          <Td>
                            <Show
                              when={product.active}
                              fallback={
                                <Badge tone="neutral">Diarsipkan</Badge>
                              }
                            >
                              <Badge
                                tone={
                                  stockStatus(product) === "HABIS"
                                    ? "danger"
                                    : stockStatus(product) === "MENIPIS"
                                      ? "warning"
                                      : "success"
                                }
                              >
                                {statusLabel[stockStatus(product)]}
                              </Badge>
                            </Show>
                          </Td>
                          <Td align="center">
                            <Show
                              when={!product.active && canEdit()}
                              fallback={
                                <Button
                                  size="sm"
                                  onClick={() => setEditing({ product })}
                                >
                                  <Pencil size={13} />
                                  {canEdit() ? "Edit" : "Lihat"}
                                </Button>
                              }
                            >
                              <Button
                                size="sm"
                                variant="secondary"
                                loading={restoring().has(product.id)}
                                disabled={restoring().has(product.id)}
                                onClick={() => void restoreProduct(product.id)}
                              >
                                Pulihkan
                              </Button>
                            </Show>
                          </Td>
                        </tr>
                      )}
                    </For>
                  </tbody>
                </Table>
              </TableWrap>
              <Pagination
                page={page()}
                pageSize={pageSize}
                total={filtered().length}
                onPage={setPage}
              />
            </Show>
          </Show>
        </Show>
      </Panel>

      <Modal
        open={archiveConfirm()}
        onOpenChange={(open) => !open && setArchiveConfirm(false)}
        title="Arsipkan produk?"
        description={`${selected().length} produk akan disembunyikan dari katalog aktif.`}
        footer={
          <>
            <Button onClick={() => setArchiveConfirm(false)}>Batal</Button>
            <Button
              variant="soft-danger"
              loading={archiving()}
              disabled={archiving()}
              onClick={() => void archiveSelected()}
            >
              Arsipkan
            </Button>
          </>
        }
      >
        <p class="text-sm text-ink-secondary">
          Produk yang diarsipkan tetap tersimpan dan dapat dipulihkan lewat
          filter “Tampilkan arsip”.
        </p>
      </Modal>

      <Show when={editing()}>
        {(entry) => (
          <ProductFormModal
            product={entry().product}
            categories={categories()}
            canEdit={canEdit()}
            canViewCost={canSeeCost()}
            onClose={() => setEditing(null)}
            onManageCategories={() => {
              setEditing(null);
              setCategoryManagerOpen(true);
            }}
            onSaved={() => {
              const savedProduct = editing()?.product;
              void invalidateMutation(
                queryClient,
                auth.user()?.id,
                savedProduct ? "updateProduct" : "createProduct",
              );
            }}
          />
        )}
      </Show>

      <CategoryManagerModal
        open={categoryManagerOpen()}
        categories={categories()}
        onClose={() => setCategoryManagerOpen(false)}
      />
    </>
  );
}
