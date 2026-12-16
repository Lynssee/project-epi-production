// src/lib/server/kioskInOut.ts
// SERVER-ONLY. Kiosk "Barang Masuk / Keluar Harian" — F1 (4 Des 2026): barang KELUAR di luar
// dokumen (pemakaian lini, maintenance, rusak, sampel, dst). Rencana: docs/rencana-kiosk-inout-harian.md.
//
// Keputusan yang ditegakkan di sini:
//   - Alasan = master stock_activity_types (tampil_di_kiosk). category_transaction = kode aktivitas,
//     sehingga aturan approval & jurnal ERP per kode tetap berlaku (bukan kategori bebas).
//   - KELUAR > saldo rak → DITOLAK (409 SALDO_RAK_KURANG). Operator menyesuaikan rak dulu dengan
//     alasan wajib (sesuaikanRakInOut) atau mencatat barang masuk (retur proyek/lini) bila barang baru datang.
//   - modePotong `langsung`: stok dipotong saat submit, inventory mengakui lewat approved_by/at di ERP.
//     `tunggu_approval`, kode ber-requires_finance_approval, atau melewati batas nilai/qty: draft +
//     verification_status=pending → inbox Verifikasi Lapangan ERP (stok berubah saat disetujui).
//   - Barang yang sedang masuk sesi opname `counting` di rak itu: mutasi ditahan.
//   - Semua tulisan stok lewat writeStockMovementServer (CAS + idempoten client_txn_id + kompensasi).

import { error } from '@sveltejs/kit';
import { directusServerJson } from '$lib/server/directus';
import { requireKioskMenu, requireKioskMenuStrict } from '$lib/server/kioskMenuAccess';
import { writeStockMovementServer } from '$lib/server/kioskGudang';
import { catatHitungFisikRak } from '$lib/server/kioskHitungFisik';
import { ledgerDelta } from '$lib/server/kioskStok';
import { sesiCountingUntuk } from '$lib/server/opnameSesi';
import { readKioskInOutSettings } from '$lib/server/kioskSettings';
import { ALASAN_ADJUST_LAINNYA, type KioskInOutSettings } from '$lib/kiosk/kioskInOutSettings';

export interface AlasanInOut {
	code: string;
	nama: string;
	arah: 'IN' | 'OUT';
	wajib_spk: boolean;
	wajib_foto: boolean;
	requires_approval: boolean;
	requires_finance_approval: boolean;
}

export type InOutGagal = { ok: false; error: string; status: number; kode?: string; saldo_rak?: number; sesi?: string };

const bool = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true';
const bulat4 = (n: number) => Math.round(n * 10000) / 10000;

async function dgetStrict<T = any>(path: string): Promise<T[]> {
	return (await directusServerJson<{ data: T[] }>(path))?.data ?? [];
}

export const LABEL_MENU_INOUT = 'Barang Masuk/Keluar Harian';

/**
 * Gerbang menu: `nonaktif` → 403; `uji` → hanya yang dicentang (tanpa melihat shadow/enforce);
 * `aktif` → ikut mode verifikasi akses menu kiosk (shadow/enforce) seperti menu gudang lain.
 */
export async function requireAksesInOut(karyawanId: number): Promise<KioskInOutSettings> {
	const settings = await readKioskInOutSettings();
	if (settings.mode === 'nonaktif') throw error(403, `Menu "${LABEL_MENU_INOUT}" belum diaktifkan admin.`);
	if (settings.mode === 'uji') await requireKioskMenuStrict(karyawanId, 'gudang_inout', LABEL_MENU_INOUT);
	else await requireKioskMenu(karyawanId, 'gudang_inout', LABEL_MENU_INOUT);
	return settings;
}

// ── Alasan (master stock_activity_types, cache 60 dtk — jarang berubah, diatur admin di ERP) ─────
const ALASAN_TTL_MS = 60_000;
let alasanCache: { at: number; rows: AlasanInOut[] } | null = null;

export function _resetKioskInOutCache() {
	alasanCache = null;
}

export async function muatAlasanInOut(): Promise<AlasanInOut[]> {
	if (alasanCache && Date.now() - alasanCache.at < ALASAN_TTL_MS) return alasanCache.rows;
	const rows = await dgetStrict<any>(
		`/items/stock_activity_types?filter[is_active][_eq]=true&filter[tampil_di_kiosk][_eq]=true&filter[jenis][_in]=masuk,keluar` +
			`&fields=code,name,jenis,requires_approval,requires_finance_approval,kiosk_wajib_spk,kiosk_wajib_foto&sort=code&limit=-1`
	);
	const hasil: AlasanInOut[] = rows
		.filter((r) => r.code)
		.map((r) => ({
			code: String(r.code),
			nama: String(r.name || r.code),
			arah: r.jenis === 'masuk' ? 'IN' : 'OUT',
			wajib_spk: bool(r.kiosk_wajib_spk),
			wajib_foto: bool(r.kiosk_wajib_foto),
			requires_approval: bool(r.requires_approval),
			requires_finance_approval: bool(r.requires_finance_approval)
		}));
	alasanCache = { at: Date.now(), rows: hasil };
	return hasil;
}

// ── Fungsi murni (dites) ─────────────────────────────────────────────────────────────────────────

export type SebabApproval = 'mode' | 'finance' | 'nilai' | 'qty' | null;

/**
 * Apakah transaksi ini menunggu approval inventory (tidak langsung memotong stok)?
 * Harga dianggap andal hanya bila avg_cost > 0 dan harga_perlu_verifikasi tidak aktif — 33% barang
 * aktif tidak punya avg_cost (cek 4 Des 2026), sehingga untuk barang itu batas memakai qty.
 */
export function keputusanApproval(p: {
	settings: Pick<KioskInOutSettings, 'modePotong' | 'batasNilaiVerifikasi' | 'batasQtyTanpaHarga'>;
	alasan: Pick<AlasanInOut, 'requires_finance_approval'>;
	qty: number;
	avgCost: number | null;
	hargaPerluVerifikasi: boolean;
}): SebabApproval {
	if (p.settings.modePotong === 'tunggu_approval') return 'mode';
	if (p.alasan.requires_finance_approval) return 'finance';
	const hargaAndal = (p.avgCost ?? 0) > 0 && !p.hargaPerluVerifikasi;
	if (hargaAndal) {
		const batas = p.settings.batasNilaiVerifikasi;
		return batas > 0 && p.qty * (p.avgCost as number) > batas ? 'nilai' : null;
	}
	const batasQty = p.settings.batasQtyTanpaHarga;
	return batasQty > 0 && p.qty > batasQty ? 'qty' : null;
}

/**
 * Saldo rak yang BOLEH dikeluarkan = ledger sah (bukan pending/ditolak) − KELUAR yang masih menunggu
 * approval di rak itu (supaya dua pengambilan pending tidak sama-sama lolos melebihi isi rak).
 * Baris masukan: hasil query stock_transactions rak+barang TANPA filter verifikasi pending.
 */
export function hitungSaldoRak(rows: any[]): { sah: number; pending_keluar: number; tersedia: number } {
	let sah = 0;
	let pendingKeluar = 0;
	for (const t of rows) {
		if (t.verification_status === 'rejected') continue;
		if (t.verification_status === 'pending') {
			if (t.transaction_type === 'OUT') pendingKeluar += Math.abs(Number(t.quantity) || 0);
			continue;
		}
		sah += ledgerDelta(t);
	}
	return { sah: bulat4(sah), pending_keluar: bulat4(pendingKeluar), tersedia: bulat4(sah - pendingKeluar) };
}

/** Teks catatan transaksi penyesuaian dari alur In-Out (bisa difilter: prefix `[ADJ-INOUT:`). */
export function labelAdjustInOut(alasan: string, teks: string): string {
	const t = teks.trim().replace(/\s+/g, ' ').slice(0, 300);
	return `[ADJ-INOUT: ${alasan}]${t ? ` ${t}` : ''}`;
}

// ── Baca data ────────────────────────────────────────────────────────────────────────────────────

async function saldoRak(rakId: number, itemId: number) {
	const rows = await dgetStrict<any>(
		`/items/stock_transactions?filter[gudang_id][_eq]=${rakId}&filter[item_id][_eq]=${itemId}` +
			`&filter[status][_nin]=rejected,pending_approval` +
			`&fields=previous_stock,new_stock,quantity,category_transaction,transaction_type,verification_status&limit=-1`
	);
	return hitungSaldoRak(rows);
}

async function bacaBarangDanRak(itemId: number, rakId: number) {
	const [items, raks] = await Promise.all([
		dgetStrict<any>(
			`/items/identitas_barang?filter[id][_eq]=${itemId}&fields=id,nama_barang_lengkap,satuan,avg_cost,harga_perlu_verifikasi,merged_into_id&limit=1`
		),
		dgetStrict<any>(`/items/gudang?filter[id][_eq]=${rakId}&fields=id,nama_gudang&limit=1`)
	]);
	return { item: items[0] ?? null, rak: raks[0] ?? null };
}

function cekBarangRak(item: any, rak: any): InOutGagal | null {
	if (!item) return { ok: false, error: 'Barang tidak ditemukan.', status: 404 };
	if (item.merged_into_id) {
		return { ok: false, error: `Barang ini sudah digabung ke barang #${item.merged_into_id}. Cari ulang barangnya.`, status: 409, kode: 'BARANG_DIGABUNG' };
	}
	if (!rak) return { ok: false, error: 'Rak tidak ditemukan.', status: 404 };
	return null;
}

async function cekSesi(itemId: number, rakId: number, rakNama: string): Promise<InOutGagal | null> {
	const sesi = await sesiCountingUntuk(itemId, rakId);
	if (!sesi) return null;
	return {
		ok: false,
		error: `Barang ini sedang dihitung di sesi opname ${sesi} untuk rak ${rakNama}. Tunggu hitungan selesai atau hubungi admin inventory.`,
		status: 409,
		kode: 'SESI_OPNAME',
		sesi
	};
}

// ── Barang KELUAR ────────────────────────────────────────────────────────────────────────────────

export interface KeluarInput {
	item_id: number;
	rak_id: number;
	quantity: number;
	kode: string;
	spk_id?: number | null;
	foto_file_id?: string | null;
	catatan?: string;
	client_txn_id: string;
	karyawan_id: number;
	karyawan_nama: string;
}

export interface KeluarHasil {
	ok: true;
	already_done: boolean;
	status: 'langsung' | 'menunggu_approval';
	sebab: SebabApproval;
	reference_no: string;
	stok_sebelum: number;
	stok_sesudah: number;
}

/** Validasi lengkap tanpa menulis (alasan, SPK, barang, sesi opname, saldo rak) — dipanggil SEBELUM
 *  foto diunggah supaya penolakan apa pun tidak menyisakan file yatim. */
export async function validasiKeluar(
	input: Omit<KeluarInput, 'foto_file_id'> & { ada_foto: boolean },
	settings?: KioskInOutSettings
): Promise<{ ok: true; alasan: AlasanInOut; settings: KioskInOutSettings; item: any; rak: any } | InOutGagal> {
	const s = settings ?? (await readKioskInOutSettings());
	if (!(Number.isFinite(input.quantity) && input.quantity > 0)) return { ok: false, error: 'Jumlah harus lebih dari 0.', status: 400 };

	const alasan = (await muatAlasanInOut()).find((a) => a.code === input.kode);
	if (!alasan) return { ok: false, error: 'Alasan tidak dikenal atau sudah tidak aktif. Muat ulang halaman.', status: 400 };
	if (alasan.arah !== 'OUT') return { ok: false, error: `Kode ${alasan.code} bukan alasan barang keluar.`, status: 400 };
	if (alasan.wajib_spk && !(Number(input.spk_id) > 0)) return { ok: false, error: `Alasan "${alasan.nama}" wajib memilih SPK.`, status: 400 };
	if (alasan.wajib_foto && !input.ada_foto) return { ok: false, error: `Alasan "${alasan.nama}" wajib foto bukti.`, status: 400 };

	const { item, rak } = await bacaBarangDanRak(input.item_id, input.rak_id);
	const gagal = cekBarangRak(item, rak);
	if (gagal) return gagal;

	if (Number(input.spk_id) > 0) {
		const spk = await dgetStrict<any>(`/items/spk?filter[id][_eq]=${Number(input.spk_id)}&fields=id&limit=1`);
		if (!spk[0]) return { ok: false, error: 'SPK tidak ditemukan.', status: 400 };
	}

	const sesi = await cekSesi(input.item_id, input.rak_id, rak.nama_gudang);
	if (sesi) return sesi;

	const saldo = await saldoRak(input.rak_id, input.item_id);
	if (input.quantity > saldo.tersedia + 0.0001) {
		return {
			ok: false,
			status: 409,
			kode: 'SALDO_RAK_KURANG',
			saldo_rak: saldo.tersedia,
			error:
				`Saldo ${item.nama_barang_lengkap} di rak ${rak.nama_gudang} hanya ${saldo.tersedia} ${item.satuan || ''}`.trim() +
				(saldo.pending_keluar > 0 ? ` (${saldo.pending_keluar} lagi menunggu approval).` : '.') +
				' Sesuaikan rak dulu, atau catat barang masuk bila barang baru datang.'
		};
	}
	return { ok: true, alasan, settings: s, item, rak };
}

/** Transaksi dengan client_txn_id ini sudah tersimpan? (retry setelah sukses / tekan dua kali). */
export async function hasilSudahAda(clientTxnId: string): Promise<KeluarHasil | null> {
	const ada = await dgetStrict<any>(
		`/items/stock_transactions?filter[client_txn_id][_eq]=${encodeURIComponent(clientTxnId)}&fields=id,reference_no,previous_stock,new_stock,verification_status&limit=1`
	);
	if (!ada[0]) return null;
	return {
		ok: true,
		already_done: true,
		status: ada[0].verification_status === 'pending' ? 'menunggu_approval' : 'langsung',
		sebab: null,
		reference_no: ada[0].reference_no,
		stok_sebelum: Number(ada[0].previous_stock) || 0,
		stok_sesudah: Number(ada[0].new_stock) || 0
	};
}

/**
 * Simpan barang KELUAR. `pre` = hasil validasiKeluar yang sudah dijalankan pemanggil (hemat query);
 * tanpa `pre`, idempotensi & validasi dijalankan di sini.
 */
export async function submitKeluarKiosk(
	input: KeluarInput,
	pre?: { alasan: AlasanInOut; settings: KioskInOutSettings; item: any; rak: any }
): Promise<KeluarHasil | InOutGagal> {
	let v = pre;
	if (!v) {
		// Idempoten: retry setelah sukses TIDAK boleh ditolak cek saldo (saldo sudah berkurang oleh kiriman pertama).
		const ada = await hasilSudahAda(input.client_txn_id);
		if (ada) return ada;
		const hasil = await validasiKeluar({ ...input, ada_foto: !!input.foto_file_id });
		if (!hasil.ok) return hasil;
		v = hasil;
	}
	const { alasan, settings, item, rak } = v;

	const sebab = keputusanApproval({
		settings,
		alasan,
		qty: input.quantity,
		avgCost: Number(item.avg_cost) || null,
		hargaPerluVerifikasi: bool(item.harga_perlu_verifikasi)
	});

	const catatan = (input.catatan || '').trim().replace(/\s+/g, ' ').slice(0, 300);
	const mv = await writeStockMovementServer({
		itemId: input.item_id,
		type: 'OUT',
		quantity: input.quantity,
		category: alasan.code,
		notes: `[IN-OUT KIOSK] ${alasan.code} ${alasan.nama} — rak ${rak.nama_gudang}${catatan ? ` — ${catatan}` : ''}`,
		karyawanId: input.karyawan_id,
		karyawanNama: input.karyawan_nama,
		clientTxnId: input.client_txn_id,
		applyToStock: sebab === null,
		referenceType: Number(input.spk_id) > 0 ? 'SPK' : null,
		referenceId: Number(input.spk_id) > 0 ? Number(input.spk_id) : null,
		spkId: Number(input.spk_id) > 0 ? Number(input.spk_id) : null,
		fotoFileId: input.foto_file_id ?? null,
		gudangId: input.rak_id
	});

	return {
		ok: true,
		already_done: mv.already_done,
		status: sebab === null ? 'langsung' : 'menunggu_approval',
		sebab,
		reference_no: mv.reference_no,
		stok_sebelum: mv.previous_stock,
		stok_sesudah: mv.new_stock
	};
}

// ── Penyesuaian rak dari alur In-Out (saldo rak kurang) ──────────────────────────────────────────

export interface SesuaikanInput {
	item_id: number;
	rak_id: number;
	hitung_fisik: number;
	alasan: string;
	keterangan?: string;
	client_txn_id: string;
	karyawan_id: number;
	karyawan_nama: string;
}

/**
 * Hitung fisik satu barang di satu rak dengan ALASAN WAJIB. Izin: pemilik menu gudang_inout boleh,
 * hanya lewat jalur ini (keputusan 4 Des 2026). Memakai adjustOpnameRak yang ada (alokasi dari saldo
 * induk dulu, sisanya selisih OPNAME_ADJ). Catatan rak (mis. "CUST : TCMP") TIDAK ditimpa: alasan
 * hanya masuk notes transaksi lewat `label`.
 */
export async function sesuaikanRakInOut(input: SesuaikanInput) {
	const settings = await readKioskInOutSettings();
	if (!(Number.isFinite(input.hitung_fisik) && input.hitung_fisik >= 0)) {
		return { ok: false, error: 'Hitungan fisik wajib angka 0 atau lebih.', status: 400 } as InOutGagal;
	}
	const alasan = (input.alasan || '').trim();
	if (!settings.alasanAdjust.includes(alasan)) {
		return { ok: false, error: 'Pilih alasan penyesuaian dari daftar.', status: 400 } as InOutGagal;
	}
	const keterangan = (input.keterangan || '').trim();
	if (alasan === ALASAN_ADJUST_LAINNYA && keterangan.length < 3) {
		return { ok: false, error: `Alasan "${ALASAN_ADJUST_LAINNYA}" wajib diisi keterangan.`, status: 400 } as InOutGagal;
	}

	const { item, rak } = await bacaBarangDanRak(input.item_id, input.rak_id);
	const gagal = cekBarangRak(item, rak);
	if (gagal) return gagal;
	const sesi = await cekSesi(input.item_id, input.rak_id, rak.nama_gudang);
	if (sesi) return sesi;

	const placement = await dgetStrict<any>(
		`/items/gudang_item_placement?filter[gudang_id][_eq]=${input.rak_id}&filter[identitas_barang_id][_eq]=${input.item_id}&fields=id&limit=1`
	);
	if (!placement[0]) {
		return { ok: false, error: `Barang ini belum terdaftar di rak ${rak.nama_gudang}. Tambahkan lewat Cek Stok Rak.`, status: 404 } as InOutGagal;
	}

	const hasil = await catatHitungFisikRak({
		gudang_id: input.rak_id,
		placement_id: Number(placement[0].id),
		item_id: input.item_id,
		hitung_fisik: input.hitung_fisik,
		catatan: '',
		label: labelAdjustInOut(alasan, keterangan),
		client_txn_id: input.client_txn_id,
		karyawan_id: input.karyawan_id,
		karyawan_nama: input.karyawan_nama,
		wajibApproval: settings.modePotong === 'tunggu_approval'
	});
	return hasil;
}

