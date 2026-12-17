// src/lib/server/gates/gateV2Client.ts
// Thin client server-only untuk mengevaluasi checkpoint Gate v2 pada server otoritas ERP
// (`/api/gate-v2/evaluate`). Meneruskan token ID Firebase pengguna apa adanya (shared project).

import { env } from '$env/dynamic/private';

const GATE_V2_TIMEOUT_MS = 8_000;

export function isGateV2PlEnabled(): boolean {
	const raw = env.GATE_V2_PL_MODE ?? (typeof process !== 'undefined' ? process.env?.GATE_V2_PL_MODE : undefined);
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

