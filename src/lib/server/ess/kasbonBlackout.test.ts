import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/directus', () => ({ directusServerJson: vi.fn() }));
vi.mock('$lib/server/ess/divisi', () => ({ listKaryawanIdsByDivisi: vi.fn(), listKaryawanIdsUnderKepala: vi.fn() }));

import {
	cekBlackoutKasbon,
	mingguKeDalamBulan,
	parseBlackoutMinggu,
	pesanBlackoutKasbon
} from '$lib/server/ess/kasbon';

/** Jam 12:00 WIB pada tanggal tertentu. */
const wib = (ymd: string, jam = '12:00') => new Date(`${ymd}T${jam}:00+07:00`);

describe('mingguKeDalamBulan', () => {
	it.each([
		[1, 1], [7, 1], [8, 2], [14, 2], [15, 3], [21, 3], [22, 4], [28, 4], [29, 4], [31, 4]
	])('tgl %i → minggu %i', (tgl, minggu) => {
		expect(mingguKeDalamBulan(tgl)).toBe(minggu);
	});
});

describe('parseBlackoutMinggu', () => {
	it('null/tak valid → default [1,4]', () => {
		expect(parseBlackoutMinggu(null)).toEqual([1, 4]);
		expect(parseBlackoutMinggu(undefined)).toEqual([1, 4]);
		expect(parseBlackoutMinggu('1,4')).toEqual([1, 4]);
	});
	it('array kosong = selalu buka', () => {
		expect(parseBlackoutMinggu([])).toEqual([]);
	});
	it('membuang nilai di luar 1-4 & duplikat, string angka diterima', () => {
		expect(parseBlackoutMinggu(['4', 1, 1, 9, 0])).toEqual([1, 4]);
	});
});

describe('cekBlackoutKasbon (default minggu 1 & 4)', () => {
	const m = [1, 4];
	it('16 Des (minggu 3) BUKA — kasus Asep', () => {
		expect(cekBlackoutKasbon(wib('2026-12-16'), m)).toEqual({ tutup: false, minggu: 3 });
	});
	it('minggu 2 buka', () => {
		expect(cekBlackoutKasbon(wib('2026-12-08'), m).tutup).toBe(false);
	});
	it('minggu 1 & 4 tutup', () => {
		expect(cekBlackoutKasbon(wib('2026-12-03'), m).tutup).toBe(true);
		expect(cekBlackoutKasbon(wib('2026-12-22'), m).tutup).toBe(true);
		expect(cekBlackoutKasbon(wib('2026-12-31'), m).tutup).toBe(true);
	});
	it('pakai tanggal WIB, bukan UTC (01:00 WIB tgl 15 = 18:00 UTC tgl 14)', () => {
		expect(cekBlackoutKasbon(wib('2026-12-15', '01:00'), m).minggu).toBe(3);
		expect(cekBlackoutKasbon(wib('2026-12-22', '01:00'), m).tutup).toBe(true);
	});
});

describe('pesanBlackoutKasbon', () => {
	it('menyebut minggu tutup & minggu buka', () => {
		const pesan = pesanBlackoutKasbon(4, [1, 4]);
		expect(pesan).toContain('minggu 4');
		expect(pesan).toContain('minggu 2 & 3');
	});
});
