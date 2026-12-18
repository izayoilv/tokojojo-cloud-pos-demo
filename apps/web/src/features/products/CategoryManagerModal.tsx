import { useQueryClient } from "@tanstack/solid-query";
import { Button, Field, Input, Modal, useToast } from "@tokojojo/ui";
import { createSignal, For, Show } from "solid-js";

import { useAuth } from "../../app/auth";
import { AppError } from "../../data/graphql/errors";
import { invalidateMutation, isUnknownOutcome } from "../../data/mutations";
import { repository } from "../../data/repository";

export function CategoryManagerModal(props: {
  open: boolean;
  categories: string[];
  onClose: () => void;
}) {
  const auth = useAuth();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [newName, setNewName] = createSignal("");
  const [selectedCategory, setSelectedCategory] = createSignal("");
  const [creating, setCreating] = createSignal(false);
  const [renameTarget, setRenameTarget] = createSignal("");
  const [renameValue, setRenameValue] = createSignal("");
  const [renaming, setRenaming] = createSignal(false);

  const close = () => {
    setNewName("");
    setSelectedCategory("");
    setRenameTarget("");
    setRenameValue("");
    props.onClose();
  };

  const create = async () => {
    if (creating() || renaming()) return;
    const trimmed = newName().trim();
    if (!trimmed) {
      toast.notify("Nama kategori wajib diisi.", "danger");
      return;
    }
    const existing = props.categories.find(
      (category) => category.trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (existing) {
      setSelectedCategory(existing);
      setNewName("");
      toast.notify("Kategori sudah ada.", "danger");
      return;
    }
    setCreating(true);
    try {
      const created = await repository.createCategory(trimmed);
      await invalidateMutation(queryClient, auth.user()?.id, "createCategory");
      setNewName("");
      setSelectedCategory(created);
      toast.notify(`Kategori ${created} ditambahkan.`);
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          "createCategory",
        );
      }
      if (caught instanceof AppError && caught.code === "CONFLICT") {
        const duplicate = props.categories.find(
          (category) => category.trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (duplicate) setSelectedCategory(duplicate);
        setNewName("");
        toast.notify("Kategori sudah ada.", "danger");
      } else {
        toast.notify(
          caught instanceof Error
            ? caught.message
            : "Kategori gagal ditambahkan.",
          "danger",
        );
      }
    } finally {
      setCreating(false);
    }
  };

  const startRename = (category: string) => {
    setRenameTarget(category);
    setRenameValue(category);
  };

  const cancelRename = () => {
    setRenameTarget("");
    setRenameValue("");
  };

  const rename = async () => {
    const current = renameTarget();
    if (creating() || renaming() || !current) return;
    const next = renameValue().trim();
    if (!next) {
      toast.notify("Nama kategori wajib diisi.", "danger");
      return;
    }
    if (next === current) {
      cancelRename();
      return;
    }
    setRenaming(true);
    try {
      const updated = await repository.renameCategory(current, next);
      await invalidateMutation(queryClient, auth.user()?.id, "updateCategory");
      cancelRename();
      toast.notify(`Kategori diubah menjadi ${updated}.`);
    } catch (caught) {
      if (isUnknownOutcome(caught)) {
        await invalidateMutation(
          queryClient,
          auth.user()?.id,
          "updateCategory",
        );
      }
      toast.notify(
        caught instanceof Error ? caught.message : "Kategori gagal diubah.",
        "danger",
      );
    } finally {
      setRenaming(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title="Kelola Kategori"
      description="Tambah kategori baru atau ganti nama kategori yang sudah ada."
      footer={<Button onClick={close}>Tutup</Button>}
    >
      <div class="space-y-4">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-end">
          <Field label="Nama kategori baru" class="flex-1">
            <Input
              placeholder="Mis. Minuman"
              value={newName()}
              disabled={creating() || renaming()}
              onInput={(event) => setNewName(event.currentTarget.value)}
            />
          </Field>
          <Button
            variant="primary"
            loading={creating()}
            disabled={creating() || renaming()}
            onClick={() => void create()}
          >
            Tambah kategori
          </Button>
        </div>
        <div class="rounded-[8px] border border-line">
          <div class="border-b border-line px-3 py-2">
            <h3 class="text-sm font-bold text-ink">Kategori tersimpan</h3>
            <p class="text-xs text-ink-muted">
              Ganti nama akan memperbarui produk yang memakai kategori tersebut.
            </p>
          </div>
          <Show
            when={props.categories.length > 0}
            fallback={
              <p class="p-3 text-sm text-ink-secondary">
                Belum ada kategori tersimpan.
              </p>
            }
          >
            <ul class="divide-y divide-line">
              <For each={props.categories}>
                {(category) => (
                  <li
                    class={`flex flex-col gap-2 p-3 sm:flex-row sm:items-center ${
                      selectedCategory() === category ? "bg-subtle" : ""
                    }`}
                    data-selected={
                      selectedCategory() === category ? "true" : undefined
                    }
                  >
                    <Show
                      when={renameTarget() === category}
                      fallback={
                        <>
                          <span class="flex-1 text-sm font-medium text-ink">
                            {category}
                          </span>
                          <Show when={selectedCategory() === category}>
                            <span class="text-xs font-semibold text-primary">
                              Dipilih
                            </span>
                          </Show>
                          <Button
                            size="sm"
                            variant="secondary"
                            aria-label={`Ubah nama ${category}`}
                            disabled={renaming() || creating()}
                            onClick={() => startRename(category)}
                          >
                            Ubah nama
                          </Button>
                        </>
                      }
                    >
                      <Input
                        class="flex-1"
                        aria-label={`Nama baru untuk ${category}`}
                        value={renameValue()}
                        disabled={renaming() || creating()}
                        onInput={(event) =>
                          setRenameValue(event.currentTarget.value)
                        }
                      />
                      <div class="flex gap-2">
                        <Button
                          size="sm"
                          variant="primary"
                          loading={renaming()}
                          disabled={renaming() || creating()}
                          onClick={() => void rename()}
                        >
                          Simpan nama
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={renaming() || creating()}
                          onClick={cancelRename}
                        >
                          Batal
                        </Button>
                      </div>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
