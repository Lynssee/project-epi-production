// src/routes/api/packing-list/submit/+server.ts
// Submit pengajuan packing list dari dashboard lapangan dengan approval gate.
// requester_id diambil dari identitas Firebase yang login (bukan dari body)
// agar tidak bisa dipalsukan. Lihat src/lib/server/packingListSubmit.ts.

import { json, error } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { requireUser } from '$lib/server/firebaseAuth';
import { getKaryawanByFirebaseUid } from '$lib/server/approvalSubmit';
import { submitPackingListRequest } from '$lib/server/packingListSubmit';
import { resolveFieldOverrideAllowed } from '$lib/server/gates/plFieldOverride';
import { sanitizeAlasanInput } from '$lib/shared/plConfidence';

export async function POST(event: RequestEvent) {
	const fbUser = await requireUser(event);

	const karyawan = await getKaryawanByFirebaseUid(fbUser.localId);
	if (!karyawan) {
		throw error(403, 'Akun Anda belum terhubung ke data karyawan. Hubungi Admin untuk pemetaan identitas.');
	}

	const body = await event.request.json().catch(() => ({}));
	const items = Array.isArray(body?.items) ? body.items : [];
	const overrideAllowed = await resolveFieldOverrideAllowed(event);

	try {
		const result = await submitPackingListRequest({
			requesterId: karyawan.id,
			departmentKey: karyawan.divisi,
			items,
			overrideAllowed,
			firebaseUid: fbUser.localId,
			alasanKeyakinan: sanitizeAlasanInput(body?.alasan_keyakinan),
			submitBatchKey: body?.submit_batch_key || null,
			authHeader: event.request.headers.get('authorization') || null,
			overrideReason: body?.override_reason || null
		});
		return json({ success: true, data: result });
	} catch (e: any) {
		const status = Number(e?.status) >= 400 && Number(e?.status) < 600 ? Number(e.status) : 400;
		throw error(status, e?.message || 'Gagal mengajukan packing list');
	}
}

export async function GET() {
	throw error(405, 'Gunakan POST');
}
