#!/usr/bin/env node
/**
 * Audit & koreksi sisa cuti tahunan karyawan (ESS lapangan + Admin HRD).
 *
 *   node --env-file=.env scripts/audit-sisa-cuti.mjs                 # DRY-RUN (default, baca-saja)
 *   node --env-file=.env scripts/audit-sisa-cuti.mjs --csv hasil.csv # + ekspor laporan per karyawan
 *   node --env-file=.env scripts/audit-sisa-cuti.mjs --apply         # terapkan koreksi (setelah disetujui)
 *   opsi: --tahun 2026  --semua (tampilkan semua karyawan aktif, bukan hanya yang berubah/bermasalah)
 *
 * Sisa cuti TIDAK disimpan di Directus — dihitung dari cuti_karyawan (Disetujui) dengan aturan di
 * src/lib/server/ess/cutiQuota.ts (identik dengan erp-epi-1 cutiQuota.js). Jadi "koreksi data" =
 * membatalkan baris cuti_karyawan yang membuat potongan dobel, sama dengan aturan tombol
 * "Sinkron Cuti ↔ Absensi" di Admin HRD (rencanakanSinkronCuti, erp-epi-1 cutiAbsensiSync.js):
 *   a. baris otomatis "dari absensi_harian" (status C rekap HRD) di tanggal yang sudah tercakup
 *      pengajuan cuti resmi → dobel potong;
 *   b. baris otomatis yang tanggalnya di absensi_harian sudah BUKAN cuti lagi (HRD ubah C → H);
 *   c. baris otomatis ganda di tanggal yang sama (sisakan satu);
 *   d. baris otomatis di hari libur / cuti bersama (kuota sudah dipotong lewat cuti bersama);
 *   e. pengajuan resmi Disetujui yang tersimpan ganda persis (sisakan yang tertua).
 * Baris TIDAK dihapus: status → 'Dibatalkan' + alasan di catatan_hr (bisa dipulihkan).
 * Yang hanya dilaporkan (perlu keputusan HRD): status C rekap tanpa baris cuti, cuti tahunan
 * sebelum tanggal berhak, tanggal_masuk setelah absensi pertama, sisa minus.
 */
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import {
  DEFAULT_KEBIJAKAN_CUTI,
  getEligibleDate,
  hitungSaldoCutiBerantai,
  isPotongCutiTahunan
} from '../src/lib/server/ess/cutiQuota.ts';

export const PENANDA_OTOMATIS = 'dari absensi_harian';
const STATUS_ABSENSI_CUTI = new Set(['CUTI', 'CUTI 1/2 HARI', 'CUTI KHUSUS']);
const STATUS_CUTI_AKTIF = new Set(['Disetujui', 'Diajukan']);

const relId = (v) => (v && typeof v === 'object' ? String(v.id ?? '') : v == null ? '' : String(v));
const iso = (v) => String(v || '').slice(0, 10);
export const isOtomatis = (c) => String(c?.catatan_hr || '').toLowerCase().includes(PENANDA_OTOMATIS);

function rentangTanggal(mulai, selesai) {
  const a = iso(mulai);
  const b = iso(selesai || mulai);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b) || b < a) return a ? [a] : [];
  const out = [];
  const d = new Date(`${a}T00:00:00Z`);
  for (let i = 0; i < 400 && d.toISOString().slice(0, 10) <= b; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** WIB 'YYYY-MM-DD' — jangan pakai jam server. */
export function hariIniWib(now = new Date()) {
  return new Date(now.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

/**
 * Murni: rencana pembatalan baris cuti_karyawan (lihat header a–e).
 * @returns {{ batal: Map<string, string>, tanpaBaris: string[] }} id → alasan; kunci absensi C tanpa baris cuti
 */
export function rencanakanKoreksi({ cutiRows, absensiRows, tanggalLibur }) {
  const libur = tanggalLibur instanceof Set ? tanggalLibur : new Set(tanggalLibur || []);
  const absensiCuti = new Set();
  for (const a of absensiRows) {
    if (STATUS_ABSENSI_CUTI.has(String(a.status || '').trim().toUpperCase())) absensiCuti.add(`${relId(a.karyawan_id)}_${iso(a.tanggal)}`);
  }

  const ditutupPengajuan = new Set();
  const otomatisByKey = new Map();
  for (const c of cutiRows) {
    if (!STATUS_CUTI_AKTIF.has(c.status)) continue;
    const kId = relId(c.karyawan_id);
    const mulai = iso(c.tanggal_mulai);
    const selesai = iso(c.tanggal_selesai || c.tanggal_mulai);
    if (isOtomatis(c) && mulai === selesai) {
      const k = `${kId}_${mulai}`;
      if (!otomatisByKey.has(k)) otomatisByKey.set(k, []);
      otomatisByKey.get(k).push(c);
    } else {
      for (const t of rentangTanggal(mulai, selesai)) ditutupPengajuan.add(`${kId}_${t}`);
    }
  }

  const batal = new Map();
  for (const [k, rows] of otomatisByKey) {
    const tanggal = k.slice(k.lastIndexOf('_') + 1);
    const urut = [...rows].sort((a, b) => (a.status === 'Disetujui' ? 0 : 1) - (b.status === 'Disetujui' ? 0 : 1) || String(a.date_created || '').localeCompare(String(b.date_created || '')));
    if (absensiCuti.has(k) && libur.has(tanggal)) {
      for (const c of urut) batal.set(c.id, 'status C rekap HRD jatuh di hari libur/cuti bersama (kuota sudah dipotong cuti bersama)');
    } else if (!absensiCuti.has(k)) {
      for (const c of urut) batal.set(c.id, 'tanggal ini di Rekap Absensi sudah bukan cuti lagi');
    } else if (ditutupPengajuan.has(k)) {
      for (const c of urut) batal.set(c.id, 'dobel: tanggal ini sudah tercakup pengajuan cuti resmi');
    } else {
      for (const c of urut.slice(1)) batal.set(c.id, 'dobel: baris otomatis ganda di tanggal yang sama');
    }
  }

  const grup = new Map();
  for (const c of cutiRows) {
    if (c.status !== 'Disetujui' || isOtomatis(c)) continue;
    const k = [relId(c.karyawan_id), c.jenis_cuti, relId(c.kategori_id), c.sub_jenis_cuti_khusus || '', iso(c.tanggal_mulai), iso(c.tanggal_selesai), Number(c.jumlah_hari)].join('|');
    if (!grup.has(k)) grup.set(k, []);
    grup.get(k).push(c);
  }
  for (const rows of grup.values()) {
    if (rows.length < 2) continue;
    rows.sort((a, b) => String(a.date_created || '').localeCompare(String(b.date_created || '')));
    for (const c of rows.slice(1)) batal.set(c.id, 'dobel: pengajuan tersimpan ganda (tanggal & jumlah hari identik)');
  }

  const tercakup = new Set(ditutupPengajuan);
  for (const k of otomatisByKey.keys()) tercakup.add(k);
  const tanpaBaris = [...absensiCuti].filter((k) => !tercakup.has(k) && !libur.has(k.slice(k.lastIndexOf('_') + 1)));
  return { batal, tanpaBaris };
}

/** Rumus ESS lama (sebelum perbaikan) — hanya untuk laporan "sisa yang tampil sekarang". */
export function sisaRumusLama({ tanggalMasuk, cutiRows, tahun, jumlahCutiBersama }) {
  let hak = 12;
  if (tanggalMasuk) {
    const [y, m] = iso(tanggalMasuk).split('-').map(Number);
    if (y === tahun) hak = Math.round((12 * (12 - (m - 1))) / 12);
  }
  const terpakai = cutiRows
    .filter((c) => c.status === 'Disetujui' && c.jenis_cuti === 'Cuti Tahunan' && iso(c.tanggal_mulai).startsWith(`${tahun}-`))
    .reduce((s, c) => s + (Number(c.jumlah_hari) || 0), 0);
  return hak - terpakai - jumlahCutiBersama;
}

async function main() {
  const API = process.env.DIRECTUS_API_URL || process.env.VITE_DIRECTUS_API_URL;
  const TOKEN = process.env.DIRECTUS_TOKEN || process.env.VITE_DIRECTUS_TOKEN;
  if (!API || !TOKEN) throw new Error('DIRECTUS_API_URL / DIRECTUS_TOKEN wajib ada di .env');
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
  const APPLY = process.argv.includes('--apply');
  const SEMUA = process.argv.includes('--semua');
  const hariIni = hariIniWib();
  const TAHUN = Number(arg('--tahun')) || Number(hariIni.slice(0, 4));
  const dari = `${TAHUN - 2}-01-01`;
  const sampai = `${TAHUN}-12-31`;

  const api = async (path, opts = {}) => {
    const res = await fetch(`${API}${path}`, { ...opts, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` } });
    if (!res.ok) throw new Error(`${opts.method || 'GET'} ${path.slice(0, 80)} → HTTP ${res.status}`);
    return res.status === 204 ? null : (await res.json()).data;
  };
  const q = (f) => encodeURIComponent(JSON.stringify(f));

  const [karyawan, cuti, absensi, holidays, kategori, kebijakan] = await Promise.all([
    api('/items/karyawan?limit=-1&fields=id,nama_karyawan,tanggal_masuk,status_kerja'),
    api(`/items/cuti_karyawan?limit=-1&fields=id,karyawan_id,jenis_cuti,sub_jenis_cuti_khusus,kategori_id,tanggal_mulai,tanggal_selesai,jumlah_hari,status,catatan_hr,date_created&filter=${q({ _and: [{ tanggal_selesai: { _gte: dari } }, { tanggal_mulai: { _lte: sampai } }] })}`),
    api(`/items/absensi_harian?limit=-1&fields=karyawan_id,tanggal,status&filter=${q({ tanggal: { _between: [dari, sampai] } })}`),
    api(`/items/holidays?limit=-1&fields=date,is_cuti_bersama,is_active&filter=${q({ _and: [{ date: { _between: [dari, sampai] } }, { is_active: { _neq: false } }] })}`),
    api('/items/cuti_kategori?limit=-1&fields=id,nama,kelompok,potong_cuti_tahunan'),
    api('/items/kebijakan_cuti?limit=-1&fields=tahun_berlaku,hak_tahunan_hari,carry_over_expiry_bulan,carry_over_expiry_tanggal,cuti_bersama_potong_kuota')
  ]);

  const katMap = new Map(kategori.map((c) => [String(c.id), c]));
  const kebMap = new Map(kebijakan.map(({ tahun_berlaku, ...k }) => [Number(tahun_berlaku), Object.fromEntries(Object.entries(k).filter(([, v]) => v != null))]));
  const cutiBersama = holidays.filter((h) => h.is_cuti_bersama === true || h.is_cuti_bersama === 1).map((h) => iso(h.date));
  const libur = new Set(holidays.map((h) => iso(h.date)));
  const tahunIni = (r) => iso(r.tanggal_mulai).startsWith(`${TAHUN}-`) || iso(r.tanggal_selesai).startsWith(`${TAHUN}-`);

  const { batal, tanpaBaris } = rencanakanKoreksi({ cutiRows: cuti.filter(tahunIni), absensiRows: absensi.filter((a) => iso(a.tanggal).startsWith(`${TAHUN}-`)), tanggalLibur: libur });
  const sesudah = cuti.map((c) => (batal.has(c.id) ? { ...c, status: 'Dibatalkan' } : c));

  const cutiPerKaryawan = (rows) => {
    const m = new Map();
    for (const c of rows) {
      const k = relId(c.karyawan_id);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(c);
    }
    return m;
  };
  const sebelumMap = cutiPerKaryawan(cuti);
  const sesudahMap = cutiPerKaryawan(sesudah);
  const absensiPertama = new Map();
  for (const a of absensi) {
    const k = relId(a.karyawan_id);
    if (!absensiPertama.has(k) || iso(a.tanggal) < absensiPertama.get(k)) absensiPertama.set(k, iso(a.tanggal));
  }

  const saldo = (k, rows) => {
    const perTahun = new Map();
    for (const c of rows || []) {
      if (c.status !== 'Disetujui' || !isPotongCutiTahunan(c, katMap)) continue;
      const th = Number(iso(c.tanggal_mulai).slice(0, 4));
      if (!perTahun.has(th)) perTahun.set(th, []);
      perTahun.get(th).push(c);
    }
    return hitungSaldoCutiBerantai({
      tanggalMasuk: k.tanggal_masuk || null,
      hariIni,
      kebijakanTahun: (th) => kebMap.get(th) || {},
      pemakaianTahun: (th) => perTahun.get(th) || [],
      cutiBersamaTahun: (th) => cutiBersama.filter((d) => d.startsWith(`${th}-`) && d <= hariIni)
    }, TAHUN);
  };

  const nama = new Map(karyawan.map((k) => [String(k.id), k.nama_karyawan]));
  const aktif = karyawan.filter((k) => !/tidak aktif|hanya akun|resign|keluar/i.test(String(k.status_kerja || '')));
  const jumlahCbLewat = cutiBersama.filter((d) => d.startsWith(`${TAHUN}-`) && d <= hariIni).length;
  const laporan = [];
  for (const k of aktif) {
    const id = String(k.id);
    const lama = sisaRumusLama({ tanggalMasuk: k.tanggal_masuk, cutiRows: sebelumMap.get(id) || [], tahun: TAHUN, jumlahCutiBersama: jumlahCbLewat });
    const benarSebelum = saldo(k, sebelumMap.get(id));
    const benar = saldo(k, sesudahMap.get(id));
    const eligible = getEligibleDate(k.tanggal_masuk);
    const sebelumBerhak = (sesudahMap.get(id) || []).filter((c) => c.status === 'Disetujui' && isPotongCutiTahunan(c, katMap) && iso(c.tanggal_mulai).startsWith(`${TAHUN}-`) && eligible && iso(c.tanggal_mulai) < eligible);
    const catatan = [];
    const dibatalkan = (sebelumMap.get(id) || []).filter((c) => batal.has(c.id));
    if (dibatalkan.length) catatan.push(`batalkan ${dibatalkan.length} baris dobel (${dibatalkan.reduce((s, c) => s + Number(c.jumlah_hari || 0), 0)} hr)`);
    if (lama !== benarSebelum.sisa && !benar.eligible) catatan.push('rumus lama: prorata tanpa syarat 1 th + cuti bersama dipotong walau masuk sesudahnya');
    else if (lama !== benarSebelum.sisa) catatan.push('rumus lama: prorata/cuti bersama berbeda dari Admin');
    if (sebelumBerhak.length) catatan.push(`cuti ${sebelumBerhak.reduce((s, c) => s + Number(c.jumlah_hari || 0), 0)} hr sebelum tgl berhak ${eligible} (tinjau HRD: Izin/CTB?)`);
    if (absensiPertama.get(id) && k.tanggal_masuk && absensiPertama.get(id) < iso(k.tanggal_masuk)) catatan.push(`tanggal_masuk ${k.tanggal_masuk} > absensi pertama ${absensiPertama.get(id)} (cek data)`);
    if (benar.sisa < 0) catatan.push('MINUS');
    const berubah = lama !== benar.sisa || dibatalkan.length > 0;
    if (!SEMUA && !berubah && catatan.length === 0) continue;
    laporan.push({ id, nama: k.nama_karyawan, status_kerja: k.status_kerja, tanggal_masuk: k.tanggal_masuk, sisa_tampil_sekarang: lama, sisa_seharusnya: benar.sisa, total_hak: benar.total_hak, terpakai: benar.terpakai - benar.cuti_bersama_terpotong, cuti_bersama: benar.cuti_bersama_terpotong, catatan: catatan.join('; ') });
  }
  laporan.sort((a, b) => a.sisa_tampil_sekarang - b.sisa_tampil_sekarang || a.nama.localeCompare(b.nama));

  console.log(`\n=== Audit sisa cuti ${TAHUN} — hari ini ${hariIni} (WIB) — ${APPLY ? 'APPLY' : 'DRY-RUN'} ===`);
  console.log(`Karyawan aktif: ${aktif.length} | dilaporkan: ${laporan.length} | baris cuti dibatalkan: ${batal.size} | status C rekap tanpa baris cuti: ${tanpaBaris.length}\n`);
  console.log(`${'Nama'.padEnd(28)} ${'Masuk'.padEnd(10)} ${'Sekarang'.padStart(8)} ${'Seharusnya'.padStart(10)}  Catatan`);
  for (const r of laporan) console.log(`${String(r.nama).slice(0, 28).padEnd(28)} ${String(r.tanggal_masuk || '-').padEnd(10)} ${String(r.sisa_tampil_sekarang).padStart(8)} ${String(r.sisa_seharusnya).padStart(10)}  ${r.catatan}`);

  const byId = new Map(cuti.map((c) => [c.id, c]));
  if (batal.size) {
    console.log('\nBaris cuti_karyawan yang akan dibatalkan:');
    for (const [id, alasan] of batal) {
      const c = byId.get(id);
      console.log(`  - ${String(nama.get(relId(c.karyawan_id)) || c.karyawan_id).padEnd(28)} ${iso(c.tanggal_mulai)}${iso(c.tanggal_selesai) !== iso(c.tanggal_mulai) ? '..' + iso(c.tanggal_selesai) : ''} ${c.jenis_cuti} ${c.jumlah_hari} hr — ${alasan} [${id}]`);
    }
  }
  if (tanpaBaris.length) {
    console.log('\nStatus C rekap HRD yang belum memotong kuota (jalankan "Sinkron Cuti ↔ Absensi" di Admin):');
    for (const k of tanpaBaris) console.log(`  ! ${nama.get(k.slice(0, k.lastIndexOf('_'))) || k} ${k.slice(k.lastIndexOf('_') + 1)}`);
  }

  // Absensi berstatus CUTI / CUTI 1/2 HARI tapi tanggalnya hanya tercakup baris yang TIDAK memotong
  // kuota (mis. "Izin Urusan Penting" kategori potong_cuti_tahunan=false) → absensi & saldo tidak
  // sejalan. Perlu keputusan HRD: ubah jenis jadi Cuti Tahunan, atau ubah status absensi jadi IZIN.
  const bedaJenis = [];
  const aktifCuti = sesudah.filter((c) => STATUS_CUTI_AKTIF.has(c.status) && tahunIni(c));
  for (const a of absensi) {
    const st = String(a.status || '').trim().toUpperCase();
    if (!iso(a.tanggal).startsWith(`${TAHUN}-`) || (st !== 'CUTI' && st !== 'CUTI 1/2 HARI') || libur.has(iso(a.tanggal))) continue;
    const kId = relId(a.karyawan_id);
    const penutup = aktifCuti.filter((c) => relId(c.karyawan_id) === kId && iso(c.tanggal_mulai) <= iso(a.tanggal) && iso(c.tanggal_selesai || c.tanggal_mulai) >= iso(a.tanggal));
    if (penutup.length && penutup.every((c) => !isPotongCutiTahunan(c, katMap))) bedaJenis.push({ kId, tanggal: iso(a.tanggal), st, jenis: penutup.map((c) => c.jenis_cuti).join(', ') });
  }
  if (bedaJenis.length) {
    console.log('\nAbsensi CUTI tapi tercatat jenis yang TIDAK memotong kuota (putuskan: jadikan Cuti Tahunan, atau ubah absensi ke IZIN):');
    for (const b of bedaJenis) console.log(`  ? ${String(nama.get(b.kId) || b.kId).padEnd(28)} ${b.tanggal} absensi ${b.st} — tercatat "${b.jenis}"`);
  }

  const csv = arg('--csv');
  if (csv) {
    const kolom = Object.keys(laporan[0] || { id: '' });
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    writeFileSync(csv, [kolom.join(','), ...laporan.map((r) => kolom.map((c) => esc(r[c])).join(','))].join('\n'));
    console.log(`\nLaporan ditulis ke ${csv}`);
  }

  if (!APPLY) {
    console.log('\nDRY-RUN: tidak ada data yang diubah. Tambah --apply untuk menerapkan.');
    return;
  }
  for (const [id, alasan] of batal) {
    const c = byId.get(id);
    const catatan = `${c.catatan_hr ? `${c.catatan_hr} | ` : ''}Dibatalkan ${hariIni} (audit sisa cuti): ${alasan}.`;
    await api(`/items/cuti_karyawan/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'Dibatalkan', catatan_hr: catatan }) });
  }
  console.log(`\n✓ ${batal.size} baris dibatalkan.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => {
    console.error('✗', e.message);
    process.exit(1);
  });
}
