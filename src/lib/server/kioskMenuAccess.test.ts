import { describe, it, expect, vi, beforeEach } from 'vitest';

const directusServerJson = vi.fn();
vi.mock('$lib/server/directus', () => ({ directusServerJson: (...a: any[]) => directusServerJson(...a) }));

// Modul punya cache mode 5 menit di level modul → muat ulang per test.
async function muatModul() {
	vi.resetModules();
	return import('./kioskMenuAccess');
}

function stubDirectus(modeValue: string | null) {
	directusServerJson.mockImplementation(async (...args: any[]) => {
		const path = String(args[0] ?? '');
		if (path.includes('kiosk.menu_access_mode')) {
			return { data: modeValue === null ? [] : [{ setting_value: modeValue }] };
		}
		if (path.startsWith('/items/karyawan')) return { data: [{ kiosk_menu_access: [] }] };
		return { data: [] };
	});
}

describe('requireKioskMenu — mode akses', () => {
	beforeEach(() => directusServerJson.mockReset());

	it('nilai JSON dari ERP ("\\"enforce\\"") → menolak operator tanpa akses', async () => {
		stubDirectus('"enforce"');
		const { requireKioskMenu } = await muatModul();
		await expect(requireKioskMenu(1, 'gudang_inout', 'Barang Masuk/Keluar Harian')).rejects.toMatchObject({ status: 403 });
	});

	it('teks polos "enforce" tetap dikenali', async () => {
		stubDirectus('enforce');
		const { requireKioskMenu } = await muatModul();
		await expect(requireKioskMenu(1, 'gudang_inout', 'Barang Masuk/Keluar Harian')).rejects.toMatchObject({ status: 403 });
	});

	it('baris belum ada / "\\"shadow\\"" → tidak menolak', async () => {
		stubDirectus(null);
		let m = await muatModul();
		await expect(m.requireKioskMenu(1, 'gudang_inout', 'x')).resolves.toBeUndefined();
		stubDirectus('"shadow"');
		m = await muatModul();
		await expect(m.requireKioskMenu(1, 'gudang_inout', 'x')).resolves.toBeUndefined();
	});
});
