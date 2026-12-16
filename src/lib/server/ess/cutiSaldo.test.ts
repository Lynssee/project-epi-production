// getSisaCutiTahunIni — pengambilan data Directus + rumus cutiQuota (aturan Admin HRD).
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/server/directus', () => ({ directusServerJson: vi.fn() }));
vi.mock('$lib/server/ess/divisi', () => ({ listKaryawanIdsByDivisi: vi.fn() }));
vi.mock('$lib/server/ess/time', () => ({ todayJakarta: vi.fn(() => '2026-12-16') }));

const { directusServerJson } = await import('$lib/server/directus');
const { getSisaCutiTahunIni } = await import('./cuti');
const mocked = vi.mocked(directusServerJson);

function siapkan(tanggalMasuk: string | null, cuti: Record<string, unknown>[]) {
	mocked.mockImplementation((async (path: string) => {
		if (path.startsWith('/items/kebijakan_cuti')) return { data: [{ tahun_berlaku: 2026, hak_tahunan_hari: 12, carry_over_expiry_bulan: 3, carry_over_expiry_tanggal: 31, cuti_bersama_potong_kuota: true }] };
		if (path.startsWith('/items/cuti_kategori')) return { data: [{ id: 1, nama: 'Cuti Tahunan', kelompok: 'tahunan', potong_cuti_tahunan: true }, { id: 2, nama: 'Cuti Sakit', kelompok: 'sakit', potong_cuti_tahunan: false }] };
		if (path.startsWith('/items/holidays')) return { data: ['2026-03-18', '2026-03-20', '2026-03-23', '2026-03-24', '2026-12-31'].map((date) => ({ date })) };
		if (path.startsWith('/items/karyawan/')) return { data: { tanggal_masuk: tanggalMasuk } };
		if (path.startsWith('/items/cuti_karyawan')) return { data: cuti };
		throw new Error(`tak terduga: ${path}`);
	}) as typeof directusServerJson);
}

beforeEach(() => {
	mocked.mockReset();
});

describe('getSisaCutiTahunIni', () => {
	it('karyawan lama: 12 − 4 cuti bersama − pengajuan & rekap HRD; cuti sakit & cuti bersama 31 Des (belum lewat) tidak memotong', async () => {
		siapkan('2019-03-01', [
			{ tanggal_mulai: '2026-09-10', jumlah_hari: 2, jenis_cuti: 'Cuti Tahunan', kategori_id: 1 },
			{ tanggal_mulai: '2026-10-01', jumlah_hari: 0.5, jenis_cuti: 'Cuti Tahunan', kategori_id: 1 }, // rekap HRD "C 1/2"
			{ tanggal_mulai: '2026-11-02', jumlah_hari: 3, jenis_cuti: 'Cuti Sakit', kategori_id: 2 }
		]);
		const s = await getSisaCutiTahunIni(124);
		expect(s.tahun).toBe(2026);
		expect(s.sisa).toBe(5.5);
		expect(s.terpakai_pengajuan).toBe(2.5);
		expect(s.potongan_cuti_bersama).toBe(4);
		expect(s.total_hak).toBe(12);
	});

	it('hanya mengambil cuti Disetujui 3 tahun terakhir milik karyawan tsb', async () => {
		siapkan('2019-03-01', []);
		await getSisaCutiTahunIni(124);
		const cutiCall = mocked.mock.calls.map((c) => String(c[0])).find((p) => p.startsWith('/items/cuti_karyawan'))!;
		const q = new URLSearchParams(cutiCall.split('?')[1]);
		expect(q.get('filter[karyawan_id][_eq]')).toBe('124');
		expect(q.get('filter[status][_eq]')).toBe('Disetujui');
		expect(q.get('filter[tanggal_mulai][_gte]')).toBe('2024-01-01');
	});

	it('karyawan baru (masuk Okt 2026) tidak minus', async () => {
		siapkan('2026-10-19', []);
		const s = await getSisaCutiTahunIni(376);
		expect(s.sisa).toBe(0);
		expect(s.eligible).toBe(false);
		expect(s.eligible_date).toBe('2027-10-19');
	});
});
