<script lang="ts">
	// src/routes/kiosk/gudang/inout/+page.svelte
	// Kiosk In-Out Harian — F1 (4 Des 2026): barang KELUAR rak di luar dokumen.
	// Alur: cari barang → pilih rak asal → qty + alasan (kode stock_activity_types yang tampil_di_kiosk)
	// → SPK/foto bila diwajibkan alasan → simpan. Saldo rak kurang → "Sesuaikan rak" (hitung fisik +
	// alasan wajib) lalu kirim ulang otomatis dengan client_txn_id yang sama. Logika di server.
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { IconArrowLeft, IconSearch, IconLoader2, IconCamera, IconCheck, IconAlertTriangle, IconX } from '@tabler/icons-svelte';

	type Alasan = { code: string; nama: string; wajib_spk: boolean; wajib_foto: boolean };
	type Hit = {
		identitas_barang_id: number;
		nama_barang: string;
		kode_item: string | null;
		satuan: string | null;
		gudang_id: number;
		rak_nama: string;
		parent_nama: string | null;
		ledger_qty: number | null;
		catatan_opname?: string | null;
	};
	type Spk = { id: number; nomor: string; batch_no?: string | null };

	const LAINNYA = 'Lainnya';

	let memuat = $state(true);
	let errMuat = $state('');
	let mode = $state('');
	let alasanKeluar = $state<Alasan[]>([]);
	let alasanAdjust = $state<string[]>([]);

	// Pencarian
	let q = $state('');
	let mencari = $state(false);
	let hits = $state<Hit[]>([]);
	let errCari = $state('');
	let timer: ReturnType<typeof setTimeout> | null = null;

	// Form
	let pilih = $state<Hit | null>(null);
	let qty = $state<number | null>(null);
	let kode = $state('');
	let catatan = $state('');
	let spkQ = $state('');
	let spkHasil = $state<Spk[]>([]);
	let spk = $state<Spk | null>(null);
	let foto = $state<File | null>(null);
	let fotoInput = $state<HTMLInputElement | null>(null);
	let clientTxnId = $state('');

	let menyimpan = $state(false);
	let errSimpan = $state('');
	let saldoKurang = $state<{ pesan: string; saldo: number } | null>(null);
	let hasil = $state<{ status: string; sebab: string | null; reference_no: string; info?: string } | null>(null);

	// Dialog sesuaikan rak
	let dlgAdj = $state(false);
	let adjFisik = $state<number | null>(null);
	let adjAlasan = $state('');
	let adjKet = $state('');
	let adjSimpan = $state(false);
	let adjErr = $state('');

	const alasanDipilih = $derived(alasanKeluar.find((a) => a.code === kode) ?? null);
	const SEBAB: Record<string, string> = {
		mode: 'semua barang keluar kiosk menunggu approval Inventory',
		finance: 'alasan ini wajib approval Finance',
		nilai: 'nilainya melewati batas verifikasi',
		qty: 'harga barang belum andal & qty melewati batas'
	};

	function txnBaru() {
		clientTxnId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `io-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	}

	async function pesanError(res: Response): Promise<any> {
		const data = await res.json().catch(() => null);
		return data ?? { error: `Gagal (${res.status}).` };
	}

	onMount(() => {
		(async () => {
			try {
				const res = await fetch('/api/kiosk/gudang/inout');
				const data = await pesanError(res);
				if (!res.ok) throw new Error(data?.message || data?.error || 'Gagal memuat menu.');
				mode = data.mode;
				alasanKeluar = data.alasanKeluar || [];
				alasanAdjust = data.alasanAdjust || [];
			} catch (e) {
				errMuat = (e as Error).message;
			} finally {
				memuat = false;
			}
		})();

		function onScan(e: Event) {
			const code = (e as CustomEvent<{ code: string }>).detail?.code?.trim();
			if (!code || pilih) return;
			q = code;
			cari();
			e.preventDefault();
		}
		window.addEventListener('kiosk-hardware-scan', onScan);
		return () => {
			if (timer) clearTimeout(timer);
			window.removeEventListener('kiosk-hardware-scan', onScan);
		};
	});

	function ketik() {
		if (timer) clearTimeout(timer);
		timer = setTimeout(cari, 400);
	}

	async function cari() {
		const kata = q.trim();
		if (kata.length < 2) {
			hits = [];
			return;
		}
		mencari = true;
		errCari = '';
		try {
			const res = await fetch(`/api/kiosk/stok/cari?q=${encodeURIComponent(kata)}`);
			const data = await pesanError(res);
			if (!res.ok) throw new Error(data?.message || 'Gagal mencari.');
			if (kata !== q.trim()) return; // ketikan sudah berubah
			hits = data.hits || [];
		} catch (e) {
			errCari = (e as Error).message;
		} finally {
			mencari = false;
		}
	}

	function pilihHit(h: Hit) {
		pilih = h;
		qty = null;
		kode = '';
		catatan = '';
		spk = null;
		spkQ = '';
		spkHasil = [];
		foto = null;
		errSimpan = '';
		saldoKurang = null;
		hasil = null;
		txnBaru();
	}

	function batal() {
		pilih = null;
		saldoKurang = null;
		errSimpan = '';
	}

	let spkTimer: ReturnType<typeof setTimeout> | null = null;
	function cariSpk() {
		if (spkTimer) clearTimeout(spkTimer);
		spkTimer = setTimeout(async () => {
			const kata = spkQ.trim();
			if (kata.length < 2) {
				spkHasil = [];
				return;
			}
			const res = await fetch(`/api/kiosk/spk?q=${encodeURIComponent(kata)}`).catch(() => null);
			if (!res?.ok) return;
			const data = await res.json().catch(() => null);
			spkHasil = (data?.data || []).slice(0, 8);
		}, 400);
	}

	// Ubah isian setelah penolakan saldo → percobaan baru (id baru) supaya tidak bentrok idempotensi.
	function isianBerubah() {
		if (saldoKurang || errSimpan) {
			saldoKurang = null;
			errSimpan = '';
			txnBaru();
		}
	}

	const bisaSimpan = $derived(
		!!pilih && (qty ?? 0) > 0 && !!alasanDipilih && (!alasanDipilih.wajib_spk || !!spk) && (!alasanDipilih.wajib_foto || !!foto) && !menyimpan
	);

	async function simpan() {
		if (!pilih || !alasanDipilih || !bisaSimpan) return;
		menyimpan = true;
		errSimpan = '';
		saldoKurang = null;
		try {
			const fd = new FormData();
			fd.append('item_id', String(pilih.identitas_barang_id));
			fd.append('rak_id', String(pilih.gudang_id));
			fd.append('quantity', String(qty));
			fd.append('kode', kode);
			if (spk) fd.append('spk_id', String(spk.id));
			if (catatan.trim()) fd.append('catatan', catatan.trim());
			fd.append('client_txn_id', clientTxnId);
			if (foto) fd.append('foto', foto);
			const res = await fetch('/api/kiosk/gudang/inout', { method: 'POST', body: fd });
			const data = await pesanError(res);
			if (res.ok && data.ok) {
				hasil = { status: data.status, sebab: data.sebab, reference_no: data.reference_no };
				return;
			}
			if (data?.kode === 'SALDO_RAK_KURANG') {
				saldoKurang = { pesan: data.error, saldo: Number(data.saldo_rak) || 0 };
				return;
			}
			errSimpan = data?.error || data?.message || `Gagal menyimpan (${res.status}).`;
		} catch {
			errSimpan = 'Koneksi terputus. Tekan Simpan lagi — data tidak akan tercatat dua kali.';
		} finally {
			menyimpan = false;
		}
	}

	function bukaAdjust() {
		adjFisik = null;
		adjAlasan = '';
		adjKet = '';
		adjErr = '';
		dlgAdj = true;
	}

	async function simpanAdjust() {
		if (!pilih || adjFisik === null || adjFisik < 0 || !adjAlasan) return;
		if (adjAlasan === LAINNYA && adjKet.trim().length < 3) {
			adjErr = 'Tulis keterangan singkat untuk alasan "Lainnya".';
			return;
		}
		adjSimpan = true;
		adjErr = '';
		try {
			const res = await fetch('/api/kiosk/gudang/inout/sesuaikan-rak', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					item_id: pilih.identitas_barang_id,
					rak_id: pilih.gudang_id,
					hitung_fisik: adjFisik,
					alasan: adjAlasan,
					keterangan: adjKet.trim(),
					client_txn_id: `${clientTxnId}-adj-${Date.now()}`
				})
			});
			const data = await pesanError(res);
			if (!res.ok || !data.ok) {
				adjErr = data?.error || data?.message || `Gagal (${res.status}).`;
				return;
			}
			dlgAdj = false;
			pilih = { ...pilih, ledger_qty: adjFisik };
			if (data.status === 'menunggu_approval') {
				saldoKurang = null;
				errSimpan = '';
				hasil = {
					status: 'adjust_menunggu',
					sebab: null,
					reference_no: data.reference_no || '',
					info: 'Penyesuaian rak menunggu approval Inventory. Catat barang keluar setelah disetujui.'
				};
				return;
			}
			// Saldo rak sudah sesuai → kirim ulang barang keluar dengan id percobaan yang sama.
			await simpan();
		} catch {
			adjErr = 'Koneksi terputus. Coba lagi.';
		} finally {
			adjSimpan = false;
		}
	}

	function lagi() {
		hasil = null;
		pilih = null;
		q = '';
		hits = [];
	}
</script>

<div class="wrap">
	<button class="back" onclick={() => goto('/kiosk/gudang')}><IconArrowLeft size={18} /> Kembali</button>
	<h1>Barang Keluar Harian {#if mode === 'uji'}<span class="chip">Uji coba</span>{/if}</h1>
	<p class="hint">
		Untuk barang keluar rak yang <b>tidak</b> lewat dokumen (consumable, pemakaian, dll.). Picking packing list,
		potong bahan & transfer tetap lewat menunya masing-masing. Jangan memakai Input Hitung Fisik untuk ini.
	</p>

	{#if memuat}
		<p class="center"><IconLoader2 class="spin" size={28} /></p>
	{:else if errMuat}
		<p class="err">{errMuat}</p>
	{:else if hasil}
		<div class="card hasil {hasil.status === 'langsung' ? 'ok' : 'wait'}">
			{#if hasil.status === 'langsung'}
				<IconCheck size={40} />
				<h2>Tercatat — stok sudah dipotong</h2>
				<p>No. {hasil.reference_no}. Inventory akan mengonfirmasi catatan ini.</p>
			{:else if hasil.status === 'menunggu_approval'}
				<IconAlertTriangle size={40} />
				<h2>Tercatat — menunggu approval</h2>
				<p>No. {hasil.reference_no}. Stok baru dipotong setelah disetujui{hasil.sebab ? `, karena ${SEBAB[hasil.sebab] ?? hasil.sebab}` : ''}.</p>
			{:else}
				<IconAlertTriangle size={40} />
				<h2>Belum tercatat</h2>
				<p>{hasil.info}</p>
			{/if}
			<button class="btn primary" onclick={lagi}>Catat barang lain</button>
		</div>
	{:else if !pilih}
		<div class="search">
			<IconSearch size={20} />
			<input placeholder="Cari nama / kode barang, atau scan" bind:value={q} oninput={ketik} />
			{#if mencari}<IconLoader2 class="spin" size={18} />{/if}
		</div>
		{#if errCari}<p class="err">{errCari}</p>{/if}
		{#if q.trim().length >= 2 && !mencari && hits.length === 0 && !errCari}
			<p class="hint">Barang tidak ditemukan di rak mana pun.</p>
		{/if}
		<div class="list">
			{#each hits as h (`${h.identitas_barang_id}-${h.gudang_id}`)}
				<button class="row" onclick={() => pilihHit(h)}>
					<div>
						<b>{h.nama_barang}</b>
						<small>{h.kode_item || '-'} · Rak {h.rak_nama}{h.parent_nama ? ` (${h.parent_nama})` : ''}</small>
						{#if h.catatan_opname}<small class="note">📝 {h.catatan_opname}</small>{/if}
					</div>
					<span class="qty">{h.ledger_qty ?? 0} <small>{h.satuan || ''}</small></span>
				</button>
			{/each}
		</div>
	{:else}
		<div class="card">
			<div class="pilihan">
				<div>
					<b>{pilih.nama_barang}</b>
					<small>{pilih.kode_item || '-'} · Rak {pilih.rak_nama} · saldo rak {pilih.ledger_qty ?? 0} {pilih.satuan || ''}</small>
					{#if pilih.catatan_opname}<small class="note">📝 {pilih.catatan_opname}</small>{/if}
				</div>
				<button class="icon" onclick={batal} aria-label="Ganti barang"><IconX size={20} /></button>
			</div>

			<label for="qty">Jumlah keluar ({pilih.satuan || 'satuan'})</label>
			<input id="qty" class="big" type="number" inputmode="decimal" min="0" step="any" bind:value={qty} oninput={isianBerubah} />

			<span class="lbl">Alasan keluar</span>
			{#if alasanKeluar.length === 0}
				<p class="err">Belum ada alasan yang diaktifkan untuk kiosk. Minta admin mencentang kode di Setelan Kiosk (ERP).</p>
			{/if}
			<div class="chips">
				{#each alasanKeluar as a (a.code)}
					<button class="chipbtn" class:on={kode === a.code} onclick={() => { kode = a.code; isianBerubah(); }}>
						<b>{a.nama}</b><small>{a.code}{a.wajib_spk ? ' · wajib SPK' : ''}{a.wajib_foto ? ' · wajib foto' : ''}</small>
					</button>
				{/each}
			</div>

			{#if alasanDipilih?.wajib_spk}
				<span class="lbl">SPK</span>
				{#if spk}
					<div class="pilihan kecil"><b>{spk.nomor}</b><button class="icon" onclick={() => (spk = null)} aria-label="Ganti SPK"><IconX size={16} /></button></div>
				{:else}
					<input placeholder="Cari nomor SPK" bind:value={spkQ} oninput={cariSpk} />
					<div class="list">
						{#each spkHasil as s (s.id)}
							<button class="row" onclick={() => { spk = s; spkHasil = []; }}><b>{s.nomor}</b><small>{s.batch_no || ''}</small></button>
						{/each}
					</div>
				{/if}
			{/if}

			{#if alasanDipilih?.wajib_foto}
				<span class="lbl">Foto bukti</span>
				<input bind:this={fotoInput} type="file" accept="image/*" capture="environment" hidden onchange={(e) => (foto = (e.currentTarget as HTMLInputElement).files?.[0] ?? null)} />
				<button class="btn" onclick={() => fotoInput?.click()}><IconCamera size={18} /> {foto ? `Ganti foto (${foto.name})` : 'Ambil foto'}</button>
			{/if}

			<label for="cat">Catatan (opsional)</label>
			<input id="cat" maxlength="300" placeholder="mis. untuk perbaikan mesin potong" bind:value={catatan} />

			{#if saldoKurang}
				<div class="warn">
					<p>{saldoKurang.pesan}</p>
					<div class="actions">
						<button class="btn primary" onclick={bukaAdjust}>Saldo rak belum sesuai — hitung ulang</button>
						<button class="btn" onclick={() => (errSimpan = 'Pencatatan barang masuk menyusul di fase berikutnya. Untuk sementara minta admin Inventory mencatat penerimaannya.')}>Barang baru datang</button>
					</div>
				</div>
			{/if}
			{#if errSimpan}<p class="err">{errSimpan}</p>{/if}

			<button class="btn primary big" disabled={!bisaSimpan} onclick={simpan}>
				{#if menyimpan}<IconLoader2 class="spin" size={18} /> Menyimpan…{:else}Simpan barang keluar{/if}
			</button>
		</div>
	{/if}
</div>

{#if dlgAdj && pilih}
	<div class="overlay" role="presentation" onclick={(e) => e.target === e.currentTarget && !adjSimpan && (dlgAdj = false)}>
		<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="adj-title">
			<h2 id="adj-title">Sesuaikan rak {pilih.rak_nama}</h2>
			<p class="hint">Hitung fisik <b>{pilih.nama_barang}</b> yang ada di rak ini SEKARANG (sebelum barang dikeluarkan). Sistem: {saldoKurang?.saldo ?? pilih.ledger_qty ?? 0} {pilih.satuan || ''}.</p>
			<label for="fisik">Hitungan fisik</label>
			<input id="fisik" class="big" type="number" inputmode="decimal" min="0" step="any" bind:value={adjFisik} />
			<span class="lbl">Alasan selisih</span>
			<div class="chips">
				{#each alasanAdjust as a (a)}
					<button class="chipbtn" class:on={adjAlasan === a} onclick={() => (adjAlasan = a)}><b>{a}</b></button>
				{/each}
			</div>
			{#if adjAlasan === LAINNYA}
				<input placeholder="Keterangan (wajib)" maxlength="300" bind:value={adjKet} />
			{/if}
			<p class="hint small">Barang pulangan proyek bukan penyesuaian — catat sebagai barang masuk.</p>
			{#if adjErr}<p class="err">{adjErr}</p>{/if}
			<div class="actions">
				<button class="btn" disabled={adjSimpan} onclick={() => (dlgAdj = false)}>Batal</button>
				<button class="btn primary" disabled={adjSimpan || adjFisik === null || adjFisik < 0 || !adjAlasan} onclick={simpanAdjust}>
					{#if adjSimpan}<IconLoader2 class="spin" size={18} />{/if} Simpan & lanjutkan
				</button>
			</div>
		</div>
	</div>
{/if}

<style>
	.wrap { max-width: 760px; margin: 0 auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
	h1 { font-size: 1.5rem; font-weight: 800; margin: 0; display: flex; align-items: center; gap: 8px; }
	h2 { font-size: 1.15rem; font-weight: 700; margin: 0; }
	.hint { color: #64748b; font-size: 0.9rem; margin: 0; }
	.hint.small { font-size: 0.8rem; }
	.chip { font-size: 0.7rem; background: #fef3c7; color: #92400e; padding: 2px 8px; border-radius: 999px; }
	.back { display: inline-flex; align-items: center; gap: 6px; background: none; border: none; color: #475569; font-weight: 600; cursor: pointer; padding: 4px 0; align-self: flex-start; }
	.center { display: flex; justify-content: center; padding: 32px; }
	.err { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; padding: 10px 12px; border-radius: 10px; margin: 0; font-size: 0.9rem; }
	.search { display: flex; align-items: center; gap: 8px; background: #fff; border: 2px solid #e2e8f0; border-radius: 14px; padding: 10px 14px; }
	.search input { flex: 1; border: none; outline: none; font-size: 1.05rem; background: transparent; }
	.list { display: flex; flex-direction: column; gap: 6px; }
	.row { display: flex; justify-content: space-between; align-items: center; gap: 10px; text-align: left; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px 14px; cursor: pointer; }
	.row:hover { border-color: #fb7185; }
	.row div, .pilihan div { display: flex; flex-direction: column; gap: 2px; }
	small { color: #64748b; font-size: 0.8rem; }
	.note { color: #92400e; }
	.qty { font-size: 1.2rem; font-weight: 800; white-space: nowrap; }
	.card { background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 16px; display: flex; flex-direction: column; gap: 10px; }
	.pilihan { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; background: #fff1f2; border-radius: 12px; padding: 10px 12px; }
	.pilihan.kecil { align-items: center; }
	.icon { background: none; border: none; cursor: pointer; color: #475569; padding: 4px; }
	label, .lbl { font-weight: 700; font-size: 0.9rem; color: #334155; margin-top: 4px; }
	.card input, .dialog input { border: 1px solid #cbd5e1; border-radius: 10px; padding: 10px 12px; font-size: 1rem; }
	input.big { font-size: 1.4rem; font-weight: 700; }
	.chips { display: flex; flex-wrap: wrap; gap: 8px; }
	.chipbtn { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; border: 2px solid #e2e8f0; background: #fff; border-radius: 12px; padding: 8px 12px; cursor: pointer; text-align: left; }
	.chipbtn.on { border-color: #e11d48; background: #fff1f2; }
	.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 1px solid #cbd5e1; background: #fff; border-radius: 12px; padding: 10px 16px; font-weight: 700; cursor: pointer; }
	.btn.primary { background: #e11d48; border-color: #e11d48; color: #fff; }
	.btn.big { padding: 14px; font-size: 1.05rem; margin-top: 6px; }
	.btn:disabled { opacity: 0.5; cursor: not-allowed; }
	.warn { background: #fffbeb; border: 1px solid #fcd34d; border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
	.warn p { margin: 0; color: #92400e; font-weight: 600; }
	.actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
	.hasil { align-items: center; text-align: center; padding: 28px 16px; }
	.hasil.ok { color: #047857; }
	.hasil.wait { color: #b45309; }
	.hasil p { color: #334155; margin: 0; }
	.overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.5); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 50; }
	.dialog { background: #fff; border-radius: 16px; padding: 18px; width: 100%; max-width: 520px; display: flex; flex-direction: column; gap: 10px; }
	:global(.spin) { animation: spin 1s linear infinite; }
	@keyframes spin { to { transform: rotate(360deg); } }
</style>
