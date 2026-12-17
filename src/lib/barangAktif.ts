// src/lib/barangAktif.ts
// Filter barang aktif untuk pemilih transaksi baru (menyembunyikan barang NONAKTIF & hasil
// gabung/MERGED dari dropdown pencarian Packing List). Tanpa import server-only.
// Diambil dari project-epi-production commit 78716746d (selaras dengan erp-epi-production/src/lib/inventory/barangAktif.js).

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
 * `filter[_or][..]`. JANGAN dipakai bila URL sudah memakai `filter[_and]` atau `filter=<JSON>`.
 */
export const QS_BARANG_AKTIF =
	'&filter[_and][0][is_aktif][_eq]=true' +
	'&filter[_and][1][_or][0][status][_null]=true' +
	'&filter[_and][1][_or][1][status][_neq]=merged';

