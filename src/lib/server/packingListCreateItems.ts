// src/lib/server/packingListCreateItems.ts
// SERVER-ONLY. Path A — Audit & Hardening Gate v2 (30 Agu 2026), F0.
//
// Jalur "item baru" / "dari template" packing list lapangan. Sebelumnya
// createPackingListItems() / submitPackingFromTemplate() di services/packingList.ts
// menulis `project_budgets` LANGSUNG dari klien via SDK lalu registerPackingApproval()
// juga di klien — tak ada gerbang server. Sekarang keduanya lewat sini supaya
// G_PKL_PROJECT ditegakkan authoritative, sejajar dengan submitPackingListRequest()
// (jalur item RAB) di packingListSubmit.ts.

import { createHash } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { directusServerJson, directusServerJsonCached } from './directus';
import { createApprovalRequest } from './approvalSubmit';
import { createMasterPengajuanEntry } from './masterPengajuanSubmit';
import { evaluateFieldPLGatesWithDisiplin } from './gates/plDisiplinFieldGates';
import { isGateV2PlEnabled, evaluateGateV2Remote, formatGateV2BlockDetail } from './gates/gateV2Client';
import { loadTemplateFlags } from './gates/plFieldGates';
import { recordFieldGateOverride } from './gates/plFieldOverride';
import { notifyFieldAnomaly } from './gates/plFieldAnomalyNotify';
import { resolvePackingModuleKey } from './packingListSubmit';
import { formatPlTitle, resolveProjectTitleParts } from './approvalTitle';

const CONFIG_CACHE_TTL_MS = 5 * 60_000;
const BATCH_INSERT_TIMEOUT_MS = 30_000;

/** PRJ-11 / K9: ambang barang di luar RAP yang wajib naik ke tier Direktur (app_settings project.pl_non_rap_direktur_above). */
async function readNonRapDirekturThreshold(): Promise<number | null> {
	try {
		const res: any = await directusServerJsonCached(
			'/items/app_settings?filter[module][_eq]=project&filter[setting_key][_eq]=pl_non_rap_direktur_above&fields=setting_value&limit=1',
			{ ttlMs: CONFIG_CACHE_TTL_MS }
		);
		const raw = res?.data?.[0]?.setting_value;
		const n = Number(raw);
		return raw !== undefined && raw !== null && raw !== '' && Number.isFinite(n) && n > 0 ? n : null;
	} catch (e: any) {
		console.warn('[packingListCreateItems] gagal baca pl_non_rap_direktur_above (dilewati):', e?.message);
		return null;
	}
}

/** Awal pesan error saat gate memblokir; dipakai pemanggil otomatis (mis. laporan urgent) untuk mengenali kegagalan gate. */
export const GATE_BLOCKED_PREFIX = 'Pengajuan packing list belum bisa dikirim:';
const num = (v: any) => parseFloat(v || 0) || 0;
const ERP_EPI_1_ORIGIN = env.ERP_EPI1_BASE_URL || (process.env.NODE_ENV === 'production' ? 'https://internal.eltamaprimaindo.com' : 'http://localhost:9390');

export interface NewPackingItem {
	budget_category?: string | null;
	material_name: string;
	material_color?: string | null;
	qty: number;
	unit: string;
	description?: string | null;
	identitas_barang_id?: number | null;
	/** Id baris template asal. Tautan master & flag non-barang dibaca ulang dari baris ini di server. */
	template_item_id?: number | null;
	/** Catatan baris project_budgets; dipakai sumber otomatis (mis. kebutuhan urgent laporan) sebagai penanda idempoten. */
	note?: string | null;
	/** PRJ-11: estimasi harga satuan barang di luar RAP (Rp). Tanpa ini nominal approval 0 dan approver buta nilainya. */
	unit_price?: number | null;
	/** Barang belum ada di Master Katalog: usulkan ke Admin Logistik (identitas_barang_usulan_baru). Diabaikan bila sudah tertaut. */
	usul_baru?: boolean | null;
	usul_catatan?: string | null;
}

export interface CreatePackingItemsInput {
	projectId: number;
	requesterId: number;
	pic: string;
	departmentKey?: string | null;
	items: NewPackingItem[];
	projectName?: string | null;
	overrideAllowed?: boolean;
	firebaseUid?: string;
	/** Alasan terstruktur leader (Skor Keyakinan Kuning/Merah) — dititipkan di payload approval, dibaca ERP saat Dasar Permintaan. */
	alasanKeyakinan?: { kategori: string; catatan: string } | null;
	/** Tahap 2: kunci batch idempotency per sesi submit dari klien (kolom project_budgets.submit_batch_key). */
	submitBatchKey?: string | null;
	/** Header Authorization Firebase pengguna untuk diteruskan ke server otoritas Gate v2 ERP. */
	authHeader?: string | null;
	/** Alasan override tertulis (>= 20 karakter) bila gate bermode override_mode='reason'. */
	overrideReason?: string | null;
}

const MAX_BATCH_KEY_LEN = 64;
const RECENT_FINGERPRINT_TTL_MS = 60_000;
const inFlightCreateByKey = new Map<string, Promise<any>>();
const recentCreateByFingerprint = new Map<string, { at: number; result: { itemIds: any[]; approvalRequestId: string | null; usulanCount: number } }>();

/** Bersihkan cache lock/fingerprint in-memory (khusus unit test). */
export function clearPackingCreateIdempotencyCache(): void {
	inFlightCreateByKey.clear();
	recentCreateByFingerprint.clear();
}

function sanitizeBatchKey(raw: unknown): string | null {
	const v = String(raw || '').trim();
	if (!v || v.length < 8 || v.length > MAX_BATCH_KEY_LEN) return null;
	if (!/^[a-zA-Z0-9._:-]+$/.test(v)) return null;
	return v;
}

function computeBatchFingerprint(projectId: number, requesterId: number, items: Array<{ material_name: string; material_color?: string | null; qty: number; unit: string; description?: string | null }>): string {
	const canonical = items
		.map((it) => [
			String(it.material_name || '').trim().toUpperCase(),
			String(it.material_color || '').trim().toUpperCase(),
			num(it.qty),
			String(it.unit || '').trim().toUpperCase(),
			String(it.description || '').trim().toUpperCase()
		].join('|'))
		.sort()
		.join('\n');
	return createHash('sha256').update(`${projectId}|${requesterId}\n${canonical}`).digest('hex');
}

export async function createPackingItemsRequest({
	projectId,
	requesterId,
	pic,
	departmentKey,
	items,
	projectName,
	overrideAllowed = false,
	firebaseUid,
	alasanKeyakinan = null,
	submitBatchKey = null,
	authHeader = null,
	overrideReason = null
}: CreatePackingItemsInput) {
	if (!projectId) throw new Error('projectId wajib diisi');
	if (!requesterId) throw new Error('requesterId wajib diisi');
	const cleaned = (items || [])
		.map((it) => {
			const matName = (it?.material_name || it?.description || '').trim();
			return {
				...it,
				material_name: matName,
				description: it?.description && it.description.trim() !== matName ? it.description.trim() : (it?.material_name || matName)
			};
		})
		.filter((it) => it.material_name && num(it.qty) > 0);
	if (!cleaned.length) throw new Error('Minimal 1 item wajib diisi');

	const batchKey = sanitizeBatchKey(submitBatchKey);
	const fingerprint = computeBatchFingerprint(projectId, requesterId, cleaned);
	const lockKey = batchKey ? `key:${batchKey}` : `fp:${fingerprint}`;

	// Lapis 1a: in-memory single-flight lock (menahan klik 2x serentak)
	const inflight = inFlightCreateByKey.get(lockKey);
	if (inflight) {
		const prev = await inflight;
		return { ...prev, idempotent: true };
	}

	// Lapis 1b: jendela 60 detik untuk batch identik oleh pengaju & proyek yang sama (menahan submit 2x 40 detik)
	const nowMs = Date.now();
	for (const [k, entry] of recentCreateByFingerprint) {
		if (nowMs - entry.at > RECENT_FINGERPRINT_TTL_MS) recentCreateByFingerprint.delete(k);
	}
	const recentHit = recentCreateByFingerprint.get(fingerprint);
	if (recentHit && nowMs - recentHit.at <= RECENT_FINGERPRINT_TTL_MS) {
		return { ...recentHit.result, idempotent: true };
	}

	const run = executeCreatePackingItems({
		projectId,
		requesterId,
		pic,
		departmentKey,
		cleaned,
		projectName,
		overrideAllowed,
		firebaseUid,
		alasanKeyakinan,
		batchKey,
		fingerprint,
		authHeader,
		overrideReason
	}).finally(() => {
		if (inFlightCreateByKey.get(lockKey) === run) inFlightCreateByKey.delete(lockKey);
	});
	inFlightCreateByKey.set(lockKey, run);
	return run;
}

async function executeCreatePackingItems({
	projectId,
	requesterId,
	pic,
	departmentKey,
	cleaned,
	projectName,
	overrideAllowed,
	firebaseUid,
	alasanKeyakinan,
	batchKey,
	fingerprint,
	authHeader,
	overrideReason
}: {
	projectId: number;
	requesterId: number;
	pic: string;
	departmentKey?: string | null;
	cleaned: Array<NewPackingItem & { material_name: string; description: string }>;
	projectName?: string | null;
	overrideAllowed: boolean;
	firebaseUid?: string;
	alasanKeyakinan: { kategori: string; catatan: string } | null;
	batchKey: string | null;
	fingerprint: string;
	authHeader: string | null;
	overrideReason: string | null;
}) {
	// Lapis 2: cek eksistensi submit_batch_key di Directus (tahan restart / multi-worker)
	if (batchKey) {
		const existingRes: any = await directusServerJson(
			`/items/project_budgets?filter[submit_batch_key][_eq]=${encodeURIComponent(batchKey)}&fields=id&limit=-1`
		).catch(() => null);
		const existingIds = (existingRes?.data || []).map((r: any) => r?.id).filter(Boolean);
		if (existingIds.length > 0) {
			return { itemIds: existingIds, approvalRequestId: null, usulanCount: 0, idempotent: true };
		}
	}

	// Flag non-barang hanya dari baris template di server. Nilai dari klien sengaja dibuang.
	const tplFlags = await loadTemplateFlags(cleaned.map((it) => it.template_item_id), directusServerJson);
	const clean = cleaned.map((it) => {
		const f = it.template_item_id ? tplFlags.get(Number(it.template_item_id)) : undefined;
		return {
			...it,
			identitas_barang_id: f?.identitas_barang_id ?? it.identitas_barang_id ?? null,
			no_item_needed: !!f?.no_item_needed,
			is_manpower: !!f?.is_manpower
		};
	});

	// --- Gerbang gate PL lapangan (G_PKL_PROJECT hard; stok N/A utk item baru) ---
	const gateRows = clean.map((it, i) => ({
		id: i,
		project_id: projectId,
		qty: num(it.qty),
		identitas_barang_id: it.identitas_barang_id ?? null,
		material_name: it.material_name,
		material_color: it.material_color ?? null,
		budget_category: it.budget_category ?? null,
		unit: it.unit ?? null,
		no_item_needed: it.no_item_needed,
		is_manpower: it.is_manpower,
		usul_baru: !!it.usul_baru && !it.identitas_barang_id
	}));
	let gateRes: any = { blocking: [], overridden: [], gates: [] };
	if (isGateV2PlEnabled() && authHeader) {
		const v2 = await evaluateGateV2Remote('pl.submit', {
			payload: { project_id: projectId, items: gateRows },
			authHeader,
			overrideReason: overrideReason || null,
			dryRun: false
		});
		if (!v2.ok) {
			const err: any = new Error(`${GATE_BLOCKED_PREFIX}\n${formatGateV2BlockDetail(v2)}`);
			err.status = 422;
			throw err;
		}
	} else {
		gateRes = await evaluateFieldPLGatesWithDisiplin(gateRows, directusServerJson, { overrideAllowed });
		if (gateRes.blocking.length) {
			const detail = gateRes.gates
				.filter((g: any) => g.status === 'failed' && g.severity === 'WAJIB')
				.map((g: any) => `• ${g.label}: ${g.message}`)
				.join('\n');
			throw new Error(`${GATE_BLOCKED_PREFIX}\n${detail}`);
		}
	}
	// Early warning n8n bila qty ekstrem (best-effort, dedupe; biaya API nol bila webhook belum diset) — tidak menahan pengajuan.
	void notifyFieldAnomaly(gateRows, directusServerJson, { source: 'field_create_items' });

	// --- Pre-fetch referensi secara paralel SEBELUM batch POST agar pasca-insert langsung ke approval_requests ---
	const now = new Date().toISOString();
	const masterIds = [...new Set(clean.map((it) => it.identitas_barang_id).filter(Boolean))];
	const masterMap = new Map<number, any>();
	const needProjectParts = !projectName || !pic;
	const [mRes, nonRapThreshold, proj] = await Promise.all([
		masterIds.length > 0
			? directusServerJson(
					`/items/identitas_barang?filter[id][_in]=${masterIds.join(',')}&fields=id,avg_cost,harga_beli,is_borrowable&limit=-1`
				).catch((e: any) => {
					console.warn('[packingListCreateItems] Gagal fetch master avg_cost (fallback ke unit_price klien):', e?.message);
					return null;
				})
			: Promise.resolve(null),
		readNonRapDirekturThreshold(),
		needProjectParts ? resolveProjectTitleParts(projectId) : Promise.resolve({ label: projectName || `Project #${projectId}`, leader: pic || null })
	]);
	for (const m of mRes?.data || []) masterMap.set(m.id, m);

	const priceOf = (it: NewPackingItem) => {
		const clientPrice = Math.max(0, num(it.unit_price));
		if (clientPrice > 0) return clientPrice;
		if (it.identitas_barang_id && masterMap.has(it.identitas_barang_id)) {
			const m = masterMap.get(it.identitas_barang_id);
			if (m.is_borrowable) return 0; // Alat pinjaman proyek Rp 0
			return num(m.avg_cost) || num(m.harga_beli) || 0;
		}
		return 0;
	};

	// --- Nominal approval = Σ qty × estimasi; barang di luar RAP ditandai di judul/ringkasan ---
	const totalAmount = clean.reduce((sum, it) => sum + num(it.qty) * priceOf(it), 0);
	const noEstimate = clean.filter((it) => priceOf(it) <= 0).length;
	const rpFmt = (n: number) => 'Rp ' + Math.round(n).toLocaleString('id-ID');
	const materialNames = clean.map((i) => i.material_name).filter(Boolean).slice(0, 3).join(', ');
	const summary = [
		`${clean.length} barang di luar RAP (${rpFmt(totalAmount)})`,
		noEstimate > 0 ? `${noEstimate} belum diberi estimasi harga` : null,
		pic ? `Diajukan oleh ${pic}` : null,
		materialNames || null
	].filter(Boolean).join(' · ');

	// PRJ-27: judul informatif (nama proyek dari DB hanya bila `projectName`/`pic` klien kosong).
	const plTitle = formatPlTitle({
		projectLabel: projectName || proj.label,
		itemCount: clean.length,
		total: totalAmount,
		leader: pic || proj.leader,
		suffix: 'di luar RAP'
	});

	// Resolusi tier approval sebelum insert — memakai cache konfigurasi, sehingga bila gagal tidak perlu rollback baris baru.
	const baseKey = await resolvePackingModuleKey(totalAmount);
	const moduleKey = nonRapThreshold !== null && totalAmount >= nonRapThreshold && !baseKey.endsWith('.direktur')
		? 'packing_list.project.direktur'
		: baseKey;

	// --- Buat baris project_budgets: SATU batch POST (array) dengan ?fields=id (hemat readMany 55 kolom × N) ---
	// Opsi 1A: langsung simpan packing_status='queued' (menggantikan Flow mark_queued per-baris yang memicu badai write SQLite).
	const rows = clean.map((item) => ({
		project_id: projectId,
		budget_category: item.budget_category || 'packing_supplier',
		material_name: item.material_name,
		material_color: item.material_color || '',
		qty: num(item.qty),
		unit: item.unit,
		unit_price: priceOf(item),
		planned_amount: num(item.qty) * priceOf(item),
		actual_amount: 0,
		variance: 0,
		description: item.description || item.material_name,
		pic,
		packing_status: 'queued',
		qty_sudah_dikirim: 0,
		requested_at: now,
		...(batchKey ? { submit_batch_key: batchKey } : {}),
		...(item.note ? { note: item.note } : {}),
		...(item.identitas_barang_id ? { identitas_barang_id: item.identitas_barang_id } : {}),
		...(item.no_item_needed ? { no_item_needed: true } : {}),
		...(item.is_manpower ? { is_manpower: true } : {})
	}));
	const createdRes: any = await directusServerJson('/items/project_budgets?fields=id', {
		method: 'POST',
		body: JSON.stringify(rows),
		timeoutMs: BATCH_INSERT_TIMEOUT_MS
	});
	const created: any[] = Array.isArray(createdRes?.data) ? createdRes.data : createdRes?.data ? [createdRes.data] : [];
	const ids = created.map((c) => c?.id).filter(Boolean);
	if (ids.length !== clean.length) {
		// Batch seharusnya atomik; bila jumlah tak cocok, bersihkan apa pun yang terbentuk.
		await rollbackCreated(ids);
		throw new Error('Gagal membuat item packing list (jumlah baris tidak sesuai) — tidak ada yang dikirim, silakan coba lagi.');
	}

	// --- Daftarkan approval. GAGAL = rollback + error ke user (dulu: diabaikan → item 'requested' tanpa approval, tak terlihat siapa pun) ---
	let approvalRequestId: string | null = null;
	try {
		const approvalRequest = await createApprovalRequest({
			moduleKey,
			sourceCollection: 'project_budgets',
			sourceId: ids[0],
			title: plTitle,
			summary,
			amount: totalAmount,
			departmentKey: departmentKey || 'PROJECT',
			requesterId,
			callbackUrl: `${ERP_EPI_1_ORIGIN}/api/packing-list/approval-callback`,
			payload: { itemIds: ids, nonRap: true, ...(alasanKeyakinan ? { alasan_keyakinan: alasanKeyakinan } : {}) }
		});
		approvalRequestId = approvalRequest?.id || null;
		if (!approvalRequestId) throw new Error('Approval engine tidak mengembalikan id request');
	} catch (e: any) {
		console.error('[packingListCreateItems] gagal daftar approval — rollback item baru:', e?.message);
		await rollbackCreated(ids);
		throw new Error('Pengajuan belum terkirim karena sistem approval sedang bermasalah. Tidak ada data yang tersimpan — silakan kirim ulang beberapa saat lagi.');
	}

	createMasterPengajuanEntry({
		kategori: 'procurement',
		jenisPengajuan: 'PKL',
		judul: plTitle,
		deskripsi: materialNames || null,
		totalAmount,
		pengajuId: requesterId,
		departmentKey: departmentKey || null,
		projectId,
		detailRefCollection: 'project_budgets',
		detailRefId: ids[0],
		approvalRequestId,
		sourceApp: 'field'
	}).catch((e: any) => console.warn('[packingListCreateItems] gagal katalog PKL (diabaikan):', e?.message));

	const usulanCount = await createNewItemProposals(clean, ids, requesterId);

	if (gateRes.overridden.length && firebaseUid) {
		void recordFieldGateOverride({
			firebaseUid,
			failedGates: gateRes.overridden,
			context: 'field_create_items',
			sourceId: ids[0]
		});
	}

	const result = { itemIds: ids, approvalRequestId, usulanCount };
	recentCreateByFingerprint.set(fingerprint, { at: Date.now(), result });
	return result;
}

/**
 * Catat usulan barang baru (koleksi identitas_barang_usulan_baru) untuk baris yang ditandai leader dan belum tertaut.
 * Fail-soft: pengajuan PL sudah sah, kegagalan hanya dilog agar leader tidak kehilangan PL-nya.
 */
async function createNewItemProposals(
	clean: Array<NewPackingItem & { identitas_barang_id?: number | null; no_item_needed?: boolean; is_manpower?: boolean }>,
	ids: Array<number | string>,
	requesterId: number
): Promise<number> {
	const proposals = clean
		.map((it, i) => ({ it, id: ids[i] }))
		.filter(({ it, id }) => id && it.usul_baru && !it.identitas_barang_id && !it.no_item_needed && !it.is_manpower)
		.map(({ it, id }) => ({
			project_budget_id: id,
			usulan_nama: String(it.material_name || '').trim().slice(0, 255),
			usulan_satuan: String(it.unit || '').trim().slice(0, 50) || null,
			usulan_kategori: String(it.budget_category || '').trim().slice(0, 50) || null,
			catatan: it.usul_catatan ? String(it.usul_catatan).trim().slice(0, 1000) : null,
			status: 'menunggu',
			diusulkan_oleh_karyawan_id: requesterId
		}));
	if (!proposals.length) return 0;
	try {
		await directusServerJson('/items/identitas_barang_usulan_baru', { method: 'POST', body: JSON.stringify(proposals) });
		return proposals.length;
	} catch (e: any) {
		console.error('[packingListCreateItems] gagal mencatat usulan barang baru (PL tetap terkirim):', e?.message || e);
		return 0;
	}
}

/** Hapus baris project_budgets yang baru dibuat di request ini (best-effort, dilog bila gagal). */
async function rollbackCreated(ids: Array<number | string>) {
	if (!ids.length) return;
	try {
		// Batch delete Directus: DELETE /items/<koleksi> dengan array primary key. Hanya baris yang dibuat request ini.
		await directusServerJson('/items/project_budgets', { method: 'DELETE', body: JSON.stringify(ids) });
	} catch (e: any) {
		console.error('[packingListCreateItems] ROLLBACK GAGAL — baris yatim perlu dibersihkan manual:', ids, e?.message);
	}
}
