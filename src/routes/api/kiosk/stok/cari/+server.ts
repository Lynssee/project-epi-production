// src/routes/api/kiosk/stok/cari/+server.ts
// Cari barang lintas rak dari terminal Kiosk Gudang: "barang X ada di rak mana + qty berapa".
// Guard: sesi kiosk. Query: ?q=<nama atau kode> (min 2 karakter).
// Fase 1, rencana "Penajaman Kiosk Inventory — Cek Lokasi Rak & Qty Barang" (8 Sep 2026).

import { json, error, type RequestHandler } from '@sveltejs/kit';
import { requireKioskSession } from '$lib/server/kioskAuth';
import { cariBarangLintasRakLengkap } from '$lib/server/kioskStok';
import { readKioskCariLimit } from '$lib/server/kioskSettings';

export const GET: RequestHandler = async (event) => {
	requireKioskSession(event);
	const q = (event.url.searchParams.get('q') || '').trim();
	if (q.length < 2) throw error(400, 'Ketik minimal 2 huruf untuk mencari barang.');

	// Tiap kata wajib cocok, urutan bebas (kioskCariBarang); jumlah barang diatur admin.
	// `barang` = ringkasan per barang (total, di rak, belum teralokasi), termasuk barang tanpa rak.
	const { hits, barang } = await cariBarangLintasRakLengkap(q, await readKioskCariLimit());
	return json({ q, hits, barang });
};
