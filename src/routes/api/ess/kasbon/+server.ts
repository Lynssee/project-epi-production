import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { authenticateEss } from '$lib/server/ess/attendanceGuard';
import { directusServerJson } from '$lib/server/directus';
import { assertKasbonEligible } from '$lib/server/ess/kasbon';
import { isGateV2CoreEnabled, evaluateGateV2Remote, formatGateV2BlockDetail } from '$lib/server/gates/gateV2Client';
import { mirrorSubmitApprovalRequest } from '$lib/server/approvalMirror';
import { createMasterPengajuanEntry } from '$lib/server/masterPengajuanSubmit';

export const POST: RequestHandler = async (event) => {
	const { karyawan } = await authenticateEss(event);

	const body = await event.request.json().catch(() => null);
	const nominal = Number(body?.nominal);
	const tenor = Number(body?.tenor);
	const keterangan = body?.keterangan ? String(body.keterangan).trim() : '';

	if (!Number.isFinite(nominal) || nominal <= 0) throw error(400, 'Nominal kasbon tidak valid.');
	if (!Number.isFinite(tenor) || tenor <= 0) throw error(400, 'Tenor tidak valid.');
	if (!keterangan) throw error(400, 'Alasan pengajuan wajib diisi.');

	// Validasi server (S2): Fase 4 delegasikan ke otoritas Gate v2 ERP (`kasbon.submit`);
	// set GATE_V2_CORE_MODE=off untuk rollback instan ke assertKasbonEligible legacy.
	const authHeader = event.request.headers.get('authorization') || '';
	if (isGateV2CoreEnabled() && authHeader) {
		try {
			const v2 = await evaluateGateV2Remote('kasbon.submit', {
				payload: {
					_collection: 'kasbon',
					karyawan_id: karyawan.id,
					nominal,
					tenor,
					tanggal_pengajuan: new Date().toISOString()
				},
				authHeader,
				overrideReason: body?.overrideReason ? String(body.overrideReason) : null,
				dryRun: false
			});
			if (!v2.ok) throw error(400, formatGateV2BlockDetail(v2));
		} catch (e: any) {
			if (typeof e?.status === 'number' && e.status === 400) throw e;
			throw error(503, e?.message || 'Tidak dapat menghubungi pemeriksa gate kasbon.');
		}
	} else {
		const eligible = await assertKasbonEligible(karyawan.id, nominal, tenor);
		if (!eligible.ok) throw error(400, eligible.message);
	}

	const payload = {
		karyawan_id: karyawan.id,
		nama: karyawan.nama_karyawan,
		divisi: karyawan.divisi,
		nominal,
		tenor,
		keterangan,
		status: 'Diajukan',
		tanggal_pengajuan: new Date().toISOString(),
		total_paid: 0,
		payment_status: 'pending'
	};

	const result = await directusServerJson('/items/kasbon', {
		method: 'POST',
		body: JSON.stringify(payload)
	});

	const recordId = result?.data?.id ?? result?.id;
	try {
		await mirrorSubmitApprovalRequest({
			moduleKey: 'hrd.kasbon',
			sourceCollection: 'kasbon',
			sourceId: recordId,
			title: `Kasbon — ${karyawan.nama_karyawan}`,
			summary: keterangan || null,
			amount: nominal,
			departmentKey: karyawan.divisi,
			requesterId: karyawan.id
		});
	} catch (e) {
		console.warn('[approvalMirror] gagal mendaftarkan kasbon ke Inbox terpusat:', e);
	}

	createMasterPengajuanEntry({
		kategori: 'hrd',
		jenisPengajuan: 'PJM',
		judul: `Kasbon — ${karyawan.nama_karyawan}`,
		deskripsi: keterangan || null,
		totalAmount: nominal,
		pengajuId: karyawan.id,
		departmentKey: karyawan.divisi,
		detailRefCollection: 'kasbon',
		detailRefId: recordId,
		sourceApp: 'field'
	}).catch((e: any) => console.warn('[masterPengajuanSubmit] gagal katalog PJM (diabaikan):', e?.message));

	return json({ record: result?.data ?? result });
};
