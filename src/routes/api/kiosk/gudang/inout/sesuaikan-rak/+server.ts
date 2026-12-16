// src/routes/api/kiosk/gudang/inout/sesuaikan-rak/+server.ts
// Kiosk In-Out F1 (4 Des 2026): saldo rak kurang untuk barang KELUAR → operator menghitung fisik rak
// dengan ALASAN WAJIB (daftar dari setelan kiosk.inout.alasanAdjust). Pemilik menu gudang_inout boleh
// menyesuaikan HANYA lewat jalur ini (bukan izin adjustment rak umum). Body JSON:
//   { item_id, rak_id, hitung_fisik, alasan, keterangan?, client_txn_id }

import { json, error, type RequestHandler } from '@sveltejs/kit';
import { requireKioskSession } from '$lib/server/kioskAuth';
import { requireAksesInOut, sesuaikanRakInOut } from '$lib/server/kioskInOut';

export const POST: RequestHandler = async (event) => {
	const session = requireKioskSession(event);
	await requireAksesInOut(session.karyawanId);

	const body = await event.request.json().catch(() => null);
	if (!body) throw error(400, 'Body tidak valid.');
	const item_id = Number(body.item_id);
	const rak_id = Number(body.rak_id);
	const client_txn_id = String(body.client_txn_id || '').trim();
	if (!(item_id > 0)) throw error(400, 'Barang tidak valid.');
	if (!(rak_id > 0)) throw error(400, 'Rak tidak valid.');
	if (!client_txn_id) throw error(400, 'client_txn_id wajib.');
	if (body.hitung_fisik === null || body.hitung_fisik === '' || body.hitung_fisik === undefined) {
		throw error(400, 'Isi hitungan fisik rak.');
	}

	try {
		const hasil = await sesuaikanRakInOut({
			item_id,
			rak_id,
			hitung_fisik: Number(body.hitung_fisik),
			alasan: String(body.alasan || ''),
			keterangan: String(body.keterangan || '').slice(0, 300),
			client_txn_id,
			karyawan_id: session.karyawanId,
			karyawan_nama: session.nama
		});
		return json(hasil, { status: hasil.ok ? 200 : hasil.status });
	} catch (e) {
		console.error('[api/kiosk/gudang/inout/sesuaikan-rak] gagal', e);
		throw error(502, 'Gagal menyimpan penyesuaian rak. Coba lagi.');
	}
};
