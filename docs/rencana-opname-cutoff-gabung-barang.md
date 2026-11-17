# Rencana: Cutoff Opname Kiosk, Catatan Rak, Gabung Identitas Barang

Disusun 17 Nov 2026. Status: **planning, belum dieksekusi.**
Lingkup: Dashboard Lapangan (repo ini, kiosk) + Dashboard Admin (`erp-epi`, `/inventory`) + Directus bersama.

## 1. Kondisi saat ini (hasil cek data 17 Nov)

### Opname kiosk 16 Nov
- Semua lewat jalur langsung (tidak ada `stock_opname_session`).
- Terdeteksi **1.118 / 5.940** barang, dari tiga sumber:
  - `stock_transactions` dengan `category_transaction=OPNAME_ADJ` dan `source` berawalan `field:`: 954 barang.
  - `TRANSFER-RAK-IN/OUT` dengan `reference_type=ALOKASI_OPNAME`: 578 barang (tumpang tindih dengan di atas).
  - Hanya `identitas_barang.last_stock_update`: 10 barang.
- Dari barang yang tidak ikut opname: 1.631 masih punya stok > 0, 971 punya penempatan rak, 261 menunggu verifikasi pendaftaran.
- Barang yang ikut opname dengan hitung fisik 0: 54.
- Opname dilanjutkan 17 Nov (rak A finish good). Rentang cutoff: 16–17 Nov WIB, dan bisa diatur.

### Celah di kode
- Hitungan cocok (selisih 0) tidak menulis apa pun (`submitOpnameKiosk`). Akibatnya catatan operator hilang.
- `last_stock_update` juga ditulis ERP setiap ada mutasi stok, jadi tidak bisa dijadikan penanda opname.
- Catatan operator (misalnya "CUST : TCMP") hanya tertempel di `stock_transactions.notes`. Yang masih bisa diambil: 63 catatan untuk 60 barang.
- `gudang_item_placement.catatan` sudah berisi teks sistem (`seed:identitas_barang.lokasi`, `via layar Stok`), jadi tidak dipakai ulang.
- Tambah Item ke Rak dibatasi 20 hitung fisik per simpan (`TAMBAH_HITUNG_FISIK_MAX`), dan catatannya satu untuk semua barang.
- Pencarian barang (`cariBarangUntukRak`, dll.):
  - hasil dibatasi 25 tanpa "muat lebih" ("foxafloor" cocok dengan 444 barang),
  - kata dicari sebagai satu frasa utuh ("foxafloor white" memberi 0 hasil),
  - hanya mencari di `nama_barang_lengkap` dan `kode_item`.

### Duplikat identitas
- Satu barang di banyak rak **sudah didukung**: `gudang_item_placement`, saldo per rak dari ledger `stock_transactions.gudang_id`, dan rumus `hitungAdjustmentRak` untuk barang di lebih dari satu lokasi.
- Masalahnya data master yang dobel. Contoh: `#15872` dan `#15873` sama-sama "FOXAFLOOR SLW : OX-955 DARK GREEN FCC".
- 182 grup nama persis sama (433 baris), di luar 74 grup aset per unit yang memang harus terpisah.
  - 146 grup stoknya terpecah.
  - 73 grup `unit_size` berbeda.
  - 9 grup satuan berbeda.
- Tool `/rmc/cleanup` (`rmcApi.mergeDuplicateItems`) **jangan dipakai** untuk inventory: tool ini menghapus duplikat, menjumlah `stok_tersedia` yang bertipe varchar, dan tidak memindahkan saldo rak.

## 2. Schema

Semua perubahan bersifat **aditif**. Tidak ada kolom lama yang diubah atau dihapus. `identitas_barang.status` yang lama tidak dipakai untuk aktif/nonaktif karena isinya campur aduk (null/active/completed/merged).

### `identitas_barang`
| Field | Tipe | Keterangan |
|---|---|---|
| `last_opname_at` | timestamp | Penanda khusus opname |
| `last_opname_qty` | float | Hitung fisik terakhir |
| `last_opname_ref` | string | Kode batch, misalnya `OPN-KIOSK-20261116` |
| `is_aktif` | boolean, default `true`, not null | |
| `nonaktif_alasan` | string (dropdown) | `tidak_ikut_opname`, `discontinue`, `manual` |
| `nonaktif_at` | timestamp | |
| `nonaktif_oleh` | string | |
| `merged_into_id` | integer, M2O ke `identitas_barang` | Diisi bersama `status='merged'` (konvensi yang sudah ada) |
| `merged_at` | timestamp | |
| `merged_by` | string | |

### `gudang_item_placement`
| Field | Tipe | Keterangan |
|---|---|---|
| `catatan_opname` | text | Catatan operator per rak, misalnya "CUST : TCMP" |
| `catatan_opname_at` | timestamp | |
| `catatan_opname_oleh` | string | |

### Koleksi baru
- `item_aktivasi_batch`: `kode`, `opname_dari`, `opname_sampai`, `status` (`draft`/`applied`/`rolled_back`), `jumlah_item`, `dibuat_oleh`, `catatan`.
- `item_aktivasi_batch_line`: `batch`, `item_id`, `is_aktif_sebelum`, `stok_saat_itu`, `punya_rak`.
- `item_merge_log`: `kode`, `survivor_id`, `loser_ids` (json), `snapshot` (json: stok per rak, placement, `avg_cost`), `transaksi_refs`, `status` (`applied`/`rolled_back`), `dibuat_oleh`.

### `stock_transactions`
- Kategori baru `MERGE-OUT` dan `MERGE-IN`, dengan `reference_type='MERGE_IDENTITAS'`.
- Cek dulu master kategori transaksi sebelum dipakai.

### `system_settings` (bisa diatur dari UI)
- `kiosk.rak.hitung_fisik_batch_max` (default 20)
- `kiosk.cari_barang.limit` (default 50)
- `inventory.opname.cutoff_dari` dan `inventory.opname.cutoff_sampai`

## 3. Fase

Setiap fase diakhiri satu pertanyaan kunci sebelum lanjut ke fase berikutnya.

| Fase | Repo | Isi |
|---|---|---|
| **F1 Hotfix kiosk** | project-epi | Tambah field `catatan_opname*` dan `last_opname_*`. Semua jalur hitung fisik (adjust, tambah item, barang baru, opname non-rak) menulis catatan dan `last_opname_at`, **termasuk saat selisih 0**. Catatan bisa diisi per barang di Tambah Item. Pencarian per kata (AND) di nama, kode_item, kode_rm, merk, id_equipment, barcode_vendor, dengan limit 50 + "muat lebih" dan barang `merged` disembunyikan; berlaku untuk keempat endpoint pencarian. Batas 20 dipecah otomatis di sisi klien dengan progres. Form Daftar Barang Baru menampilkan barang yang mirip sebelum boleh membuat identitas baru. |
| **F2 Backfill** | skrip | Isi `last_opname_*` dari data 16–17 Nov. Pindahkan 63 catatan dari `stock_transactions.notes` ke `catatan_opname` rak yang sesuai. Ada mode dry-run. |
| **F3 Catatan + rincian per rak** | keduanya | Saat barang dipanggil: total, rincian stok per rak, stok belum teralokasi, dan catatan tiap rak. Di kiosk: kartu rak, hasil cari, opname, Siapkan SJ. Di ERP: detail Master Barang, StockManagement, sel Lokasi, pemilih barang SO/DO/PR. |
| **F4 Gabung Identitas** | erp-epi | Halaman `/inventory/gabung-barang` (lihat §4). Resolver QR barang lama diarahkan ke survivor. Tombol "Laporkan barang kembar" di kiosk. |
| **F5 Cutoff nonaktif** | erp-epi | Dijalankan **setelah F4**. Pratinjau, terapkan per batch (bulk PATCH per 200 barang), rollback. Barang yang terhitung saat opname berikutnya otomatis aktif lagi. |
| **F6 Filter** | keduanya | Barang nonaktif dan merged disembunyikan dari pemilih barang. Laporan dan riwayat tidak berubah. GRN untuk barang nonaktif menampilkan peringatan dan tawaran aktivasi ulang. |
| **F7 n8n (opsional)** | n8n | Ringkasan per batch dan per merge, pengingat barang yang lama belum diopname, laporan mingguan kandidat duplikat. |

### Status F1 (17 Nov 2026)
Kode selesai di branch `feat/kiosk-opname-f1`. Belum di-commit dan belum di-deploy. Field Directus sudah dibuat di produksi (aditif).

- **Modul baru:**
  - `kioskOpnameJejak.ts`: penanda opname dan catatan rak.
  - `kioskCariBarang.ts`: pencarian per kata yang dipakai bersama.
- **Setting baru:** `system_settings.kiosk.cari_barang.limit` (default 50, rentang 10–200), diatur dari UI.
- **Batasan yang diketahui:**
  - Opname dari layar Hitung Stok **tanpa rak** tidak punya tempat untuk menyimpan catatan. Penanda opname barangnya tetap ditulis.
  - Posting sesi opname di ERP (`stock_opname_line`) belum menulis `last_opname_at`. Hitungan dari kiosk yang masuk sesi sudah menandai. Ditangani di F2/F5.
  - Pengecekan "barang mirip" di Daftar Barang Baru bersifat saran di UI. Server tetap hanya menolak nama yang persis sama.

## 4. Gabung Identitas: keputusan

- **Manual per grup, cukup 1 orang** yang punya izin `inventory.merge` (diatur dari UI role). Tidak ada tombol "gabung semua".
- **Tempat:** Dashboard Admin, `/inventory/gabung-barang`, dengan tab **Kandidat**, **Usulan** (laporan dari kiosk), dan **Riwayat** (log + rollback).
- **Pintu masuk:** kartu "Identitas Kembar" di `/inventory/kesehatan-data`, tugas di Inventory Admin To-Do Center, dan laporan "Laporkan barang kembar" dari kiosk (operator hanya melapor, tidak bisa menggabung).
- **Alur:**
  1. Bandingkan barang dalam grup berdampingan.
  2. Centang barang yang memang sama.
  3. Pilih survivor (saran: yang punya `kode_item`, transaksi terbanyak, data terlengkap).
  4. Lihat pratinjau.
  5. Klik Gabung.
- **Aturan:**
  - Barang yang digabungkan (loser) tidak dihapus: `status='merged'` dan `merged_into_id` diisi.
  - Stok dipindah per rak lewat `MERGE-OUT`/`MERGE-IN`, sehingga total stok tidak berubah.
  - `avg_cost` survivor dihitung ulang secara rata-rata tertimbang.
  - Placement dipindah atau disatukan, dan catatan per rak digabung.
- **Gabung ditolak jika:**
  - satuannya berbeda,
  - `stok_terkunci > 0`, atau
  - masih ada PR/PO/SO/SPK terbuka (daftarnya ditampilkan).
- **Monitoring:** `item_merge_log`, kejadian di ItemJourney, dan notifikasi n8n opsional.

## 5. Keputusan yang masih terbuka
1. Waktu deploy F1: input opname terakhir menunggu hotfix live, atau tetap jalan dengan cara sementara (cari pakai satu kata khas, simpan per 20).
2. Barang tidak ikut opname yang stoknya > 0 (1.631). Saran: dikecualikan dari batch pertama dan masuk daftar review.
3. Barang yang ikut opname dengan hitung fisik 0 (54). Saran: tetap aktif.
4. Barang yang menunggu verifikasi pendaftaran (261). Saran: dikecualikan.
