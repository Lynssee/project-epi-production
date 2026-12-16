// src/lib/barangAktif.ts
// F6 rencana docs/rencana-opname-cutoff-gabung-barang.md: barang NONAKTIF (Cutoff Opname, ERP) dan
// MERGED (Gabung Identitas, ERP) disembunyikan dari pemilih barang untuk transaksi baru
// (Pengajuan, SJ manual, SJI, kas kecil, katalog GA, harga). Pencarian riwayat/laporan tidak
// memakai filter ini.
//
// Alur hitung fisik (opname kiosk, Stock Lapangan opname/masuk) SENGAJA tetap menampilkan barang
// nonaktif — justru dari situ barang aktif lagi (aktifkanBilaCutoff). Di sana cukup FILTER_BUKAN_MERGED.
// Dipakai di server & klien (tanpa import server-only).

/** Barang hasil gabung (loser) — status 'merged'. Mayoritas barang status-nya null, jadi wajib _or. */
export const FILTER_BUKAN_MERGED = Object.freeze({
	_or: [{ status: { _null: true } }, { status: { _neq: 'merged' } }]
});

/** Barang yang boleh dipilih untuk transaksi baru. `is_aktif` NOT NULL (default true). */
export const FILTER_BARANG_AKTIF = Object.freeze({
	_and: [{ is_aktif: { _eq: true } }, FILTER_BUKAN_MERGED]
});

type Filter = Record<string, unknown>;

/** Gabungkan filter pencarian dengan syarat barang aktif (AND). */
export function denganBarangAktif(filter?: Filter | null): Filter {
	return filter && Object.keys(filter).length ? { _and: [filter, FILTER_BARANG_AKTIF] } : FILTER_BARANG_AKTIF;
}

/** Gabungkan filter pencarian dengan syarat bukan barang merged (AND). */
export function denganBukanMerged(filter?: Filter | null): Filter {
	return filter && Object.keys(filter).length ? { _and: [filter, FILTER_BUKAN_MERGED] } : FILTER_BUKAN_MERGED;
}

/**
 * Akhiran query-string gaya bracket untuk URL yang memakai `filter[kolom][op]=...` atau
 * `filter[_or][..]`. Kunci tingkat atas filter Directus digabung AND. JANGAN dipakai bila URL
 * sudah memakai `filter[_and]` atau `filter=<JSON>` — pakai denganBarangAktif().
 */
export const QS_BARANG_AKTIF =
	'&filter[_and][0][is_aktif][_eq]=true' +
	'&filter[_and][1][_or][0][status][_null]=true' +
	'&filter[_and][1][_or][1][status][_neq]=merged';
