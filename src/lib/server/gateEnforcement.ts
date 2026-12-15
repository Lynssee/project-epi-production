// src/lib/server/gateEnforcement.ts
// Fase 0 v2 "Perketat Gate BBM & E-Toll" (9 Sep 2026): pembaca koleksi Directus
// `gate_enforcement` dari sisi project-epi — query LANGSUNG (bukan proxy erp-epi,
// keputusan user 8 Sep 2026), cache in-memory 5 menit, pola sama rndSettings.js.
//
// G_RMR_VISIT/G_BBM_VISIT/G_SJ_KIRIM/G_BUKTI_BBM/G_BUKTI_STRUK adalah gate BARU
// (Fase 3b + Fase 2, 8-9 Sep 2026) yang lahir/berpotensi lahir hard-block TANPA
// melalui gate_enforcement sama sekali — pelanggaran Aturan Anti-Kesalahan #3
// CLAUDE.md (gate baru lahir langsung wajib, bukan shadow/soft dulu). Modul ini
// membungkusnya supaya konsisten dengan prinsip #2 rencana v2: "tidak ada gate
// baru yang lahir langsung hard".
//
// ⚠️ HANYA baris `jenis_pengajuan='*'` yang dibaca di sini — SENGAJA, bukan bug.
// `G_P2H_UNIT` sudah punya baris 'hard' terpisah untuk jenis_pengajuan PA-OPS/
// PA-PRJ (K2, sisi erp-epi Pengajuan Anggaran) — kalau reader ini ambil baris
// PERTAMA per gate_key tanpa filter jenis, ia akan salah comot baris PA yang
// 'hard' itu untuk konteks lapangan (biaya-lapangan) yang JUSTRU baru pertama
// kali dikonfigurasi di sini dan seharusnya mulai 'shadow'. Baris '*' untuk
// gate-gate ini didaftarkan terpisah lewat skrip seed (lihat catatan komit).

import { directusServerJson } from '$lib/server/directus';
import { todayJakarta } from '$lib/server/ess/time';

const CACHE_TTL_MS = 5 * 60 * 1000;

export type GateMode = 'shadow' | 'soft' | 'hard';

interface GateEnforcementRow {
	mode: GateMode;
	// Paket 06 §2.5 (Aturan #3) — sebelum tanggal ini, mode 'hard' DIPAKSA jadi 'soft'
	// (masa tenggang), walau kolom mode di Directus sudah 'hard'. null = tidak ada tenggang.
	enforce_from: string | null;
}

export type FieldGateKey =
	| 'G_RMR_VISIT'
	| 'G_BBM_VISIT'
	| 'G_SJ_KIRIM'
	| 'G_BUKTI_BBM'
	| 'G_BUKTI_STRUK'
	| 'G_EXPENSE_BUDGET_PLAFON'
	| 'G_P2H_UNIT_LAPANGAN'
	| 'G_ADVANCE_NO_DOUBLE'
	| 'G_PRJ_BACKCHARGE_EVIDENCE'
	| 'G_PRJ_NONBUDGET_OVERRUN'
	| 'G_INV_NON_ELTAMA_RETURN_BLOCK'
	| 'G_PRJ_NON_ELTAMA_ASSET_CLOSEOUT'
	| 'G_RTN_DOBEL'
	| 'G_SJ_MUAT_DISCAN'
	| 'G_ESS_VISIT_PLAN_REQUIRED'
	| 'G_ESS_VISIT_PLAN_VS_ACTUAL'
	| 'G_ESS_CLOCKOUT_COMPLETE'
	| (string & {});

interface DefinisiCacheData {
	activeByKey: Map<string, { mode: GateMode; enforce_from: string | null }>;
	inactiveKeys: Set<string>;
}

let cache: { at: number; byGateKey: Map<string, GateEnforcementRow> } | null = null;
let allInflight: Promise<Map<string, GateEnforcementRow>> | null = null;

let defCache: { at: number; data: DefinisiCacheData } | null = null;
let defInflight: Promise<DefinisiCacheData> | null = null;

function normalizeFieldMode(raw: unknown): GateMode {
	return raw === 'hard' || raw === 'soft' ? raw : 'shadow';
}

async function loadDefinisi(): Promise<DefinisiCacheData> {
	if (defCache && Date.now() - defCache.at < CACHE_TTL_MS) return defCache.data;
	if (defInflight) return defInflight;

	const pending = (async (): Promise<DefinisiCacheData> => {
		const activeByKey = new Map<string, { mode: GateMode; enforce_from: string | null }>();
		const inactiveKeys = new Set<string>();
		try {
			const res = await directusServerJson<{
				data: Array<{ gate_key: string; default_mode: string; enforce_from: string | null; is_active: boolean | null }>;
			}>('/items/gate_definitions?fields=gate_key,default_mode,enforce_from,is_active&limit=-1');
			for (const r of res?.data || []) {
				if (!r?.gate_key) continue;
				if (r.is_active === false || (r.is_active as unknown) === 0) {
					inactiveKeys.add(r.gate_key);
					continue;
				}
				activeByKey.set(r.gate_key, {
					mode: normalizeFieldMode(r.default_mode),
					enforce_from: r.enforce_from ? String(r.enforce_from).slice(0, 10) : null
				});
			}
		} catch (e) {
			// Gagal baca ≠ tak terdaftar: dicatat jelas; mode aman = shadow, dan TIDAK di-cache agar pulih begitu Directus kembali.
			console.error('[gateEnforcement] gate_definitions tak terbaca — fallback aman shadow:', e instanceof Error ? e.message : e);
			return { activeByKey, inactiveKeys };
		}
		const data = { activeByKey, inactiveKeys };
		defCache = { at: Date.now(), data };
		return data;
	})().finally(() => {
		if (defInflight === pending) defInflight = null;
	});

	defInflight = pending;
	return pending;
}

async function loadAll(): Promise<Map<string, GateEnforcementRow>> {
	if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.byGateKey;
	if (allInflight) return allInflight;

	const pending = (async () => {
		const byGateKey = new Map<string, GateEnforcementRow>();
		try {
			// Tahap 1 SSOT: hapus whitelist hardcoded FIELD_GATE_KEYS dan filter is_active != false
			// agar seluruh gate lapangan (termasuk G_EXPENSE_BUDGET_PLAFON & gate baru) terbaca dinamis.
			const res = await directusServerJson<{
				data: Array<{ gate_key: string; mode: string; enforce_from: string | null; is_active?: boolean | null }>;
			}>('/items/gate_enforcement?filter[jenis_pengajuan][_eq]=*&filter[is_active][_neq]=false&fields=gate_key,mode,enforce_from,is_active&limit=-1');

			for (const row of res?.data || []) {
				if (!row?.gate_key || row.is_active === false || (row.is_active as unknown) === 0) continue;
				byGateKey.set(row.gate_key, { mode: normalizeFieldMode(row.mode), enforce_from: row.enforce_from || null });
			}
			cache = { at: Date.now(), byGateKey };
		} catch (e) {
			console.error('[gateEnforcement] gate_enforcement (*) tak terbaca — tidak di-cache:', e instanceof Error ? e.message : e);
		}
		return byGateKey;
	})().finally(() => {
		if (allInflight === pending) allInflight = null;
	});

	allInflight = pending;
	return pending;
}

/**
 * Mode penegakan gate lapangan lintas-jenis (SSOT Tahap 1):
 * 1) `gate_definitions.is_active = false` → selalu 'shadow' (anti-zombie).
 * 2) Override `gate_enforcement` aktif (`jenis_pengajuan='*'`) menang atas `default_mode`
 *    (Paket 06 §2.5: sebelum `enforce_from`, 'hard' diturunkan ke 'soft').
 * 3) Fallback ke `gate_definitions.default_mode` (sebelum `enforce_from` → 'shadow').
 * 4) Belum terdaftar / error baca → 'shadow' (fail-safe, Aturan #3).
 */
export async function getFieldGateMode(gateKey: FieldGateKey): Promise<GateMode> {
	const [byGateKey, defs] = await Promise.all([loadAll(), loadDefinisi()]);
	if (defs.inactiveKeys.has(gateKey)) return 'shadow';

	const row = byGateKey.get(gateKey);
	if (row) {
		if (row.mode === 'hard' && row.enforce_from && todayJakarta() < row.enforce_from.slice(0, 10)) {
			return 'soft';
		}
		return row.mode;
	}

	const def = defs.activeByKey.get(gateKey);
	if (!def) return 'shadow';
	if (def.mode !== 'shadow' && def.enforce_from && todayJakarta() < def.enforce_from) return 'shadow';
	return def.mode;
}

/** Buang cache — dipakai setelah admin menaikkan/menurunkan mode lewat Directus/UI. */
export function invalidateFieldGateEnforcementCache(): void {
	cache = null;
	allInflight = null;
	defCache = null;
	defInflight = null;
}
