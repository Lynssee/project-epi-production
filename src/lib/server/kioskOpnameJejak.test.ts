import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({ directusServerJson: vi.fn() }));
vi.mock('$lib/server/directus', () => ({ directusServerJson: m.directusServerJson }));

import { aktifkanBilaCutoff, bersihkanCatatan, fieldCatatanPlacement, simpanCatatanPlacement, tandaiOpnameBarang } from './kioskOpnameJejak';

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

	it('tanpa catatan: PATCH penanda opname + aktifkan-bila-cutoff (2 call)', async () => {
		await tandaiOpnameBarang({ ...dasar, catatan: '' });
		expect(m.directusServerJson).toHaveBeenCalledTimes(2);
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
		expect(panggilan('PATCH', '/items/gudang_item_placement')).toHaveLength(0);
		expect(panggilan('PATCH', '/items/identitas_barang/7')).toHaveLength(1);
	});

	it('F5: aktifkan lagi HANYA barang yang nonaktif karena cutoff opname (PATCH bersyarat)', async () => {
		await aktifkanBilaCutoff(7);
		const [url, init] = panggilan('PATCH', '/items/identitas_barang?')[0];
		expect(url).toBe('/items/identitas_barang?fields=id');
		const body = JSON.parse(init.body);
		expect(body.query.filter._and).toEqual([{ id: { _eq: 7 } }, { is_aktif: { _eq: false } }, { nonaktif_alasan: { _eq: 'tidak_ikut_opname' } }]);
		expect(body.data).toEqual({ is_aktif: true, nonaktif_alasan: null, nonaktif_at: null, nonaktif_oleh: null });
	});

	it('F5: gagal mengaktifkan tidak melempar', async () => {
		m.directusServerJson.mockRejectedValue(new Error('down'));
		await expect(aktifkanBilaCutoff(7)).resolves.toBeUndefined();
	});

	it('Directus gagal → tidak melempar (stok sudah tersimpan)', async () => {
		m.directusServerJson.mockRejectedValue(new Error('down'));
		await expect(tandaiOpnameBarang({ ...dasar, placementId: 9, catatan: 'JTCC' })).resolves.toBeUndefined();
	});
});

describe('penanda sudah dihitung (periode opname)', () => {
	it('batas periode: tanggal mulai WIB menang, cadangan frequency_days', async () => {
		const { batasPeriodeOpnameMs } = await import('./kioskOpnameJejak');
		const now = Date.parse('2026-11-24T03:00:00Z');
		expect(batasPeriodeOpnameMs('2026-11-16', 30, now)).toBe(Date.parse('2026-11-15T17:00:00Z'));
		expect(batasPeriodeOpnameMs('', 10, now)).toBe(now - 10 * 86400000);
		expect(batasPeriodeOpnameMs(null, 0, now)).toBe(null);
	});

	it('sudahDiopname: datetime Directus tanpa zona = UTC', async () => {
		const { sudahDiopname } = await import('./kioskOpnameJejak');
		const batas = Date.parse('2026-11-15T17:00:00Z');
		expect(sudahDiopname('2026-11-16T11:27:37', batas)).toBe(true);
		expect(sudahDiopname('2026-11-15T16:59:59', batas)).toBe(false);
		expect(sudahDiopname(null, batas)).toBe(false);
		expect(sudahDiopname('2026-11-16T11:27:37', null)).toBe(false);
	});

	it('muatBatasOpname membaca setelan sekali lalu memakai cache', async () => {
		const { muatBatasOpname, _resetCacheBatasOpname } = await import('./kioskOpnameJejak');
		_resetCacheBatasOpname();
		m.directusServerJson.mockImplementation(async (url: string) => {
			if (String(url).includes('periode_mulai')) return { data: [{ setting_value: '"2026-11-16"' }] };
			return { data: [] };
		});
		const a = await muatBatasOpname();
		const b = await muatBatasOpname();
		expect(a).toBe(Date.parse('2026-11-15T17:00:00Z'));
		expect(b).toBe(a);
		expect(m.directusServerJson.mock.calls.filter(([u]) => String(u).startsWith('/items/system_settings'))).toHaveLength(2);
	});
});
