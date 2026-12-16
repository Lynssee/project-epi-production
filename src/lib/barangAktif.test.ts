import { describe, it, expect } from 'vitest';
import { FILTER_BARANG_AKTIF, FILTER_BUKAN_MERGED, denganBarangAktif, denganBukanMerged, QS_BARANG_AKTIF } from './barangAktif';

describe('barangAktif (F6)', () => {
	it('filter pencarian dibungkus AND dengan syarat aktif / bukan merged', () => {
		const f = { nama_barang_lengkap: { _icontains: 'thinner' } };
		expect(denganBarangAktif(f)).toEqual({ _and: [f, FILTER_BARANG_AKTIF] });
		expect(denganBukanMerged(f)).toEqual({ _and: [f, FILTER_BUKAN_MERGED] });
		expect(denganBarangAktif(null)).toBe(FILTER_BARANG_AKTIF);
		expect(denganBukanMerged({})).toBe(FILTER_BUKAN_MERGED);
	});

	it('status null tetap lolos; bracket QS untuk URL gaya filter[..]', () => {
		expect(FILTER_BUKAN_MERGED._or[0]).toEqual({ status: { _null: true } });
		expect(QS_BARANG_AKTIF).toBe(
			'&filter[_and][0][is_aktif][_eq]=true&filter[_and][1][_or][0][status][_null]=true&filter[_and][1][_or][1][status][_neq]=merged'
		);
	});
});
