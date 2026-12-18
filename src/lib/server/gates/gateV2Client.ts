// src/lib/server/gates/gateV2Client.ts
// Thin client server-only untuk mengevaluasi checkpoint Gate v2 pada server otoritas ERP
// (`/api/gate-v2/evaluate`). Meneruskan token ID Firebase pengguna apa adanya (shared project).

import { env } from '$env/dynamic/private';

const GATE_V2_TIMEOUT_MS = 8_000;

export function isGateV2PlEnabled(): boolean {
	const raw = env.GATE_V2_PL_MODE ?? (typeof process !== 'undefined' ? process.env?.GATE_V2_PL_MODE : undefined);
	return String(raw || 'on').trim().toLowerCase() !== 'off';
}

export function isGateV2InvEnabled(): boolean {
	const raw = env.GATE_V2_INV_MODE ?? (typeof process !== 'undefined' ? process.env?.GATE_V2_INV_MODE : undefined);
	return String(raw || 'on').trim().toLowerCase() !== 'off';
}

export function isGateV2CoreEnabled(): boolean {
	const raw = env.GATE_V2_CORE_MODE ?? (typeof process !== 'undefined' ? process.env?.GATE_V2_CORE_MODE : undefined);
	return String(raw || 'on').trim().toLowerCase() !== 'off';
}

export interface GateV2RemoteResult {
	ok: boolean;
	blocked: Array<{ rule_key: string; name?: string; message?: string; override_mode?: string; override_permission?: string | null }>;
	needsReason: Array<{ rule_key: string; name?: string; message?: string; min_reason_len?: number }>;
	overrides: Array<any>;
	results: Array<any>;
}

/**
 * Panggil `POST ${ERP_EPI1_BASE_URL}/api/gate-v2/evaluate`.
 * Fail-closed: bila `ERP_EPI1_BASE_URL` kosong, timeout, atau server membalas error non-422,
 * melempar Error dengan `status = 503` agar transaksi tidak pernah lolos tanpa pemeriksaan gate.
 */
export async function evaluateGateV2Remote(
	checkpoint: string,
	{
		payload,
		authHeader,
		overrideReason = null,
		dryRun = false
	}: {
		payload: Record<string, any>;
		authHeader: string;
		overrideReason?: string | null;
		dryRun?: boolean;
	}
): Promise<GateV2RemoteResult> {
	const baseUrl = env.ERP_EPI1_BASE_URL;
	if (!baseUrl) {
		const err: any = new Error('Pemeriksa gate belum dikonfigurasi (ERP_EPI1_BASE_URL kosong).');
		err.status = 503;
		throw err;
	}

	const url = `${baseUrl.replace(/\/+$/, '')}/api/gate-v2/evaluate`;
	let res: Response;
	try {
		res = await fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: authHeader
			},
			body: JSON.stringify({
				checkpoint,
				payload,
				overrideReason: overrideReason || null,
				dryRun
			}),
			signal: AbortSignal.timeout(GATE_V2_TIMEOUT_MS)
		});
	} catch (e: any) {
		console.warn(`[gateV2Client] gagal menghubungi ${url}:`, e?.message || e);
		const err: any = new Error('Tidak dapat menghubungi pemeriksa gate saat ini (timeout/gangguan jaringan) — silakan coba kirim lagi.');
		err.status = 503;
		throw err;
	}

	if (!res.ok && res.status !== 422) {
		const err: any = new Error(`Pemeriksa gate admin membalas ${res.status} — silakan coba kirim lagi beberapa saat lagi.`);
		err.status = 503;
		throw err;
	}

	const data: any = await res.json().catch(() => null);
	if (!data || typeof data.ok !== 'boolean') {
		const err: any = new Error('Respons pemeriksa gate tidak valid.');
		err.status = 503;
		throw err;
	}

	return {
		ok: data.ok,
		blocked: Array.isArray(data.blocked) ? data.blocked : [],
		needsReason: Array.isArray(data.needsReason) ? data.needsReason : [],
		overrides: Array.isArray(data.overrides) ? data.overrides : [],
		results: Array.isArray(data.results) ? data.results : []
	};
}

export function formatGateV2BlockDetail(res: GateV2RemoteResult): string {
	const failed = [...res.blocked, ...res.needsReason];
	const lines = failed.map((g) => `• ${g.name || g.rule_key}: ${g.message || 'Tidak memenuhi syarat'}`);
	if (res.needsReason.length > 0 && res.blocked.length === 0) {
		lines.push('(Sertakan alasan tertulis minimal 20 karakter untuk override.)');
	}
	return lines.join('\n');
}

/**
 * Petakan hasil `evaluateGateV2Remote('pl.submit', { dryRun: true })` ke bentuk respons
 * `/api/packing-list/gate-precheck` agar UI preview modal & form PL 100% sinkron dengan
 * penegakan submit Gate v2 tanpa memanggil evaluator legacy.
 */
export function mapGateV2ToFieldPrecheck(
	v2: GateV2RemoteResult,
	{ overrideAllowed = false }: { overrideAllowed?: boolean } = {}
) {
	const gates: Array<Record<string, any>> = [];
	const blocking: string[] = [];
	const warnings: string[] = [];
	const overridden: string[] = [];

	for (const r of v2?.results || []) {
		const status =
			r?.status === 'pass' ? 'passed' : r?.status === 'fail' ? 'failed' : 'not_applicable';
		const mode = r?.override_mode === 'reason' ? 'soft' : 'hard';
		const isOverridden = status === 'failed' && r?.decision === 'override';
		const isNeedsReason = status === 'failed' && r?.decision === 'needs_reason';
		const isBlocking = status === 'failed' && (r?.decision === 'block' || isNeedsReason);
		const isWarning = isOverridden || isNeedsReason;

		gates.push({
			gate_key: r?.rule_key,
			label: r?.name || r?.rule_key,
			mode,
			severity: isBlocking ? 'WAJIB' : 'SEMI',
			status,
			message: r?.message || (status === 'passed' ? 'OK' : 'Tidak berlaku'),
			blocking: isBlocking,
			overridden: isOverridden,
			override_mode: r?.override_mode || 'none',
			override_permission: r?.override_permission || null
		});

		if (isBlocking && r?.rule_key) blocking.push(String(r.rule_key));
		else if (isWarning && r?.rule_key) warnings.push(String(r.rule_key));
		if (isOverridden && r?.rule_key) overridden.push(String(r.rule_key));
	}

	const status = blocking.length > 0 ? 'blocked' : warnings.length > 0 ? 'soft_warning' : 'passed';
	return {
		engine: 'gate_v2',
		status,
		gates,
		blocking,
		warnings,
		overridden,
		override_allowed: Boolean(overrideAllowed),
		disiplin: []
	};
}

