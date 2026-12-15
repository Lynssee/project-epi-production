// src/lib/utils/gateModeResolver.ts
// Logika keputusan mode gate MURNI (tanpa I/O, tanpa import SvelteKit $env) — diekstrak dari
// $lib/server/gateDefinitionsMode.ts supaya bisa diuji unit test (node:test, lihat
// gateModeResolver.test.ts) tanpa mock Directus/$env. gateDefinitionsMode.ts (server-only)
// memanggil resolveEffectiveGateMode() ini setelah fetch data dari Directus.

export type GateMode = 'shadow' | 'soft' | 'warn' | 'hard';
const VALID_MODES = new Set<GateMode>(['shadow', 'soft', 'warn', 'hard']);

export interface GateDefRow {
	gate_key: string;
	default_mode: string;
	enforce_from: string | null;
	is_active: boolean;
}

export interface GateOverrideRow {
	jenis_pengajuan: string;
	gate_key: string;
	mode: string;
	document_type: string | null;
	enforce_from: string | null;
	is_active: boolean;
}

function inFuture(dateVal: string | null, nowMs: number): boolean {
	if (!dateVal) return false;
	const d = new Date(dateVal);
	if (isNaN(d.getTime())) return false;
	return d.getTime() > nowMs;
}

/**
 * Override gate_enforcement (kontrak skor hierarki identik dengan erp-epi gateEngine.js:
 * jenis_pengajuan spesifik (+2) & document_type spesifik (+1) menang atas wildcard '*' / null)
 * menimpa default_mode; baris nonaktif (is_active=false) diabaikan; definisi nonaktif = 'shadow';
 * lalu diklem ke 'shadow' bila enforce_from efektif masih di masa depan (Aturan #3 — anti
 * lockdown retroaktif). def=null -> fallbackWhenMissing (default 'soft' untuk kompatibilitas
 * pemanggil eksisting, atau 'shadow' bila diminta eksplisit).
 */
export function resolveEffectiveGateMode(
	def: GateDefRow | null,
	overrides: GateOverrideRow[],
	documentType: string,
	nowMs: number = Date.now(),
	fallbackWhenMissing: GateMode = 'soft'
): GateMode {
	if (!def) return fallbackWhenMissing;
	if ((def.is_active as unknown) === false || (def.is_active as unknown) === 0) return 'shadow';

	let mode: GateMode = VALID_MODES.has(def.default_mode as GateMode) ? (def.default_mode as GateMode) : 'shadow';
	let enforceFrom = def.enforce_from;

	let chosen: GateOverrideRow | null = null;
	let bestScore = -1;
	for (const r of overrides || []) {
		if (!r) continue;
		if ((r.is_active as unknown) === false || (r.is_active as unknown) === 0) continue;
		if (!VALID_MODES.has(r.mode as GateMode)) continue;

		const isDocSpecific = !!(r.document_type && r.document_type === documentType);
		const isDocWildcard = !r.document_type || r.document_type === '*';
		if (!isDocSpecific && !isDocWildcard) continue;

		const isJenisSpecific = !!(r.jenis_pengajuan && r.jenis_pengajuan !== '*');
		const score = (isJenisSpecific ? 2 : 0) + (isDocSpecific ? 1 : 0);

		if (score > bestScore) {
			bestScore = score;
			chosen = r;
		}
	}

	if (chosen) {
		mode = chosen.mode as GateMode;
		if (chosen.enforce_from) enforceFrom = chosen.enforce_from;
	}

	if (mode !== 'shadow' && inFuture(enforceFrom, nowMs)) mode = 'shadow';
	return mode;
}
