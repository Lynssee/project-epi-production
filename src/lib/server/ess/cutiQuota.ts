// src/lib/server/ess/cutiQuota.ts
// Aturan MURNI saldo Cuti Tahunan (tanpa I/O, tanpa impor) — port 1:1 dari
// erp-epi-1 `src/lib/hrd/cutiQuota.js` (computeSisaCuti & kawan-kawan) supaya angka sisa cuti
// di ESS lapangan sama persis dengan menu Cuti / Cuti Tracker di Admin HRD.
// Bila aturan di erp-epi-1 berubah, ubah juga di sini (dan sebaliknya) — tes: cutiQuota.test.ts.
//
// Sengaja tanpa impor apa pun supaya bisa dipakai juga oleh skrip Node (scripts/*.mjs).
//
// Aturan (parameter dari koleksi Directus `kebijakan_cuti` per tahun_berlaku, bisa diubah di Admin):
//  - Jatah tahunan `hak_tahunan_hari` (default 12) diberikan 1 Januari.
//  - Masa kerja < 1 tahun → belum berhak (0). Tahun genap 1 tahun → prorata dari bulan berhak.
//  - Cuti bersama (`holidays.is_cuti_bersama`) memotong hak tahun berjalan setelah tanggalnya lewat,
//    hanya untuk tanggal ≥ tanggal berhak (`cuti_bersama_potong_kuota`). 2026: 4 hari → 12 − 4 = 8.
//  - Sisa hak tahun lalu (carry-over) dipakai LEBIH DULU (FIFO); bagian yang belum terpakai sampai
//    `carry_over_expiry_bulan`/`carry_over_expiry_tanggal` (default 31 Maret) hangus.
//  - Pemakaian = baris `cuti_karyawan` berstatus Disetujui yang memotong kuota (isPotongCutiTahunan),
//    termasuk baris otomatis dari status "C" yang diinput HRD di Rekap Absensi (sinkron Admin).

export interface KebijakanCuti {
	hak_tahunan_hari: number;
	carry_over_expiry_bulan: number;
	carry_over_expiry_tanggal: number;
	cuti_bersama_potong_kuota: boolean;
}

export const DEFAULT_KEBIJAKAN_CUTI: Readonly<KebijakanCuti> = Object.freeze({
	hak_tahunan_hari: 12,
	carry_over_expiry_bulan: 3,
	carry_over_expiry_tanggal: 31,
	cuti_bersama_potong_kuota: true
});

export interface KategoriCuti {
	id: string | number;
	nama?: string | null;
	kelompok?: string | null;
	potong_cuti_tahunan?: boolean | null;
}

export interface BarisCuti {
	tanggal_mulai?: string | null;
	jumlah_hari?: number | string | null;
	jenis_cuti?: string | null;
	sub_jenis_cuti_khusus?: string | null;
	kategori_id?: string | number | { id?: string | number | null } | null;
}

export interface SaldoCuti {
	total_hak: number;
	hak_tahunan: number;
	carry_over: number;
	carry_over_awal: number;
	carry_over_hangus: number;
	carry_over_batas: string;
	cuti_bersama_terpotong: number;
	terpakai: number;
	sisa: number;
	/** Sisa dari hak tahun ini saja (tanpa carry-over) — inilah yang terbawa ke tahun berikutnya. */
	sisa_hak_tahunan: number;
	eligible: boolean;
	eligible_date: string | null;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseTanggalLokal(val: string | null | undefined): Date | null {
	if (!val) return null;
	const iso = String(val).slice(0, 10);
	if (!ISO_RE.test(iso)) return null;
	const d = new Date(`${iso}T00:00:00`);
	return isNaN(d.getTime()) ? null : d;
}

function formatTanggalLokal(d: Date): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/** Tanggal mulai berhak cuti tahunan (genap 1 tahun setelah tanggal_masuk), 'YYYY-MM-DD' atau null. */
export function getEligibleDate(tanggalMasuk: string | null | undefined): string | null {
	const masuk = parseTanggalLokal(tanggalMasuk);
	if (!masuk) return null;
	const eligible = new Date(masuk);
	eligible.setFullYear(eligible.getFullYear() + 1);
	return formatTanggalLokal(eligible);
}

/**
 * Hak cuti tahunan di `tahun` dengan syarat masa kerja 1 tahun (UU 13/2003 Ps. 79):
 * belum genap 1 tahun s/d akhir tahun → 0; genap 1 tahun di tengah tahun → prorata dari bulan
 * berhak; genap sebelum/pada 1 Januari → penuh; tanggal_masuk kosong/tidak valid → 0.
 */
export function hitungHakCuti(hakPenuh: number, tanggalMasuk: string | null | undefined, tahun: number): number {
	const masuk = parseTanggalLokal(tanggalMasuk);
	if (!masuk) return 0;
	const eligibleDate = new Date(masuk);
	eligibleDate.setFullYear(eligibleDate.getFullYear() + 1);

	const tahunNum = Number(tahun);
	if (eligibleDate > new Date(tahunNum, 11, 31)) return 0;
	if (eligibleDate <= new Date(tahunNum, 0, 1)) return hakPenuh;

	const bulanEfektif = 12 - eligibleDate.getMonth();
	return Math.round((hakPenuh * bulanEfektif) / 12);
}

function relId(val: unknown): string {
	if (val && typeof val === 'object') return String((val as { id?: unknown }).id ?? '');
	return val == null ? '' : String(val);
}

/**
 * Apakah baris cuti_karyawan memotong kuota Cuti Tahunan. Cuti Khusus (sub_jenis terisi) tidak
 * pernah memotong; selain itu ditentukan `cuti_kategori` (potong_cuti_tahunan / kelompok tahunan),
 * dengan fallback nama jenis 'Cuti Tahunan' untuk baris lama tanpa kategori.
 */
export function isPotongCutiTahunan(
	row: BarisCuti | null | undefined,
	kategoriById: Map<string, KategoriCuti> | null = null
): boolean {
	if (!row) return false;
	if (row.sub_jenis_cuti_khusus && String(row.sub_jenis_cuti_khusus).trim() !== '') return false;

	const katId = relId(row.kategori_id);
	if (katId && kategoriById) {
		const cat = kategoriById.get(katId);
		if (cat) {
			return Boolean(cat.potong_cuti_tahunan) || cat.kelompok === 'tahunan' || String(cat.nama || '').trim() === 'Cuti Tahunan';
		}
	}
	return String(row.jenis_cuti || '').trim() === 'Cuti Tahunan';
}

/** Batas akhir pemakaian carry-over di `tahun`, 'YYYY-MM-DD' (default 31 Maret). */
export function tanggalHangusCarryOver(kebijakan: Partial<KebijakanCuti> | null | undefined, tahun: number): string {
	const bulan = Math.min(12, Math.max(1, Number(kebijakan?.carry_over_expiry_bulan) || 3));
	const hariMaks = new Date(Number(tahun), bulan, 0).getDate();
	const hari = Math.min(hariMaks, Math.max(1, Number(kebijakan?.carry_over_expiry_tanggal) || 31));
	return `${tahun}-${String(bulan).padStart(2, '0')}-${String(hari).padStart(2, '0')}`;
}

/** Total pemakaian & bagian yang tanggal_mulai-nya ≤ tanggal hangus carry-over. */
export function ringkasPemakaianCuti(
	rows: BarisCuti[] | null | undefined,
	kebijakan: Partial<KebijakanCuti> | null | undefined,
	tahun: number
): { total: number; sampaiHangus: number } {
	const tglHangus = tanggalHangusCarryOver(kebijakan, tahun);
	let total = 0;
	let sampaiHangus = 0;
	for (const r of rows || []) {
		const n = parseFloat(String(r?.jumlah_hari ?? '')) || 0;
		total += n;
		if (String(r?.tanggal_mulai || '').slice(0, 10) <= tglHangus) sampaiHangus += n;
	}
	return { total, sampaiHangus };
}

export interface ComputeSisaCutiInput {
	kebijakan?: Partial<KebijakanCuti> | null;
	tanggalMasuk?: string | null;
	/** Total cuti tahunan Disetujui di `tahun` (tanpa cuti bersama). */
	terpakai?: number;
	/** Bagian `terpakai` yang tanggalnya ≤ tanggal hangus; null → sama dengan `terpakai`. */
	terpakaiSampaiHangus?: number | null;
	/** Tanggal cuti bersama di `tahun` yang SUDAH lewat. */
	cutiBersamaDates?: string[];
	tahun: number;
	/** Sisa hak tahun lalu (sisa_hak_tahunan tahun-1). */
	carryOver?: number;
	/** Hari ini 'YYYY-MM-DD' (WIB). */
	hariIni: string;
}

export function computeSisaCuti({
	kebijakan = DEFAULT_KEBIJAKAN_CUTI,
	tanggalMasuk = null,
	terpakai = 0,
	terpakaiSampaiHangus = null,
	cutiBersamaDates = [],
	tahun,
	carryOver = 0,
	hariIni
}: ComputeSisaCutiInput): SaldoCuti {
	const hakPenuh = Number(kebijakan?.hak_tahunan_hari) || 12;
	const hakTahunan = hitungHakCuti(hakPenuh, tanggalMasuk, tahun);
	const eligibleDateStr = getEligibleDate(tanggalMasuk);
	const cutiBersamaBerlaku = eligibleDateStr
		? cutiBersamaDates.map((d) => String(d).slice(0, 10)).filter((d) => d >= eligibleDateStr)
		: [];

	const carryAwal = hakTahunan > 0 ? Math.max(0, Number(carryOver) || 0) : 0;
	const potongCb = Boolean(kebijakan?.cuti_bersama_potong_kuota);
	const potonganCutiBersama = potongCb ? Math.min(cutiBersamaBerlaku.length, hakTahunan + carryAwal) : 0;
	const terpakaiCuti = Number(terpakai) || 0;
	const totalTerpakai = terpakaiCuti + potonganCutiBersama;

	const tglHangus = tanggalHangusCarryOver(kebijakan, tahun);
	const carryHangus = String(hariIni) > tglHangus;
	const pemakaianSampaiHangus = terpakaiSampaiHangus == null ? terpakaiCuti : Number(terpakaiSampaiHangus) || 0;

	// FIFO: cuti pribadi memakai sisa tahun lalu lebih dulu; setelah tanggal hangus, bagian sisa tahun
	// lalu yang belum terpakai gugur. Cuti bersama SELALU memotong hak tahun berjalan.
	const carryDipakai = Math.min(carryAwal, carryHangus ? pemakaianSampaiHangus : terpakaiCuti);
	const effectiveCarryOver = carryHangus ? carryDipakai : carryAwal;
	const totalHak = hakTahunan + effectiveCarryOver;

	return {
		total_hak: totalHak,
		hak_tahunan: hakTahunan,
		carry_over: effectiveCarryOver,
		carry_over_awal: carryAwal,
		carry_over_hangus: carryAwal - effectiveCarryOver,
		carry_over_batas: tglHangus,
		cuti_bersama_terpotong: potonganCutiBersama,
		terpakai: totalTerpakai,
		sisa: totalHak - totalTerpakai,
		sisa_hak_tahunan: hakTahunan - Math.max(0, totalTerpakai - carryDipakai),
		eligible: hakTahunan > 0,
		eligible_date: eligibleDateStr
	};
}

/** Tanggal cuti_karyawan jatuh sebelum karyawan berhak cuti tahunan. */
export function sebelumTanggalBerhak(tanggal: string | null | undefined, eligibleDate: string | null | undefined): boolean {
	if (!tanggal || !eligibleDate) return false;
	return String(tanggal).slice(0, 10) < String(eligibleDate).slice(0, 10);
}

export interface SumberSaldoCuti {
	tanggalMasuk: string | null;
	hariIni: string;
	kebijakanTahun: (tahun: number) => Partial<KebijakanCuti>;
	/** Baris pemakaian (sudah lolos isPotongCutiTahunan, status Disetujui) di `tahun`. */
	pemakaianTahun: (tahun: number) => BarisCuti[];
	/** Tanggal cuti bersama di `tahun` yang sudah lewat (≤ hariIni). */
	cutiBersamaTahun: (tahun: number) => string[];
}

/**
 * Saldo cuti `tahun` beserta carry-over berantai dari tahun-tahun sebelumnya — sama dengan
 * hitungSaldoCutiTahun() di hrdCutiApi.js (erp-epi-1): rekursi maksimal 2 tahun ke belakang.
 */
export function hitungSaldoCutiBerantai(sumber: SumberSaldoCuti, tahun: number, includeCarryOver = true, kedalaman = 0): SaldoCuti {
	const kebijakan = { ...DEFAULT_KEBIJAKAN_CUTI, ...sumber.kebijakanTahun(tahun) };
	const { total, sampaiHangus } = ringkasPemakaianCuti(sumber.pemakaianTahun(tahun), kebijakan, tahun);
	const hakPenuh = Number(kebijakan.hak_tahunan_hari) || 12;
	const hakTahunan = hitungHakCuti(hakPenuh, sumber.tanggalMasuk, tahun);
	const hakTahunLalu = hitungHakCuti(hakPenuh, sumber.tanggalMasuk, tahun - 1);

	let carryOver = 0;
	if (includeCarryOver && hakTahunan > 0 && hakTahunLalu > 0 && kedalaman < 2) {
		carryOver = Math.max(0, Number(hitungSaldoCutiBerantai(sumber, tahun - 1, true, kedalaman + 1).sisa_hak_tahunan) || 0);
	}

	return computeSisaCuti({
		kebijakan,
		tanggalMasuk: sumber.tanggalMasuk,
		terpakai: total,
		terpakaiSampaiHangus: sampaiHangus,
		cutiBersamaDates: sumber.cutiBersamaTahun(tahun),
		tahun,
		carryOver,
		hariIni: sumber.hariIni
	});
}
