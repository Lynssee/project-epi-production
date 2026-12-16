// src/lib/kiosk/kioskInOutSettings.ts
// Kiosk "Barang Masuk / Keluar Harian", Fase 0 (4 Des 2026) — normalisasi setelan system_settings
// `kiosk.inout` (satu key JSON). Diatur admin di ERP /settings/kiosk.
// CERMIN: erp-epi src/lib/config/kioskInOutSettings.js — JANGAN ubah salah satu sisi saja.

export const KIOSK_INOUT_SETTING_KEY = 'kiosk.inout';

/** Alasan yang mewajibkan keterangan teks tambahan. */
export const ALASAN_ADJUST_LAINNYA = 'Lainnya';

export type KioskInOutMode = 'nonaktif' | 'uji' | 'aktif';
export type KioskInOutModePotong = 'langsung' | 'tunggu_approval';

export interface KioskInOutSettings {
	mode: KioskInOutMode;
	modePotong: KioskInOutModePotong;
	/** Rp; qty × avg_cost di atas ini → menunggu approval. 0 = tanpa batas. */
	batasNilaiVerifikasi: number;
	/** Untuk barang tanpa harga andal; qty di atas ini → menunggu approval. 0 = tanpa batas. */
	batasQtyTanpaHarga: number;
	slaPengakuanHari: number;
	/** Pilihan alasan wajib saat operator menyesuaikan saldo rak dari menu In-Out. */
	alasanAdjust: string[];
}

export const KIOSK_INOUT_DEFAULTS: Readonly<KioskInOutSettings> = Object.freeze({
	mode: 'nonaktif',
	modePotong: 'langsung',
	batasNilaiVerifikasi: 5_000_000,
	batasQtyTanpaHarga: 50,
	slaPengakuanHari: 2,
	alasanAdjust: ['Belum teropname', 'Salah rak / pindahan belum dicatat', ALASAN_ADJUST_LAINNYA]
});

const MODE: readonly KioskInOutMode[] = ['nonaktif', 'uji', 'aktif'];
const MODE_POTONG: readonly KioskInOutModePotong[] = ['langsung', 'tunggu_approval'];

const BATAS_ANGKA = {
	batasNilaiVerifikasi: { min: 0, max: 1_000_000_000 },
	batasQtyTanpaHarga: { min: 0, max: 1_000_000 },
	slaPengakuanHari: { min: 1, max: 30 }
} as const;

function angka(value: unknown, b: { min: number; max: number }, fallback: number): number {
	const n = Number(value);
	if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback;
	return Math.min(b.max, Math.max(b.min, n));
}

/** Daftar teks: dipangkas, kosong dibuang, maks 80 karakter & 12 butir, tanpa duplikat. Kosong → default. */
function daftarAlasan(value: unknown): string[] {
	if (!Array.isArray(value)) return [...KIOSK_INOUT_DEFAULTS.alasanAdjust];
	const out: string[] = [];
	for (const v of value) {
		const t = typeof v === 'string' ? v.trim().slice(0, 80) : '';
		if (t && !out.includes(t)) out.push(t);
		if (out.length >= 12) break;
	}
	return out.length ? out : [...KIOSK_INOUT_DEFAULTS.alasanAdjust];
}

/** Nilai mentah (string JSON / objek / kosong / rusak) → setelan lengkap. Tidak pernah melempar. */
export function normalizeKioskInOutSettings(raw: unknown): KioskInOutSettings {
	let obj: any = raw;
	if (typeof raw === 'string') {
		try {
			obj = JSON.parse(raw);
		} catch {
			obj = null;
		}
	}
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = {};

	return {
		mode: MODE.includes(obj.mode) ? obj.mode : KIOSK_INOUT_DEFAULTS.mode,
		modePotong: MODE_POTONG.includes(obj.modePotong) ? obj.modePotong : KIOSK_INOUT_DEFAULTS.modePotong,
		batasNilaiVerifikasi: angka(obj.batasNilaiVerifikasi, BATAS_ANGKA.batasNilaiVerifikasi, KIOSK_INOUT_DEFAULTS.batasNilaiVerifikasi),
		batasQtyTanpaHarga: angka(obj.batasQtyTanpaHarga, BATAS_ANGKA.batasQtyTanpaHarga, KIOSK_INOUT_DEFAULTS.batasQtyTanpaHarga),
		slaPengakuanHari: angka(obj.slaPengakuanHari, BATAS_ANGKA.slaPengakuanHari, KIOSK_INOUT_DEFAULTS.slaPengakuanHari),
		alasanAdjust: daftarAlasan(obj.alasanAdjust)
	};
}
