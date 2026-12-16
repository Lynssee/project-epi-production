import { describe, expect, it } from 'vitest';
import {
	computeSisaCuti,
	getEligibleDate,
	hitungHakCuti,
	hitungSaldoCutiBerantai,
	isPotongCutiTahunan,
	ringkasPemakaianCuti,
	tanggalHangusCarryOver,
	type BarisCuti,
	type KategoriCuti,
	type SumberSaldoCuti
} from './cutiQuota';

// Data riil 2026: 4 cuti bersama (Nyepi 18/3, Idul Fitri 20, 23, 24/3).
const CB_2026 = ['2026-03-18', '2026-03-20', '2026-03-23', '2026-03-24'];
const KEBIJAKAN = { hak_tahunan_hari: 12, carry_over_expiry_bulan: 3, carry_over_expiry_tanggal: 31, cuti_bersama_potong_kuota: true };

const kategori = new Map<string, KategoriCuti>([
	['1', { id: 1, nama: 'Cuti Tahunan', kelompok: 'tahunan', potong_cuti_tahunan: true }],
	['2', { id: 2, nama: 'Cuti Sakit', kelompok: 'sakit', potong_cuti_tahunan: false }],
	['18', { id: 18, nama: 'Cuti Jam-Jaman', kelompok: 'izin', potong_cuti_tahunan: true }]
]);

function sumber(p: Partial<SumberSaldoCuti> & { pemakaian?: Record<number, BarisCuti[]>; cb?: Record<number, string[]> }): SumberSaldoCuti {
	return {
		tanggalMasuk: p.tanggalMasuk ?? '2019-03-01',
		hariIni: p.hariIni ?? '2026-12-16',
		kebijakanTahun: p.kebijakanTahun ?? (() => KEBIJAKAN),
		pemakaianTahun: (th) => p.pemakaian?.[th] ?? [],
		cutiBersamaTahun: (th) => (p.cb?.[th] ?? []).filter((d) => d <= (p.hariIni ?? '2026-12-16'))
	};
}

const cuti = (tanggal: string, hari: number): BarisCuti => ({ tanggal_mulai: tanggal, jumlah_hari: hari, jenis_cuti: 'Cuti Tahunan' });

describe('hitungHakCuti / getEligibleDate', () => {
	it('karyawan lama dapat hak penuh', () => {
		expect(hitungHakCuti(12, '2019-03-01', 2026)).toBe(12);
	});
	it('masa kerja < 1 tahun di akhir tahun → 0', () => {
		expect(hitungHakCuti(12, '2026-07-27', 2026)).toBe(0);
	});
	it('genap 1 tahun di tengah tahun → prorata dari bulan berhak', () => {
		expect(getEligibleDate('2025-09-08')).toBe('2026-09-08');
		expect(hitungHakCuti(12, '2025-09-08', 2026)).toBe(4); // Sep–Des
		expect(hitungHakCuti(12, '2025-12-15', 2026)).toBe(1);
	});
	it('tanggal masuk kosong/tidak valid → 0', () => {
		expect(hitungHakCuti(12, null, 2026)).toBe(0);
		expect(hitungHakCuti(12, 'bukan-tanggal', 2026)).toBe(0);
	});
});

describe('isPotongCutiTahunan', () => {
	it('kategori menentukan, fallback nama jenis', () => {
		expect(isPotongCutiTahunan({ kategori_id: 1 }, kategori)).toBe(true);
		expect(isPotongCutiTahunan({ kategori_id: 2, jenis_cuti: 'Cuti Tahunan' }, kategori)).toBe(false);
		expect(isPotongCutiTahunan({ kategori_id: { id: 18 } }, kategori)).toBe(true);
		expect(isPotongCutiTahunan({ jenis_cuti: 'Cuti Tahunan' }, kategori)).toBe(true);
		expect(isPotongCutiTahunan({ jenis_cuti: 'Cuti Sakit' }, kategori)).toBe(false);
	});
	it('cuti khusus (sub jenis terisi) tidak pernah memotong', () => {
		expect(isPotongCutiTahunan({ kategori_id: 1, sub_jenis_cuti_khusus: 'menikah' }, kategori)).toBe(false);
	});
});

describe('tanggalHangusCarryOver / ringkasPemakaianCuti', () => {
	it('default 31 Maret, tanggal di-clamp ke akhir bulan', () => {
		expect(tanggalHangusCarryOver(KEBIJAKAN, 2027)).toBe('2027-03-31');
		expect(tanggalHangusCarryOver({ carry_over_expiry_bulan: 2, carry_over_expiry_tanggal: 31 }, 2027)).toBe('2027-02-28');
	});
	it('memisahkan pemakaian ≤ tanggal hangus', () => {
		expect(ringkasPemakaianCuti([cuti('2027-02-10', 2), cuti('2027-04-01', 1.5)], KEBIJAKAN, 2027)).toEqual({ total: 3.5, sampaiHangus: 2 });
	});
});

describe('computeSisaCuti — aturan 2026', () => {
	it('karyawan lama tanpa cuti: 12 − 4 cuti bersama = 8', () => {
		const s = computeSisaCuti({ kebijakan: KEBIJAKAN, tanggalMasuk: '2019-03-01', cutiBersamaDates: CB_2026, tahun: 2026, hariIni: '2026-12-16' });
		expect(s.sisa).toBe(8);
		expect(s.cuti_bersama_terpotong).toBe(4);
	});
	it('pemakaian (pengajuan + rekap HRD) mengurangi sisa', () => {
		const s = computeSisaCuti({ kebijakan: KEBIJAKAN, tanggalMasuk: '2019-03-01', terpakai: 3.5, cutiBersamaDates: CB_2026, tahun: 2026, hariIni: '2026-12-16' });
		expect(s.sisa).toBe(4.5);
		expect(s.terpakai).toBe(7.5);
	});
	it('cuti bersama belum lewat tidak memotong (dipanggil dengan tanggal yang sudah lewat saja)', () => {
		const s = computeSisaCuti({ kebijakan: KEBIJAKAN, tanggalMasuk: '2019-03-01', cutiBersamaDates: [], tahun: 2026, hariIni: '2026-02-01' });
		expect(s.sisa).toBe(12);
	});
	it('karyawan baru (masuk Okt 2026) tidak minus karena cuti bersama Maret', () => {
		const s = computeSisaCuti({ kebijakan: KEBIJAKAN, tanggalMasuk: '2026-10-19', cutiBersamaDates: CB_2026, tahun: 2026, hariIni: '2026-12-16' });
		expect(s.sisa).toBe(0);
		expect(s.eligible).toBe(false);
		expect(s.cuti_bersama_terpotong).toBe(0);
	});
	it('genap 1 tahun Sep 2026: cuti bersama Maret (sebelum berhak) tidak memotong', () => {
		const s = computeSisaCuti({ kebijakan: KEBIJAKAN, tanggalMasuk: '2025-09-08', terpakai: 1, cutiBersamaDates: CB_2026, tahun: 2026, hariIni: '2026-12-16' });
		expect(s.hak_tahunan).toBe(4);
		expect(s.sisa).toBe(3);
	});
	it('potong cuti bersama bisa dimatikan lewat kebijakan', () => {
		const s = computeSisaCuti({ kebijakan: { ...KEBIJAKAN, cuti_bersama_potong_kuota: false }, tanggalMasuk: '2019-03-01', cutiBersamaDates: CB_2026, tahun: 2026, hariIni: '2026-12-16' });
		expect(s.sisa).toBe(12);
	});
	it('jatah tahunan mengikuti kebijakan', () => {
		const s = computeSisaCuti({ kebijakan: { ...KEBIJAKAN, hak_tahunan_hari: 14 }, tanggalMasuk: '2019-03-01', cutiBersamaDates: CB_2026, tahun: 2026, hariIni: '2026-12-16' });
		expect(s.sisa).toBe(10);
	});
});

describe('carry-over FIFO & hangus akhir Maret', () => {
	const carry = (hariIni: string, terpakai: number, sampaiHangus: number) =>
		computeSisaCuti({ kebijakan: KEBIJAKAN, tanggalMasuk: '2019-03-01', terpakai, terpakaiSampaiHangus: sampaiHangus, cutiBersamaDates: [], tahun: 2027, carryOver: 5, hariIni });

	it('sebelum hangus: sisa tahun lalu ikut dihitung penuh', () => {
		const s = carry('2027-02-15', 3, 3);
		expect(s.total_hak).toBe(17);
		expect(s.sisa).toBe(14);
	});
	it('setelah 31 Maret: bagian yang belum terpakai hangus, yang sudah terpakai tidak memotong hak tahun ini', () => {
		const s = carry('2027-04-01', 3, 3);
		expect(s.carry_over).toBe(3);
		expect(s.carry_over_hangus).toBe(2);
		expect(s.sisa).toBe(12);
	});
	it('pemakaian setelah hangus memotong hak tahun ini', () => {
		const s = carry('2027-06-01', 4, 1);
		expect(s.carry_over).toBe(1);
		expect(s.sisa).toBe(9);
	});
	it('tepat 31 Maret masih berlaku', () => {
		expect(carry('2027-03-31', 0, 0).sisa).toBe(17);
	});
});

describe('hitungSaldoCutiBerantai', () => {
	it('2026: karyawan lama, 2 hari cuti → 6', () => {
		const s = hitungSaldoCutiBerantai(sumber({ cb: { 2026: CB_2026 }, pemakaian: { 2026: [cuti('2026-09-10', 2)] } }), 2026);
		expect(s.sisa).toBe(6);
	});
	it('Jan 2027: sisa 2026 (6) terbawa, 2027 penuh 12', () => {
		const s = hitungSaldoCutiBerantai(
			sumber({ hariIni: '2027-01-05', cb: { 2026: CB_2026 }, pemakaian: { 2026: [cuti('2026-09-10', 2)] } }),
			2027
		);
		expect(s.carry_over_awal).toBe(6);
		expect(s.sisa).toBe(18);
	});
	it('Apr 2027: sisa 2026 yang tak terpakai hangus', () => {
		const s = hitungSaldoCutiBerantai(
			sumber({ hariIni: '2027-04-02', cb: { 2026: CB_2026 }, pemakaian: { 2026: [cuti('2026-09-10', 2)], 2027: [cuti('2027-02-01', 1)] } }),
			2027
		);
		expect(s.carry_over).toBe(1);
		expect(s.sisa).toBe(12);
	});
	it('tanpa carry-over bila tahun lalu belum berhak', () => {
		const s = hitungSaldoCutiBerantai(sumber({ tanggalMasuk: '2025-09-08', hariIni: '2027-01-05' }), 2027);
		expect(s.carry_over_awal).toBe(4); // 2026 sudah berhak prorata 4 hari, tidak dipakai
		const baru = hitungSaldoCutiBerantai(sumber({ tanggalMasuk: '2026-02-01', hariIni: '2027-03-01' }), 2027);
		expect(baru.carry_over_awal).toBe(0);
		expect(baru.hak_tahunan).toBe(11);
	});
	it('includeCarryOver=false mengabaikan sisa tahun lalu', () => {
		const s = hitungSaldoCutiBerantai(sumber({ hariIni: '2027-01-05' }), 2027, false);
		expect(s.total_hak).toBe(12);
	});
});
