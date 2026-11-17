import { describe, it, expect } from 'vitest';
import { kataCari, filterCariBarang, pathCariBarang, potongHalaman, parseOffset, KOLOM_CARI } from './kioskCariBarang';

describe('kataCari', () => {
	it('pecah per spasi, buang duplikat (abaikan huruf besar), maks 6 kata', () => {
		expect(kataCari('  foxafloor   WHITE white ')).toEqual(['foxafloor', 'WHITE']);
		expect(kataCari('a b c d e f g h')).toHaveLength(6);
		expect(kataCari('')).toEqual([]);
	});
});

describe('filterCariBarang', () => {
	it('tiap kata wajib cocok (AND) di salah satu kolom (OR) + barang merged disembunyikan', () => {
		const f: any = filterCariBarang('foxafloor white');
		expect(f._and).toHaveLength(3);
		expect(f._and[0]._or).toHaveLength(KOLOM_CARI.length);
		expect(f._and[1]._or[0]).toEqual({ nama_barang_lengkap: { _icontains: 'white' } });
		expect(f._and[2]).toEqual({ _or: [{ status: { _null: true } }, { status: { _neq: 'merged' } }] });
	});

	it('angka saja → juga cocokkan ID persis', () => {
		const f: any = filterCariBarang('15872');
		expect(f._or[1]).toEqual({ id: { _eq: 15872 } });
	});

	it('kosong → null', () => {
		expect(filterCariBarang('   ')).toBeNull();
	});
});

describe('pathCariBarang & potongHalaman', () => {
	it('meminta limit+1 baris dan offset bila ada', () => {
		const p = pathCariBarang('ox-955', { fields: 'id', limit: 50, offset: 100 })!;
		expect(p).toContain('&limit=51');
		expect(p).toContain('&offset=100');
		expect(p).toContain('sort=nama_barang_lengkap');
		expect(decodeURIComponent(p)).toContain('"_icontains":"ox-955"');
		expect(pathCariBarang('ox-955', { fields: 'id', limit: 50 })).not.toContain('offset');
	});

	it('baris ke-(limit+1) dibuang dan menandai ada_lagi', () => {
		expect(potongHalaman([1, 2, 3], 2)).toEqual({ rows: [1, 2], ada_lagi: true });
		expect(potongHalaman([1, 2], 2)).toEqual({ rows: [1, 2], ada_lagi: false });
	});

	it('offset tidak valid → 0, terlalu besar dibatasi', () => {
		expect(parseOffset(null)).toBe(0);
		expect(parseOffset('-5')).toBe(0);
		expect(parseOffset('abc')).toBe(0);
		expect(parseOffset('99999')).toBe(5000);
	});
});
