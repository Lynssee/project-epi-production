import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ directus: vi.fn(), blind: vi.fn() }));
vi.mock('$lib/server/directus', () => ({ directusServerJson: (...a: any[]) => h.directus(...a) }));
vi.mock('$lib/server/kioskAlert', () => ({ triggerN8nInventoryAlert: vi.fn() }));
vi.mock('$lib/server/gateDefinitionsMode', () => ({ resolveGateMode: vi.fn() }));
vi.mock('$lib/server/opnameSesi', () => ({ itemBlindKiosk: (...a: any[]) => h.blind(...a) }));

import { cariBarangLintasRakLengkap } from './kioskStok';

// OX-955 DARK GREEN (#1) di RAK A14 20 + RAK A17 50, stok 70; #2 punya stok 305 tapi belum di rak.
const jalur = async (path: string) => {
	if (path.startsWith('/items/identitas_barang?filter='))
		return {
			data: [
				{ id: 1, nama_barang_lengkap: 'OX-955 DARK GREEN FCC', satuan: 'KG', stok_tersedia: '70' },
				{ id: 2, nama_barang_lengkap: 'OX-955 DARK GREEN FCC', satuan: 'KG', stok_tersedia: '305' }
			]
		};
	if (path.startsWith('/items/gudang_item_placement'))
		return {
			data: [
				{ id: 10, gudang_id: 14, identitas_barang_id: 1, catatan_opname: 'CUST : TCMP' },
				{ id: 11, gudang_id: 17, identitas_barang_id: 1, catatan_opname: null }
			]
		};
	if (path.startsWith('/items/gudang?filter[id][_in]=14,17'))
		return { data: [{ id: 14, nama_gudang: 'RAK A14' }, { id: 17, nama_gudang: 'RAK A17' }] };
	if (path.startsWith('/items/stock_transactions'))
		return {
			data: [
				{ gudang_id: 14, item_id: 1, category_transaction: 'TRANSFER-RAK-IN', quantity: 20 },
				{ gudang_id: 17, item_id: 1, category_transaction: 'OPNAME_ADJ', previous_stock: 0, new_stock: 50 }
			]
		};
	return { data: [] };
};

beforeEach(() => {
	h.directus.mockReset();
	h.blind.mockReset();
	h.directus.mockImplementation(jalur);
	h.blind.mockResolvedValue(new Set());
});

describe('cariBarangLintasRakLengkap', () => {
	it('ringkasan per barang: total, di rak, belum teralokasi — termasuk barang tanpa rak', async () => {
		const { hits, barang } = await cariBarangLintasRakLengkap('ox-955 dark green');
		expect(barang).toEqual([
			expect.objectContaining({ identitas_barang_id: 1, stok_tersedia: 70, total_di_rak: 70, belum_teralokasi: 0, jumlah_rak: 2 }),
			expect.objectContaining({ identitas_barang_id: 2, stok_tersedia: 305, total_di_rak: 0, belum_teralokasi: 305, jumlah_rak: 0 })
		]);
		expect(hits.find((x) => x.gudang_id === 14)).toMatchObject({ ledger_qty: 20, catatan_opname: 'CUST : TCMP' });
		// blind dicek lintas rak (undefined), bukan "tanpa rak" (null)
		expect(h.blind).toHaveBeenCalledWith([1, 2], undefined);
	});

	it('barang yang sedang diopname blind: total & saldo rak disembunyikan', async () => {
		h.blind.mockResolvedValue(new Set([1]));
		const { barang } = await cariBarangLintasRakLengkap('ox-955');
		expect(barang[0]).toMatchObject({ stok_tersedia: null, total_di_rak: null, belum_teralokasi: null });
	});
});
