import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ directusServerJson: vi.fn() }));
vi.mock('$lib/server/directus', () => ({ directusServerJson: m.directusServerJson }));

import { bersihkanCatatan, fieldCatatanPlacement, simpanCatatanPlacement, tandaiOpnameBarang } from './kioskOpnameJejak';

const panggilan = (method: string, prefix: string) =>
	m.directusServerJson.mock.calls.filter(([url, init]) => String(url).startsWith(prefix) && (init?.method || 'GET') === method);

beforeEach(() => {
	m.directusServerJson.mockReset();
	m.directusServerJson.mockResolvedValue({ data: {} });
});

describe('bersihkanCatatan', () => {
	it('spasi dirapikan, dipotong 500, non-string → kosong', () => {
		expect(bersihkanCatatan('  CUST :   TCMP \n')).toBe('CUST : TCMP');
		expect(bersihkanCatatan('x'.repeat(600))).toHaveLength(500);
		expect(bersihkanCatatan(null)).toBe('');
		expect(bersihkanCatatan({ a: 1 })).toBe('');
	});
});

describe('fieldCatatanPlacement', () => {
	it('catatan kosong tidak menghapus catatan lama (null = tidak ditulis)', () => {
		expect(fieldCatatanPlacement('   ', 'Agus', 't')).toBeNull();
		expect(fieldCatatanPlacement('CUST : TCMP', 'Agus', 't')).toEqual({
			catatan_opname: 'CUST : TCMP',
			catatan_opname_at: 't',
			catatan_opname_oleh: 'Agus'
		});
	});
});

describe('simpanCatatanPlacement', () => {
	it('gagal tulis → false, tidak melempar', async () => {
		m.directusServerJson.mockRejectedValue(new Error('down'));
		expect(await simpanCatatanPlacement(9, 'CUST : TCMP', 'Agus', 't')).toBe(false);
	});
});

describe('tandaiOpnameBarang', () => {
	const dasar = { itemId: 7, rakId: 51, qty: 6, ref: 'KIOSK', oleh: 'Agus' };

	it('tanpa catatan: hanya PATCH penanda opname barang (1 call)', async () => {
		await tandaiOpnameBarang({ ...dasar, catatan: '' });
		expect(m.directusServerJson).toHaveBeenCalledTimes(1);
		const body = JSON.parse(panggilan('PATCH', '/items/identitas_barang/7')[0][1].body);
		expect(body).toMatchObject({ last_opname_qty: 6, last_opname_ref: 'KIOSK' });
		expect(body.last_opname_at).toBeTruthy();
	});

	it('dengan catatan & placement belum diketahui: cari placement (rak, barang) lalu tulis catatan', async () => {
		m.directusServerJson.mockImplementation(async (url: string) =>
			url.startsWith('/items/gudang_item_placement?') ? { data: [{ id: 33 }] } : { data: {} }
		);
		await tandaiOpnameBarang({ ...dasar, catatan: 'CUST : TCMP' });
		const body = JSON.parse(panggilan('PATCH', '/items/gudang_item_placement/33')[0][1].body);
		expect(body.catatan_opname).toBe('CUST : TCMP');
	});

	it('placement sudah diketahui: tidak query placement lagi', async () => {
		await tandaiOpnameBarang({ ...dasar, placementId: 9, catatan: 'JTCC' });
		expect(panggilan('GET', '/items/gudang_item_placement?')).toHaveLength(0);
		expect(panggilan('PATCH', '/items/gudang_item_placement/9')).toHaveLength(1);
	});

	it('tanpa rak: catatan tidak bisa ditempel ke rak, penanda barang tetap ditulis', async () => {
		await tandaiOpnameBarang({ ...dasar, rakId: null, catatan: 'JTCC' });
		expect(m.directusServerJson).toHaveBeenCalledTimes(1);
	});

	it('Directus gagal → tidak melempar (stok sudah tersimpan)', async () => {
		m.directusServerJson.mockRejectedValue(new Error('down'));
		await expect(tandaiOpnameBarang({ ...dasar, placementId: 9, catatan: 'JTCC' })).resolves.toBeUndefined();
	});
});
