// src/lib/server/packingListSubmit.ts
// SERVER-ONLY. Submit pengajuan Packing List dari dashboard lapangan (project-epi)
// dengan approval gate — logika kembar dari requisitionSubmit.ts (lihat file itu
// untuk penjelasan pola cross-app: project-epi & erp-epi-1 berbagi SATU Directus
// instance, jadi submission menulis langsung ke koleksi project_budgets/
// approval_requests, bukan lewat panggilan HTTP cross-app).
//
// Sebelum perubahan ini, submitPackingRequest() hanya flip packing_status='requested'
// tanpa approval sama sekali (lihat Rencana Implementasi Packing List Approval
// Workflow, Fase 1). Sekarang: packing_status='pending_approval' + createApprovalRequest()
// dengan moduleKey kondisional (packing_list.project / .direktur) berdasar threshold
// di approval_matrix — sama seperti requisition.project.

import { env } from '$env/dynamic/private';
import { directusServerJson, directusServerJsonCached } from './directus';
import { createApprovalRequest } from './approvalSubmit';
import { createMasterPengajuanEntry } from './masterPengajuanSubmit';
import { evaluateFieldPLGatesWithDisiplin } from './gates/plDisiplinFieldGates';
import { isGateV2PlEnabled, evaluateGateV2Remote, formatGateV2BlockDetail } from './gates/gateV2Client';
import { recordFieldGateOverride } from './gates/plFieldOverride';
import { notifyFieldAnomaly } from './gates/plFieldAnomalyNotify';
import { formatPlTitle, resolveProjectTitleParts } from './approvalTitle';

const num = (v: any) => parseFloat(v || 0) || 0;
const CONFIG_CACHE_TTL_MS = 5 * 60_000;
const BATCH_PATCH_TIMEOUT_MS = 30_000;

// decideApprovalRequest() (erp-epi-1) memanggil fetch(callback_url) polos dari
// server — harus absolute URL. erp-epi-1 live di internal.eltamaprimaindo.com.
const ERP_EPI_1_ORIGIN = env.ERP_EPI1_BASE_URL || (process.env.NODE_ENV === 'production' ? 'https://internal.eltamaprimaindo.com' : 'http://localhost:9390');

export async function resolvePackingModuleKey(totalAmount: number) {
	const base = 'packing_list.project';
	const direkturKey = `${base}.direktur`;
	const res: any = await directusServerJsonCached(
		`/items/approval_matrix?limit=1&fields=min_amount&filter[module_key][_eq]=${direkturKey}&filter[min_amount][_nnull]=true&sort=min_amount`,
		{ ttlMs: CONFIG_CACHE_TTL_MS }
	);
	const threshold = res?.data?.[0]?.min_amount;
	if (threshold != null && totalAmount >= parseFloat(threshold)) return direkturKey;
	return base;
}

function normalizeDeptKey(value: any) {
	return (value || '').toString().trim().toUpperCase();
}

function amountInRange(amount: number | null, minAmount: any, maxAmount: any) {
	if (amount === null || amount === undefined) return minAmount == null && maxAmount == null;
	if (minAmount != null && amount < parseFloat(minAmount)) return false;
	if (maxAmount != null && amount > parseFloat(maxAmount)) return false;
	return true;
}

/**
 * Fase 3: cari karyawan berwenang approve (moduleKey, departmentKey, amount) untuk
 * dinotifikasi in-app saat pengajuan baru masuk. Resolusi kembar dari
 * erp-epi-1/src/lib/server/approvalEngine.js::resolveApproversWithData (di-duplikasi
 * bukan diimpor lintas-app, sama seperti resolveModuleKey di atas).
 */
async function resolveApproverIds(moduleKey: string, departmentKey: string | null | undefined, amount: number) {
	const deptNorm = normalizeDeptKey(departmentKey);
	const matrixRes: any = await directusServerJsonCached(
		`/items/approval_matrix?limit=-1&filter[is_active][_eq]=true&filter[_or][0][module_key][_eq]=${moduleKey}&filter[_or][1][module_key][_eq]=*`,
		{ ttlMs: CONFIG_CACHE_TTL_MS }
	);
	const matrixRows: any[] = matrixRes?.data || [];
	const matched = matrixRows.filter((row) => amountInRange(amount, row.min_amount, row.max_amount));
	if (!matched.length) return [];

	const karyawanRes: any = await directusServerJsonCached(
		`/items/karyawan?limit=-1&filter[status][_eq]=On&fields=id,divisi,jabatan_id`,
		{ ttlMs: CONFIG_CACHE_TTL_MS }
	);
	const allKaryawan: any[] = karyawanRes?.data || [];

	const approverIds = new Set<number>();
	for (const row of matched) {
		const jabatanId = row.jabatan_id?.id ?? row.jabatan_id ?? null;
		const rowDept = normalizeDeptKey(row.department_key);
		for (const k of allKaryawan) {
			if (jabatanId != null && k.jabatan_id !== jabatanId) continue;
			if (rowDept !== '*' && normalizeDeptKey(k.divisi) !== rowDept) continue;
			if (row.scope === 'own_dept' && normalizeDeptKey(k.divisi) !== deptNorm) continue;
			if (row.can_approve) approverIds.add(k.id);
		}
	}
	return [...approverIds];
}

export interface SubmitPackingListInput {
	requesterId: number;
	departmentKey?: string | null;
	items: { id: number; qty: number }[];
	/** F0 (Audit & Hardening Gate v2): true bila pengaju super admin / GM — gate
	 *  G_PKL_PROJECT yang gagal jadi peringatan (dicatat), bukan penolak submit. */
	overrideAllowed?: boolean;
	/** dipakai untuk mencatat jejak override ke app_notifications. */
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

const ACTIVE_PL_STATUSES = new Set(['pending_approval', 'requested', 'queued', 'notified', 'approved', 'partial']);
const inFlightSubmitByKey = new Map<string, Promise<any>>();

/** Bersihkan lock in-memory submit PL (khusus unit test). */
export function clearPackingSubmitIdempotencyCache(): void {
	inFlightSubmitByKey.clear();
}

function sanitizeSubmitBatchKey(raw: unknown): string | null {
	const v = String(raw || '').trim();
	if (!v || v.length < 8 || v.length > 64) return null;
	if (!/^[a-zA-Z0-9._:-]+$/.test(v)) return null;
	return v;
}

/**
 * Batch-submit pengajuan packing list milik leader: PATCH packing_status=
 * 'pending_approval' pada baris project_budgets terpilih, lalu terbitkan satu
 * approval_requests yang menaungi seluruh batch (itemIds disimpan di payload
 * approval_requests — dipakai callback untuk update balik seluruh baris,
 * karena satu pengajuan = banyak baris project_budgets, bukan satu header).
 */
export async function submitPackingListRequest({
	requesterId,
	departmentKey,
	items,
	overrideAllowed = false,
	firebaseUid,
	alasanKeyakinan = null,
	submitBatchKey = null,
	authHeader = null,
	overrideReason = null
}: SubmitPackingListInput) {
	if (!requesterId) throw new Error('requesterId wajib diisi');
	const cleanItems = (items || []).filter((it) => it?.id && num(it.qty) > 0);
	if (!cleanItems.length) throw new Error('Minimal 1 item pengajuan wajib diisi');

	const batchKey = sanitizeSubmitBatchKey(submitBatchKey);
	const sortedIdsKey = cleanItems.map((it) => it.id).sort((a, b) => a - b).join(',');
	const lockKey = batchKey ? `key:${batchKey}` : `ids:${sortedIdsKey}`;

	const inflight = inFlightSubmitByKey.get(lockKey);
	if (inflight) {
		const prev = await inflight;
		return { ...prev, idempotent: true };
	}

	const run = executeSubmitPackingList({
		requesterId,
		departmentKey,
		cleanItems,
		overrideAllowed,
		firebaseUid,
		alasanKeyakinan,
		batchKey,
		authHeader,
		overrideReason
	}).finally(() => {
		if (inFlightSubmitByKey.get(lockKey) === run) inFlightSubmitByKey.delete(lockKey);
	});
	inFlightSubmitByKey.set(lockKey, run);
	return run;
}

async function executeSubmitPackingList({
	requesterId,
	departmentKey,
	cleanItems,
	overrideAllowed,
	firebaseUid,
	alasanKeyakinan,
	batchKey,
	authHeader,
	overrideReason
}: {
	requesterId: number;
	departmentKey?: string | null;
	cleanItems: { id: number; qty: number }[];
	overrideAllowed: boolean;
	firebaseUid?: string;
	alasanKeyakinan: { kategori: string; catatan: string } | null;
	batchKey: string | null;
	authHeader: string | null;
	overrideReason: string | null;
}) {
	const ids = cleanItems.map((it) => it.id);
	const rowsRes: any = await directusServerJson(
		`/items/project_budgets?filter[id][_in]=${ids.join(',')}&fields=id,project_id,material_name,material_color,budget_category,unit,unit_price,identitas_barang_id,no_item_needed,is_manpower,packing_status,submit_batch_key`
	);
	const rows: any[] = rowsRes?.data || [];
	const rowById = new Map(rows.map((r) => [r.id, r]));

	// Tahap 2: Idempotency & Status Guard — tolak submit ulang item yang sudah aktif (mencegah approval ganda)
	if (batchKey && rows.length === cleanItems.length && rows.every((r) => r.submit_batch_key === batchKey && r.packing_status === 'pending_approval')) {
		const totalAmount = cleanItems.reduce((sum, it) => sum + num(it.qty) * num(rowById.get(it.id)?.unit_price), 0);
		return { itemIds: ids, totalAmount, approvalRequestId: null, idempotent: true };
	}
	const alreadySubmitted = rows.filter((r) => ACTIVE_PL_STATUSES.has(String(r.packing_status || '').toLowerCase()));
	if (alreadySubmitted.length > 0) {
		const names = alreadySubmitted.slice(0, 3).map((r) => r.material_name || `#${r.id}`).join(', ');
		const err: any = new Error(
			`Item berikut sudah diajukan sebelumnya dan sedang diproses (${alreadySubmitted.length} item: ${names}${alreadySubmitted.length > 3 ? ', …' : ''}) — tidak dapat diajukan 2x.`
		);
		err.status = 409;
		throw err;
	}

	// F0 (Audit & Hardening Gate v2, Path A) — gerbang Packing List sisi lapangan.
	// Hanya G_PKL_PROJECT (hard) yang bisa memblokir; G_PKL_STOK cuma peringatan.
	// Lihat $lib/server/gates/plFieldGates.ts untuk alasan cuma 2 gate.
	{
		const gateRows = cleanItems.map((it) => {
			const r: any = rowById.get(it.id) || {};
			const pid = r.project_id
				? typeof r.project_id === 'object'
					? r.project_id.id
					: r.project_id
				: null;
			const idb = r.identitas_barang_id
				? typeof r.identitas_barang_id === 'object'
					? r.identitas_barang_id.id
					: r.identitas_barang_id
				: null;
			return {
				id: it.id,
				project_id: pid,
				qty: num(it.qty),
				identitas_barang_id: idb,
				material_name: r.material_name,
				material_color: r.material_color || null,
				budget_category: r.budget_category || null,
				unit: r.unit || null,
				no_item_needed: r.no_item_needed === true || r.no_item_needed === 1 || r.no_item_needed === '1',
				is_manpower: r.is_manpower === true || r.is_manpower === 1 || r.is_manpower === '1'
			};
		});
		if (isGateV2PlEnabled() && authHeader) {
			const distinctProjectIds = [...new Set(gateRows.map((g) => g.project_id).filter((id) => id != null))];
			const targets = distinctProjectIds.length > 0 ? distinctProjectIds : [null];
			const evals = await Promise.all(
				targets.map((pid) =>
					evaluateGateV2Remote('pl.submit', {
						payload: {
							project_id: pid,
							items: pid != null ? gateRows.filter((g) => g.project_id === pid) : gateRows
						},
						authHeader,
						overrideReason: overrideReason || null,
						dryRun: false
					})
				)
			);
			const failed = evals.filter((r) => !r.ok);
			if (failed.length > 0) {
				const detail = failed.map(formatGateV2BlockDetail).join('\n');
				const err: any = new Error(`Pengajuan packing list belum bisa dikirim:\n${detail}`);
				err.status = 422;
				throw err;
			}
		} else {
			const gateRes = await evaluateFieldPLGatesWithDisiplin(gateRows, directusServerJson, { overrideAllowed });
			if (gateRes.blocking.length) {
				const detail = gateRes.gates
					.filter((g) => g.status === 'failed' && g.severity === 'WAJIB')
					.map((g) => `• ${g.label}: ${g.message}`)
					.join('\n');
				throw new Error(`Pengajuan packing list belum bisa dikirim:\n${detail}`);
			}
			if (gateRes.overridden.length && firebaseUid) {
				void recordFieldGateOverride({
					firebaseUid,
					failedGates: gateRes.overridden,
					context: 'field_submit',
					sourceId: cleanItems[0].id
				});
			}
		}
		// Early warning n8n bila qty ekstrem (best-effort, dedupe; biaya API nol bila webhook belum diset) — tidak menahan pengajuan.
		void notifyFieldAnomaly(gateRows, directusServerJson, { source: 'field_submit', sourceId: cleanItems[0].id });
	}

	const totalAmount = cleanItems.reduce((sum, it) => {
		const row = rowById.get(it.id);
		return sum + num(it.qty) * num(row?.unit_price);
	}, 0);

	const firstRow = rowById.get(cleanItems[0].id);
	const projectId = firstRow?.project_id
		? typeof firstRow.project_id === 'object'
			? firstRow.project_id.id
			: firstRow.project_id
		: null;

	// Pre-fetch moduleKey & judul proyek paralel sebelum PATCH agar pasca-PATCH langsung ke approval_requests.
	const [moduleKey, proj] = await Promise.all([
		resolvePackingModuleKey(totalAmount),
		resolveProjectTitleParts(projectId)
	]);

	// 1. Tandai batch sebagai menunggu approval lewat SATU batch PATCH (1 transaksi SQLite, bukan N PATCH paralel).
	await directusServerJson('/items/project_budgets?fields=id', {
		method: 'PATCH',
		body: JSON.stringify(
			cleanItems.map((it) => ({
				id: it.id,
				packing_status: 'pending_approval',
				qty: it.qty,
				...(batchKey ? { submit_batch_key: batchKey } : {})
			}))
		),
		timeoutMs: BATCH_PATCH_TIMEOUT_MS
	});

	// 2. Terbitkan approval_requests yang menaungi seluruh batch.
	const materialNames = rows.map((r) => r.material_name).filter(Boolean).slice(0, 3).join(', ');
	// PRJ-27: judul memuat nama proyek, jumlah item, nilai, dan pengaju (bukan "Project #id").
	const plTitle = formatPlTitle({ projectLabel: proj.label, itemCount: cleanItems.length, total: totalAmount, leader: proj.leader });
	const approvalRequest = await createApprovalRequest({
		moduleKey,
		sourceCollection: 'project_budgets',
		sourceId: cleanItems[0].id,
		title: plTitle,
		summary: materialNames || undefined,
		amount: totalAmount,
		departmentKey: departmentKey || undefined,
		requesterId,
		callbackUrl: `${ERP_EPI_1_ORIGIN}/api/packing-list/approval-callback`,
		payload: { itemIds: ids, ...(alasanKeyakinan ? { alasan_keyakinan: alasanKeyakinan } : {}) }
	});

	createMasterPengajuanEntry({
		kategori: 'procurement',
		jenisPengajuan: 'PKL',
		judul: plTitle,
		deskripsi: materialNames || null,
		totalAmount,
		pengajuId: requesterId,
		departmentKey: departmentKey || null,
		projectId: projectId || null,
		detailRefCollection: 'project_budgets',
		detailRefId: cleanItems[0].id,
		approvalRequestId: approvalRequest?.id || null,
		sourceApp: 'field'
	}).catch((e: any) => console.warn('[masterPengajuanSubmit] gagal katalog PKL (diabaikan):', e?.message));

	// Fase 3: notifikasi in-app (aktif) ke approver yang berwenang -- WA masih
	// no-op, lihat erp-epi-1/src/lib/server/packingListNotify.js. Best-effort,
	// tidak pernah menggagalkan submission. Dikirim 1 batch POST (array) agar hemat transaksi SQLite.
	resolveApproverIds(moduleKey, departmentKey, totalAmount)
		.then((approverIds) => {
			if (!approverIds.length) return;
			const createdAt = new Date().toISOString();
			return directusServerJson('/items/app_notifications', {
				method: 'POST',
				body: JSON.stringify(
					approverIds.map((karyawanId) => ({
						type: 'packing_list_pending_approval',
						title: 'Pengajuan Packing List Baru',
						message: `${plTitle} menunggu persetujuan Anda${materialNames ? ` (${materialNames})` : ''}.`,
						priority: 'medium',
						department: departmentKey || null,
						karyawan_id: karyawanId,
						action_required: true,
						action_url: '/approval',
						source_collection: 'project_budgets',
						source_id: String(cleanItems[0].id),
						read: false,
						created_at: createdAt
					}))
				)
			});
		})
		.catch((e) => console.warn('[packingListSubmit] gagal notifikasi approver (diabaikan):', e?.message));

	return {
		itemIds: ids,
		totalAmount,
		approvalRequestId: approvalRequest?.id || null
	};
}
