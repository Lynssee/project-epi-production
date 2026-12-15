// src/routes/api/pengajuan-anggaran/submit/+server.ts
// Tahap 2 Chokepoint Submit Pengajuan Anggaran (PA) — satu pintu server otoritatif
// untuk form lapangan (/anggaran/baru), draf biaya rutin, dan PA rekap upah manpower.

import { json, error } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { requireUser } from '$lib/server/firebaseAuth';
import { directusServerJson } from '$lib/server/directus';
import { getUserPermissions } from '$lib/server/rbacServer';
import { hasPermission } from '$lib/constants/permissions';
import { resolveFieldOverrideAllowed } from '$lib/server/gates/plFieldOverride';
import { authorizeAtasNama } from '$lib/server/pengajuanAtasNama';
import { notifyPemohonViaAdmin } from '$lib/server/atasNamaNotify';
import {
	submitPengajuanAnggaranServer,
	createDraftRecurringPaServer,
	createPayrollRunPaServer
} from '$lib/server/pengajuanAnggaranSubmit';

const VALIDATE_TIMEOUT_MS = 20_000;

async function callErpValidate(payload: Record<string, any>, authHeader: string) {
	const baseUrl = env.ERP_EPI1_BASE_URL;
	if (!baseUrl) {
		return {
			ok: false,
			status: 503,
			reason: 'Pemeriksa gate belum dikonfigurasi (ERP_EPI1_BASE_URL kosong).'
		};
	}
	try {
		const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/pengajuan/validate`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: authHeader },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS)
		});
		if (!res.ok) {
			return {
				ok: false,
				status: res.status,
				reason: `Pemeriksa gate admin membalas ${res.status} — silakan coba kirim lagi beberapa saat lagi.`
			};
		}
		const data = await res.json().catch(() => null);
		if (!data || !Array.isArray(data.gates)) {
			return { ok: false, status: 502, reason: 'Respons pemeriksa gate tidak valid.' };
		}
		return { ok: true, status: 200, data };
	} catch (e: any) {
		console.warn('[pengajuan-anggaran/submit] gagal menghubungi /api/pengajuan/validate:', e?.message || e);
		return {
			ok: false,
			status: 503,
			reason: 'Tidak dapat menghubungi pemeriksa gate saat ini (timeout/gangguan jaringan) — silakan coba kirim lagi.'
		};
	}
}

export async function POST(event: RequestEvent) {
	const user: any = await requireUser(event);
	const body = await event.request.json().catch(() => ({}));
	const mode = String(body?.mode || 'submit');

	// Jalur khusus 1: draf otomatis biaya berulang (status terkunci 'Draft')
	if (mode === 'draft_recurring') {
		try {
			const res = await createDraftRecurringPaServer(
				body?.payload || {},
				body?.idempotency_key || null,
				directusServerJson
			);
			return json({ ok: true, id: res.id, idempotent: res.idempotent });
		} catch (e: any) {
			console.error('[pengajuan-anggaran/submit:draft_recurring] gagal:', e?.message || e);
			throw error(500, e?.message || 'Gagal membuat draf pengajuan biaya rutin.');
		}
	}

	// Jalur khusus 2: PA otomatis dari rekap upah manpower disetujui (idempotent per payrollId)
	if (mode === 'payroll_run') {
		const p = body?.payroll || {};
		if (!Number(p.payrollId) || !Number(p.manpowerId)) {
			throw error(400, 'payrollId dan manpowerId wajib diisi.');
		}
		try {
			const res = await createPayrollRunPaServer(p, directusServerJson);
			return json({ ok: true, pengajuanId: res.pengajuanId, idempotent: res.idempotent });
		} catch (e: any) {
			console.error('[pengajuan-anggaran/submit:payroll_run] gagal:', e?.message || e);
			throw error(500, e?.message || 'Gagal membuat pengajuan kas payroll.');
		}
	}

	// Jalur utama: submit Pengajuan Anggaran otoritatif (validasi gate + idempotency + insert + approval)
	const authHeader = event.request.headers.get('authorization') || '';
	const idToken = authHeader.replace(/^Bearer\s+/i, '');
	const uid = user.localId || user.uid || '';

	const [rbac, fieldOverride] = await Promise.all([
		getUserPermissions(idToken, uid).catch(() => ({ roleId: null as string | null, roleIds: [] as string[], permissions: [] as string[] })),
		resolveFieldOverrideAllowed(event).catch(() => false)
	]);
	const canOverrideProjectData =
		fieldOverride ||
		hasPermission(rbac.roleId, 'override_project_data_gate', undefined, (rbac as any).roleIds);

	const result = await submitPengajuanAnggaranServer(
		{
			idempotencyKey: body?.idempotency_key || '',
			formData: body?.formData || {},
			items: Array.isArray(body?.items) ? body.items : [],
			actor: {
				uid,
				email: user.email || null,
				displayName: user.displayName || user.email || null,
				roleId: rbac.roleId || null,
				canOverrideProjectData
			},
			authHeader
		},
		{
			dx: directusServerJson,
			validatePa: callErpValidate,
			authorizeOnBehalf: async (fd) => {
				const auth = await authorizeAtasNama({
					idToken,
					uid,
					email: user.email,
					projectId: Number(fd.project_id),
					pemohonKaryawanId: Number(fd.pengaju_id)
				});
				if (!auth.ok) return { ok: false, message: (auth as any).message };
				const pengisiSesuai = auth.pengisi && String(auth.pengisi.id) === String(fd.pengisi_karyawan_id);
				if (!pengisiSesuai) return { ok: false, message: 'Penginput tidak sesuai dengan akun yang login.' };
				return { ok: true, pengisiId: auth.pengisi?.id ?? null };
			},
			notifyOnBehalf: async (pengajuanId) => {
				return Boolean(await notifyPemohonViaAdmin(event, 'anggaran', pengajuanId));
			}
		}
	);

	return json(result, { status: result.httpStatus });
}

export async function GET() {
	throw error(405, 'Gunakan POST');
}

