import { describe, it, expect } from 'vitest';
import { rencanakanKoreksi, sisaRumusLama, hariIniWib } from './audit-sisa-cuti.mjs';

const oto = (id, k, t, extra = {}) => ({ id, karyawan_id: k, tanggal_mulai: t, tanggal_selesai: t, jenis_cuti: 'Cuti Tahunan', jumlah_hari: 1, status: 'Disetujui', catatan_hr: 'Dibuat otomatis dari absensi_harian (CUTI)', date_created: `2026-01-01T00:00:0${id.length}Z`, ...extra });
const pengajuan = (id, k, mulai, selesai, hari, extra = {}) => ({ id, karyawan_id: k, tanggal_mulai: mulai, tanggal_selesai: selesai, jenis_cuti: 'Cuti Tahunan', kategori_id: 1, jumlah_hari: hari, status: 'Disetujui', catatan_hr: null, date_created: '2026-01-01T00:00:00Z', ...extra });
const absen = (k, t, status = 'CUTI') => ({ karyawan_id: k, tanggal: t, status });

describe('rencanakanKoreksi', () => {
	it('baris otomatis di hari ke-2 pengajuan 2 hari → dibatalkan (dobel)', () => {
		const { batal } = rencanakanKoreksi({
			cutiRows: [pengajuan('p1', 124, '2026-12-10', '2026-12-11', 2), oto('o1', 124, '2026-12-11')],
			absensiRows: [absen(124, '2026-12-10'), absen(124, '2026-12-11')],
			tanggalLibur: []
		});
		expect([...batal.keys()]).toEqual(['o1']);
	});
	it('baris otomatis yang absensinya sudah HADIR → dibatalkan', () => {
		const { batal } = rencanakanKoreksi({ cutiRows: [oto('o1', 1, '2026-07-16')], absensiRows: [absen(1, '2026-07-16', 'HADIR')], tanggalLibur: [] });
		expect(batal.get('o1')).toMatch(/bukan cuti/);
	});
	it('baris otomatis valid tidak disentuh; ganda disisakan satu', () => {
		const { batal } = rencanakanKoreksi({ cutiRows: [oto('o1', 1, '2026-08-03'), oto('o22', 1, '2026-08-03')], absensiRows: [absen(1, '2026-08-03')], tanggalLibur: [] });
		expect([...batal.keys()]).toEqual(['o22']);
	});
	it('status C di cuti bersama → dibatalkan', () => {
		const { batal } = rencanakanKoreksi({ cutiRows: [oto('o1', 1, '2026-03-20')], absensiRows: [absen(1, '2026-03-20')], tanggalLibur: ['2026-03-20'] });
		expect(batal.has('o1')).toBe(true);
	});
	it('pengajuan ganda persis → sisakan yang tertua', () => {
		const { batal } = rencanakanKoreksi({
			cutiRows: [
				pengajuan('a', 338, '2026-09-30', '2026-09-30', 1, { date_created: '2026-09-21T00:00:00Z' }),
				pengajuan('b', 338, '2026-09-30', '2026-09-30', 1, { date_created: '2026-09-30T00:00:00Z' }),
				pengajuan('c', 338, '2026-09-30', '2026-09-30', 1, { date_created: '2026-09-30T00:00:01Z' })
			],
			absensiRows: [],
			tanggalLibur: []
		});
		expect([...batal.keys()].sort()).toEqual(['b', 'c']);
	});
	it('pengajuan yang dibatalkan/ditolak tidak menutup tanggal', () => {
		const { batal } = rencanakanKoreksi({
			cutiRows: [pengajuan('p1', 1, '2026-08-03', '2026-08-03', 1, { status: 'Ditolak' }), oto('o1', 1, '2026-08-03')],
			absensiRows: [absen(1, '2026-08-03')],
			tanggalLibur: []
		});
		expect(batal.size).toBe(0);
	});
	it('melaporkan status C tanpa baris cuti', () => {
		const { tanpaBaris } = rencanakanKoreksi({ cutiRows: [], absensiRows: [absen(5, '2026-08-03'), absen(5, '2026-08-04', 'HADIR')], tanggalLibur: [] });
		expect(tanpaBaris).toEqual(['5_2026-08-03']);
	});
});

describe('sisaRumusLama (pembanding laporan)', () => {
	it('karyawan masuk Okt 2026 tanpa cuti tampil -1 (bug lama)', () => {
		expect(sisaRumusLama({ tanggalMasuk: '2026-10-19', cutiRows: [], tahun: 2026, jumlahCutiBersama: 4 })).toBe(-1);
	});
});

describe('hariIniWib', () => {
	it('17:30 UTC = keesokan hari di WIB', () => {
		expect(hariIniWib(new Date('2026-12-31T17:30:00Z'))).toBe('2027-01-01');
	});
});
