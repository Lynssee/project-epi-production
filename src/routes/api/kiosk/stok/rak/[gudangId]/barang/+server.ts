// src/routes/api/kiosk/stok/rak/[gudangId]/barang/+server.ts
// Kelola Rak (Kiosk Gudang): cari barang master untuk DITAMBAHKAN ke rak ini. Tiap hasil
// membawa flag `sudah_di_rak` + nama rak lain tempat barang itu sudah ditempatkan + catatan rak.
// Query: ?q=<kata-kata nama/kode> (min 2 karakter) &offset=<n> (halaman berikutnya).
// Tiap kata wajib cocok, urutan bebas (lihat kioskCariBarang). Jumlah per halaman diatur admin
// lewat system_settings `kiosk.cari_barang.limit`.

import { json, error, type RequestHandler } from '@sveltejs/kit';
import { requireKioskSession } from '$lib/server/kioskAuth';
import { cariBarangUntukRak } from '$lib/server/kioskStok';
import { readKioskCariLimit } from '$lib/server/kioskSettings';
import { parseOffset } from '$lib/server/kioskCariBarang';

export const GET: RequestHandler = async (event) => {
	requireKioskSession(event);
	const gudangId = Number(event.params.gudangId);
	if (!Number.isFinite(gudangId) || gudangId <= 0) throw error(400, 'ID rak tidak valid.');
	const q = (event.url.searchParams.get('q') || '').trim();
	if (q.length < 2) throw error(400, 'Ketik minimal 2 huruf untuk mencari barang.');
	const offset = parseOffset(event.url.searchParams.get('offset'));

	const limit = await readKioskCariLimit();
	const { hits, ada_lagi } = await cariBarangUntukRak(q, gudangId, limit, offset);
	return json({ q, hits, ada_lagi, offset_berikut: ada_lagi ? offset + hits.length : null });
};
