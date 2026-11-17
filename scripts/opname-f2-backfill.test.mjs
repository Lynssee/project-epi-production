import { describe, it, expect } from 'vitest';
import { rentangUtc, keIso, qtyFisikDariNotes, catatanDariNotes, rakDariNotes, susunRencana } from './opname-f2-backfill.mjs';

describe('parser notes', () => {
	const n = 'Opname kiosk oleh RIZALDI: sistem 181.65 → fisik 20.33. [ADJUSTMENT RAK RAK A6] CUST : JTCC [kiosk #169]';
	it('qty fisik, rak, catatan operator', () => {
		expect(qtyFisikDariNotes(n)).toBe(20.33);
		expect(rakDariNotes(n)).toBe('RAK A6');
		expect(catatanDariNotes(n)).toBe('CUST : JTCC');
	});
	it('label sistem & penanda kiosk bukan catatan', () => {
		expect(catatanDariNotes('… [ADJUSTMENT RAK A1] Hitung fisik saat menambahkan barang ke rak [kiosk #325]')).toBe('');
		expect(catatanDariNotes('… [ADJUSTMENT RAK A1] Hitung fisik barang baru (didaftarkan dari kiosk) [kiosk #3]')).toBe('');
		expect(catatanDariNotes('… [ADJUSTMENT RAK A1] [kiosk #329]')).toBe('');
		expect(catatanDariNotes('Opname kiosk oleh X: sistem 1 → fisik 2.')).toBe('');
	});
});

describe('waktu', () => {
	it('tanggal WIB → rentang UTC; datetime tanpa zona dianggap UTC', () => {
		expect(rentangUtc('2026-11-16', '2026-11-17')).toEqual(['2026-11-15T17:00:00.000Z', '2026-11-17T16:59:59.000Z']);
		expect(() => rentangUtc('16-11-2026', '2026-11-17')).toThrow();
		expect(keIso('2026-11-16T02:56:26')).toBe('2026-11-16T02:56:26.000Z');
		expect(keIso('2026-11-16T02:56:26.000Z')).toBe('2026-11-16T02:56:26.000Z');
	});
});

describe('susunRencana', () => {
	const namaRak = new Map([[135, 'RAK A2'], [1, 'Bojongkulur']]);
	const tx = [
		{ item_id: 10, gudang_id: 135, category_transaction: 'OPNAME_ADJ', source: 'field:AGUS', notes: 'sistem 10 → fisik 6. [ADJUSTMENT RAK RAK A2] Cust: SURGIKA [kiosk #1]', transaction_date: '2026-11-16T02:00:00' },
		{ item_id: 10, gudang_id: 135, category_transaction: 'OPNAME_ADJ', source: 'field:AGUS', notes: 'sistem 6 → fisik 7. [ADJUSTMENT RAK RAK A2] CUST : ESKOL [kiosk #1]', transaction_date: '2026-11-16T05:00:00' },
		{ item_id: 11, gudang_id: 1, category_transaction: 'TRANSFER-RAK-OUT', reference_type: 'ALOKASI_OPNAME', client_txn_id: 'x:alok-induk', transaction_date: '2026-11-16T03:00:00' },
		{ item_id: 11, gudang_id: 135, category_transaction: 'TRANSFER-RAK-IN', reference_type: 'ALOKASI_OPNAME', client_txn_id: 'x:alok-rak', transaction_date: '2026-11-16T03:00:00' },
		{ item_id: 13, gudang_id: null, category_transaction: 'DELIVERY_NOTE', source: 'erp', transaction_date: '2026-11-16T04:00:00' }
	];
	const lsu = [
		{ id: 10, last_stock_update: '2026-11-16T05:00:01' },
		{ id: 12, last_stock_update: '2026-11-16T06:00:00' }, // hitungan cocok
		{ id: 13, last_stock_update: '2026-11-16T04:00:00' } // dari surat jalan → ambigu
	];
	const placements = [
		{ id: 900, gudang_id: 135, identitas_barang_id: 10, catatan_opname: null },
		{ id: 901, gudang_id: 135, identitas_barang_id: 11, catatan_opname: null }
	];

	it('menandai opname (terbaru per barang), hitungan cocok; non-opname = ambigu', () => {
		const r = susunRencana({ tx, lsu, items: [], placements, namaRak });
		const by = Object.fromEntries(r.tulisBarang.map((b) => [b.id, b]));
		expect(by[10]).toMatchObject({ last_opname_qty: 7, last_opname_ref: 'KIOSK RAK A2', last_opname_at: '2026-11-16T05:00:00.000Z' });
		expect(by[11]).toMatchObject({ last_opname_qty: null, last_opname_ref: 'KIOSK RAK A2' });
		expect(by[12]).toMatchObject({ last_opname_ref: 'KIOSK (hitungan cocok)' });
		expect(by[13]).toBeUndefined();
		expect(r.ambigu).toEqual([13]);
	});

	it('detik yang sama: OPNAME_ADJ (ada qty) menang atas baris alokasi', () => {
		const t2 = [
			{ item_id: 20, gudang_id: 135, category_transaction: 'OPNAME_ADJ', source: 'field:AGUS', notes: 'sistem 0 → fisik 9. [ADJUSTMENT RAK RAK A2] [kiosk #1]', transaction_date: '2026-11-16T03:00:00' },
			{ item_id: 20, gudang_id: 135, category_transaction: 'TRANSFER-RAK-IN', reference_type: 'ALOKASI_OPNAME', client_txn_id: 'y:alok-rak', transaction_date: '2026-11-16T03:00:00' }
		];
		const r = susunRencana({ tx: t2, lsu: [], items: [], placements: [], namaRak });
		expect(r.tulisBarang[0]).toMatchObject({ id: 20, last_opname_qty: 9 });
	});

	it('catatan terbaru per (rak, barang) ke penempatan yang masih kosong', () => {
		const r = susunRencana({ tx, lsu, items: [], placements, namaRak });
		expect(r.tulisCatatan).toEqual([expect.objectContaining({ id: 900, catatan_opname: 'CUST : ESKOL', catatan_opname_oleh: 'AGUS' })]);
	});

	it('idempoten: last_opname_at lebih baru & catatan rak yang sudah ada TIDAK ditimpa', () => {
		const r = susunRencana({
			tx,
			lsu,
			items: [{ id: 10, last_opname_at: '2026-11-17T01:00:00' }],
			placements: [{ ...placements[0], catatan_opname: 'dari F1' }, placements[1]],
			namaRak
		});
		expect(r.tulisBarang.find((b) => b.id === 10)).toBeUndefined();
		expect(r.dilewatiBarang).toBe(1);
		expect(r.tulisCatatan).toEqual([]);
		expect(r.dilewatiCatatan).toBe(1);
	});
});
