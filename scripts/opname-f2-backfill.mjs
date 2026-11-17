#!/usr/bin/env node
/**
 * F2 rencana docs/rencana-opname-cutoff-gabung-barang.md — backfill jejak opname kiosk lama
 * (sebelum F1 live, hitungan cocok & catatan operator tidak tersimpan di kolom khusus).
 *
 *   node --env-file=.env scripts/opname-f2-backfill.mjs                     # DRY-RUN (default)
 *   node --env-file=.env scripts/opname-f2-backfill.mjs --apply             # menulis
 *   opsi: --dari 2026-11-16 --sampai 2026-11-17   (tanggal WIB, inklusif; default 16–17 Nov 2026)
 *         --ekspor hasil.csv                      (baca-saja: daftar barang & catatan untuk direview)
 *
 * Sumber (stock_transactions dalam rentang):
 *   - OPNAME_ADJ dengan source 'field:%'                 → barang dihitung; qty dari notes "fisik X"
 *   - reference_type ALOKASI_OPNAME (TRANSFER-RAK-IN/OUT) → barang dihitung (selisih rak 0)
 *   - identitas_barang.last_stock_update dalam rentang TANPA transaksi apa pun di rentang
 *     → hitungan cocok (adjustOpnameRak hanya menulis last_stock_update). Barang yang punya
 *     transaksi NON-opname di rentang dilewati (ambigu) dan dilaporkan.
 * Tulis:
 *   - identitas_barang.last_opname_at/qty/ref — HANYA bila kosong atau lebih lama dari hasil
 *     backfill (hasil F1 yang lebih baru tidak ditimpa).
 *   - gudang_item_placement.catatan_opname(_at/_oleh) dari catatan operator di notes
 *     "[ADJUSTMENT RAK X] <catatan> [kiosk #id]" — HANYA bila catatan_opname rak masih kosong.
 * Idempoten: dijalankan ulang → baris yang sudah benar dilewati.
 */
import { pathToFileURL } from 'node:url';

const LABEL_SISTEM = ['Hitung fisik saat menambahkan barang ke rak', 'Hitung fisik barang baru (didaftarkan dari kiosk)'];

/** Murni: tanggal WIB (YYYY-MM-DD) → rentang UTC [dari 00:00 WIB, sampai 23:59:59 WIB]. */
export function rentangUtc(dari, sampai) {
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  if (!ok(dari) || !ok(sampai)) throw new Error('Format tanggal harus YYYY-MM-DD.');
  const a = new Date(`${dari}T00:00:00+07:00`);
  const b = new Date(`${sampai}T23:59:59+07:00`);
  if (!(a <= b)) throw new Error('--dari harus <= --sampai.');
  return [a.toISOString(), b.toISOString()];
}

/** Murni: Directus mengembalikan datetime tanpa zona ("2026-11-16T02:56:26") = UTC. */
export function keIso(v) {
  if (!v) return null;
  const s = String(v);
  const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Murni: "…sistem 10 → fisik 6. …" → 6 (null bila tidak ada). */
export function qtyFisikDariNotes(notes) {
  const m = String(notes || '').match(/fisik\s+(-?\d+(?:[.,]\d+)?)/i);
  return m ? Number(m[1].replace(',', '.')) : null;
}

/** Murni: catatan operator dari notes adjustment rak; label sistem & penanda kiosk dibuang. */
export function catatanDariNotes(notes) {
  const m = String(notes || '').match(/\[ADJUSTMENT RAK [^\]]*\]\s*(.*)$/s);
  if (!m) return '';
  let c = m[1].replace(/\[kiosk #\d+\]/g, '');
  for (const l of LABEL_SISTEM) c = c.split(l).join('');
  return c.replace(/^[\s—-]+|[\s—-]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** Murni: nama rak dari notes "[ADJUSTMENT RAK RAK A2]" → "RAK A2". */
export function rakDariNotes(notes) {
  const m = String(notes || '').match(/\[ADJUSTMENT RAK ([^\]]*)\]/);
  return m ? m[1].trim() : null;
}

const unwrap = (v) => (v && typeof v === 'object' ? v.id : v);

/**
 * Murni: susun rencana backfill.
 * tx: transaksi stock_transactions di rentang; lsu: barang dengan last_stock_update di rentang;
 * items: kondisi last_opname_* saat ini; placements: (id, gudang_id, item, catatan_opname); namaRak: Map id→nama.
 */
export function susunRencana({ tx, lsu, items, placements, namaRak }) {
  const perBarang = new Map(); // item → { at, qty, ref }
  const catatanRak = new Map(); // `${gudang}:${item}` → { catatan, at, oleh }
  const adaTx = new Set();
  const adaTxLain = new Set();
  // Terbaru menang. Detik yang sama (Directus menyimpan per detik; alokasi & OPNAME_ADJ ditulis
  // berurutan dalam satu hitungan) → pilih sumber paling informatif: OPNAME_ADJ (ada qty) >
  // baris alokasi rak > lainnya.
  const set = (id, kandidat) => {
    const lama = perBarang.get(id);
    if (!lama || kandidat.at > lama.at || (kandidat.at === lama.at && kandidat.rank > lama.rank)) perBarang.set(id, kandidat);
  };

  for (const t of tx) {
    const id = Number(unwrap(t.item_id));
    if (!id) continue;
    adaTx.add(id);
    const at = keIso(t.transaction_date);
    if (!at) continue;
    const gid = Number(unwrap(t.gudang_id)) || null;
    const rak = (gid && namaRak.get(gid)) || rakDariNotes(t.notes) || (gid ? `#${gid}` : null);
    if (t.category_transaction === 'OPNAME_ADJ' && String(t.source || '').startsWith('field:')) {
      set(id, { at, rank: 3, qty: qtyFisikDariNotes(t.notes), ref: rak ? `KIOSK ${rak}` : 'KIOSK OPNAME' });
      const c = catatanDariNotes(t.notes);
      if (c && gid) {
        const k = `${gid}:${id}`;
        const lama = catatanRak.get(k);
        if (!lama || at > lama.at) catatanRak.set(k, { gudang_id: gid, item_id: id, catatan: c, at, oleh: String(t.source).slice('field:'.length) });
      }
    } else if (t.reference_type === 'ALOKASI_OPNAME') {
      // Alokasi = 2 baris (rak & rak induk). Ref memakai baris rak (client_txn_id ':alok-rak').
      const barisRak = String(t.client_txn_id || '').endsWith(':alok-rak');
      set(id, { at, rank: barisRak ? 2 : 1, qty: null, ref: barisRak && rak ? `KIOSK ${rak}` : 'KIOSK OPNAME' });
    } else {
      adaTxLain.add(id);
    }
  }

  const ambigu = [];
  for (const r of lsu) {
    const id = Number(r.id);
    if (adaTx.has(id)) {
      if (adaTxLain.has(id) && !perBarang.has(id)) ambigu.push(id);
      continue;
    }
    const at = keIso(r.last_stock_update);
    if (at) set(id, { at, rank: 0, qty: null, ref: 'KIOSK (hitungan cocok)' });
  }

  const kondisi = new Map(items.map((i) => [Number(i.id), keIso(i.last_opname_at)]));
  const tulisBarang = [];
  let dilewatiBarang = 0;
  for (const [id, v] of perBarang) {
    const lama = kondisi.get(id);
    if (lama && lama >= v.at) { dilewatiBarang++; continue; }
    tulisBarang.push({ id, last_opname_at: v.at, last_opname_qty: v.qty, last_opname_ref: v.ref.slice(0, 255) });
  }

  const pIndex = new Map(placements.map((p) => [`${Number(unwrap(p.gudang_id))}:${Number(unwrap(p.identitas_barang_id))}`, p]));
  const tulisCatatan = [];
  const catatanTanpaRak = [];
  let dilewatiCatatan = 0;
  for (const [k, v] of catatanRak) {
    const p = pIndex.get(k);
    if (!p) { catatanTanpaRak.push(v); continue; }
    if (p.catatan_opname) { dilewatiCatatan++; continue; }
    tulisCatatan.push({ id: Number(p.id), catatan_opname: v.catatan, catatan_opname_at: v.at, catatan_opname_oleh: v.oleh.slice(0, 255), _item: v.item_id, _rak: namaRak.get(v.gudang_id) || `#${v.gudang_id}` });
  }

  return { tulisBarang, dilewatiBarang, ambigu, tulisCatatan, dilewatiCatatan, catatanTanpaRak, totalTerdeteksi: perBarang.size };
}

const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

async function main() {
  const args = process.argv.slice(2);
  const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
  const apply = args.includes('--apply');
  const [dari, sampai] = rentangUtc(opt('--dari', '2026-11-16'), opt('--sampai', '2026-11-17'));
  const ekspor = opt('--ekspor', null);

  const URL_ = (process.env.DIRECTUS_API_URL || process.env.VITE_DIRECTUS_API_URL || '').replace(/\/$/, '');
  const TOKEN = process.env.DIRECTUS_TOKEN || process.env.VITE_DIRECTUS_TOKEN;
  if (!URL_ || !TOKEN) { console.error('DIRECTUS_API_URL / DIRECTUS_TOKEN tidak ada di env (.env).'); process.exit(2); }
  const call = async (path, init = {}) => {
    const r = await fetch(URL_ + path, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
    const text = await r.text();
    if (!r.ok) throw new Error(`${init.method || 'GET'} ${path.split('?')[0]} → ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  };

  console.log(`Rentang UTC: ${dari} … ${sampai}  (${apply ? 'APPLY' : 'DRY-RUN'})`);
  const rng = `filter[transaction_date][_between]=${dari},${sampai}`;
  const tx = (await call(`/items/stock_transactions?${rng}&fields=item_id,gudang_id,category_transaction,reference_type,source,notes,transaction_date,client_txn_id&limit=-1`)).data || [];
  const lsu = (await call(`/items/identitas_barang?filter[last_stock_update][_between]=${dari},${sampai}&fields=id,last_stock_update&limit=-1`)).data || [];
  const itemIds = [...new Set([...tx.map((t) => Number(unwrap(t.item_id))), ...lsu.map((r) => Number(r.id))].filter(Boolean))];
  const items = [];
  for (const part of chunk(itemIds, 200)) items.push(...((await call(`/items/identitas_barang?filter[id][_in]=${part.join(',')}&fields=id,last_opname_at,nama_barang_lengkap&limit=-1`)).data || []));
  const gIds = [...new Set(tx.map((t) => Number(unwrap(t.gudang_id))).filter(Boolean))];
  const gudang = gIds.length ? (await call(`/items/gudang?filter[id][_in]=${gIds.join(',')}&fields=id,nama_gudang&limit=-1`)).data || [] : [];
  const namaRak = new Map(gudang.map((g) => [Number(g.id), g.nama_gudang]));
  const placements = [];
  for (const part of chunk(itemIds, 200)) placements.push(...((await call(`/items/gudang_item_placement?filter[identitas_barang_id][_in]=${part.join(',')}&fields=id,gudang_id,identitas_barang_id,catatan_opname&limit=-1`)).data || []));

  const r = susunRencana({ tx, lsu, items, placements, namaRak });
  const nama = new Map(items.map((i) => [Number(i.id), i.nama_barang_lengkap]));
  console.log(JSON.stringify({
    transaksi_di_rentang: tx.length,
    barang_terdeteksi_opname: r.totalTerdeteksi,
    barang_akan_ditandai: r.tulisBarang.length,
    barang_sudah_benar_dilewati: r.dilewatiBarang,
    barang_ambigu_dilewati: r.ambigu.length,
    catatan_akan_ditulis: r.tulisCatatan.length,
    catatan_rak_sudah_ada_dilewati: r.dilewatiCatatan,
    catatan_tanpa_penempatan_rak: r.catatanTanpaRak.length
  }, null, 1));
  if (r.tulisCatatan.length) {
    console.log('\nCatatan yang akan ditulis ke rak:');
    for (const c of r.tulisCatatan) console.log(`  ${c._rak.padEnd(12)} #${c._item} ${String(nama.get(c._item) || '').slice(0, 45).padEnd(45)} "${c.catatan_opname}" (${c.catatan_opname_oleh})`);
  }
  if (r.catatanTanpaRak.length) console.log('\nCatatan tanpa penempatan rak (tidak ditulis):', r.catatanTanpaRak.map((c) => `#${c.item_id} "${c.catatan}"`).join('; '));
  if (r.ambigu.length) console.log('\nBarang ambigu (last_stock_update dari transaksi non-opname, tidak ditandai):', r.ambigu.join(', '));

  if (ekspor) {
    const { writeFileSync } = await import('node:fs');
    const cell = (v) => { const t = v == null ? '' : String(v); return /[";,\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const baris = [['item_id', 'nama_barang', 'last_opname_at', 'last_opname_qty', 'last_opname_ref'].join(';'),
      ...r.tulisBarang.map((b) => [b.id, nama.get(b.id), b.last_opname_at, b.last_opname_qty, b.last_opname_ref].map(cell).join(';'))];
    writeFileSync(ekspor, '﻿' + baris.join('\r\n'), 'utf8');
    console.log(`\nCSV ditulis: ${ekspor}`);
  }

  if (!apply) { console.log('\nDRY-RUN: tidak ada yang ditulis. Tambah --apply untuk menulis.'); return; }

  let okB = 0, okC = 0;
  for (const part of chunk(r.tulisBarang, 100)) {
    await call('/items/identitas_barang?fields=id', { method: 'PATCH', body: JSON.stringify(part) });
    okB += part.length;
    console.log(`  identitas_barang ${okB}/${r.tulisBarang.length}`);
  }
  for (const part of chunk(r.tulisCatatan.map(({ _item, _rak, ...x }) => x), 100)) {
    await call('/items/gudang_item_placement?fields=id', { method: 'PATCH', body: JSON.stringify(part) });
    okC += part.length;
  }
  console.log(`\nSELESAI: ${okB} barang ditandai, ${okC} catatan rak ditulis.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error('GAGAL:', e.message || e); process.exit(1); });
}
