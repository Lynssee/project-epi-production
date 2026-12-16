// src/lib/server/kioskOpnameJejak.ts
// ⚠️ SERVER-ONLY. Jejak opname yang TIDAK bergantung pada ada/tidaknya selisih stok.
// F1 rencana docs/rencana-opname-cutoff-gabung-barang.md (17 Nov 2026):
//   - identitas_barang.last_opname_at/qty/ref → penanda "barang ini sudah dihitung fisik", dipakai
//     untuk cutoff nonaktif. last_stock_update TIDAK bisa dipakai karena ikut berubah tiap mutasi.
//   - gudang_item_placement.catatan_opname(_at/_oleh) → catatan operator per rak (mis. "CUST : TCMP").
//     Kolom `catatan` lama berisi teks sistem/migrasi, jadi tidak dipakai ulang.
// Dulu hitungan yang cocok (selisih 0) tidak meninggalkan jejak apa pun dan catatannya hilang.

import { directusServerJson } from '$lib/server/directus';

export const CATATAN_OPNAME_MAX = 500;

// ─── Penanda "sudah dihitung" di daftar opname kiosk ────────────────────────────────────────────
// Periode sama dengan ERP (Setelan Inventory): inventory.opname.periode_mulai (YYYY-MM-DD, WIB) bila
// diisi, selain itu inventory.opname.frequency_days (N hari terakhir). Lihat erp $lib/inventory/statusOpname.js.

const HARI_MS = 86400000;

/** Murni: batas awal periode opname (epoch ms). null bila konfigurasi tidak valid. */
export function batasPeriodeOpnameMs(periodeMulai: unknown, frekuensiHari: unknown, now = Date.now()): number | null {
	if (typeof periodeMulai === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(periodeMulai)) return Date.parse(`${periodeMulai}T00:00:00+07:00`);
	const n = Number(frekuensiHari);
	return n > 0 ? now - n * HARI_MS : null;
}

/** Murni: Directus mengembalikan datetime tanpa zona = UTC. */
export function keMs(v: unknown): number | null {
	if (!v) return null;
	const s = String(v);
	const t = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`);
	return Number.isNaN(t) ? null : t;
}

/** Murni: barang sudah dihitung fisik dalam periode aktif? */
export function sudahDiopname(lastOpnameAt: unknown, batasMs: number | null): boolean {
	const t = keMs(lastOpnameAt);
	return t != null && batasMs != null && t >= batasMs;
}

let cacheBatas: { at: number; batas: number | null } | null = null;
const CACHE_BATAS_MS = 5 * 60 * 1000;

async function bacaSetelan(key: string): Promise<unknown> {
	const r = await directusServerJson<{ data: any[] }>(
		`/items/system_settings?filter[setting_key][_eq]=${encodeURIComponent(key)}&fields=setting_value&limit=1`
	).catch(() => null);
	const raw = r?.data?.[0]?.setting_value;
	if (raw == null || raw === '') return null;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

/** Batas periode opname dari Setelan Inventory, cache 5 menit (hemat panggilan per pencarian). */
export async function muatBatasOpname(): Promise<number | null> {
	if (cacheBatas && Date.now() - cacheBatas.at < CACHE_BATAS_MS) return cacheBatas.batas;
	const [mulai, frek] = await Promise.all([bacaSetelan('inventory.opname.periode_mulai'), bacaSetelan('inventory.opname.frequency_days')]);
	const batas = batasPeriodeOpnameMs(mulai, frek ?? 30);
	cacheBatas = { at: Date.now(), batas };
	return batas;
}

/** Untuk tes: kosongkan cache batas. */
export function _resetCacheBatasOpname() {
	cacheBatas = null;
}

/** Rapikan catatan operator: spasi ganda dirapikan, dipotong ke batas. Bukan string → ''. */
export function bersihkanCatatan(raw: unknown): string {
	if (typeof raw !== 'string' && typeof raw !== 'number') return '';
	return String(raw).replace(/\s+/g, ' ').trim().slice(0, CATATAN_OPNAME_MAX);
}

/** Field penanda opname untuk PATCH identitas_barang (digabung dengan PATCH lain bila ada). */
export function fieldTandaOpname(a: { qty: number; ref: string; at: string }) {
	return { last_opname_at: a.at, last_opname_qty: a.qty, last_opname_ref: a.ref.slice(0, 255) };
}

/**
 * F5: barang yang DINONAKTIFKAN cutoff opname (nonaktif_alasan='tidak_ikut_opname') aktif lagi begitu
 * terhitung fisik. Satu PATCH-by-query bersyarat: barang yang nonaktif karena alasan lain (discontinue/
 * manual) atau yang memang aktif tidak tersentuh. Non-fatal.
 */
export async function aktifkanBilaCutoff(itemId: number): Promise<void> {
	if (!itemId) return;
	try {
		await directusServerJson('/items/identitas_barang?fields=id', {
			method: 'PATCH',
			body: JSON.stringify({
				query: { filter: { _and: [{ id: { _eq: itemId } }, { is_aktif: { _eq: false } }, { nonaktif_alasan: { _eq: 'tidak_ikut_opname' } }] } },
				data: { is_aktif: true, nonaktif_alasan: null, nonaktif_at: null, nonaktif_oleh: null }
			})
		});
	} catch (e) {
		console.warn('[kioskOpnameJejak] gagal mengaktifkan kembali barang (non-fatal)', itemId, e);
	}
}

/** Field catatan untuk PATCH gudang_item_placement. null = tidak ada yang perlu ditulis. */
export function fieldCatatanPlacement(catatan: string, oleh: string, at: string) {
	const c = bersihkanCatatan(catatan);
	if (!c) return null; // catatan kosong TIDAK menghapus catatan yang sudah ada
	return { catatan_opname: c, catatan_opname_at: at, catatan_opname_oleh: oleh.slice(0, 255) };
}

/** Tulis catatan ke satu penempatan. Non-fatal: hitungan stok sudah tersimpan, jangan digagalkan. */
export async function simpanCatatanPlacement(placementId: number, catatan: string, oleh: string, at: string): Promise<boolean> {
	const body = fieldCatatanPlacement(catatan, oleh, at);
	if (!body || !placementId) return false;
	try {
		await directusServerJson(`/items/gudang_item_placement/${placementId}?fields=id`, { method: 'PATCH', body: JSON.stringify(body) });
		return true;
	} catch (e) {
		console.warn('[kioskOpnameJejak] gagal menyimpan catatan rak (non-fatal)', placementId, e);
		return false;
	}
}

/**
 * Tandai satu barang sudah dihitung fisik (+ catatan rak bila ada) — untuk jalur yang TIDAK lewat
 * adjustOpnameRak (Hitung Stok/Opname kiosk, hitungan yang masuk sesi). Non-fatal.
 * placementId tidak diketahui → dicari dari (rak, barang) HANYA bila ada catatan (hemat 1 call).
 */
export async function tandaiOpnameBarang(a: {
	itemId: number;
	rakId: number | null;
	placementId?: number | null;
	qty: number;
	ref: string;
	catatan: string;
	oleh: string;
}): Promise<void> {
	const at = new Date().toISOString();
	const tugas: Promise<unknown>[] = [
		directusServerJson(`/items/identitas_barang/${a.itemId}?fields=id`, {
			method: 'PATCH',
			body: JSON.stringify(fieldTandaOpname({ qty: a.qty, ref: a.ref, at }))
		}).catch((e) => console.warn('[kioskOpnameJejak] gagal menandai opname (non-fatal)', a.itemId, e)),
		aktifkanBilaCutoff(a.itemId)
	];
	if (bersihkanCatatan(a.catatan) && a.rakId) {
		tugas.push(
			(async () => {
				let pid = a.placementId ?? null;
				if (!pid) {
					const r = await directusServerJson<{ data: any[] }>(
						`/items/gudang_item_placement?filter[gudang_id][_eq]=${a.rakId}&filter[identitas_barang_id][_eq]=${a.itemId}&fields=id&limit=1`
					).catch(() => null);
					pid = Number(r?.data?.[0]?.id) || null;
				}
				if (pid) await simpanCatatanPlacement(pid, a.catatan, a.oleh, at);
			})()
		);
	}
	await Promise.all(tugas);
}
