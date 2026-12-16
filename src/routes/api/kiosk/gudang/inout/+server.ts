// src/routes/api/kiosk/gudang/inout/+server.ts
// Kiosk "Barang Masuk / Keluar Harian" — F1 (4 Des 2026): barang KELUAR di luar dokumen.
//   GET  → setelan menu + daftar alasan (kode stock_activity_types yang tampil_di_kiosk).
//   POST → multipart: item_id, rak_id, quantity, kode, spk_id?, catatan?, client_txn_id, foto?
// Penolakan bisnis (saldo rak kurang, sesi opname) dibalas JSON ber-`kode` supaya kiosk bisa
// menawarkan "Sesuaikan rak". Logika di $lib/server/kioskInOut.ts.

import { json, error, type RequestHandler } from '@sveltejs/kit';
import { requireKioskSession } from '$lib/server/kioskAuth';
import { directusServerUpload } from '$lib/server/directus';
import { hasilSudahAda, muatAlasanInOut, requireAksesInOut, submitKeluarKiosk, validasiKeluar } from '$lib/server/kioskInOut';

const FOTO_MAX_BYTES = 8 * 1024 * 1024;

export const GET: RequestHandler = async (event) => {
	const session = requireKioskSession(event);
	const settings = await requireAksesInOut(session.karyawanId);
	const alasan = await muatAlasanInOut().catch((e) => {
		console.error('[api/kiosk/gudang/inout] gagal memuat alasan', e);
		throw error(503, 'Gagal memuat daftar alasan. Coba lagi.');
	});
	return json({
		mode: settings.mode,
		modePotong: settings.modePotong,
		alasanKeluar: alasan.filter((a) => a.arah === 'OUT'),
		alasanAdjust: settings.alasanAdjust
	});
};

export const POST: RequestHandler = async (event) => {
	const session = requireKioskSession(event);
	const settings = await requireAksesInOut(session.karyawanId);

	const form = await event.request.formData().catch(() => null);
	if (!form) throw error(400, 'Body tidak valid.');
	const num = (k: string) => Number(form.get(k));
	const item_id = num('item_id');
	const rak_id = num('rak_id');
	const quantity = num('quantity');
	const spk_id = num('spk_id') > 0 ? num('spk_id') : null;
	const kode = String(form.get('kode') || '').trim();
	const catatan = String(form.get('catatan') || '').slice(0, 300);
	const client_txn_id = String(form.get('client_txn_id') || '').trim();
	const foto = form.get('foto');
	const adaFoto = foto instanceof File && foto.size > 0;

	if (!(item_id > 0)) throw error(400, 'Barang tidak valid.');
	if (!(rak_id > 0)) throw error(400, 'Pilih rak asal barang.');
	if (!kode) throw error(400, 'Pilih alasan barang keluar.');
	if (!client_txn_id) throw error(400, 'client_txn_id wajib.');
	if (adaFoto && (foto as File).size > FOTO_MAX_BYTES) throw error(400, 'Foto terlalu besar (maks 8 MB).');

	const base = { item_id, rak_id, quantity, kode, spk_id, catatan, client_txn_id, karyawan_id: session.karyawanId, karyawan_nama: session.nama };

	// Tekan dua kali / retry setelah sukses → kembalikan hasil lama, tanpa unggah foto lagi.
	const ada = await hasilSudahAda(client_txn_id);
	if (ada) return json(ada);

	// Validasi dulu supaya penolakan (alasan/SPK/barang) tidak menyisakan foto yatim di Directus.
	const v = await validasiKeluar({ ...base, ada_foto: adaFoto }, settings);
	if (!v.ok) return json(v, { status: v.status });

	let foto_file_id: string | null = null;
	if (adaFoto) {
		const up = new FormData();
		up.append('title', `In-Out kiosk ${kode} - ${session.nama}`);
		up.append('file', foto as File, `inout-${item_id}-${Date.now()}.jpg`);
		const r = await directusServerUpload(up);
		if (!r.ok) throw error(502, 'Gagal mengunggah foto bukti.');
		foto_file_id = (await r.json().catch(() => null))?.data?.id ?? null;
	}

	try {
		const hasil = await submitKeluarKiosk({ ...base, foto_file_id }, v);
		return json(hasil, { status: hasil.ok ? 200 : hasil.status });
	} catch (e) {
		console.error('[api/kiosk/gudang/inout] gagal menyimpan', e);
		throw error(502, (e as Error)?.message || 'Gagal menyimpan. Coba lagi.');
	}
};
