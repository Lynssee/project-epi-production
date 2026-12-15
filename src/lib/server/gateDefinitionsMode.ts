// src/lib/server/gateDefinitionsMode.ts
// Resolusi mode gate dari koleksi gate_definitions + gate_enforcement (erp-epi) — dibaca
// LANGSUNG lewat Directus (Directus sama untuk erp-epi & project-epi), TANPA mengimpor
// gateEngine.js dari erp-epi (beda repo/deploy). Ini bukan gateEngine penuh: cukup untuk
// gate mandiri (standalone) di project-epi yang ingin mode-nya bisa diubah admin lewat
// erp-epi /settings/gates TANPA redeploy — sama pola resolveEffectiveMode() di
// erp-epi/src/lib/server/gates/gateEngine.js (Fase 4.3 Kontrol Patroli, 15 Sep 2026).
//
// TIDAK mengevaluasi `condition` — gate di sini dievaluasi manual di kode pemanggil
// (procurementSubmit.ts), gate_definitions.condition sengaja null untuk gate-gate ini.
//
// Logika keputusan (override menang, klem ke shadow via enforce_from) dipisah ke
// $lib/utils/gateModeResolver.ts (pure, tanpa $env) supaya bisa diuji unit test — lihat
// gateModeResolver.test.ts. File ini hanya I/O (fetch Directus) + cache.

import { directusServerJson } from './directus';
import { resolveEffectiveGateMode, type GateMode, type GateDefRow, type GateOverrideRow } from '$lib/utils/gateModeResolver';

export type { GateMode };

const CACHE_TTL_MS = 300_000;
export interface GateModeResolution {
	mode: GateMode;
	found: boolean;
}
const cache = new Map<string, { at: number; res: GateModeResolution }>();
const inflight = new Map<string, Promise<GateModeResolution>>();

/**
 * Sama dengan resolveGateMode(), tetapi turut mengembalikan `found: boolean`
 * agar pemanggil dengan fallback domain lama (mis. laporan_compliance_rule) bisa
 * membedakan gate yang benar-benar ada di SSOT gate_definitions vs belum terdaftar/error.
 */
export async function resolveGateModeWithSource(gateKey: string, documentType = 'pr'): Promise<GateModeResolution> {
	const cacheKey = `${gateKey}|${documentType}`;
	const cached = cache.get(cacheKey);
	if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.res;

	const pendingExisting = inflight.get(cacheKey);
	if (pendingExisting) return pendingExisting;

	const pending = (async (): Promise<GateModeResolution> => {
		try {
			const defRes: any = await directusServerJson(
				`/items/gate_definitions?${new URLSearchParams({
					'filter[gate_key][_eq]': gateKey,
					fields: 'gate_key,default_mode,enforce_from,is_active',
					limit: '1'
				}).toString()}`
			);
			const def: GateDefRow | undefined = defRes?.data?.[0];
			if (!def) {
				const res: GateModeResolution = { mode: 'soft', found: false };
				cache.set(cacheKey, { at: Date.now(), res });
				return res;
			}
			if ((def.is_active as unknown) === false || (def.is_active as unknown) === 0) {
				const res: GateModeResolution = { mode: 'shadow', found: true };
				cache.set(cacheKey, { at: Date.now(), res });
				return res;
			}

			const jenisCandidates = [...new Set([documentType, documentType.toUpperCase(), '*'])].join(',');
			const ovRes: any = await directusServerJson(
				`/items/gate_enforcement?${new URLSearchParams({
					'filter[gate_key][_eq]': gateKey,
					'filter[jenis_pengajuan][_in]': jenisCandidates,
					'filter[is_active][_neq]': 'false',
					fields: 'jenis_pengajuan,gate_key,mode,document_type,enforce_from,is_active',
					limit: '-1'
				}).toString()}`
			);
			const overrides: GateOverrideRow[] = ovRes?.data || [];
			const mode = resolveEffectiveGateMode(def, overrides, documentType);
			const res: GateModeResolution = { mode, found: true };
			cache.set(cacheKey, { at: Date.now(), res });
			return res;
		} catch (err) {
			// Jangan cache error jaringan agar tidak menempel 5 menit; fail-safe 'shadow' selaras erp-epi.
			console.error(`[gateDefinitionsMode] gagal resolusi mode gate ${gateKey}, pakai fallback aman 'shadow':`, err);
			return { mode: 'shadow', found: false };
		}
	})().finally(() => {
		if (inflight.get(cacheKey) === pending) inflight.delete(cacheKey);
	});

	inflight.set(cacheKey, pending);
	return pending;
}

/**
 * Mode efektif satu gate_key untuk documentType tertentu, dibaca dari
 * gate_definitions (default_mode) + gate_enforcement (override, jenis & doc spesifik menang
 * atas '*'), diklem ke 'shadow' bila enforce_from efektif masih di masa depan
 * (Aturan #3). Gate yang dinonaktifkan admin (is_active=false) = 'shadow'.
 * - Gate belum terdaftar di gate_definitions -> 'soft' (kompatibilitas pemanggil eksisting).
 * - Gagal baca Directus (error jaringan/5xx) -> fallback aman 'shadow' dan TIDAK di-cache
 *   supaya pulih otomatis begitu Directus kembali sehat.
 */
export async function resolveGateMode(gateKey: string, documentType = 'pr'): Promise<GateMode> {
	const { mode } = await resolveGateModeWithSource(gateKey, documentType);
	return mode;
}

/** Untuk test / setelah admin ubah mode lewat /settings/gates. */
export function clearGateModeCache(): void {
	cache.clear();
	inflight.clear();
}
