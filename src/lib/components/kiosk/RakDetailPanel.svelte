<script lang="ts">
	import CircularProgressGauge from '$lib/components/shared/CircularProgressGauge.svelte';
	// src/lib/components/kiosk/RakDetailPanel.svelte
	// Detail satu rak untuk terminal Kiosk Gudang. Dipakai halaman /kiosk/cek-stok/[gudang_id] dan
	// (embedded) oleh pop-up sub rak/pallet di dalam komponen ini sendiri.
	// Fase 1: lihat isi rak (read-only) — qty rencana vs qty sistem (ledger), warna status, PIC (WA).
	// Fase 2: aksi "Pindahkan ke rak lain" per item — eksekusi langsung, atribusi badge, BUKAN
	//   pengeluaran barang (stok global tetap, hanya qty antar rak bergeser).
	// Rencana "Penajaman Kiosk Inventory — Cek Lokasi Rak & Qty Barang" (8 Sep 2026).
	// Kelola Rak: tambah item ke rak, lepas item dari rak, pindah LOKASI penempatan tanpa qty
	//   (untuk item yang stok tercatatnya kosong). Hanya master penempatan, tidak menulis stok.
	import { goto } from '$app/navigation';
	import RakDetailPanel from './RakDetailPanel.svelte';
	import { fetchExpiryHints, hintTampil, type ExpiryHintItem } from '$lib/services/expiryHint';
	import { untrack } from 'svelte';
	import { parseEpiQr } from '$lib/utils/qrParse';
	import { openKioskNumpad, isSatuanDesimal } from './kioskNumpad';
	import {
		IconArrowLeft, IconLoader2, IconPhone, IconRefresh, IconArrowsExchange,
		IconQrcode, IconX, IconCircleCheck, IconClock, IconAlertTriangle, IconSearch, IconExternalLink,
		IconSettings, IconPlus, IconTrash, IconCheck, IconChevronRight, IconLock, IconNote
	} from '@tabler/icons-svelte';

	type Kategori = 'fg' | 'rm' | 'lainnya';
	const KATEGORI_LABEL: Record<Kategori, string> = { fg: 'FG', rm: 'RM', lainnya: '—' };

	interface Placement {
		placement_id: number;
		identitas_barang_id: number;
		nama_barang: string;
		kode_item: string | null;
		satuan: string | null;
		kategori: Kategori;
		expected_qty: number | null;
		min_qty: number | null;
		ledger_qty: number | null;
		stok_tersedia: number | null;
		blind_sesi?: boolean;
		jumlah_lokasi: number | null;
		terakhir_update: string | null;
		perlu_verifikasi?: boolean;
		catatan_opname?: string | null;
		catatan_opname_oleh?: string | null;
		catatan_opname_at?: string | null;
	}
	interface Pic { id: number; nama_karyawan: string; no_hp: string | null; }
	interface SubRak { id: number; kode_gudang: string | null; nama_gudang: string; jenis: string | null; jumlah_item: number | null; }
	interface Detail {
		gudang: { id: number; kode_gudang: string | null; nama_gudang: string; parent_gudang_id: number | null };
		parent_nama: string | null;
		sub_rak: SubRak[];
		boleh_adjust?: boolean;
		placements: Placement[];
		pics: Pic[];
		denah: { nama_denah: string } | null;
	}

	// gudangId reaktif: SvelteKit memakai ulang halaman saat berpindah rak (scan rak lain,
	// "Buka Rak Tujuan"), dan pop-up berganti rak lewat prop yang sama.
	let {
		gudangId,
		embedded = false,
		onTutup,
		onBukaRak,
		onBerubah
	}: {
		gudangId: number;
		embedded?: boolean;
		onTutup?: () => void;
		onBukaRak?: (id: number) => void;
		onBerubah?: () => void;
	} = $props();

	let loading = $state(true);
	let loadError = $state('');
	let detail = $state<Detail | null>(null);
	let searchItem = $state('');
	let expiryHints = $state<Record<number, ExpiryHintItem>>({});

	let filteredPlacements = $derived(
		detail?.placements
			? searchItem.trim()
				? detail.placements.filter(
						(p) =>
							p.nama_barang.toLowerCase().includes(searchItem.trim().toLowerCase()) ||
							(p.kode_item && p.kode_item.toLowerCase().includes(searchItem.trim().toLowerCase()))
					)
				: detail.placements
			: []
	);

	let subRak = $derived(detail?.sub_rak ?? []);
	let adaSubRak = $derived(subRak.length > 0);
	let totalItemSubRak = $derived(subRak.reduce((n, s) => n + (s.jumlah_item ?? 0), 0));

	// Respons rak lama yang datang terlambat tidak boleh menimpa rak yang sedang dibuka.
	let loadSeq = 0;
	// silent: muat ulang setelah perubahan tanpa mengganti layar dengan indikator loading.
	async function load(silent = false) {
		const seq = ++loadSeq;
		if (!silent) loading = true;
		loadError = '';
		try {
			const res = await fetch(`/api/kiosk/stok/rak/${gudangId}`);
			const data = await res.json().catch(() => null);
			if (seq !== loadSeq) return;
			if (!res.ok) throw new Error(data?.message || `Gagal memuat rak (${res.status}).`);
			detail = data;
			// Expired Date v2 F5: badge kadaluarsa per barang (1 panggilan; gagal = badge disembunyikan).
			fetchExpiryHints((data?.placements || []).map((p: Placement) => p.identitas_barang_id), 'kiosk').then((h) => {
				if (seq === loadSeq) expiryHints = h;
			});
		} catch (e) {
			if (seq === loadSeq) loadError = e instanceof Error ? e.message : 'Gagal memuat rak.';
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	function setelahUbah() {
		onBerubah?.();
		return load(true);
	}

	function bukaRak(id: number) {
		if (onBukaRak) onBukaRak(id);
		else goto(`/kiosk/cek-stok/${id}`);
	}

	// --- Pop-up sub rak ---
	let popupRakId = $state<number | null>(null);
	let popupBerubah = false; // jumlah item di kartu dimuat ulang hanya kalau isi pallet berubah

	function bukaSubRak(id: number) {
		if (embedded) bukaRak(id);
		else popupRakId = id;
	}
	function tutupPopup() {
		popupRakId = null;
		if (popupBerubah) {
			popupBerubah = false;
			load(true);
		}
	}

	// Status warna: hijau = sistem == rencana; kuning = selisih <= 10% (atau <=1); merah =
	// kosong / selisih besar / di bawah min. Murni indikator visual, bukan gerbang.
	function tone(p: Placement): 'green' | 'amber' | 'red' | 'neutral' {
		if (p.ledger_qty == null) return 'neutral';
		if (p.ledger_qty <= 0) return 'red';
		if (p.min_qty != null && p.ledger_qty < p.min_qty) return 'red';
		if (p.expected_qty == null) return 'neutral';
		const diff = Math.abs(p.ledger_qty - p.expected_qty);
		if (diff === 0) return 'green';
		const tol = Math.max(1, p.expected_qty * 0.1);
		return diff <= tol ? 'amber' : 'red';
	}
	const TONE: Record<string, string> = { green: '#16a34a', amber: '#d97706', red: '#dc2626', neutral: '#94a3b8' };

	function waPic(pic: Pic) {
		if (!pic.no_hp) return;
		const num = pic.no_hp.replace(/[^0-9]/g, '').replace(/^0/, '62');
		window.open(`https://wa.me/${num}`, '_blank');
	}

	// --- Fase 2: Pindah lokasi rak ---
	let moveFor = $state<Placement | null>(null);
	let destRakId = $state('');
	let moveQty = $state<number | null>(null);
	let moveCatatan = $state('');
	let moving = $state(false);
	let moveError = $state('');
	let moveResult = $state<{
		reference_no: string;
		rak_tujuan_ledger_baru: number;
		rak_asal_sisa_ledger: number;
		flag_selisih: boolean;
		pending_approval?: boolean;
	} | null>(null);
	let moveTxnId = $state('');
	// 'lokasi' = pindah penempatan saja (tanpa qty, tidak menulis stok) — default untuk item yang
	// stok tercatatnya kosong. 'qty' = pindah dengan jumlah (transaksi TRANSFER-RAK).
	let moveMode = $state<'lokasi' | 'qty'>('qty');
	let moveLokasiResult = $state<{ digabung: boolean; rak_tujuan_nama: string } | null>(null);
	const tanpaStok = (p: Placement) => p.ledger_qty == null || p.ledger_qty <= 0;

	let QrScannerModal = $state<any>(null);
	let showDestScanner = $state(false);
	async function loadScanner() {
		QrScannerModal ??= (await import('$lib/components/scanner/QrScannerModal.svelte')).default;
	}
	function onDestScan(raw: string) {
		showDestScanner = false;
		const parsed = parseEpiQr(raw);
		if (!parsed || parsed.type !== 'LOC') {
			moveError = 'Itu bukan QR rak. Arahkan ke label QR di rak tujuan.';
			return;
		}
		destRakId = String(parsed.id);
		moveError = '';
	}

	function openMove(p: Placement) {
		moveFor = p;
		destRakId = '';
		moveQty = null;
		moveCatatan = '';
		moveError = '';
		moveResult = null;
		moveLokasiResult = null;
		moveMode = tanpaStok(p) ? 'lokasi' : 'qty';
		moveTxnId =`pindahrak-${gudangId}-${p.identitas_barang_id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
	}
	function closeMove() {
		moveFor = null;
		showDestScanner = false;
	}

	async function submitMove() {
		if (!moveFor) return;
		moveError = '';
		let destRaw = destRakId.trim().replace(/[\r\n\t]+/g, '');
		const parsed = parseEpiQr(destRaw);
		if (parsed?.type === 'LOC') {
			destRaw = String(parsed.id);
		} else {
			const locMatch = destRaw.match(/^LOC:(\d+)$/i);
			if (locMatch) destRaw = locMatch[1];
		}
		const dest = Number(destRaw);
		if (!Number.isFinite(dest) || dest <= 0) { moveError = 'Isi ID rak tujuan (angka) atau scan QR-nya.'; return; }
		if (dest === gudangId) { moveError = 'Rak tujuan sama dengan rak ini.'; return; }
		destRakId = String(dest);

		if (moveMode === 'lokasi') {
			moving = true;
			try {
				const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/placement/${moveFor.placement_id}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ rak_tujuan_id: dest })
				});
				const data = await res.json().catch(() => null);
				if (!res.ok) throw new Error(data?.message || `Gagal memindahkan (${res.status}).`);
				moveLokasiResult = { digabung: data.digabung, rak_tujuan_nama: data.rak_tujuan_nama };
				await setelahUbah();
			} catch (e) {
				moveError = e instanceof Error ? e.message : 'Gagal memindahkan.';
			} finally {
				moving = false;
			}
			return;
		}

		if (!moveQty || moveQty <= 0) { moveError = 'Isi jumlah yang dipindah (lebih dari 0).'; return; }

		moving = true;
		try {
			const res = await fetch('/api/kiosk/stok/pindah-rak', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					item_id: moveFor.identitas_barang_id,
					rak_asal_id: gudangId,
					rak_tujuan_id: dest,
					qty: moveQty,
					client_txn_id: moveTxnId,
					catatan: moveCatatan.trim() || null
				})
			});
			const data = await res.json().catch(() => null);
			if (!res.ok) throw new Error(data?.message || `Gagal memindahkan (${res.status}).`);
			moveResult = {
				reference_no: data.reference_no,
				rak_tujuan_ledger_baru: data.rak_tujuan_ledger_baru,
				rak_asal_sisa_ledger: data.rak_asal_sisa_ledger,
				flag_selisih: data.flag_selisih,
				pending_approval: !!data.pending_approval
			};
			await setelahUbah();
		} catch (e) {
			moveError = e instanceof Error ? e.message : 'Gagal memindahkan.';
		} finally {
			moving = false;
		}
	}

	// --- Adjustment Opname: hitung fisik langsung menjadi stok sistem ---
	interface AdjustHasil {
		status: string;
		selisih?: number;
		di_rak_baru?: number;
		stok_tersedia_baru?: number;
		reference_no?: string | null;
	}
	let adjustFor = $state<Placement | null>(null);
	let adjustFisik = $state<number | null>(null);
	let adjustCatatan = $state('');
	let adjusting = $state(false);
	let adjustError = $state('');
	let adjustHasil = $state<AdjustHasil | null>(null);
	let adjustTxnId = '';

	function openAdjust(p: Placement) {
		adjustFor = p;
		adjustFisik = null;
		// Catatan rak yang sudah ada ditampilkan & bisa diubah; dikosongkan TIDAK menghapusnya.
		adjustCatatan = p.catatan_opname || '';
		adjustError = '';
		adjustHasil = null;
		adjustTxnId = `adjustrak-${gudangId}-${p.placement_id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
	}
	function closeAdjust() {
		if (!adjusting) adjustFor = null;
	}
	async function isiAdjustFisik() {
		if (!adjustFor) return;
		const satuan = adjustFor.satuan || '';
		const stokPecahan = adjustFor.stok_tersedia != null && !Number.isInteger(adjustFor.stok_tersedia);
		const hasil = await openKioskNumpad({
			judul: 'Hasil Hitung Fisik di Rak Ini',
			nilaiAwal: adjustFisik != null ? String(adjustFisik) : '',
			desimal: !satuan || stokPecahan || isSatuanDesimal(satuan),
			satuan: satuan || 'Qty'
		});
		if (hasil !== null) adjustFisik = hasil === '' ? null : Number(hasil);
	}
	async function submitAdjust() {
		if (!adjustFor || adjustFisik == null || adjusting) return;
		adjusting = true;
		adjustError = '';
		try {
			const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/placement/${adjustFor.placement_id}/adjust`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ hitung_fisik: adjustFisik, catatan: adjustCatatan.trim() || null, client_txn_id: adjustTxnId })
			});
			const data = await res.json().catch(() => null);
			if (!res.ok) throw new Error(data?.message || `Gagal menyimpan (${res.status}).`);
			adjustHasil = data;
			await setelahUbah();
		} catch (e) {
			adjustError = e instanceof Error ? e.message : 'Gagal menyimpan.';
		} finally {
			adjusting = false;
		}
	}
	const fmtWaktu = (iso: string) => {
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
	};

	// --- Kelola Rak ---
	let kelola = $state(false);

	// Lepas item dari rak
	let hapusFor = $state<Placement | null>(null);
	let hapusing = $state(false);
	let hapusError = $state('');
	function openHapus(p: Placement) {
		hapusFor = p;
		hapusError = '';
	}
	async function submitHapus() {
		if (!hapusFor) return;
		hapusing = true;
		hapusError = '';
		try {
			const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/placement/${hapusFor.placement_id}`, { method: 'DELETE' });
			const data = await res.json().catch(() => null);
			if (!res.ok) throw new Error(data?.message || `Gagal menghapus (${res.status}).`);
			hapusFor = null;
			await setelahUbah();
		} catch (e) {
			hapusError = e instanceof Error ? e.message : 'Gagal menghapus.';
		} finally {
			hapusing = false;
		}
	}
	// Setelah "Pindah Semua" lewat qty, tawarkan melepas item dari rak asal (rak jadi rapi).
	function hapusSetelahPindah() {
		if (!moveFor) return;
		const p = detail?.placements.find((x) => x.placement_id === moveFor!.placement_id) ?? moveFor;
		closeMove();
		openHapus(p);
	}

	// Tambah item ke rak
	interface BarangHit {
		identitas_barang_id: number;
		nama_barang: string;
		kode_item: string | null;
		satuan: string | null;
		kategori: Kategori;
		sudah_di_rak: boolean;
		rak_lain: string[];
		catatan_rak?: string[];
	}
	let showTambah = $state(false);
	// Halaman hasil pencarian berikutnya (null = tidak ada lagi).
	let tambahOffsetBerikut = $state<number | null>(null);
	let tambahMuatLagi = $state(false);
	let tambahQ = $state('');
	let tambahHits = $state<BarangHit[]>([]);
	let tambahSearching = $state(false);
	let tambahSearchError = $state('');
	// Pilih banyak: centang dari beberapa pencarian, lalu tinjau & simpan sekali.
	// Revisi Nov 2026: kolom kanan = HITUNG FISIK (bukan lagi Rencana qty). Diisi → setelah barang
	// ditempatkan, server langsung mencatatnya ke stok lewat jalur yang sama dengan "Input Hitung
	// Fisik". Dikunci bila operator bukan PIC rak / tanpa akses Hitung Stok (detail.boleh_adjust).
	let tambahSel = $state<{ hit: BarangHit; fisik: number | null; catatan: string }[]>([]);
	interface FisikHasilBaris {
		item_id: number;
		nama: string;
		ok: boolean;
		status?: string;
		reference_no?: string | null;
		di_rak_baru?: number;
		error?: string;
		_satuan?: string;
	}
	let tambahFisikHasil = $state<FisikHasilBaris[]>([]);
	const MAX_FISIK = 20;
	const bolehFisik = $derived(Boolean(detail?.boleh_adjust));
	async function isiFisikTambah(s: { hit: BarangHit; fisik: number | null; catatan: string }) {
		const satuan = s.hit.satuan || '';
		const hasil = await openKioskNumpad({
			judul: `Hitung Fisik — ${s.hit.nama_barang}`,
			nilaiAwal: s.fisik != null ? String(s.fisik) : '',
			desimal: !satuan || isSatuanDesimal(satuan),
			satuan: satuan || 'Qty'
		});
		if (hasil === null) return;
		const id = s.hit.identitas_barang_id;
		tambahSel = tambahSel.map((x) => (x.hit.identitas_barang_id === id ? { ...x, fisik: hasil === '' ? null : Number(hasil) } : x));
	}
	function labelFisikHasil(h: FisikHasilBaris): string {
		if (!h.ok) return `${h.error || 'Gagal mencatat hitung fisik'} — pakai "Input Hitung Fisik" di kartu barang.`;
		const qty = `${h.di_rak_baru ?? ''} ${h._satuan || ''}`.trim();
		if (h.status === 'masuk_sesi') return `Masuk sesi opname${h.reference_no ? ` ${h.reference_no}` : ''} — stok berubah setelah review admin.`;
		if (h.status === 'menunggu_approval') return `Hitung fisik ${qty} menunggu persetujuan admin.`;
		if (h.status === 'no_change') return `Cocok dengan stok tercatat (${qty}).`;
		return `Masuk stok: ${qty} di rak ini.`;
	}
	let tambahStep = $state<'cari' | 'tinjau' | 'baru'>('cari');
	let tambahSaving = $state(false);
	let tambahError = $state('');
	let tambahOk = $state('');
	let tambahSkip = $state<{ nama: string; alasan: string }[]>([]);
	let searchTimer: ReturnType<typeof setTimeout> | undefined;
	let searchSeq = 0;
	const MAX_TAMBAH = 50;
	const isSel = (id: number) => tambahSel.some((s) => s.hit.identitas_barang_id === id);

	function openTambah() {
		showTambah = true;
		tambahQ = '';
		tambahHits = [];
		tambahOffsetBerikut = null;
		tambahSearchError = '';
		tambahSel = [];
		tambahStep = 'cari';
		tambahError = '';
		tambahOk = '';
		tambahSkip = [];
		tambahFisikHasil = [];
	}
	function closeTambah() {
		if (tambahSaving || baruSaving) return;
		showTambah = false;
		clearTimeout(searchTimer);
	}
	function onTambahInput() {
		clearTimeout(searchTimer);
		const q = tambahQ.trim();
		if (q.length < 2) {
			tambahHits = [];
			tambahOffsetBerikut = null;
			tambahSearchError = '';
			return;
		}
		searchTimer = setTimeout(() => cariBarang(q), 350);
	}
	async function cariBarang(q: string, offset = 0) {
		const seq = offset ? searchSeq : ++searchSeq;
		if (offset) tambahMuatLagi = true;
		else tambahSearching = true;
		tambahSearchError = '';
		try {
			const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/barang?q=${encodeURIComponent(q)}${offset ? `&offset=${offset}` : ''}`);
			const data = await res.json().catch(() => null);
			if (seq !== searchSeq) return;
			if (!res.ok) throw new Error(data?.message || `Gagal mencari (${res.status}).`);
			const baru: BarangHit[] = data.hits || [];
			if (offset) {
				const ada = new Set(tambahHits.map((h) => h.identitas_barang_id));
				tambahHits = [...tambahHits, ...baru.filter((h) => !ada.has(h.identitas_barang_id))];
			} else {
				tambahHits = baru;
			}
			tambahOffsetBerikut = data.ada_lagi ? Number(data.offset_berikut) : null;
		} catch (e) {
			if (seq === searchSeq) tambahSearchError = e instanceof Error ? e.message : 'Gagal mencari.';
		} finally {
			if (seq === searchSeq) {
				tambahSearching = false;
				tambahMuatLagi = false;
			}
		}
	}
	function muatLagiBarang() {
		const q = tambahQ.trim();
		if (q.length >= 2 && tambahOffsetBerikut != null && !tambahMuatLagi) cariBarang(q, tambahOffsetBerikut);
	}
	function toggleBarang(h: BarangHit) {
		if (h.sudah_di_rak) return;
		tambahError = '';
		if (isSel(h.identitas_barang_id)) {
			tambahSel = tambahSel.filter((s) => s.hit.identitas_barang_id !== h.identitas_barang_id);
		} else if (tambahSel.length >= MAX_TAMBAH) {
			tambahError = `Maksimal ${MAX_TAMBAH} barang sekali tambah. Simpan dulu, lalu lanjut.`;
		} else {
			tambahSel = [...tambahSel, { hit: h, fisik: null, catatan: '' }];
		}
	}
	function pilihSemuaHasil() {
		const bisa = tambahHits.filter((h) => !h.sudah_di_rak && !isSel(h.identitas_barang_id));
		const ruang = MAX_TAMBAH - tambahSel.length;
		tambahSel = [...tambahSel, ...bisa.slice(0, ruang).map((hit) => ({ hit, fisik: null, catatan: '' }))];
		if (bisa.length > ruang) tambahError = `Maksimal ${MAX_TAMBAH} barang sekali tambah.`;
	}
	function hapusSel(id: number) {
		tambahSel = tambahSel.filter((s) => s.hit.identitas_barang_id !== id);
		if (!tambahSel.length) tambahStep = 'cari';
	}
	let tambahProgres = $state('');
	/**
	 * Simpan bertahap: server menerima maks. MAX_FISIK barang per kiriman (tiap hitung fisik ±7 call
	 * Directus), jadi pilihan dipecah per MAX_FISIK dan dikirim berurutan. Bagian yang sudah tersimpan
	 * dikeluarkan dari pilihan; bila satu bagian gagal, sisanya tetap tercentang untuk dicoba lagi
	 * (barang yang sudah ditempatkan otomatis "Dilewati" → stok tidak tercatat dobel).
	 */
	async function submitTambah() {
		if (!tambahSel.length || tambahSaving) return;
		// bind:value pada input number memberi null saat dikosongkan; buang sisa nilai bila tidak berhak.
		const sel = tambahSel.map((s) => ({ ...s, fisik: bolehFisik && s.fisik != null && String(s.fisik) !== '' ? Number(s.fisik) : null }));
		if (sel.some((s) => s.fisik != null && (!Number.isFinite(s.fisik) || s.fisik < 0))) {
			tambahError = 'Hitung fisik wajib angka 0 atau lebih.';
			return;
		}
		const satuanById = new Map(sel.map((s) => [s.hit.identitas_barang_id, s.hit.satuan || '']));
		const bagian: (typeof sel)[] = [];
		for (let i = 0; i < sel.length; i += MAX_FISIK) bagian.push(sel.slice(i, i + MAX_FISIK));

		tambahSaving = true;
		tambahError = '';
		tambahOk = '';
		tambahSkip = [];
		tambahFisikHasil = [];
		const masuk = new Set<number>();
		const tersimpan = new Set<number>();
		try {
			for (const [i, part] of bagian.entries()) {
				tambahProgres = bagian.length > 1 ? `(bagian ${i + 1}/${bagian.length})` : '';
				const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/placement`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						client_batch_id: `${gudangId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
						items: part.map((s) => ({ item_id: s.hit.identitas_barang_id, hitung_fisik: s.fisik, catatan: s.catatan.trim() || null }))
					})
				});
				const data = await res.json().catch(() => null);
				if (!res.ok) {
					throw new Error(
						(data?.message || `Gagal menambahkan (${res.status}).`) +
							(tersimpan.size ? ` ${tersimpan.size} barang sebelumnya sudah tersimpan; sisanya masih tercentang — coba simpan lagi.` : '')
					);
				}
				for (const d of data.ditambahkan || []) masuk.add(Number(d.item_id));
				for (const s of part) tersimpan.add(s.hit.identitas_barang_id);
				tambahSkip = [...tambahSkip, ...(data.dilewati || []).map((d: any) => ({ nama: d.nama, alasan: d.alasan }))];
				tambahFisikHasil = [
					...tambahFisikHasil,
					...(data.hitung_fisik || []).map((h: FisikHasilBaris) => ({ ...h, _satuan: satuanById.get(Number(h.item_id)) || '' }))
				];
			}
		} catch (e) {
			tambahError = e instanceof Error ? e.message : 'Gagal menambahkan.';
		} finally {
			tambahHits = tambahHits.map((h) => (masuk.has(h.identitas_barang_id) ? { ...h, sudah_di_rak: true } : h));
			tambahOk = masuk.size ? `${masuk.size} barang ditambahkan ke rak ini.` : '';
			tambahSel = tambahSel.filter((s) => !tersimpan.has(s.hit.identitas_barang_id));
			if (!tambahSel.length) tambahStep = 'cari';
			tambahSaving = false;
			tambahProgres = '';
			if (tersimpan.size) setelahUbah();
		}
	}

	// --- Daftarkan barang baru (belum ada di identitas_barang) ---
	// Barang dibuat dengan tanda "perlu verifikasi" & kategori kosong; stok langsung tercatat lewat
	// hitung fisik. Kategori dilengkapi admin di dashboard internal (Verifikasi Pendaftaran).
	let baruProduk = $state('');
	let baruWarna = $state('');
	let baruSatuan = $state('');
	let baruFisik = $state<number | null>(null);
	let baruCatatan = $state('');
	let baruSatuanList = $state<string[]>([]);
	let baruSaran = $state<{ produk: string[]; warna: string[] }>({ produk: [], warna: [] });
	let baruSaving = $state(false);
	let baruError = $state('');
	let baruDup = $state<{ identitas_barang_id: number; nama_barang: string; satuan: string | null } | null>(null);
	// Cegah identitas dobel: sebelum membuat barang baru, tampilkan barang yang MIRIP (tiap kata cocok).
	// Operator memilih "Pakai barang ini" atau sengaja "Tetap daftarkan baru".
	let baruMirip = $state<BarangHit[]>([]);
	let baruMiripLewati = $state(false);
	let baruMiripCek = $state(false);
	let saranTimer: ReturnType<typeof setTimeout> | undefined;
	let saranSeq = 0;
	const baruNama = $derived(`${baruProduk} ${baruWarna}`.replace(/\s+/g, ' ').trim().toUpperCase());

	async function openBaru() {
		baruProduk = tambahQ.trim().toUpperCase();
		baruWarna = '';
		baruFisik = null;
		baruCatatan = '';
		baruError = '';
		baruDup = null;
		baruMirip = [];
		baruMiripLewati = false;
		baruSaran = { produk: [], warna: [] };
		tambahStep = 'baru';
		if (!baruSatuanList.length) {
			try {
				const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/barang-baru`);
				const data = await res.json().catch(() => null);
				baruSatuanList = res.ok && Array.isArray(data?.satuan) ? data.satuan : ['KG', 'LITER', 'PCS', 'UNIT'];
			} catch {
				baruSatuanList = ['KG', 'LITER', 'PCS', 'UNIT'];
			}
		}
		if (!baruSatuanList.includes(baruSatuan)) baruSatuan = baruSatuanList.includes('KG') ? 'KG' : baruSatuanList[0] || '';
	}
	function onBaruInput(jenis: 'produk' | 'warna') {
		baruDup = null;
		baruMirip = [];
		baruMiripLewati = false;
		clearTimeout(saranTimer);
		const q = (jenis === 'produk' ? baruProduk : baruWarna).trim();
		if (q.length < 2) {
			baruSaran = { ...baruSaran, [jenis]: [] };
			return;
		}
		saranTimer = setTimeout(async () => {
			const seq = ++saranSeq;
			try {
				const res = await fetch(`/api/kiosk/stok/master-barang?jenis=${jenis}&q=${encodeURIComponent(q)}`);
				const data = await res.json().catch(() => null);
				if (seq !== saranSeq || !res.ok) return;
				const target = q.toUpperCase();
				const list: string[] = (data?.hasil || []).map((h: { nama: string }) => h.nama).filter((n: string) => n.toUpperCase() !== target);
				baruSaran = { ...baruSaran, [jenis]: list.slice(0, 6) };
			} catch {
				/* saran opsional — operator tetap bisa mengetik manual */
			}
		}, 300);
	}
	function pilihSaran(jenis: 'produk' | 'warna', nama: string) {
		if (jenis === 'produk') baruProduk = nama;
		else baruWarna = nama;
		baruSaran = { ...baruSaran, [jenis]: [] };
		baruDup = null;
		baruMirip = [];
		baruMiripLewati = false;
	}
	async function isiFisikBaru() {
		const hasil = await openKioskNumpad({
			judul: `Hitung Fisik — ${baruNama || 'Barang baru'}`,
			nilaiAwal: baruFisik != null ? String(baruFisik) : '',
			desimal: !baruSatuan || isSatuanDesimal(baruSatuan),
			satuan: baruSatuan || 'Qty'
		});
		if (hasil !== null) baruFisik = hasil === '' ? null : Number(hasil);
	}
	function pakaiBarangAda() {
		if (!baruDup) return;
		const d = baruDup;
		if (!isSel(d.identitas_barang_id)) {
			tambahSel = [
				...tambahSel,
				{
					hit: { identitas_barang_id: d.identitas_barang_id, nama_barang: d.nama_barang, kode_item: null, satuan: d.satuan, kategori: 'lainnya', sudah_di_rak: false, rak_lain: [] },
					fisik: bolehFisik && baruFisik != null && String(baruFisik) !== '' ? Number(baruFisik) : null,
					catatan: baruCatatan
				}
			];
		}
		baruDup = null;
		tambahStep = 'tinjau';
	}
	/** Barang terdaftar yang mirip nama barang baru. Semua kata dulu; bila nihil, cukup kata ber-angka (kode produk, mis. OX-955). */
	async function cariMirip(nama: string): Promise<BarangHit[]> {
		const kata = nama.split(/\s+/).filter(Boolean);
		const kode = kata.filter((k) => /\d/.test(k));
		for (const q of [kata.join(' '), kode.length && kode.length < kata.length ? kode.join(' ') : '']) {
			if (q.trim().length < 2) continue;
			const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/barang?q=${encodeURIComponent(q)}`);
			const data = await res.json().catch(() => null);
			if (!res.ok) throw new Error(data?.message || `Gagal memeriksa barang mirip (${res.status}).`);
			if (data?.hits?.length) return (data.hits as BarangHit[]).slice(0, 8);
		}
		return [];
	}
	function pakaiBarangMirip(h: BarangHit) {
		if (h.sudah_di_rak) return;
		if (!isSel(h.identitas_barang_id)) {
			tambahSel = [
				...tambahSel,
				{ hit: h, fisik: bolehFisik && baruFisik != null && String(baruFisik) !== '' ? Number(baruFisik) : null, catatan: baruCatatan }
			];
		}
		baruMirip = [];
		tambahStep = 'tinjau';
	}
	function tetapDaftarkanBaru() {
		baruMiripLewati = true;
		baruMirip = [];
		submitBaru();
	}
	async function submitBaru() {
		if (baruSaving) return;
		baruError = '';
		baruDup = null;
		if (baruProduk.trim().length < 2) return void (baruError = 'Nama produk wajib diisi (minimal 2 huruf).');
		if (!baruWarna.trim()) return void (baruError = 'Warna wajib diisi.');
		if (!baruSatuan) return void (baruError = 'Pilih satuan.');
		const fisik = bolehFisik && baruFisik != null && String(baruFisik) !== '' ? Number(baruFisik) : null;
		if (bolehFisik && fisik == null) return void (baruError = 'Isi hitung fisik (jumlah barang di rak ini). Isi 0 bila memang kosong.');
		if (fisik != null && (!Number.isFinite(fisik) || fisik < 0)) return void (baruError = 'Hitung fisik wajib angka 0 atau lebih.');
		if (!baruMiripLewati) {
			baruMiripCek = true;
			try {
				const mirip = await cariMirip(baruNama);
				if (mirip.length) {
					baruMirip = mirip;
					return;
				}
			} catch (e) {
				// Pemeriksaan gagal: jangan diam-diam membuat barang — minta operator mencoba lagi.
				return void (baruError = e instanceof Error ? e.message : 'Gagal memeriksa barang mirip. Coba lagi.');
			} finally {
				baruMiripCek = false;
			}
		}
		baruSaving = true;
		try {
			const res = await fetch(`/api/kiosk/stok/rak/${gudangId}/barang-baru`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					nama_produk: baruProduk,
					warna: baruWarna,
					satuan: baruSatuan,
					hitung_fisik: fisik,
					catatan: baruCatatan.trim() || null,
					client_batch_id: `${gudangId}-baru-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
				})
			});
			const data = await res.json().catch(() => null);
			if (res.status === 409 && data?.existing) {
				baruDup = data.existing;
				return;
			}
			if (!res.ok) throw new Error(data?.message || `Gagal mendaftarkan (${res.status}).`);
			const satuan = data.barang?.satuan || baruSatuan;
			tambahOk = `"${data.barang?.nama_barang || baruNama}" didaftarkan & ditambahkan ke rak ini. Kategori dilengkapi admin saat verifikasi.`;
			tambahSkip = [];
			tambahFisikHasil = (data.hitung_fisik || []).map((h: FisikHasilBaris) => ({ ...h, _satuan: satuan }));
			tambahQ = '';
			tambahHits = [];
			// Kembali ke pencarian; barang lain yang sudah dicentang tetap tersimpan (tombol "Lanjut tinjau").
			tambahStep = 'cari';
			setelahUbah();
		} catch (e) {
			baruError = e instanceof Error ? e.message : 'Gagal mendaftarkan barang.';
		} finally {
			baruSaving = false;
		}
	}

	$effect(() => {
		void gudangId;
		untrack(() => {
			kelola = false;
			searchItem = '';
			expiryHints = {};
			moveFor = null;
			hapusFor = null;
			showTambah = false;
			showDestScanner = false;
			popupRakId = null;
			popupBerubah = false;
			adjustFor = null;
			load();
		});
	});
</script>

<div class="wrap" class:wrap--embedded={embedded}>
	{#if !embedded}
		<button class="back" onclick={() => goto('/kiosk/cek-stok')}>
			<IconArrowLeft size={18} /> Kembali
		</button>
	{/if}

	{#if loading}
		<div class="center py-12 flex justify-center">
			<CircularProgressGauge size={72} strokeWidth={6} label="Memuat Stok Gudang..." sublabel="Mengambil inventaris rak & partisi" />
		</div>
	{:else if loadError}
		<div class="err-box">
			<p>{loadError}</p>
			<button class="retry" onclick={() => load()}><IconRefresh size={16} /> Coba lagi</button>
		</div>
	{:else if detail}
		<div class="head">
			<div class="head-text">
				<h1>{detail.gudang.nama_gudang}</h1>
				<p class="sub">
					{detail.parent_nama ? `di dalam ${detail.parent_nama}` : 'Lokasi teratas'}
					{detail.gudang.kode_gudang ? ` · ${detail.gudang.kode_gudang}` : ''}
				</p>
			</div>
			<!-- Rak yang punya sub rak: barang ditempatkan di sub raknya, kecuali rak ini sudah telanjur berisi item. -->
			{#if detail.gudang.parent_gudang_id && (!adaSubRak || detail.placements.length > 0)}
				<button class="kelola-toggle" class:on={kelola} onclick={() => (kelola = !kelola)}>
					{#if kelola}<IconCheck size={16} /> Selesai{:else}<IconSettings size={16} /> Kelola Rak{/if}
				</button>
			{/if}
		</div>

		{#if kelola}
			<div class="kelola-bar">
				<p>Mode Kelola Rak: tambah, lepas, atau pindahkan item supaya isi rak sesuai kondisi fisik. Stok hanya berubah bila Hitung Fisik diisi saat menambah item.</p>
				<button class="tambah-btn" onclick={openTambah}><IconPlus size={16} /> Tambah Item ke Rak</button>
			</div>
		{/if}

		{#if detail.pics.length}
			<div class="pics">
				{#each detail.pics as pic}
					<button class="pic" onclick={() => waPic(pic)} disabled={!pic.no_hp}>
						<IconPhone size={14} /> {pic.nama_karyawan}
					</button>
				{/each}
			</div>
		{:else}
			<div class="note">Rak ini belum punya PIC.</div>
		{/if}

		{#if adaSubRak}
			<section class="subrak" aria-label="Daftar sub rak">
				<div class="subrak-head">
					<h2>Sub Rak / Pallet</h2>
					<span>{subRak.length} lokasi · {totalItemSubRak} item</span>
				</div>
				<div class="subrak-grid">
					{#each subRak as s (s.id)}
						<button
							class="subrak-card"
							class:subrak-card--kosong={s.jumlah_item === 0}
							onclick={() => bukaSubRak(s.id)}
						>
							<span class="subrak-body">
								<span class="subrak-nama">{s.nama_gudang}</span>
								{#if s.kode_gudang}<span class="kode">{s.kode_gudang}</span>{/if}
							</span>
							<span class="subrak-count">{s.jumlah_item == null ? '–' : s.jumlah_item === 0 ? 'Kosong' : `${s.jumlah_item} item`}</span>
							<IconChevronRight size={18} />
						</button>
					{/each}
				</div>
			</section>
		{/if}

		{#if detail.placements.length > 0 || !adaSubRak}
			<div class="legend">
				<span><i style="background:{TONE.green}"></i> Sesuai</span>
				<span><i style="background:{TONE.amber}"></i> Selisih kecil</span>
				<span><i style="background:{TONE.red}"></i> Kosong / selisih besar</span>
				<span>Stok Tersedia = total semua lokasi</span>
			</div>
		{/if}

		{#if detail.placements.length === 0}
			{#if !adaSubRak}
				<div class="empty">
					Belum ada item ditempatkan di rak ini.
					{#if detail.gudang.parent_gudang_id}
						Tekan <strong>Kelola Rak</strong> lalu <strong>Tambah Item ke Rak</strong>.
					{/if}
				</div>
			{/if}
		{:else}
			<div class="list-header">
				<p class="count">{detail.placements.length} item{filteredPlacements.length !== detail.placements.length ? ` (menampilkan ${filteredPlacements.length})` : ''}</p>
				{#if detail.placements.length > 2}
					<div class="rack-filter">
						<IconSearch size={14} class="rack-filter__ic" />
						<input
							type="text"
							placeholder="Cari item di rak ini..."
							bind:value={searchItem}
						/>
						{#if searchItem}
							<button class="rack-filter__clear" onclick={() => (searchItem = '')} aria-label="Reset pencarian">
								<IconX size={14} />
							</button>
						{/if}
					</div>
				{/if}
			</div>

			{#if filteredPlacements.length === 0}
				<div class="empty">Tidak ada item yang cocok dengan pencarian "{searchItem}".</div>
			{:else}
				<div class="list">
					{#each filteredPlacements as p (p.placement_id)}
						{@const t = tone(p)}
						<div class="item" style="border-color:{TONE[t]}55">
							<div class="item-top">
								<span class="item-nama">{p.nama_barang}{#if p.perlu_verifikasi}<span class="badge-verif" title="Barang baru — kategori belum dilengkapi admin. Stok tetap tercatat.">Menunggu verifikasi</span>{/if}</span>
								{#if p.kategori !== 'lainnya'}
									<span class="tag">{KATEGORI_LABEL[p.kategori]}</span>
								{/if}
							</div>
							{#if p.kode_item}<span class="kode">{p.kode_item}</span>{/if}
							{#if p.catatan_opname}
								<span
									class="catatan-rak"
									title={[p.catatan_opname_oleh, p.catatan_opname_at ? fmtWaktu(p.catatan_opname_at) : ''].filter(Boolean).join(' · ')}
								><IconNote size={13} /> {p.catatan_opname}</span>
							{/if}
							{#if hintTampil(expiryHints[p.identitas_barang_id])}
								{@const ex = hintTampil(expiryHints[p.identitas_barang_id])!}
								<div style="margin:4px 0">
									<span
										style="display:inline-block;padding:2px 8px;border-radius:6px;font-size:12px;font-weight:700;background:{ex.bg};color:{ex.fg}"
										title="Batch aktif paling dekat kadaluarsa (FEFO). Lot {expiryHints[p.identitas_barang_id].terdekat?.lot || '-'}, sisa {expiryHints[p.identitas_barang_id].terdekat?.qty} {expiryHints[p.identitas_barang_id].terdekat?.satuan || ''}."
									>{ex.ikon} {ex.teks}</span>
									{#if ex.anjuran}<div style="font-size:11px;color:{ex.fg};margin-top:2px">{ex.anjuran}</div>{/if}
								</div>
							{/if}
							<div class="qty-row">
								<div class="qty-cell">
									<span class="qty-label">Stok Tersedia</span>
									{#if p.blind_sesi}
										<span class="qty-val muted">Dihitung</span>
									{:else}
										<span class="qty-val" class:qty-val--habis={p.stok_tersedia != null && p.stok_tersedia <= 0}>{p.stok_tersedia ?? '–'}</span>
									{/if}
								</div>
								<div class="qty-cell">
									<span class="qty-label">Di Rak Ini</span>
									<span class="qty-val" style="color:{TONE[t]}">{p.ledger_qty ?? '–'}</span>
								</div>
								<div class="qty-cell">
									<span class="qty-label">Rencana</span>
									<span class="qty-val muted">{p.expected_qty ?? '–'}</span>
								</div>
								{#if p.min_qty != null}
									<div class="qty-cell">
										<span class="qty-label">Min</span>
										<span class="qty-val muted">{p.min_qty}</span>
									</div>
								{/if}
								{#if p.ledger_qty != null && p.expected_qty != null}
									{@const diff = p.ledger_qty - p.expected_qty}
									<div class="qty-cell">
										<span class="qty-label">Selisih</span>
										<span
											class="qty-diff"
											class:diff-zero={diff === 0}
											class:diff-plus={diff > 0}
											class:diff-minus={diff < 0}
										>
											{diff > 0 ? `+${diff}` : diff}
										</span>
									</div>
								{/if}
								<span class="sat">{p.satuan || ''}</span>
							</div>
							{#if p.terakhir_update && fmtWaktu(p.terakhir_update)}
								<p class="update-line">Update terakhir: {fmtWaktu(p.terakhir_update)}</p>
							{/if}
							<div class="item-actions">
								{#if detail.boleh_adjust}
									<button class="adjust-btn" onclick={() => openAdjust(p)}>
										<IconCheck size={15} /> Input Hitung Fisik
									</button>
								{/if}
								<button class="move-btn" onclick={() => openMove(p)}>
									<IconArrowsExchange size={15} /> Pindahkan ke rak lain
								</button>
								{#if kelola}
									<button class="hapus-btn" onclick={() => openHapus(p)}>
										<IconTrash size={15} /> Lepas dari rak
									</button>
								{/if}
							</div>
						</div>
					{/each}
				</div>
			{/if}
		{/if}

		{#if !embedded}
			<p class="disclaimer">
				Qty "Di Rak Ini" dihitung dari catatan transaksi stok di rak ini. Kalau tidak cocok dengan fisik,
				perbaiki lewat "Input Hitung Fisik" (PIC rak atau pemegang akses Hitung Stok).
				"Pindahkan ke rak lain" hanya menggeser lokasi barang (stok total tidak berkurang),
				bukan untuk mengeluarkan barang. "Lepas dari rak" hanya menghapus penempatan, dan
				ditolak bila rak ini masih mencatat stok barang tersebut.
			</p>
		{/if}
	{/if}
</div>

<svelte:window
	onkeydown={(e) => {
		if (e.key !== 'Escape') return;
		if (popupRakId != null) return; // panel di dalam pop-up yang menangani Esc
		if (adjustFor) closeAdjust();
		else if (moveFor) closeMove();
		else if (hapusFor) {
			if (!hapusing) hapusFor = null;
		} else if (showTambah) closeTambah();
		else if (embedded) onTutup?.();
	}}
/>

{#if moveFor}
	<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
	<div class="sheet-backdrop" onclick={closeMove} role="presentation">
		<div class="sheet" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1">
			<div class="sheet-head">
				<h2>Pindahkan barang</h2>
				<button class="sheet-x" onclick={closeMove} aria-label="Tutup"><IconX size={20} /></button>
			</div>

			{#if moveLokasiResult}
				<div class="ok">
					<IconCircleCheck size={36} style="color:#16a34a" />
					<p class="ok-title">Lokasi item dipindahkan</p>
					<p class="ok-sub">
						{moveFor.nama_barang} sekarang ada di <strong>{moveLokasiResult.rak_tujuan_nama}</strong>.
						{#if moveLokasiResult.digabung}<br />Rak tujuan sudah punya item ini — data digabung jadi satu.{/if}
					</p>
					<div class="sheet-actions">
						<button class="sheet-btn sheet-btn--secondary" onclick={closeMove}>Tetap di Sini</button>
						<button class="sheet-btn sheet-btn--primary" onclick={() => bukaRak(Number(destRakId))}>
							<IconExternalLink size={16} /> Buka Rak Tujuan
						</button>
					</div>
				</div>
			{:else if moveResult}
				<div class="ok">
					{#if moveResult.pending_approval}
						<IconClock size={36} style="color:#d97706" />
						<p class="ok-title" style="color:#b45309">Permintaan Pindah Rak Terkirim</p>
						<p class="ok-sub">
							{moveFor.nama_barang} → rak #{destRakId}.<br />
							Ref: <strong>{moveResult.reference_no}</strong><br />
							Permintaan menunggu persetujuan Kepala Gudang di Lifecycle Hub ERP sebelum mutasi penempatan fisik efektif.
						</p>
					{:else}
						<IconCircleCheck size={36} style="color:#16a34a" />
						<p class="ok-title">Barang berhasil dipindahkan</p>
						<p class="ok-sub">
							{moveFor.nama_barang} → rak #{destRakId}.<br />
							Ref: <strong>{moveResult.reference_no}</strong><br />
							Qty di rak tujuan sekarang: <strong>{moveResult.rak_tujuan_ledger_baru} {moveFor.satuan || ''}</strong>.
						</p>
					{/if}
					{#if moveResult.flag_selisih}
						<p class="warn">
							<IconAlertTriangle size={16} /> Jumlah yang dipindah lebih besar dari yang tercatat di rak ini.
							Sudah ditandai untuk dicek opname — tidak menghalangi.
						</p>
					{/if}
					{#if moveResult.rak_asal_sisa_ledger <= 0}
						<button class="hapus-after" onclick={hapusSetelahPindah}>
							<IconTrash size={15} /> Rak ini sudah kosong untuk item ini — lepas dari rak?
						</button>
					{/if}
					<div class="sheet-actions">
						<button class="sheet-btn sheet-btn--secondary" onclick={closeMove}>Tetap di Sini</button>
						<button class="sheet-btn sheet-btn--primary" onclick={() => bukaRak(Number(destRakId))}>
							<IconExternalLink size={16} /> Buka Rak Tujuan
						</button>
					</div>
				</div>
			{:else}
				<p class="sheet-item">{moveFor.nama_barang}{moveFor.kode_item ? ` · ${moveFor.kode_item}` : ''}</p>
				<p class="sheet-from">Dari: <strong>{detail?.gudang.nama_gudang}</strong> · tercatat {moveFor.ledger_qty ?? '–'} {moveFor.satuan || ''}</p>

				<label class="sheet-label" for="dest">Rak tujuan</label>
				<div class="sheet-row">
					<input
						id="dest"
						type="text"
						inputmode="numeric"
						placeholder="ID rak atau scan QR"
						bind:value={destRakId}
						onkeydown={(e) => { if (e.key === 'Enter') submitMove(); }}
					/>
					<button class="scan-mini" onclick={async () => { await loadScanner(); moveError = ''; showDestScanner = true; }}>
						<IconQrcode size={18} /> Scan
					</button>
				</div>
				<p class="sheet-hint">Rak tujuan harus di gudang/fasilitas yang sama. Pindah antar-fasilitas lewat Surat Jalan.</p>

				{#if tanpaStok(moveFor)}
					<div class="mode-seg" role="tablist">
						<button role="tab" aria-selected={moveMode === 'lokasi'} class:active={moveMode === 'lokasi'} onclick={() => (moveMode = 'lokasi')}>
							Pindah lokasi saja
						</button>
						<button role="tab" aria-selected={moveMode === 'qty'} class:active={moveMode === 'qty'} onclick={() => (moveMode = 'qty')}>
							Pindah dengan jumlah
						</button>
					</div>
					{#if moveMode === 'lokasi'}
						<p class="sheet-hint">
							Stok tercatat item ini di rak ini kosong, jadi cukup pindahkan penempatannya. Tidak ada transaksi stok yang dibuat.
							Pilih "Pindah dengan jumlah" kalau barang fisiknya memang ada.
						</p>
					{/if}
				{/if}

				{#if moveMode === 'qty'}
				<div class="qty-head-row">
					<label class="sheet-label" for="qty">Jumlah dipindah</label>
					{#if moveFor.ledger_qty && moveFor.ledger_qty > 0}
						<button class="fill-all-btn" type="button" onclick={() => (moveQty = moveFor!.ledger_qty)}>
							Pindah Semua ({moveFor.ledger_qty})
						</button>
					{/if}
				</div>
				<div class="stepper-row">
					<button class="step-btn" type="button" onclick={() => (moveQty = Math.max(1, (moveQty || 0) - 1))}>−1</button>
					<input id="qty" type="number" inputmode="decimal" min="0" placeholder="0" bind:value={moveQty} />
					<button class="step-btn" type="button" onclick={() => (moveQty = (moveQty || 0) + 1)}>+1</button>
					<button class="step-btn" type="button" onclick={() => (moveQty = (moveQty || 0) + 5)}>+5</button>
				</div>

				{#if moveQty && moveFor.ledger_qty != null && moveQty > moveFor.ledger_qty}
					<p class="warn">
						<IconAlertTriangle size={14} /> Jumlah yang dipindah ({moveQty}) melebihi stok tercatat di rak ini ({moveFor.ledger_qty}). Selisih akan dicatat untuk audit opname.
					</p>
				{/if}

				<label class="sheet-label" for="cat">Catatan (opsional)</label>
				<input id="cat" type="text" placeholder="mis. konsolidasi rak" bind:value={moveCatatan} />
				{/if}

				{#if moveError}<p class="sheet-err">{moveError}</p>{/if}

				<button class="sheet-submit" disabled={moving} onclick={submitMove}>
					{moving ? 'Memindahkan…' : moveMode === 'lokasi' ? 'Pindahkan lokasi' : 'Pindahkan sekarang'}
				</button>
				<p class="sheet-attrib">Tercatat atas nama Anda (badge yang login di terminal ini).</p>
			{/if}
		</div>
	</div>
{/if}

{#if hapusFor}
	<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
	<div class="sheet-backdrop" onclick={() => { if (!hapusing) hapusFor = null; }} role="presentation">
		<div class="sheet" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1">
			<div class="sheet-head">
				<h2>Lepas item dari rak?</h2>
				<button class="sheet-x" onclick={() => (hapusFor = null)} disabled={hapusing} aria-label="Tutup"><IconX size={20} /></button>
			</div>
			<p class="sheet-item">{hapusFor.nama_barang}{hapusFor.kode_item ? ` · ${hapusFor.kode_item}` : ''}</p>
			<p class="sheet-from">Dari: <strong>{detail?.gudang.nama_gudang}</strong> · tercatat {hapusFor.ledger_qty ?? '–'} {hapusFor.satuan || ''}</p>

			{#if hapusFor.ledger_qty != null && hapusFor.ledger_qty > 0}
				<p class="warn">
					<IconAlertTriangle size={16} /> Rak ini masih mencatat stok {hapusFor.ledger_qty} {hapusFor.satuan || ''}.
					Pindahkan dulu jumlahnya ke rak lain sebelum dilepas.
				</p>
				<div class="sheet-actions">
					<button class="sheet-btn sheet-btn--secondary" onclick={() => (hapusFor = null)}>Batal</button>
					<button class="sheet-btn sheet-btn--primary" onclick={() => { const p = hapusFor!; hapusFor = null; openMove(p); }}>
						<IconArrowsExchange size={16} /> Pindahkan dulu
					</button>
				</div>
			{:else}
				<p class="sheet-hint">
					Item ini hanya dilepas dari daftar rak ini — data barang dan stok tidak dihapus.
					Bisa ditambahkan lagi kapan saja lewat Kelola Rak.
				</p>
				{#if hapusError}<p class="sheet-err">{hapusError}</p>{/if}
				<div class="sheet-actions">
					<button class="sheet-btn sheet-btn--secondary" onclick={() => (hapusFor = null)} disabled={hapusing}>Batal</button>
					<button class="sheet-btn sheet-btn--danger" onclick={submitHapus} disabled={hapusing}>
						<IconTrash size={16} /> {hapusing ? 'Melepas…' : 'Ya, lepas dari rak'}
					</button>
				</div>
			{/if}
			<p class="sheet-attrib">Tercatat atas nama Anda (badge yang login di terminal ini).</p>
		</div>
	</div>
{/if}

{#if adjustFor}
	<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
	<div class="sheet-backdrop" onclick={closeAdjust} role="presentation">
		<div class="sheet" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1">
			<div class="sheet-head">
				<h2>Input Hitung Fisik</h2>
				<button class="sheet-x" onclick={closeAdjust} disabled={adjusting} aria-label="Tutup"><IconX size={20} /></button>
			</div>

			{#if adjustHasil}
				<div class="ok">
					<IconCircleCheck size={36} style="color:#16a34a" />
					{#if adjustHasil.status === 'masuk_sesi'}
						<p class="ok-title">Masuk sesi opname {adjustHasil.reference_no}</p>
						<p class="ok-sub">Stok berubah setelah sesi ini direview admin.</p>
					{:else}
						<p class="ok-title">Stok sistem diperbarui</p>
						<p class="ok-sub">
							{adjustFor.nama_barang}<br />
							Di Rak Ini: <strong>{adjustHasil.di_rak_baru}</strong> · Stok Tersedia: <strong>{adjustHasil.stok_tersedia_baru}</strong> {adjustFor.satuan || ''}
							{#if adjustHasil.selisih}<br />Selisih dicatat: {adjustHasil.selisih > 0 ? '+' : ''}{adjustHasil.selisih}{/if}
							{#if adjustHasil.reference_no}<br />Ref: {adjustHasil.reference_no}{/if}
						</p>
					{/if}
					<div class="sheet-actions">
						<button class="sheet-btn sheet-btn--primary" onclick={closeAdjust}>Selesai</button>
					</div>
				</div>
			{:else}
				<p class="sheet-item">{adjustFor.nama_barang}{adjustFor.kode_item ? ` · ${adjustFor.kode_item}` : ''}</p>
				<p class="sheet-from">
					Stok Tersedia <strong>{adjustFor.blind_sesi ? 'Dihitung' : (adjustFor.stok_tersedia ?? '–')}</strong> · Di Rak Ini <strong>{adjustFor.ledger_qty ?? '–'}</strong> {adjustFor.satuan || ''}
				</p>

				<span class="sheet-label">Hasil hitung fisik di {detail?.gudang.nama_gudang}</span>
				<button class="fisik-btn" class:fisik-btn--kosong={adjustFisik == null} onclick={isiAdjustFisik} disabled={adjusting}>
					{adjustFisik ?? 'Ketuk untuk mengisi'}
				</button>

				{#if adjustFisik != null && !adjustFor.blind_sesi}
					<div class="adjust-preview">
						<span>Di Rak Ini: {adjustFor.ledger_qty ?? 0} → <strong>{adjustFisik}</strong></span>
						{#if adjustFor.jumlah_lokasi === 1}
							<span>Stok Tersedia: {adjustFor.stok_tersedia ?? 0} → <strong>{adjustFisik}</strong></span>
						{:else}
							<span>Barang ini ada di beberapa rak. Stok Tersedia hanya berubah bila hitungan melebihi stok yang belum masuk rak mana pun.</span>
						{/if}
					</div>
				{/if}

				<label class="sheet-label" for="adjust-catatan">Catatan (opsional)</label>
				<input id="adjust-catatan" type="text" placeholder="mis. stock opname November" bind:value={adjustCatatan} />

				<p class="warn"><IconAlertTriangle size={16} /> Angka ini langsung menjadi stok sistem, tanpa approval.</p>
				{#if adjustError}<p class="sheet-err">{adjustError}</p>{/if}

				<button class="sheet-submit" disabled={adjusting || adjustFisik == null} onclick={submitAdjust}>
					{adjusting ? 'Menyimpan…' : 'Simpan Adjustment'}
				</button>
				<p class="sheet-attrib">Tercatat atas nama Anda (badge yang login di terminal ini).</p>
			{/if}
		</div>
	</div>
{/if}

{#if showTambah}
	<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
	<div class="sheet-backdrop" onclick={closeTambah} role="presentation">
		<div class="sheet" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" tabindex="-1">
			<div class="sheet-head">
				<h2>Tambah item ke {detail?.gudang.nama_gudang}</h2>
				<button class="sheet-x" onclick={closeTambah} aria-label="Tutup"><IconX size={20} /></button>
			</div>

			{#if tambahStep === 'tinjau'}
				{#if bolehFisik}
					<p class="sheet-hint">
						Isi <strong>Hitung Fisik</strong> = jumlah barang yang benar-benar ada di rak ini. Angka ini langsung tercatat
						sebagai stok. Kosongkan bila hanya ingin menempatkan barang tanpa menghitung.
					</p>
				{:else}
					<p class="sheet-hint sheet-hint--lock">
						<IconLock size={14} /> Hitung fisik hanya untuk PIC rak atau pemegang akses Hitung Stok. Barang tetap bisa
						ditambahkan; minta PIC rak mengisi hitung fisiknya.
					</p>
				{/if}
				<div class="sel-head" aria-hidden="true"><span>Barang</span><span>Hitung Fisik</span></div>
				<div class="sel-list">
					{#each tambahSel as s (s.hit.identitas_barang_id)}
						<div class="sel-row">
							<div class="sel-info">
								<span class="hit-nama">{s.hit.nama_barang}</span>
								<span class="hit-meta">{s.hit.kode_item || ''}{s.hit.satuan ? ` · ${s.hit.satuan}` : ''}</span>
								<input
									class="sel-catatan"
									type="text"
									maxlength="500"
									placeholder="Catatan (opsional), mis. CUST : TCMP"
									aria-label="Catatan {s.hit.nama_barang}"
									bind:value={s.catatan}
									disabled={tambahSaving}
								/>
							</div>
							{#if bolehFisik}
								<input
									class="sel-qty"
									type="number"
									inputmode="decimal"
									min="0"
									step="any"
									placeholder={s.hit.satuan || 'Qty'}
									aria-label="Hitung fisik {s.hit.nama_barang}"
									bind:value={s.fisik}
									disabled={tambahSaving}
								/>
								<button
									class="sel-pad"
									type="button"
									onclick={() => isiFisikTambah(s)}
									disabled={tambahSaving}
									title="Buka tombol angka di layar"
									aria-label="Tombol angka untuk {s.hit.nama_barang}"
								>🔢</button>
							{:else}
								<span class="sel-lock" title="Khusus PIC rak / akses Hitung Stok"><IconLock size={14} /> Terkunci</span>
							{/if}
							<button class="sel-x" onclick={() => hapusSel(s.hit.identitas_barang_id)} disabled={tambahSaving} aria-label="Batal pilih">
								<IconX size={18} />
							</button>
						</div>
					{/each}
				</div>
				{#if tambahError}<p class="sheet-err">{tambahError}</p>{/if}
				<div class="sheet-actions">
					<button class="sheet-btn sheet-btn--secondary" onclick={() => (tambahStep = 'cari')} disabled={tambahSaving}>Kembali pilih</button>
					<button class="sheet-btn sheet-btn--primary" onclick={submitTambah} disabled={tambahSaving}>
						<IconPlus size={16} />
						{#if tambahSaving}
							{tambahSel.some((x) => x.fisik != null && String(x.fisik) !== '') && bolehFisik ? 'Menyimpan & mencatat stok…' : 'Menyimpan…'}
							{tambahProgres}
						{:else}
							Tambahkan {tambahSel.length} barang
						{/if}
					</button>
				</div>
			{:else if tambahStep === 'baru'}
				<p class="sheet-hint">
					Untuk barang yang ada di rak tetapi belum terdaftar. Barang langsung tercatat; <strong>kategori dilengkapi admin</strong>
					saat verifikasi pendaftaran.
				</p>
				<div class="baru-form">
					<label class="sheet-label" for="baru-produk">Nama produk</label>
					<input id="baru-produk" type="text" placeholder="mis. FOXAFLOOR SL OX-955" bind:value={baruProduk} oninput={() => onBaruInput('produk')} disabled={baruSaving} autocomplete="off" />
					{#if baruSaran.produk.length}
						<div class="saran">
							{#each baruSaran.produk as n (n)}<button type="button" class="saran-chip" onclick={() => pilihSaran('produk', n)}>{n}</button>{/each}
						</div>
					{/if}

					<label class="sheet-label" for="baru-warna">Warna</label>
					<input id="baru-warna" type="text" placeholder="mis. PINK / RAL 8019" bind:value={baruWarna} oninput={() => onBaruInput('warna')} disabled={baruSaving} autocomplete="off" />
					{#if baruSaran.warna.length}
						<div class="saran">
							{#each baruSaran.warna as n (n)}<button type="button" class="saran-chip" onclick={() => pilihSaran('warna', n)}>{n}</button>{/each}
						</div>
					{/if}

					<span class="sheet-label">Satuan</span>
					<div class="satuan-pilih" role="radiogroup" aria-label="Satuan">
						{#each baruSatuanList as st (st)}
							<button type="button" role="radio" aria-checked={baruSatuan === st} class:on={baruSatuan === st} onclick={() => (baruSatuan = st)} disabled={baruSaving}>{st}</button>
						{/each}
					</div>

					<label class="sheet-label" for="baru-fisik">Hitung fisik di rak ini</label>
					{#if bolehFisik}
						<div class="baru-fisik">
							<input id="baru-fisik" class="sel-qty" type="number" inputmode="decimal" min="0" step="any" placeholder={baruSatuan || 'Qty'} bind:value={baruFisik} disabled={baruSaving} />
							<button class="sel-pad" type="button" onclick={isiFisikBaru} disabled={baruSaving} title="Buka tombol angka di layar" aria-label="Tombol angka hitung fisik">🔢</button>
							<span class="baru-satuan">{baruSatuan}</span>
						</div>
					{:else}
						<p class="sheet-hint sheet-hint--lock"><IconLock size={14} /> Hitung fisik khusus PIC rak / akses Hitung Stok. Barang tetap bisa didaftarkan; minta PIC rak mengisi hitung fisiknya.</p>
					{/if}

					<label class="sheet-label" for="baru-catatan">Catatan (opsional)</label>
					<input id="baru-catatan" type="text" maxlength="500" placeholder="mis. CUST : TCMP" bind:value={baruCatatan} disabled={baruSaving} autocomplete="off" />

					{#if baruNama}<p class="baru-preview">Nama barang: <strong>{baruNama}</strong></p>{/if}
				</div>
				{#if baruMirip.length}
					<div class="baru-dup">
						<p><IconAlertTriangle size={14} /> <strong>Barang mirip sudah terdaftar.</strong> Pakai salah satu supaya identitas tidak dobel — satu barang boleh ada di beberapa rak.</p>
						<div class="hit-list">
							{#each baruMirip as h (h.identitas_barang_id)}
								<button class="hit" type="button" disabled={h.sudah_di_rak} onclick={() => pakaiBarangMirip(h)}>
									<span class="hit-body">
										<span class="hit-nama">{h.nama_barang}</span>
										<span class="hit-meta">{h.kode_item || ''}{h.satuan ? ` · ${h.satuan}` : ''}</span>
										{#if h.sudah_di_rak}
											<span class="hit-badge hit-badge--in">Sudah di rak ini — pakai "Input Hitung Fisik" di kartunya</span>
										{:else if h.rak_lain.length}
											<span class="hit-badge">Juga di: {h.rak_lain.slice(0, 3).join(', ')}</span>
										{/if}
									</span>
									{#if !h.sudah_di_rak}<span class="hit-badge hit-badge--in">Pakai ini</span>{/if}
								</button>
							{/each}
						</div>
						<button class="sheet-btn sheet-btn--secondary" type="button" onclick={tetapDaftarkanBaru} disabled={baruSaving}>
							Bukan yang ini — tetap daftarkan barang baru
						</button>
					</div>
				{/if}
				{#if baruDup}
					<div class="baru-dup">
						<p><IconAlertTriangle size={14} /> <strong>{baruDup.nama_barang}</strong> sudah terdaftar. Pakai barang ini supaya tidak dobel.</p>
						<button class="sheet-btn sheet-btn--primary" type="button" onclick={pakaiBarangAda}>Pakai barang ini</button>
					</div>
				{/if}
				{#if baruError}<p class="sheet-err">{baruError}</p>{/if}
				<div class="sheet-actions">
					<button class="sheet-btn sheet-btn--secondary" onclick={() => (tambahStep = 'cari')} disabled={baruSaving}>Kembali cari</button>
					<button class="sheet-btn sheet-btn--primary baru-submit" onclick={submitBaru} disabled={baruSaving || baruMiripCek}>
						<IconPlus size={16} /> {baruSaving ? 'Menyimpan…' : baruMiripCek ? 'Memeriksa barang mirip…' : 'Daftarkan & tambahkan'}
					</button>
				</div>
			{:else}
				{#if tambahOk}<p class="ok-line"><IconCircleCheck size={16} /> {tambahOk}</p>{/if}
				{#if tambahFisikHasil.length}
					<ul class="fisik-hasil" aria-label="Hasil hitung fisik">
						{#each tambahFisikHasil as h (h.item_id)}
							{@const tunggu = h.ok && (h.status === 'masuk_sesi' || h.status === 'menunggu_approval')}
							<li class="fisik-hasil__row" class:fisik-hasil__row--err={!h.ok} class:fisik-hasil__row--wait={tunggu}>
								{#if !h.ok}<IconAlertTriangle size={14} />{:else if tunggu}<IconClock size={14} />{:else}<IconCircleCheck size={14} />{/if}
								<span><strong>{h.nama}</strong> — {labelFisikHasil(h)}</span>
							</li>
						{/each}
					</ul>
				{/if}
				{#if tambahSkip.length}
					<p class="warn">
						<IconAlertTriangle size={14} />
						Dilewati: {tambahSkip.map((s) => `${s.nama} (${s.alasan.toLowerCase()})`).join(', ')}
					</p>
				{/if}
				<div class="tambah-search">
					<IconSearch size={16} />
					<!-- svelte-ignore a11y_autofocus -->
					<input
						type="text"
						placeholder="Cari nama/kode, mis. OX-955 dark green"
						bind:value={tambahQ}
						oninput={onTambahInput}
						autofocus
					/>
					{#if tambahSearching}<IconLoader2 size={16} class="spin" />{/if}
				</div>
				{#if tambahSearchError}
					<p class="sheet-err">{tambahSearchError}</p>
				{:else if tambahQ.trim().length >= 2 && !tambahSearching && tambahHits.length === 0}
					<p class="sheet-hint">Tidak ada barang yang cocok dengan "{tambahQ}".</p>
				{:else if tambahQ.trim().length < 2}
					<p class="sheet-hint">Ketik minimal 2 huruf. Beberapa kata boleh, urutan bebas (mis. "foxafloor white"). Ketuk barang untuk mencentang — bisa pilih banyak, juga dari pencarian berbeda.</p>
				{/if}
				{#if tambahQ.trim().length >= 2 && !tambahSearching && !tambahSearchError}
					<button class="baru-btn" type="button" onclick={openBaru}>
						<IconPlus size={16} />
						{tambahHits.length ? 'Tidak ada yang pas? Daftarkan barang baru' : 'Daftarkan sebagai barang baru'}
					</button>
				{/if}
				{#if tambahHits.some((h) => !h.sudah_di_rak && !isSel(h.identitas_barang_id))}
					<button class="pilih-semua" onclick={pilihSemuaHasil}>Centang semua hasil</button>
				{/if}
				<div class="hit-list">
					{#each tambahHits as h (h.identitas_barang_id)}
						{@const sel = isSel(h.identitas_barang_id)}
						<button class="hit" class:hit--sel={sel} disabled={h.sudah_di_rak} onclick={() => toggleBarang(h)} aria-pressed={sel}>
							<span class="hit-check" class:on={sel || h.sudah_di_rak}>{#if sel || h.sudah_di_rak}<IconCheck size={14} />{/if}</span>
							<span class="hit-body">
								<span class="hit-nama">{h.nama_barang}</span>
								<span class="hit-meta">
									{h.kode_item || ''}{h.satuan ? ` · ${h.satuan}` : ''}
									{#if h.kategori !== 'lainnya'}<span class="tag">{KATEGORI_LABEL[h.kategori]}</span>{/if}
								</span>
								{#if h.sudah_di_rak}
									<span class="hit-badge hit-badge--in">Sudah di rak ini</span>
								{:else if h.rak_lain.length}
									<span class="hit-badge">Juga di: {h.rak_lain.slice(0, 3).join(', ')}{h.rak_lain.length > 3 ? ` +${h.rak_lain.length - 3}` : ''}</span>
								{/if}
								{#each (h.catatan_rak || []).slice(0, 2) as c (c)}
									<span class="hit-catatan">📝 {c}</span>
								{/each}
							</span>
						</button>
					{/each}
				</div>
				{#if tambahOffsetBerikut != null && !tambahSearching}
					<button class="muat-lagi" type="button" onclick={muatLagiBarang} disabled={tambahMuatLagi}>
						{tambahMuatLagi ? 'Memuat…' : `Muat lebih banyak (sudah tampil ${tambahHits.length})`}
					</button>
				{/if}
				{#if tambahError}<p class="sheet-err">{tambahError}</p>{/if}
				{#if tambahSel.length}
					<div class="sel-footer">
						<span>{tambahSel.length} barang dipilih</span>
						<button class="sheet-btn sheet-btn--primary" onclick={() => { tambahError = ''; tambahStep = 'tinjau'; }}>
							Lanjut tinjau
						</button>
					</div>
				{/if}
			{/if}
		</div>
	</div>
{/if}

{#if popupRakId != null}
	<!-- svelte-ignore a11y_click_events_have_key_events a11y_no_static_element_interactions -->
	<div class="popup-backdrop" onclick={tutupPopup} role="presentation">
		<div class="popup" onclick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Detail sub rak" tabindex="-1">
			<button class="popup-x" onclick={tutupPopup} aria-label="Tutup"><IconX size={22} /></button>
			<div class="popup-body">
				<RakDetailPanel
					gudangId={popupRakId}
					embedded
					onTutup={tutupPopup}
					onBukaRak={(id) => (popupRakId = id)}
					onBerubah={() => (popupBerubah = true)}
				/>
			</div>
		</div>
	</div>
{/if}

{#if showDestScanner && QrScannerModal}
	<QrScannerModal expectedPrefix="EPI:" onDetect={onDestScan} onClose={() => (showDestScanner = false)} />
{/if}

<style>
	.wrap { padding: 1rem 1.25rem 1.5rem; display: flex; flex-direction: column; gap: 1rem; width: 100%; max-width: 100%; box-sizing: border-box; min-height: 100%; }
	.wrap--embedded { padding: 1.25rem 1.25rem 1.5rem; min-height: 0; }
	.wrap--embedded .head { padding-right: 2.75rem; }
	.popup-backdrop {
		position: fixed; inset: 0; background: rgba(15,23,42,0.55); z-index: 50;
		display: flex; align-items: center; justify-content: center; padding: 1rem;
	}
	.popup {
		position: relative; display: flex; flex-direction: column; overflow: hidden;
		background: #f8fafc; width: 100%; max-width: 820px; min-height: 320px; max-height: 90vh;
		border-radius: 1rem; box-shadow: 0 20px 45px rgba(15,23,42,0.3);
	}
	.popup-body { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
	.popup-x {
		position: absolute; top: 0.75rem; right: 0.75rem; z-index: 1;
		width: 44px; height: 44px; display: flex; align-items: center; justify-content: center;
		background: white; border: 1px solid #cbd5e1; border-radius: 0.6rem; color: #475569; cursor: pointer;
	}
	.back {
		align-self: flex-start; display: flex; align-items: center; gap: 0.4rem;
		background: none; border: none; color: #475569; font-size: 0.95rem; font-weight: 600; cursor: pointer; padding: 0;
	}
	.center { display: flex; justify-content: center; padding: 3rem; }
	:global(.spin) { animation: spin 1s linear infinite; }
	@keyframes spin { to { transform: rotate(360deg); } }
	.err-box { text-align: center; color: #dc2626; display: flex; flex-direction: column; gap: 0.75rem; align-items: center; padding: 2rem 1rem; }
	.retry { display: flex; align-items: center; gap: 0.35rem; border: 1px solid #cbd5e1; background: white; color: #475569; border-radius: 0.6rem; padding: 0.5rem 1rem; font-weight: 700; cursor: pointer; }
	.head { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.75rem; }
	.head h1 { font-size: 1.35rem; font-weight: 800; color: #0f172a; margin: 0; }
	.kelola-toggle {
		display: flex; align-items: center; gap: 0.35rem; flex-shrink: 0;
		background: white; color: #334155; border: 1px solid #cbd5e1; border-radius: 0.6rem;
		padding: 0.5rem 0.9rem; font-size: 0.85rem; font-weight: 700; cursor: pointer;
	}
	.kelola-toggle.on { background: #0f766e; color: white; border-color: #0f766e; }
	.kelola-bar {
		display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap;
		background: #f0fdfa; border: 1px solid #99f6e4; border-radius: 0.75rem; padding: 0.7rem 0.9rem;
	}
	.kelola-bar p { margin: 0; font-size: 0.8rem; color: #115e59; flex: 1; min-width: 200px; }
	.tambah-btn {
		display: flex; align-items: center; gap: 0.35rem; background: #0f766e; color: white; border: none;
		border-radius: 0.6rem; padding: 0.6rem 1rem; font-size: 0.9rem; font-weight: 800; cursor: pointer;
	}
	.item-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.6rem; }
	.item-actions .move-btn { margin-top: 0; }
	.adjust-btn {
		display: flex; align-items: center; gap: 0.35rem;
		background: #0f766e; color: white; border: 1px solid #0f766e; border-radius: 0.5rem;
		padding: 0.45rem 0.8rem; font-size: 0.8rem; font-weight: 700; cursor: pointer;
	}
	.update-line { font-size: 0.72rem; color: #64748b; margin: 0.4rem 0 0; }
	.fisik-btn {
		width: 100%; min-height: 64px; border: 2px solid #0f766e; border-radius: 0.75rem; background: #f0fdfa;
		font-size: 1.6rem; font-weight: 800; color: #0f172a; cursor: pointer;
	}
	.fisik-btn--kosong { font-size: 1rem; font-weight: 700; color: #0f766e; }
	.adjust-preview {
		display: flex; flex-direction: column; gap: 0.2rem; background: #f1f5f9;
		border-radius: 0.5rem; padding: 0.55rem 0.7rem; font-size: 0.82rem; color: #334155; margin-top: 0.4rem;
	}
	.hapus-btn {
		display: flex; align-items: center; gap: 0.35rem;
		background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 0.5rem;
		padding: 0.45rem 0.8rem; font-size: 0.8rem; font-weight: 700; cursor: pointer;
	}
	.hapus-after {
		display: flex; align-items: center; gap: 0.35rem; margin-top: 0.5rem;
		background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; border-radius: 0.5rem;
		padding: 0.5rem 0.8rem; font-size: 0.8rem; font-weight: 700; cursor: pointer;
	}
	.sheet-btn--danger { background: #dc2626; color: white; }
	.sheet-btn:disabled { opacity: 0.55; }
	.mode-seg { display: flex; gap: 0.25rem; background: #f1f5f9; border-radius: 0.6rem; padding: 0.25rem; margin-top: 0.5rem; }
	.mode-seg button {
		flex: 1; border: none; background: none; border-radius: 0.45rem; padding: 0.55rem;
		font-size: 0.85rem; font-weight: 700; color: #64748b; cursor: pointer;
	}
	.mode-seg button.active { background: white; color: #0f172a; box-shadow: 0 1px 2px rgba(15,23,42,0.12); }
	.tambah-search {
		display: flex; align-items: center; gap: 0.5rem; border: 1px solid #cbd5e1; border-radius: 0.6rem;
		padding: 0 0.9rem; color: #64748b; margin-top: 0.25rem;
	}
	.sheet .tambah-search input { border: none; outline: none; padding: 0.75rem 0; font-size: 1rem; flex: 1; min-width: 0; }
	.hit-list { display: flex; flex-direction: column; gap: 0.4rem; margin-top: 0.4rem; }
	.hit {
		display: flex; flex-direction: column; align-items: flex-start; gap: 0.15rem; text-align: left;
		background: white; border: 1px solid #e2e8f0; border-radius: 0.6rem; padding: 0.65rem 0.85rem; cursor: pointer;
	}
	.hit:disabled { background: #f8fafc; cursor: default; }
	.hit { flex-direction: row; align-items: flex-start; gap: 0.6rem; }
	.hit--sel { border-color: #0f766e; background: #f0fdfa; }
	.hit-body { display: flex; flex-direction: column; align-items: flex-start; gap: 0.15rem; min-width: 0; }
	.hit-check {
		flex-shrink: 0; width: 22px; height: 22px; border-radius: 6px; border: 2px solid #cbd5e1; margin-top: 0.05rem;
		display: flex; align-items: center; justify-content: center; color: white; background: white;
	}
	.hit-check.on { background: #0f766e; border-color: #0f766e; }
	.hit:disabled .hit-check.on { background: #94a3b8; border-color: #94a3b8; }
	.pilih-semua {
		align-self: flex-end; background: none; border: none; color: #0f766e; font-size: 0.8rem; font-weight: 700;
		cursor: pointer; padding: 0.2rem 0;
	}
	.sel-footer {
		position: sticky; bottom: -1.75rem; display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
		background: white; border-top: 1px solid #e2e8f0; margin: 0.5rem -1.25rem -1.75rem; padding: 0.75rem 1.25rem 1rem;
	}
	.sel-footer span { font-size: 0.9rem; font-weight: 800; color: #0f172a; }
	.sel-footer .sheet-btn { flex: 0 0 auto; }
	.sel-list { display: flex; flex-direction: column; gap: 0.4rem; }
	.sel-row { display: flex; align-items: center; gap: 0.5rem; border: 1px solid #e2e8f0; border-radius: 0.6rem; padding: 0.5rem 0.6rem 0.5rem 0.85rem; }
	.sel-info { display: flex; flex-direction: column; flex: 1; min-width: 0; }
	.sheet input.sel-qty { width: 96px; border: 1px solid #cbd5e1; border-radius: 0.5rem; padding: 0.55rem 0.6rem; font-size: 0.95rem; text-align: center; }
	.sel-x { background: none; border: none; color: #94a3b8; cursor: pointer; padding: 0.25rem; display: flex; }
	.sel-head { display: flex; justify-content: space-between; padding: 0 3.6rem 0 0.85rem; font-size: 0.7rem; font-weight: 700; text-transform: uppercase; color: #94a3b8; margin-top: 0.25rem; }
	.sel-pad { border: 1px solid #cbd5e1; background: white; border-radius: 0.5rem; padding: 0.45rem 0.55rem; cursor: pointer; font-size: 1rem; line-height: 1; }
	.sel-pad:disabled { opacity: 0.5; }
	.sel-lock { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.8rem; font-weight: 700; color: #94a3b8; padding: 0 0.4rem; white-space: nowrap; }
	.sheet-hint--lock { display: flex; gap: 0.4rem; align-items: flex-start; color: #92400e; background: #fffbeb; border-radius: 0.5rem; padding: 0.5rem 0.65rem; }
	.baru-btn { display: inline-flex; align-items: center; gap: 0.35rem; align-self: flex-start; border: 1px dashed #0f766e; color: #0f766e; background: #f0fdfa; border-radius: 0.6rem; padding: 0.55rem 0.8rem; font-weight: 700; font-size: 0.9rem; cursor: pointer; margin: 0.25rem 0; }
	.baru-form { display: flex; flex-direction: column; gap: 0.35rem; }
	.baru-form .sheet-label { margin-top: 0.4rem; }
	.saran { display: flex; flex-wrap: wrap; gap: 0.35rem; }
	.saran-chip { border: 1px solid #cbd5e1; background: #f8fafc; border-radius: 999px; padding: 0.3rem 0.7rem; font-size: 0.8rem; cursor: pointer; }
	.satuan-pilih { display: flex; flex-wrap: wrap; gap: 0.4rem; }
	.satuan-pilih button { border: 1px solid #cbd5e1; background: white; border-radius: 0.5rem; padding: 0.5rem 0.9rem; font-weight: 700; cursor: pointer; }
	.satuan-pilih button.on { background: #0f766e; border-color: #0f766e; color: white; }
	.baru-fisik { display: flex; align-items: center; gap: 0.5rem; }
	.baru-satuan { font-weight: 700; color: #475569; }
	.baru-preview { margin: 0.5rem 0 0; font-size: 0.85rem; color: #334155; background: #f1f5f9; border-radius: 0.45rem; padding: 0.45rem 0.6rem; }
	.baru-dup { display: flex; flex-direction: column; gap: 0.5rem; background: #fffbeb; color: #92400e; border-radius: 0.5rem; padding: 0.6rem 0.75rem; margin-top: 0.5rem; }
	.baru-dup p { margin: 0; display: flex; gap: 0.35rem; align-items: flex-start; font-size: 0.88rem; }
	.catatan-rak { display: inline-flex; align-items: flex-start; gap: 0.3rem; margin: 0.15rem 0 0.25rem; font-size: 0.8rem; font-weight: 700; color: #1e3a8a; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 6px; padding: 0.15rem 0.5rem; max-width: 100%; overflow-wrap: anywhere; }
	.sel-catatan { margin-top: 0.3rem; width: 100%; font-size: 0.8rem; padding: 0.3rem 0.5rem; border: 1px solid #cbd5e1; border-radius: 6px; }
	.hit-catatan { font-size: 0.72rem; font-weight: 700; color: #1e3a8a; }
	.muat-lagi { width: 100%; margin: 0.4rem 0; padding: 0.5rem; font-weight: 700; color: #0f766e; background: #f0fdfa; border: 1px dashed #5eead4; border-radius: 8px; }
	.badge-verif { display: inline-flex; align-items: center; gap: 0.2rem; font-size: 0.68rem; font-weight: 800; color: #92400e; background: #fef3c7; border-radius: 4px; padding: 0.1rem 0.4rem; margin-left: 0.35rem; vertical-align: middle; }
	.fisik-hasil { list-style: none; margin: 0 0 0.5rem; padding: 0; display: flex; flex-direction: column; gap: 0.3rem; }
	.fisik-hasil__row { display: flex; gap: 0.4rem; align-items: flex-start; font-size: 0.85rem; color: #166534; background: #f0fdf4; border-radius: 0.45rem; padding: 0.4rem 0.6rem; }
	.fisik-hasil__row--wait { color: #92400e; background: #fffbeb; }
	.fisik-hasil__row--err { color: #b91c1c; background: #fef2f2; }
	.hit-nama { font-size: 0.9rem; font-weight: 700; color: #0f172a; }
	.hit-meta { display: flex; align-items: center; gap: 0.35rem; font-size: 0.75rem; color: #94a3b8; }
	.hit-badge { font-size: 0.7rem; font-weight: 700; color: #475569; background: #f1f5f9; border-radius: 4px; padding: 0.1rem 0.4rem; }
	.hit-badge--in { color: #047857; background: #dcfce7; }
	.ok-line {
		display: flex; align-items: center; gap: 0.35rem; margin: 0.25rem 0 0;
		background: #f0fdf4; border: 1px solid #bbf7d0; color: #15803d;
		border-radius: 0.5rem; padding: 0.5rem 0.7rem; font-size: 0.82rem; font-weight: 700;
	}
	.sub { font-size: 0.85rem; color: #64748b; margin: 0.15rem 0 0; }
	.pics { display: flex; flex-wrap: wrap; gap: 0.5rem; }
	.pic {
		display: flex; align-items: center; gap: 0.35rem; background: #ecfdf5; color: #047857;
		border: 1px solid #a7f3d0; border-radius: 999px; padding: 0.4rem 0.9rem; font-size: 0.85rem; font-weight: 700; cursor: pointer;
	}
	.pic:disabled { opacity: 0.5; }
	.note { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; border-radius: 0.6rem; padding: 0.6rem 0.9rem; font-size: 0.85rem; }
	.subrak { display: flex; flex-direction: column; gap: 0.6rem; }
	.subrak-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.75rem; }
	.subrak-head h2 { font-size: 1rem; font-weight: 800; color: #0f172a; margin: 0; }
	.subrak-head span { font-size: 0.78rem; font-weight: 700; color: #64748b; }
	.subrak-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 0.5rem; }
	.subrak-card {
		display: flex; align-items: center; gap: 0.5rem; min-height: 64px; text-align: left;
		background: white; border: 1px solid #cbd5e1; border-radius: 0.75rem; padding: 0.6rem 0.75rem;
		color: #64748b; cursor: pointer;
	}
	.subrak-card--kosong { background: #f8fafc; border-style: dashed; }
	.subrak-body { display: flex; flex-direction: column; flex: 1; min-width: 0; }
	.subrak-nama { font-size: 0.95rem; font-weight: 800; color: #0f172a; }
	.subrak-count { font-size: 0.75rem; font-weight: 800; color: #0f766e; background: #f0fdfa; border-radius: 999px; padding: 0.15rem 0.55rem; white-space: nowrap; }
	.subrak-card--kosong .subrak-count { color: #64748b; background: #e2e8f0; }
	.legend { display: flex; flex-wrap: wrap; gap: 0.75rem; font-size: 0.75rem; color: #64748b; }
	.legend span { display: flex; align-items: center; gap: 0.3rem; }
	.legend i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
	.empty { background: #f1f5f9; border: 1px dashed #cbd5e1; border-radius: 0.75rem; padding: 1.5rem; text-align: center; color: #64748b; font-size: 0.9rem; }
	.list-header { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
	.count { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; color: #64748b; margin: 0; }
	.rack-filter {
		display: flex; align-items: center; gap: 0.3rem; background: white; border: 1px solid #cbd5e1;
		border-radius: 0.5rem; padding: 0.3rem 0.6rem; flex: 1; max-width: 260px;
	}
	.rack-filter input { border: none; outline: none; font-size: 0.82rem; width: 100%; color: #0f172a; background: transparent; }
	.rack-filter__clear { background: none; border: none; color: #94a3b8; cursor: pointer; padding: 0; display: flex; }
	.list { display: flex; flex-direction: column; gap: 0.5rem; }
	.item { background: white; border: 1px solid #e2e8f0; border-radius: 0.75rem; padding: 0.85rem 1rem; }
	.item-top { display: flex; align-items: center; gap: 0.5rem; }
	.item-nama { flex: 1; font-size: 0.95rem; font-weight: 700; color: #0f172a; }
	.tag { font-size: 0.65rem; font-weight: 800; background: #e2e8f0; color: #475569; border-radius: 4px; padding: 0.1rem 0.35rem; }
	.kode { font-size: 0.75rem; color: #94a3b8; }
	.qty-row { display: flex; align-items: flex-end; gap: 1rem; margin-top: 0.5rem; flex-wrap: wrap; }
	.qty-cell { display: flex; flex-direction: column; line-height: 1.1; }
	.qty-label { font-size: 0.65rem; text-transform: uppercase; color: #94a3b8; font-weight: 700; }
	.qty-val { font-size: 1.2rem; font-weight: 800; }
	.qty-val.muted { color: #64748b; }
	.qty-val--habis { color: #dc2626; }
	.qty-diff { font-size: 0.85rem; font-weight: 800; border-radius: 4px; padding: 0.1rem 0.35rem; display: inline-block; margin-top: 0.15rem; }
	.diff-zero { background: #dcfce7; color: #15803d; }
	.diff-plus { background: #ecfdf5; color: #047857; }
	.diff-minus { background: #fee2e2; color: #b91c1c; }
	.sat { font-size: 0.7rem; color: #94a3b8; text-transform: uppercase; margin-left: auto; align-self: center; }
	.disclaimer { font-size: 0.78rem; color: #94a3b8; line-height: 1.4; margin: 0.5rem 0 0; }

	.move-btn {
		margin-top: 0.6rem; display: flex; align-items: center; gap: 0.35rem;
		background: #fff7ed; color: #c2410c; border: 1px solid #fed7aa; border-radius: 0.5rem;
		padding: 0.45rem 0.8rem; font-size: 0.8rem; font-weight: 700; cursor: pointer;
	}

	.sheet-backdrop {
		position: fixed; inset: 0; background: rgba(15,23,42,0.55);
		display: flex; align-items: flex-end; justify-content: center; z-index: 50;
	}
	.sheet {
		background: white; width: 100%; max-width: 640px; border-radius: 1rem 1rem 0 0;
		padding: 1.25rem 1.25rem 1.75rem; display: flex; flex-direction: column; gap: 0.5rem;
		max-height: 90vh; overflow-y: auto;
	}
	.sheet-head { display: flex; align-items: center; justify-content: space-between; }
	.sheet-head h2 { font-size: 1.1rem; font-weight: 800; color: #0f172a; margin: 0; }
	.sheet-x { background: none; border: none; color: #64748b; cursor: pointer; padding: 0.25rem; }
	.sheet-item { font-size: 0.95rem; font-weight: 700; color: #0f172a; margin: 0.25rem 0 0; }
	.sheet-from { font-size: 0.8rem; color: #64748b; margin: 0 0 0.5rem; }
	.sheet-label { font-size: 0.72rem; font-weight: 700; text-transform: uppercase; color: #64748b; }
	.sheet-row { display: flex; gap: 0.5rem; }
	.sheet-row input, .sheet input[type="text"] {
		flex: 1; border: 1px solid #cbd5e1; border-radius: 0.6rem; padding: 0.7rem 0.9rem; font-size: 1rem; min-width: 0; width: 100%;
	}
	.scan-mini {
		display: flex; align-items: center; gap: 0.3rem; background: #0f766e; color: white;
		border: none; border-radius: 0.6rem; padding: 0 1rem; font-weight: 700; font-size: 0.85rem; cursor: pointer;
	}
	.sheet-hint { font-size: 0.72rem; color: #94a3b8; margin: 0.2rem 0 0; line-height: 1.35; }
	.qty-head-row { display: flex; align-items: center; justify-content: space-between; margin-top: 0.5rem; }
	.fill-all-btn {
		background: #eff6ff; color: #1d4ed8; border: 1px solid #bfdbfe; border-radius: 4px;
		padding: 0.15rem 0.5rem; font-size: 0.72rem; font-weight: 700; cursor: pointer;
	}
	.stepper-row { display: flex; gap: 0.4rem; align-items: center; }
	.step-btn {
		width: 44px; height: 44px; border-radius: 0.5rem; border: 1px solid #cbd5e1;
		background: #f8fafc; font-size: 0.9rem; font-weight: 800; color: #334155; cursor: pointer; flex-shrink: 0;
	}
	.stepper-row input {
		flex: 1; text-align: center; border: 1px solid #cbd5e1; border-radius: 0.6rem;
		height: 44px; font-size: 1.1rem; font-weight: 800; min-width: 0;
	}
	.sheet-err { color: #dc2626; font-size: 0.85rem; margin: 0.4rem 0 0; }
	.sheet-submit {
		margin-top: 0.9rem; width: 100%; background: #ea580c; color: white; border: none;
		border-radius: 0.75rem; padding: 0.85rem; font-size: 1rem; font-weight: 800; cursor: pointer;
	}
	.sheet-submit:disabled { opacity: 0.55; }
	.sheet-attrib { font-size: 0.72rem; color: #94a3b8; text-align: center; margin: 0.5rem 0 0; }
	.ok { display: flex; flex-direction: column; align-items: center; gap: 0.4rem; text-align: center; padding: 0.5rem 0; }
	.ok-title { font-size: 1.05rem; font-weight: 800; color: #0f172a; margin: 0.2rem 0 0; }
	.ok-sub { font-size: 0.82rem; color: #475569; margin: 0; line-height: 1.4; }
	.warn {
		display: flex; align-items: flex-start; gap: 0.35rem; text-align: left;
		background: #fffbeb; border: 1px solid #fde68a; color: #92400e;
		border-radius: 0.5rem; padding: 0.5rem 0.7rem; font-size: 0.78rem; margin: 0.4rem 0 0;
	}
	.sheet-actions { display: flex; gap: 0.5rem; width: 100%; margin-top: 1rem; }
	.sheet-btn {
		flex: 1; display: flex; align-items: center; justify-content: center; gap: 0.4rem;
		border-radius: 0.6rem; padding: 0.75rem 1rem; font-size: 0.9rem; font-weight: 700; cursor: pointer; border: none;
	}
	.sheet-btn--secondary { background: #f1f5f9; color: #475569; }
	.sheet-btn--primary { background: #0f766e; color: white; }
</style>
