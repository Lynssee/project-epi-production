import { describe, it, expect } from 'vitest';
import {
	FILTER_BARANG_AKTIF,
	FILTER_BUKAN_MERGED,
	denganBarangAktif,
	denganBukanMerged
} from './barangAktif';

describe('barangAktif filter helpers', () => {
	it('mengembalikan FILTER_BARANG_AKTIF saat filter kosong', () => {
		expect(denganBarangAktif()).toEqual(FILTER_BARANG_AKTIF);
		expect(denganBarangAktif(null)).toEqual(FILTER_BARANG_AKTIF);
		expect(denganBarangAktif({})).toEqual(FILTER_BARANG_AKTIF);
	});

	it('menggabungkan filter pencarian dengan AND is_aktif=true dan status != merged', () => {
		const q = { nama_barang_lengkap: { _icontains: 'EPOXY' } };
		expect(denganBarangAktif(q)).toEqual({
			_and: [q, FILTER_BARANG_AKTIF]
		});
		expect(denganBukanMerged(q)).toEqual({
			_and: [q, FILTER_BUKAN_MERGED]
		});
	});
});

