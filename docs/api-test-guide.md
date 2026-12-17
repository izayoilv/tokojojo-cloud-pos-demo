# Panduan API Test Showcase

## 1. Tujuan

Script ini memverifikasi API secara end-to-end dengan dua profil klien, **web** dan **Android**, termasuk operasi GraphQL, aturan role, biaya null, replay, keamanan dasar, dan halaman `/altair`. Script tidak menguji UI, perangkat Android fisik, atau deployment nyata.

## 2. Prasyarat

Node 26+, pnpm 12+, dan Podman dengan image `docker.io/library/postgres:19`. Tidak perlu mengisi secret; script memakai kredensial seed development yang sudah terdokumentasi untuk container lokal.

## 3. Cara menjalankan

Dari root repo:

```bash
node scripts/api-test/runner.mjs --spawn --showcase
node scripts/api-test/runner.mjs --spawn --client web
node scripts/api-test/runner.mjs --spawn --client android
node scripts/api-test/runner.mjs --spawn --client all
```

Untuk API yang sudah berjalan lokal (mode read-only tanpa login; tidak ada akun seed yang dipakai, tidak ada session yang dibuat/dicabut, dan tidak ada mutasi):

```bash
node scripts/api-test/runner.mjs --base-url http://127.0.0.1:3000 --client all
```

Mode read-only hanya menjalankan health check, introspeksi/probe anonim, error anonim, dan cek HTTP/Altair tanpa autentikasi. Semua flow terautentikasi (web/Android, role matrix, login/logout HTTP, dan error terautentikasi) ditandai NOT APPLICABLE dengan alasan jelas.

`--spawn` membuat PostgreSQL dan API sementara, menjalankan migrasi + seed, lalu membersihkan container, volume, proses group API, dan port saat selesai atau saat menerima SIGINT/SIGTERM. Cleanup hanya dianggap sukses jika `podman container exists` / `podman volume exists` mengonfirmasi resource sudah tidak ada (exit code 1); kegagalan probe atau resource yang tersisa membuat exit code non-zero. `--showcase` hanya menampilkan ringkasan area dan verdict akhir.

`localhost:3000` tidak dianggap throwaway. Untuk mengizinkan login dan mutasi pada API throwaway yang sudah berjalan, gunakan opt-in eksplisit `--allow-throwaway-mutations`; script akan mencetak peringatan terang. Contoh:

```bash
node scripts/api-test/runner.mjs --base-url http://127.0.0.1:3000 --allow-throwaway-mutations --client all
```

Mutasi (pengaturan, shift, penjualan, user, device Android, dan operasi tulis lain) hanya berjalan dengan `--spawn` atau `--allow-throwaway-mutations`. Saat mutasi diaktifkan, script login sebagai akun seed; setelah login, script hanya me-revoke session yang dibuatnya sendiri.

## 4. Cara membaca hasil

- **PASS**: perilaku sesuai kontrak.
- **FAIL**: perilaku tidak sesuai; lihat detail dan `report.md`.
- **NOT APPLICABLE**: tidak dijalankan pada profil ini atau hanya untuk Tauri; alasannya tertulis.
- Tabel **Operation coverage** harus berisi semua operasi dari `packages/graphql/schema.graphql` (saat ini 87 operasi, termasuk `posUsers`). Jika ada yang hilang, `coverage.operations` FAIL.
- Tabel **Role matrix** menunjukkan role yang diizinkan dan hasil probe `FORBIDDEN`.
- Tabel **Error codes** menunjukkan kode yang berhasil dipicu atau alasannya tidak dapat dipicu.
- Exit code `0` hanya jika tidak ada FAIL dan coverage lengkap. Selama issue #81 masih open, `--spawn --showcase` diharapkan exit 1 dengan **hanya** `http.get-graphql` yang FAIL karena `GET /graphql` masih dieksekusi Yoga; FAIL lain tetap harus diperbaiki. Setelah #81 selesai, hasilnya harus exit 0 tanpa FAIL.

## 5. Demo showcase (5 menit)

1. Jalankan `node scripts/api-test/runner.mjs --spawn --showcase`. Selama #81 masih open, tunjukkan bahwa exit 1 hanya berasal dari `http.get-graphql` yang memang dicatat sebagai known gap; jika semua temuan sudah selesai, verdict-nya `ALL API TESTS PASSED`.
2. Buka `http://127.0.0.1:<port>/altair/` dari log/report; jalankan query `{ me { id role } }` setelah login web.
3. Jalankan satu query role berbeda (mis. CASHIER) dan tunjukkan `FORBIDDEN` untuk `payables`.
4. Tunjukkan `avgCost` CASHIER bernilai `null` dan `avgCost` OWNER/WAREHOUSE bernilai angka.
5. Tunjukkan satu mutation replay dengan `clientRequestId` yang sama dan hasil yang sama.

## 6. Menambah test untuk operasi baru

Tambahkan test operation di `scripts/api-test/tests/` dan daftarkan lewat `ctx.covered.add("<namaOperasi>")` hanya setelah happy-path PASS. Coverage check akan FAIL sampai operasi baru muncul di report.

## 7. Troubleshooting

- **Port terpakai**: hentikan proses lama atau gunakan `--base-url` lain; `--spawn` memilih port acak.
- **Container tertinggal**: `podman ps -a`, lalu hapus container/volume `tokojojo-showcase-*`; script normalnya membersihkan sendiri.
- **DB tidak siap**: periksa `scripts/api-test/out/<timestamp>/api.log`; hapus volume sisa lalu ulangi.
- **401/INVALID_SIGNATURE Android**: pastikan device di-approve dan nonce tidak dipakai ulang.
- **CORS**: origin web development adalah `http://localhost:5173`; gunakan `CORS_ORIGINS` bila berbeda.

## 8. Batasan yang diketahui

UI, perangkat fisik, deployment/HTTPS nyata, dan perilaku Tauri offline tidak dicakup. Keputusan owner untuk cakupan piutang CASHIER (own-shift) sudah diterapkan di #58, dan kebijakan kunci perangkat Android (StrongBox/TEE dengan fallback `KEYSTORE_SOFTWARE`) sudah diterapkan di #43. Untuk `validation.unitCost-zero`: sejak #84 API menolak `unitCost` non-positif (`apps/api/src/purchasing/service.ts:392`, pesan `unitCost harus rupiah bulat lebih dari 0.`); PASS hanya bila respons HTTP 200 dan berisi error `VALIDATION_FAILED` dengan pesan tentang `unitCost` untuk `unitCost: "0"`, FAIL bila API menerima `unitCost: "0"` tanpa error, status bukan HTTP 200, atau error tidak memiliki code `VALIDATION_FAILED`/pesan tidak menyebut `unitCost`/respons tidak terduga. Metadata audit login gagal yang masih dapat memuat username mentah dilacak di #79.

## Known API gaps

- `GET /graphql` saat ini dieksekusi oleh Yoga dan membalas HTTP 200 (`{"data":{"__typename":"Query"}}`). Script menolak 200 tersebut; `http.get-graphql` akan FAIL dan `--spawn --showcase` diharapkan berakhir dengan exit 1 sampai API menolak eksekusi GET di `/graphql` (#81).
- `product(id: ...)` untuk produk yang tidak ada mengembalikan `null` tanpa error code `NOT_FOUND`; `errors.NOT_FOUND` ditandai NOT APPLICABLE dengan alasan "API returns null for a missing product (no NOT_FOUND code)" dan akan menjadi PASS bila API mulai mengembalikan `NOT_FOUND`.
- `createSaleReturn` dengan refund CASH memerlukan shift OPEN milik aktor, sedangkan CASHIER tidak memiliki izin `sales:return`; showcase membuka shift OWNER singkat sebelum retur dan menutupnya sesudahnya (hanya saat mutasi aktif).

## 9. Daftar ID test

- `op.<operation>`: happy path operasi GraphQL.
- `unauth.<operation>`: operasi tanpa sesi harus `UNAUTHENTICATED`.
- `role.<operation>.<ROLE>`: probe role terlarang harus `FORBIDDEN`.
- `errors.<CODE>`: kode galat terdokumentasi berhasil dipicu.
- `http.*`, `altair.*`, `auth.*`: keamanan, session, dan halaman Altair.
- `coverage.operations`: semua operasi SDL muncul di report.

## Checklist showcase

- [ ] `--spawn --showcase` selesai dengan exit code 0 setelah #81 diperbaiki; selama #81 masih open, exit 1 dengan hanya `http.get-graphql` FAIL adalah hasil yang diharapkan.
- [ ] Tabel coverage tidak punya FAIL.
- [ ] Role matrix dan error-code table ditunjukkan.
- [ ] `/altair/` terbuka dan query contoh berjalan.
- [ ] Tidak ada container/volume/port tersisa.
