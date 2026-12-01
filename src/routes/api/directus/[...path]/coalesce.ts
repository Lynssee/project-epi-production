// src/routes/api/directus/[...path]/coalesce.ts
// In-flight request coalescing untuk GET proxy Directus lapangan.
//
// Masalah: satu halaman sering memicu beberapa komponen yang memanggil GET identik
// (employees, projects, app_settings, ...) di milidetik yang sama; proxy ini tidak punya
// cache, jadi tiap pemanggil menembak Directus sendiri (thundering herd, ~180 ms/round-trip).
// Solusi: pemanggil ke-2..n menumpang Promise pemanggil pertama dan menerima salinan
// hasil yang sama. TIDAK ada cache setelah selesai -- begitu request pertama kelar,
// entri dihapus, jadi data tidak pernah lebih basi dari satu round-trip.
//
// Aman karena kuncinya adalah URL upstream FINAL (setelah scope per-user disuntik ke
// query), sehingga dua user dengan scope berbeda otomatis punya kunci berbeda.

import { createServerCache, extractDirectusCollection } from '$lib/server/serverCache';

export interface BufferedUpstream {
	status: number;
	headers: [string, string][];
	body: Uint8Array | null; // null untuk status tanpa body (204/205/304)
}

const NULL_BODY = new Set([204, 205, 304]);
const KEEP_HEADERS = ['content-type', 'content-disposition', 'cache-control'];

// Koleksi master/konfigurasi non-personal yang aman di-cache singkat di server lintas user.
// Koleksi transaksional & personal (absensi, karyawan, payroll, pengajuan_anggaran, hse_incident)
// TIDAK boleh masuk daftar ini.
export const PROXY_REF_CACHE_TTL_MS = 60_000;
export const PROXY_REF_CACHE_COLLECTIONS = new Set([
	'posisi',
	'system_settings',
	'app_settings',
	'gate_definitions',
	'gate_enforcement',
	'lokasi_absensi',
	'category'
]);

const inflight = new Map<string, Promise<BufferedUpstream>>();
const refCache = createServerCache<BufferedUpstream>({ defaultTtlMs: PROXY_REF_CACHE_TTL_MS, maxEntries: 200 });
const collectionWriteEpoch = new Map<string, number>();

export function isProxyRefCacheCollection(path: string): boolean {
	const col = extractDirectusCollection(path);
	return col !== null && PROXY_REF_CACHE_COLLECTIONS.has(col);
}

/** Baca Response upstream sekali jadi buffer yang boleh dibagi ke banyak pemanggil. */
export async function bufferUpstream(res: Response): Promise<BufferedUpstream> {
	const headers: [string, string][] = [];
	for (const name of KEEP_HEADERS) {
		const v = res.headers.get(name);
		if (v) headers.push([name, v]);
	}
	const body = NULL_BODY.has(res.status) ? null : new Uint8Array(await res.arrayBuffer());
	return { status: res.status, headers, body };
}

/** Bangun Response baru (body & headers independen) dari hasil buffer. */
export function toResponse(b: BufferedUpstream): Response {
	// slice() -> salinan, supaya konsumen yang memodifikasi buffer tak memengaruhi pemanggil lain
	return new Response(b.body ? b.body.slice() : null, { status: b.status, headers: new Headers(b.headers) });
}

async function coalescedBuffered(
	key: string,
	run: () => Promise<Response>
): Promise<{ buffered: BufferedUpstream; coalesced: boolean }> {
	const running = inflight.get(key);
	if (running) return { buffered: await running, coalesced: true };

	const promise = run()
		.then(bufferUpstream)
		.finally(() => {
			if (inflight.get(key) === promise) inflight.delete(key);
		});
	inflight.set(key, promise);
	return { buffered: await promise, coalesced: false };
}

/**
 * Jalankan `run` untuk kunci ini, atau tumpang pada yang sedang berjalan.
 * Bila request pemimpin gagal (throw), semua penumpang ikut menerima error yang sama.
 */
export async function coalesced(
	key: string,
	run: () => Promise<Response>
): Promise<{ response: Response; coalesced: boolean }> {
	const { buffered, coalesced: wasCoalesced } = await coalescedBuffered(key, run);
	return { response: toResponse(buffered), coalesced: wasCoalesced };
}

/**
 * Coalescing + TTL cache singkat (60 detik) khusus untuk whitelist koleksi referensi.
 * Status != 200 (termasuk 403/5xx) tidak pernah disimpan; write via proxy otomatis meng-invalidate.
 */
export async function coalescedRefCached(
	key: string,
	path: string,
	run: () => Promise<Response>
): Promise<{ response: Response; status: 'HIT' | 'COALESCED' | 'MISS' }> {
	const cached = refCache.get(key);
	if (cached) {
		return { response: toResponse(cached), status: 'HIT' };
	}

	const col = extractDirectusCollection(path);
	const startEpoch = col ? (collectionWriteEpoch.get(col) ?? 0) : 0;

	const { buffered, coalesced: wasCoalesced } = await coalescedBuffered(key, run);
	const currentEpoch = col ? (collectionWriteEpoch.get(col) ?? 0) : 0;

	if (buffered.status === 200 && currentEpoch === startEpoch) {
		refCache.set(key, buffered);
	}

	return { response: toResponse(buffered), status: wasCoalesced ? 'COALESCED' : 'MISS' };
}

/**
 * Putus penumpang baru dari request yang sudah berjalan & hapus cache referensi koleksi ini --
 * dipanggil saat ada tulis (POST/PATCH/PUT/DELETE), supaya GET sesudah tulis selalu segar (read-your-writes).
 */
export function dropInflight(path: string): void {
	const needle = String(path || '').split('/').slice(0, 2).join('/').toLowerCase();
	if (!needle) {
		inflight.clear();
		refCache.clear();
		collectionWriteEpoch.clear();
		return;
	}
	for (const key of inflight.keys()) {
		if (key.toLowerCase().includes(needle)) inflight.delete(key);
	}
	const col = extractDirectusCollection(path);
	if (col) {
		collectionWriteEpoch.set(col, (collectionWriteEpoch.get(col) ?? 0) + 1);
		refCache.invalidateMatching((k) => extractDirectusCollection(k.replace(/^GET:/, '')) === col);
	}
}

/** Hanya untuk tes. */
export function _inflightSize(): number {
	return inflight.size;
}

/** Hanya untuk tes. */
export function _refCacheSize(): number {
	return refCache.stats().size;
}
