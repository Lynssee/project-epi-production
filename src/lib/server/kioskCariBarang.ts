// src/lib/server/kioskCariBarang.ts
// Filter pencarian barang master (identitas_barang) yang dipakai bersama oleh pencarian kiosk:
// Tambah Item ke Rak, Hitung Stok (Opname), dan Cek Stok lintas rak.
// F1 rencana docs/rencana-opname-cutoff-gabung-barang.md (17 Nov 2026). Dulu tiap endpoint:
//   - mencocokkan ketikan sebagai SATU frasa ("foxafloor white" → 0 hasil, padahal ada
//     "FOXAFLOOR PRIMER : OX-902 WHITE"),
//   - hanya ke nama & kode_item, dan
//   - memotong di 25 hasil tanpa "muat lebih" ("foxafloor" cocok 444 barang).
// Sekarang: tiap KATA wajib cocok (urutan bebas) di salah satu kolom identitas, barang `merged`
// disembunyikan, dan pemanggil bisa meminta halaman berikutnya (offset).

import { FILTER_BUKAN_MERGED } from '$lib/barangAktif';

export const KOLOM_CARI = [
	'nama_barang_lengkap',
	'kode_item',
	'kode_rm',
	'merk',
	'barcode_vendor',
	'kode_singkat_item',
	'id_equipment'
] as const;

const MAKS_KATA = 6;
const MAKS_PANJANG_KATA = 40;

/** Pecah ketikan jadi kata unik (huruf besar/kecil diabaikan), maks. 6 kata × 40 huruf. */
export function kataCari(q: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of String(q || '').split(/\s+/)) {
		const k = raw.trim().slice(0, MAKS_PANJANG_KATA);
		if (!k || seen.has(k.toLowerCase())) continue;
		seen.add(k.toLowerCase());
		out.push(k);
		if (out.length >= MAKS_KATA) break;
	}
	return out;
}

/** Filter Directus: semua kata cocok (AND), tiap kata boleh di kolom mana saja (OR), tanpa barang merged. */
export function filterCariBarang(q: string): Record<string, unknown> | null {
	const kata = kataCari(q);
	if (!kata.length) return null;
	const cocok = {
		_and: [
			...kata.map((k) => ({ _or: KOLOM_CARI.map((f) => ({ [f]: { _icontains: k } })) })),
			// Barang NONAKTIF (cutoff) sengaja tetap muncul: menghitungnya mengaktifkan lagi (aktifkanBilaCutoff).
			FILTER_BUKAN_MERGED
		]
	};
	const term = String(q).trim();
	// Ketik angka saja → juga cocokkan ID barang persis (label lama / nomor di layar admin).
	return /^\d{1,9}$/.test(term) ? { _or: [cocok, { id: { _eq: Number(term) } }] } : cocok;
}

/**
 * Path Directus untuk satu halaman hasil. Meminta limit+1 baris supaya pemanggil tahu masih ada
 * halaman berikutnya tanpa query hitung terpisah (lihat potongHalaman).
 */
export function pathCariBarang(q: string, o: { fields: string; limit: number; offset?: number }): string | null {
	const filter = filterCariBarang(q);
	if (!filter) return null;
	const offset = Math.max(0, Math.floor(o.offset || 0));
	return (
		`/items/identitas_barang?filter=${encodeURIComponent(JSON.stringify(filter))}` +
		`&fields=${o.fields}&sort=nama_barang_lengkap&limit=${o.limit + 1}${offset ? `&offset=${offset}` : ''}`
	);
}

/** Buang baris ke-(limit+1) dan laporkan apakah masih ada halaman berikutnya. */
export function potongHalaman<T>(rows: T[], limit: number): { rows: T[]; ada_lagi: boolean } {
	return { rows: rows.slice(0, limit), ada_lagi: rows.length > limit };
}

/** Offset dari query string (?offset=), dibatasi supaya tidak bisa dipakai menyapu seluruh master. */
export function parseOffset(raw: string | null): number {
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? Math.min(5000, Math.floor(n)) : 0;
}
