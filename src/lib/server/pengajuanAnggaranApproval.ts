// src/lib/server/pengajuanAnggaranApproval.ts
// SERVER-ONLY. Helper bersama untuk alokasi nomor pengajuan_anggaran (PA-YYMM-XXXX)
// dan pendaftaran ke approval_requests secara idempoten. Dipakai oleh chokepoint
// POST /api/pengajuan-anggaran/submit dan endpoint legacy /api/pengajuan-anggaran-submit-approval.

import { env } from '$env/dynamic/private';
import { directusServerJson } from './directus';

export type DirectusJsonFn = (path: string, init?: any) => Promise<any>;

export async function logProcessEventServer(
	{
		process,
		instanceId,
		stage,
		meta
	}: {
		process: string;
		instanceId: string | number;
		stage: string;
		meta?: Record<string, any>;
	},
	dx: DirectusJsonFn = directusServerJson
) {
	try {
		await dx('/items/process_event_log', {
			method: 'POST',
			body: JSON.stringify({
				process_code: process,
				instance_id: String(instanceId),
				instance_ref: `approval_requests:${instanceId}`,
				stage_key: stage,
				event_ts: new Date().toISOString(),
				source: 'live',
				meta: meta || null
			})
		});
	} catch (e: any) {
		console.warn('[pengajuanAnggaranApproval] logProcessEvent gagal (diabaikan):', e?.message || e);
	}
}

/** Alokasi nomor urut PA-YYMM-XXXX lintas divisi/proyek memakai token admin server. */
export async function allocatePengajuanNumberServer(
	dx: DirectusJsonFn = directusServerJson,
	now: Date = new Date()
): Promise<{ nomor_pengajuan: string; prefix: string; max_seq: number }> {
	const yy = String(now.getFullYear()).slice(-2);
	const mm = String(now.getMonth() + 1).padStart(2, '0');
	const prefix = `PA-${yy}${mm}`;

	const res: any = await dx(
		`/items/pengajuan_anggaran?limit=10&sort=-nomor_pengajuan&fields=nomor_pengajuan&filter[nomor_pengajuan][_starts_with]=${encodeURIComponent(prefix)}`
	);

	let maxSeq = 0;
	if (Array.isArray(res?.data)) {
		for (const item of res.data) {
			const nomor = String(item?.nomor_pengajuan || '').trim();
			const parts = nomor.split('-');
			const seq = parseInt(parts[parts.length - 1], 10);
			if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
		}
	}

	let candidate = `${prefix}-${String(maxSeq + 1).padStart(4, '0')}`;
	for (let checkAttempt = 0; checkAttempt < 5; checkAttempt++) {
		const checkRes: any = await dx(
			`/items/pengajuan_anggaran?limit=1&fields=id&filter[nomor_pengajuan][_eq]=${encodeURIComponent(candidate)}`
		);
		if (Array.isArray(checkRes?.data) && checkRes.data.length > 0) {
			maxSeq++;
			candidate = `${prefix}-${String(maxSeq + 1).padStart(4, '0')}`;
		} else {
			break;
		}
	}

	return { nomor_pengajuan: candidate, prefix, max_seq: maxSeq };
}

export interface RegisterApprovalInput {
	pengajuanId: number | string;
	nomorPengajuan?: string | null;
	totalAmount: number;
	departmentKey?: string | null;
	summary?: string | null;
	requesterId?: number | null;
	userEmail?: string | null;
	userUid?: string | null;
}

/**
 * Daftarkan pengajuan_anggaran ke approval_requests secara idempoten lalu tautkan
 * approval_request_id & pengaju_id balik ke record pengajuan_anggaran.
 */
export async function registerPengajuanApprovalServer(
	input: RegisterApprovalInput,
	dx: DirectusJsonFn = directusServerJson
): Promise<{
	id: string | null;
	approval_request_id: string | null;
	module_key: string;
	workflow_id: string | null;
}> {
	let finalRequesterId = Number(input.requesterId) || null;
	let finalDepartmentKey = input.departmentKey || null;

	if (!finalRequesterId) {
		try {
			const email = input.userEmail;
			const uid = input.userUid;
			let filter: any = null;
			if (uid && email) {
				filter = {
					_or: [
						{ firebase_uid: { _eq: uid } },
						{ email_company: { _eq: email } },
						{ login_email: { _eq: email } }
					]
				};
			} else if (email) {
				filter = { _or: [{ email_company: { _eq: email } }, { login_email: { _eq: email } }] };
			} else if (uid) {
				filter = { firebase_uid: { _eq: uid } };
			}
			if (filter) {
				const kRes: { data: Array<{ id: number; divisi?: string }> } = await dx(
					`/items/karyawan?filter=${encodeURIComponent(JSON.stringify(filter))}&fields=id,divisi&limit=1`
				);
				const k = kRes?.data?.[0];
				if (k) {
					finalRequesterId = k.id;
					if (!finalDepartmentKey && k.divisi) finalDepartmentKey = k.divisi;
				}
			}
		} catch (err: any) {
			console.warn('[pengajuanAnggaranApproval] Gagal resolve karyawan pemohon:', err?.message);
		}
	}

	const amount = Number(input.totalAmount) || 0;
	let moduleKey = 'finance.budget';
	if (amount > 50_000_000) moduleKey = 'finance.budget.direktur';
	else if (amount > 5_000_000) moduleKey = 'finance.budget.manager';

	const wfFilter = encodeURIComponent(
		JSON.stringify({ _and: [{ module_key: { _eq: moduleKey } }, { is_active: { _eq: true } }] })
	);
	const wfData: { data: Array<{ id: string }> } = await dx(
		`/items/approval_workflows?filter=${wfFilter}&limit=1&fields=id`
	);
	const workflowId = wfData?.data?.[0]?.id || null;

	// Cek idempotency approval_requests
	const existingFilter = encodeURIComponent(
		JSON.stringify({
			_and: [
				{ source_collection: { _eq: 'pengajuan_anggaran' } },
				{ source_id: { _eq: String(input.pengajuanId) } }
			]
		})
	);
	const existing: { data: Array<{ id: string }> } = await dx(
		`/items/approval_requests?filter=${existingFilter}&limit=1&fields=id`
	);
	let approvalRequestId = existing?.data?.[0]?.id || null;

	if (!approvalRequestId) {
		const title = `Pengajuan Anggaran ${input.nomorPengajuan || `#${input.pengajuanId}`}`;
		const erpOrigin = (
			env.ERP_EPI1_BASE_URL ||
			(process.env.NODE_ENV === 'production' ? 'https://internal.eltamaprimaindo.com' : 'http://localhost:9390')
		).replace(/\/+$/, '');
		const createRes: { data: { id: string } } = await dx('/items/approval_requests', {
			method: 'POST',
			body: JSON.stringify({
				module_key: moduleKey,
				source_collection: 'pengajuan_anggaran',
				source_id: String(input.pengajuanId),
				title,
				summary: input.summary || null,
				amount,
				department_key: finalDepartmentKey || 'PROJECT',
				requester_id: finalRequesterId || null,
				current_step: 1,
				status: 'pending',
				callback_url: `${erpOrigin}/api/pengajuan-anggaran/approval-callback`,
				workflow_id: workflowId
			})
		});
		approvalRequestId = createRes?.data?.id || null;

		if (approvalRequestId) {
			const meta = { module_key: moduleKey, department_key: finalDepartmentKey || 'PROJECT' };
			logProcessEventServer({ process: 'APPROVAL_SLA', instanceId: approvalRequestId, stage: 'masuk_antrean', meta }, dx);
			logProcessEventServer({ process: 'APPROVAL_SLA', instanceId: approvalRequestId, stage: 'diajukan', meta }, dx);
		}
	}

	if (approvalRequestId) {
		const patchData: Record<string, any> = { approval_request_id: approvalRequestId };
		if (finalRequesterId) patchData.pengaju_id = finalRequesterId;
		await dx(`/items/pengajuan_anggaran/${input.pengajuanId}`, {
			method: 'PATCH',
			body: JSON.stringify(patchData)
		}).catch((patchErr: any) => {
			console.warn(`[pengajuanAnggaranApproval] Gagal patch pengajuan_anggaran #${input.pengajuanId}:`, patchErr?.message);
		});
	}

	return {
		id: approvalRequestId,
		approval_request_id: approvalRequestId,
		module_key: moduleKey,
		workflow_id: workflowId
	};
}

