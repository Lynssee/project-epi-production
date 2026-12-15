// src/routes/api/pengajuan-anggaran-submit-approval/+server.ts
// Pendaftaran pengajuan_anggaran ke Approval Engine (approval_requests)
// LANGSUNG ke Directus instance bersama, tanpa ketergantungan HTTP cross-app.
//
// Alur:
// 1. Verifikasi user Firebase yang memanggil
// 2. Resolve karyawan (requester_id) dan department_key
// 3. Tentukan tier workflow berdasarkan totalAmount:
//    - <= 5jt  : finance.budget (T1)
//    - <= 50jt : finance.budget.manager (T2)
//    - > 50jt  : finance.budget.direktur (T3)
// 4. Buat / pastikan baris approval_requests di Directus
// 5. Update approval_request_id dan pengaju_id pada record pengajuan_anggaran

import { json, error } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { requireUser } from '$lib/server/firebaseAuth';
import { registerPengajuanApprovalServer } from '$lib/server/pengajuanAnggaranApproval';

export async function POST(event: RequestEvent) {
	const user = await requireUser(event);

	const body = await event.request.json().catch(() => ({}));
	const { pengajuanId, nomorPengajuan, totalAmount, departmentKey, summary, requesterId } = body;

	if (!pengajuanId) {
		throw error(400, 'pengajuanId wajib diisi');
	}

	try {
		const data = await registerPengajuanApprovalServer({
			pengajuanId,
			nomorPengajuan,
			totalAmount: Number(totalAmount) || 0,
			departmentKey: departmentKey || null,
			summary: summary || null,
			requesterId: Number(requesterId) || null,
			userEmail: user.email || null,
			userUid: user.localId || null
		});
		return json({ success: true, data });
	} catch (e: any) {
		console.error('[pengajuan-anggaran-submit-approval] Gagal mendaftarkan approval:', e?.message || e);
		throw error(500, e?.message || 'Gagal mendaftarkan pengajuan ke Approval Engine');
	}
}

export async function GET() {
	throw error(405, 'Gunakan POST');
}
