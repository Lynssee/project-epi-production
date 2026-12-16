import { describe, it, expect, vi, beforeEach } from 'vitest';

const directusServerJson = vi.fn();
vi.mock('$lib/server/directus', () => ({
	directusServerJson: (...a: any[]) => directusServerJson(...a),
	directusServerUpload: vi.fn()
}));
const writeStockMovementServer = vi.fn();
vi.mock('$lib/server/kioskGudang', () => ({ writeStockMovementServer: (...a: any[]) => writeStockMovementServer(...a) }));
const catatHitungFisikRak = vi.fn();
vi.mock('$lib/server/kioskHitungFisik', () => ({ catatHitungFisikRak: (...a: any[]) => catatHitungFisikRak(...a) }));
const sesiCountingUntuk = vi.fn();
vi.mock('$lib/server/opnameSesi', () => ({ sesiCountingUntuk: (...a: any[]) => sesiCountingUntuk(...a) }));
vi.mock('$lib/server/kioskMenuAccess', () => ({ requireKioskMenu: vi.fn(), requireKioskMenuStrict: vi.fn() }));

import {
	keputusanApproval,
	hitungSaldoRak,
	labelAdjustInOut,
	submitKeluarKiosk,
	sesuaikanRakInOut,
	_resetKioskInOutCache
} from './kioskInOut';
import { _resetKioskSettingsCache } from './kioskSettings';

const SET = { modePotong: 'langsung' as const, batasNilaiVerifikasi: 5_000_000, batasQtyTanpaHarga: 50 };

describe('keputusanApproval', () => {
	const dasar = { settings: SET, alasan: { requires_finance_approval: false }, qty: 2, avgCost: 10_000, hargaPerluVerifikasi: false };

	it('kecil & harga andal → langsung', () => expect(keputusanApproval(dasar)).toBeNull());
	it('mode tunggu_approval → selalu menunggu', () =>
		expect(keputusanApproval({ ...dasar, settings: { ...SET, modePotong: 'tunggu_approval' } })).toBe('mode'));
	it('kode wajib approval Finance → menunggu walau mode langsung', () =>
		expect(keputusanApproval({ ...dasar, alasan: { requires_finance_approval: true } })).toBe('finance'));
	it('nilai melewati batas → menunggu', () => expect(keputusanApproval({ ...dasar, qty: 600 })).toBe('nilai'));
	it('batas nilai 0 = tanpa batas', () =>
		expect(keputusanApproval({ ...dasar, qty: 10_000, settings: { ...SET, batasNilaiVerifikasi: 0 } })).toBeNull());
	it('tanpa avg_cost → pakai batas qty', () => {
		expect(keputusanApproval({ ...dasar, avgCost: null, qty: 50 })).toBeNull();
		expect(keputusanApproval({ ...dasar, avgCost: null, qty: 51 })).toBe('qty');
	});
	it('harga ditandai perlu verifikasi → dianggap tidak andal (pakai qty)', () =>
		expect(keputusanApproval({ ...dasar, hargaPerluVerifikasi: true, qty: 51, avgCost: 1 })).toBe('qty'));
});

describe('hitungSaldoRak', () => {
	it('ledger sah − KELUAR pending; ditolak & MASUK pending diabaikan', () => {
		const r = hitungSaldoRak([
			{ previous_stock: 0, new_stock: 10, category_transaction: 'IN-06', verification_status: null },
			{ quantity: 5, category_transaction: 'TRANSFER-RAK-IN', verification_status: 'verified' },
			{ previous_stock: 15, new_stock: 12, category_transaction: 'OUT-09', verification_status: 'verified' },
			{ quantity: 4, transaction_type: 'OUT', verification_status: 'pending' },
			{ quantity: 9, transaction_type: 'IN', verification_status: 'pending' },
			{ previous_stock: 12, new_stock: 2, category_transaction: 'OUT-09', verification_status: 'rejected' }
		]);
		expect(r).toEqual({ sah: 12, pending_keluar: 4, tersedia: 8 });
	});
});

describe('labelAdjustInOut', () => {
	it('prefix bisa difilter, spasi dirapikan', () => {
		expect(labelAdjustInOut('Belum teropname', '')).toBe('[ADJ-INOUT: Belum teropname]');
		expect(labelAdjustInOut('Lainnya', '  dus   rusak ')).toBe('[ADJ-INOUT: Lainnya] dus rusak');
	});
});

// ── Alur submit dengan Directus tiruan ──────────────────────────────────────────────────────────

let ledgerRows: any[] = [];
let alasanRows: any[] = [];
let txAda: any[] = [];
let placementRows: any[] = [{ id: 77 }];

function stub(settingInout = '{"mode":"aktif","modePotong":"langsung"}') {
	directusServerJson.mockImplementation(async (...args: any[]) => {
		const p = String(args[0] ?? '');
		if (p.includes('/items/system_settings')) return { data: [{ setting_key: 'kiosk.inout', setting_value: settingInout }] };
		if (p.includes('/items/stock_activity_types')) return { data: alasanRows };
		if (p.includes('client_txn_id')) return { data: txAda };
		if (p.includes('/items/stock_transactions')) return { data: ledgerRows };
		if (p.includes('/items/identitas_barang')) return { data: [{ id: 5, nama_barang_lengkap: 'Amplas', satuan: 'LBR', avg_cost: 1000, harga_perlu_verifikasi: 0 }] };
		if (p.includes('/items/gudang_item_placement')) return { data: placementRows };
		if (p.includes('/items/gudang')) return { data: [{ id: 9, nama_gudang: 'RAK A1' }] };
		if (p.includes('/items/spk')) return { data: [{ id: 3 }] };
		return { data: [] };
	});
}

const INPUT = { item_id: 5, rak_id: 9, quantity: 3, kode: 'OUT-09', client_txn_id: 't1', karyawan_id: 1, karyawan_nama: 'Budi' };

describe('submitKeluarKiosk', () => {
	beforeEach(() => {
		directusServerJson.mockReset();
		writeStockMovementServer.mockReset();
		sesiCountingUntuk.mockReset().mockResolvedValue(null);
		_resetKioskInOutCache();
		_resetKioskSettingsCache();
		ledgerRows = [{ previous_stock: 0, new_stock: 10, category_transaction: 'IN-06', verification_status: null }];
		alasanRows = [{ code: 'OUT-09', name: 'Consumable Keluar', jenis: 'keluar', requires_approval: 1, requires_finance_approval: 0, kiosk_wajib_spk: 0, kiosk_wajib_foto: 0 }];
		txAda = [];
		writeStockMovementServer.mockResolvedValue({ id: 1, previous_stock: 10, new_stock: 7, reference_no: 'SL-1', already_done: false });
		stub();
	});

	it('saldo cukup → tulis OUT dengan kode aktivitas, rak, langsung memotong stok', async () => {
		const r = await submitKeluarKiosk(INPUT);
		expect(r).toMatchObject({ ok: true, status: 'langsung', reference_no: 'SL-1' });
		expect(writeStockMovementServer).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'OUT', category: 'OUT-09', gudangId: 9, quantity: 3, applyToStock: true, clientTxnId: 't1' })
		);
	});

	it('qty > saldo rak → 409 SALDO_RAK_KURANG, tidak menulis apa pun', async () => {
		const r = await submitKeluarKiosk({ ...INPUT, quantity: 11 });
		expect(r).toMatchObject({ ok: false, status: 409, kode: 'SALDO_RAK_KURANG', saldo_rak: 10 });
		expect(writeStockMovementServer).not.toHaveBeenCalled();
	});

	it('KELUAR pending di rak yang sama ikut mengurangi saldo tersedia', async () => {
		ledgerRows.push({ quantity: 8, transaction_type: 'OUT', verification_status: 'pending' });
		const r = await submitKeluarKiosk(INPUT);
		expect(r).toMatchObject({ ok: false, kode: 'SALDO_RAK_KURANG', saldo_rak: 2 });
	});

	it('barang sedang di sesi opname → 409 SESI_OPNAME', async () => {
		sesiCountingUntuk.mockResolvedValue('SO-2026-12');
		const r = await submitKeluarKiosk(INPUT);
		expect(r).toMatchObject({ ok: false, status: 409, kode: 'SESI_OPNAME', sesi: 'SO-2026-12' });
		expect(writeStockMovementServer).not.toHaveBeenCalled();
	});

	it('mode tunggu_approval → applyToStock false', async () => {
		stub('{"mode":"aktif","modePotong":"tunggu_approval"}');
		const r = await submitKeluarKiosk(INPUT);
		expect(r).toMatchObject({ ok: true, status: 'menunggu_approval', sebab: 'mode' });
		expect(writeStockMovementServer).toHaveBeenCalledWith(expect.objectContaining({ applyToStock: false }));
	});

	it('alasan wajib SPK tanpa SPK → 400', async () => {
		alasanRows[0].kiosk_wajib_spk = 1;
		const r = await submitKeluarKiosk(INPUT);
		expect(r).toMatchObject({ ok: false, status: 400 });
		const ok = await submitKeluarKiosk({ ...INPUT, spk_id: 3 });
		expect(ok).toMatchObject({ ok: true });
		expect(writeStockMovementServer).toHaveBeenCalledWith(expect.objectContaining({ spkId: 3, referenceType: 'SPK', referenceId: 3 }));
	});

	it('kode yang tidak tampil di kiosk / kode MASUK → 400', async () => {
		expect(await submitKeluarKiosk({ ...INPUT, kode: 'OUT-99' })).toMatchObject({ ok: false, status: 400 });
		alasanRows.push({ code: 'IN-20', name: 'Material Kembali', jenis: 'masuk' });
		_resetKioskInOutCache();
		expect(await submitKeluarKiosk({ ...INPUT, kode: 'IN-20' })).toMatchObject({ ok: false, status: 400 });
	});

	it('retry dengan client_txn_id yang sudah tersimpan → hasil lama, tanpa cek saldo & tanpa tulis', async () => {
		txAda = [{ id: 1, reference_no: 'SL-1', previous_stock: 10, new_stock: 7, verification_status: 'verified' }];
		ledgerRows = []; // saldo sudah habis oleh kiriman pertama
		const r = await submitKeluarKiosk(INPUT);
		expect(r).toMatchObject({ ok: true, already_done: true, reference_no: 'SL-1' });
		expect(writeStockMovementServer).not.toHaveBeenCalled();
	});
});

describe('sesuaikanRakInOut', () => {
	const ADJ = { item_id: 5, rak_id: 9, hitung_fisik: 12, alasan: 'Belum teropname', client_txn_id: 'a1', karyawan_id: 1, karyawan_nama: 'Budi' };

	beforeEach(() => {
		directusServerJson.mockReset();
		catatHitungFisikRak.mockReset().mockResolvedValue({ ok: true, status: 'auto_approved' });
		sesiCountingUntuk.mockReset().mockResolvedValue(null);
		_resetKioskSettingsCache();
		placementRows = [{ id: 77 }];
		stub();
	});

	it('alasan dari daftar → adjustment rak, catatan rak TIDAK ditimpa, alasan masuk label', async () => {
		const r = await sesuaikanRakInOut(ADJ);
		expect(r).toMatchObject({ ok: true });
		expect(catatHitungFisikRak).toHaveBeenCalledWith(
			expect.objectContaining({ placement_id: 77, hitung_fisik: 12, catatan: '', label: '[ADJ-INOUT: Belum teropname]', wajibApproval: false })
		);
	});

	it('alasan di luar daftar → 400', async () => {
		expect(await sesuaikanRakInOut({ ...ADJ, alasan: 'Pulangan proyek' })).toMatchObject({ ok: false, status: 400 });
		expect(catatHitungFisikRak).not.toHaveBeenCalled();
	});

	it('"Lainnya" tanpa keterangan → 400; dengan keterangan → lolos', async () => {
		expect(await sesuaikanRakInOut({ ...ADJ, alasan: 'Lainnya' })).toMatchObject({ ok: false, status: 400 });
		expect(await sesuaikanRakInOut({ ...ADJ, alasan: 'Lainnya', keterangan: 'dus sobek' })).toMatchObject({ ok: true });
	});

	it('mode tunggu_approval → adjustment wajib approval', async () => {
		stub('{"mode":"aktif","modePotong":"tunggu_approval"}');
		await sesuaikanRakInOut(ADJ);
		expect(catatHitungFisikRak).toHaveBeenCalledWith(expect.objectContaining({ wajibApproval: true }));
	});

	it('barang belum terdaftar di rak → 404', async () => {
		placementRows = [];
		expect(await sesuaikanRakInOut(ADJ)).toMatchObject({ ok: false, status: 404 });
	});
});
