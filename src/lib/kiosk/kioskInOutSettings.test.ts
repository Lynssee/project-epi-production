import { describe, it, expect, vi, beforeEach } from 'vitest';
import { normalizeKioskInOutSettings, KIOSK_INOUT_DEFAULTS } from './kioskInOutSettings';

const directusServerJson = vi.fn();
vi.mock('$lib/server/directus', () => ({ directusServerJson: (...a: any[]) => directusServerJson(...a) }));

import { readKioskInOutSettings, readKioskSettings, _resetKioskSettingsCache } from '$lib/server/kioskSettings';

// Kasus SAMA dengan erp-epi src/lib/config/kioskInOutSettings.test.js (dua sisi cermin).
describe('normalizeKioskInOutSettings', () => {
	it('kosong / null / rusak → default', () => {
		expect(normalizeKioskInOutSettings(undefined)).toEqual({ ...KIOSK_INOUT_DEFAULTS });
		expect(normalizeKioskInOutSettings(null)).toEqual({ ...KIOSK_INOUT_DEFAULTS });
		expect(normalizeKioskInOutSettings('{rusak')).toEqual({ ...KIOSK_INOUT_DEFAULTS });
		expect(normalizeKioskInOutSettings('[1,2]')).toEqual({ ...KIOSK_INOUT_DEFAULTS });
	});

	it('membaca string JSON dari system_settings', () => {
		const r = normalizeKioskInOutSettings(
			'{"mode":"aktif","modePotong":"tunggu_approval","batasNilaiVerifikasi":1000000,"batasQtyTanpaHarga":0,"slaPengakuanHari":3}'
		);
		expect(r).toEqual({ mode: 'aktif', modePotong: 'tunggu_approval', batasNilaiVerifikasi: 1000000, batasQtyTanpaHarga: 0, slaPengakuanHari: 3, alasanAdjust: [...KIOSK_INOUT_DEFAULTS.alasanAdjust] });
	});

	it('enum tak dikenal → default per field, field lain tetap', () => {
		const r = normalizeKioskInOutSettings({ mode: 'ON', modePotong: 'langsung', slaPengakuanHari: 5 });
		expect(r.mode).toBe('nonaktif');
		expect(r.modePotong).toBe('langsung');
		expect(r.slaPengakuanHari).toBe(5);
	});

	it('angka dijepit ke batas & nilai bukan angka → default', () => {
		const r = normalizeKioskInOutSettings({ batasNilaiVerifikasi: -5, batasQtyTanpaHarga: 'abc', slaPengakuanHari: 999 });
		expect(r.batasNilaiVerifikasi).toBe(0);
		expect(r.batasQtyTanpaHarga).toBe(KIOSK_INOUT_DEFAULTS.batasQtyTanpaHarga);
		expect(r.slaPengakuanHari).toBe(30);
	});

	it('string kosong / null pada angka → default (bukan 0)', () => {
		const r = normalizeKioskInOutSettings({ batasNilaiVerifikasi: '', batasQtyTanpaHarga: null });
		expect(r.batasNilaiVerifikasi).toBe(KIOSK_INOUT_DEFAULTS.batasNilaiVerifikasi);
		expect(r.batasQtyTanpaHarga).toBe(KIOSK_INOUT_DEFAULTS.batasQtyTanpaHarga);
	});

	it('alasanAdjust: dirapikan, duplikat & kosong dibuang, maks 12; bukan array / kosong → default', () => {
		expect(normalizeKioskInOutSettings({ alasanAdjust: ['  Belum teropname ', '', 'Belum teropname', 5, 'Lainnya'] }).alasanAdjust).toEqual(['Belum teropname', 'Lainnya']);
		expect(normalizeKioskInOutSettings({ alasanAdjust: Array.from({ length: 20 }, (_, k) => `A${k}`) }).alasanAdjust).toHaveLength(12);
		expect(normalizeKioskInOutSettings({ alasanAdjust: 'x' }).alasanAdjust).toEqual(KIOSK_INOUT_DEFAULTS.alasanAdjust);
		expect(normalizeKioskInOutSettings({ alasanAdjust: [] }).alasanAdjust).toEqual(KIOSK_INOUT_DEFAULTS.alasanAdjust);
	});
});

describe('readKioskInOutSettings', () => {
	beforeEach(() => {
		directusServerJson.mockReset();
		_resetKioskSettingsCache();
	});

	it('ikut SATU query setelan kiosk (tanpa request tambahan)', async () => {
		directusServerJson.mockResolvedValue({
			data: [
				{ setting_key: 'kiosk.session_timeout_minutes', setting_value: '5' },
				{ setting_key: 'kiosk.inout', setting_value: '{"mode":"uji","modePotong":"langsung"}' }
			]
		});
		await readKioskSettings();
		const s = await readKioskInOutSettings();
		expect(s.mode).toBe('uji');
		expect(directusServerJson).toHaveBeenCalledTimes(1);
		expect(directusServerJson.mock.calls[0][0]).toContain('kiosk.inout');
	});

	it('baris belum ada / Directus gagal → nonaktif', async () => {
		directusServerJson.mockRejectedValue(new Error('down'));
		expect((await readKioskInOutSettings()).mode).toBe('nonaktif');
	});
});
