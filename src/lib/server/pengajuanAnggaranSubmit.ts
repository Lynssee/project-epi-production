// src/lib/server/pengajuanAnggaranSubmit.ts
// SERVER-ONLY. Tahap 2 Chokepoint Submit Pengajuan Anggaran (PA) ber-idempotency.
// Memindahkan penegakan gate WAJIB & pembuatan record PA dari browser (finance.ts) ke server:
//   1. Idempotency 2 lapis (in-memory single-flight lock + kolom unique `pengajuan_anggaran.idempotency_key`)
//   2. Evaluasi gate otoritatif di server (/api/pengajuan/validate?eval_scope=blocking_only) — TANPA fail-open senyap
//   3. Penulisan terkelola header (sudah memuat interlocking_status/interlocking_gates) + items (terpisah per relasi)
//      + pendaftaran approval_requests (atau finalisasi atas-nama) dalam 1 alur server.

import { resolveCoaForFieldItem } from '$lib/services/financeCoaMap';
import {
	evaluateSubmitDecision,
	gatesNeedingPernyataan,
	hasValidPernyataan
} from '$lib/services/evaluateSubmitDecision';
import {
	allocatePengajuanNumberServer,
	registerPengajuanApprovalServer,
	type DirectusJsonFn
} from './pengajuanAnggaranApproval';

export interface SubmitPaItemInput {
	deskripsi: string;
	kategori_item?: string | null;
	vendor_name?: string | null;
	quantity: number;
	units?: string | null;
	harga: number;
	notes?: string | null;
	account_code?: string | null;
	rab_budget_id?: number | null;
}

export interface SubmitPaActor {
	uid: string;
	email?: string | null;
	displayName?: string | null;
	roleId?: string | null;
	canOverrideProjectData: boolean;
}

export interface SubmitPaRequestInput {
	idempotencyKey: string;
	formData: Record<string, any>;
	items: SubmitPaItemInput[];
	actor: SubmitPaActor;
	authHeader: string;
}

export interface SubmitPaDeps {
	dx: DirectusJsonFn;
	validatePa: (payload: Record<string, any>, authHeader: string) => Promise<{ ok: boolean; status: number; data?: any; reason?: string }>;
	authorizeOnBehalf?: (formData: Record<string, any>) => Promise<{ ok: boolean; message?: string; pengisiId?: number | null }>;
	notifyOnBehalf?: (pengajuanId: number) => Promise<boolean>;
	now?: () => Date;
}

export type SubmitPaResult =
	| {
			ok: true;
			httpStatus: 200;
			idempotent: boolean;
			data: Record<string, any>;
			approval_request_id: string | null;
			preflight?: any;
	  }
	| {
			ok: false;
			httpStatus: 400 | 403 | 422 | 500 | 503;
			blocked?: boolean;
			needs_reason?: boolean;
			retryable?: boolean;
			message: string;
			gates?: any[];
			preflight?: any;
	  };

const MAX_KEY_LEN = 64;
const inFlightByKey = new Map<string, Promise<SubmitPaResult>>();

/** Bersihkan lock in-flight (khusus unit test). */
export function clearInFlightPaSubmits(): void {
	inFlightByKey.clear();
}

export function sanitizeIdempotencyKey(raw: unknown): string | null {
	const v = String(raw || '').trim();
	if (!v || v.length < 8 || v.length > MAX_KEY_LEN) return null;
	if (!/^[a-zA-Z0-9._:-]+$/.test(v)) return null;
	return v;
}

async function findExistingByIdempotencyKey(dx: DirectusJsonFn, key: string): Promise<Record<string, any> | null> {
	const res: any = await dx(
		`/items/pengajuan_anggaran?filter[idempotency_key][_eq]=${encodeURIComponent(key)}&fields=id,nomor_pengajuan,status,approval_request_id,interlocking_status,total_amount,project_id,department_id&limit=1`
	).catch(() => null);
	return res?.data?.[0] || null;
}

function isUniqueConstraintError(err: any): boolean {
	const msg = String(err?.errors?.[0]?.message || err?.message || '').toLowerCase();
	return msg.includes('unique') || msg.includes('duplicate') || msg.includes('already exists');
}

export async function submitPengajuanAnggaranServer(
	input: SubmitPaRequestInput,
	deps: SubmitPaDeps
): Promise<SubmitPaResult> {
	const key = sanitizeIdempotencyKey(input.idempotencyKey);
	if (!key) {
		return {
			ok: false,
			httpStatus: 400,
			message: 'idempotency_key wajib diisi (minimal 8 karakter alfanumerik) untuk mencegah pengajuan ganda.'
		};
	}

	// Lapis 1: in-memory single-flight lock (menahan double-click serentak dalam milidetik yang sama)
	const existingFlight = inFlightByKey.get(key);
	if (existingFlight) {
		const res = await existingFlight;
		return res.ok ? { ...res, idempotent: true } : res;
	}

	const promise = executeSubmitPa(key, input, deps).finally(() => {
		if (inFlightByKey.get(key) === promise) inFlightByKey.delete(key);
	});
	inFlightByKey.set(key, promise);
	return promise;
}

async function executeSubmitPa(
	key: string,
	input: SubmitPaRequestInput,
	deps: SubmitPaDeps
): Promise<SubmitPaResult> {
	const { formData, items, actor, authHeader } = input;
	const { dx, validatePa } = deps;

	// Lapis 2: cek eksistensi di Directus berdasarkan idempotency_key
	const existing = await findExistingByIdempotencyKey(dx, key);
	if (existing?.id) {
		return {
			ok: true,
			httpStatus: 200,
			idempotent: true,
			data: existing,
			approval_request_id: existing.approval_request_id || null
		};
	}

	// Validasi item & hitung ulang total di server (anti-manipulasi nominal)
	if (!Array.isArray(items) || items.length === 0) {
		return { ok: false, httpStatus: 400, message: 'Minimal 1 item pengajuan anggaran wajib diisi.' };
	}
	for (const it of items) {
		if (!(Number(it?.quantity) > 0)) {
			return {
				ok: false,
				httpStatus: 400,
				message: `Jumlah untuk "${it?.deskripsi || 'item'}" wajib diisi dan lebih dari 0.`
			};
		}
	}
	const totalDariItem = items.reduce((sum, it) => sum + Number(it.quantity) * (Number(it.harga) || 0), 0);

	// Otorisasi Atas Nama SEBELUM insert agar tidak pernah membuat record yatim bila tidak berwenang
	if (formData.is_on_behalf && deps.authorizeOnBehalf) {
		const authCheck = await deps.authorizeOnBehalf(formData);
		if (!authCheck.ok) {
			return {
				ok: false,
				httpStatus: 403,
				message: authCheck.message || 'Anda tidak berwenang mengajukan anggaran atas nama pemohon ini.'
			};
		}
	}

	// Validasi gate WAJIB otoritatif di server (eval_scope='blocking_only', cepat berkat early-skip Tahap 1)
	const lampiranCount =
		(Array.isArray(formData.lampiran_file_ids) ? formData.lampiran_file_ids.length : 0) +
		(formData.lampiran_file_id ? 1 : 0);
	const overrideReason =
		formData.gate_override_reason ||
		formData.overrideReason ||
		formData.override_reason ||
		formData.lampiran_exception_note ||
		(typeof formData.dynamic_fields?._gate_pernyataan === 'string'
			? formData.dynamic_fields._gate_pernyataan
			: formData.dynamic_fields?._gate_pernyataan?.teks) ||
		null;
	const validatePayload = {
		department_id: formData.department_id || null,
		project_id: formData.project_id || null,
		workshop_id: formData.workshop_id || null,
		budget_axis: formData.budget_axis || null,
		mode_dana: formData.mode_dana || null,
		work_order_id: formData.work_order_id || null,
		petty_cash_fund_id: formData.petty_cash_fund_id || null,
		kategori: formData.kategori || 'operasional',
		kategori_belanja: formData.kategori_belanja || null,
		dynamic_fields: formData.dynamic_fields || null,
		pr_id: formData.pr_id || formData.dynamic_fields?.pr_id || null,
		override_reason: overrideReason,
		dry_run: false,
		items: items.map((it) => ({
			deskripsi: it.deskripsi || '',
			kategori_item: it.kategori_item || 'lain_lain',
			quantity: Number(it.quantity),
			harga: Number(it.harga) || 0,
			total: Number(it.quantity) * (Number(it.harga) || 0),
			account_code: it.account_code || resolveCoaForFieldItem(it, formData.kategori_belanja)
		})),
		tanggal_dibutuhkan: formData.tanggal_dibutuhkan || null,
		tujuan_pengajuan: formData.tujuan_pengajuan || '',
		lampiran_count: lampiranCount,
		lampiran_exception_reason: formData.lampiran_exception_reason || null,
		lampiran_exception_note: formData.lampiran_exception_note || null,
		is_emergency_cutoff: Boolean(formData.is_emergency_cutoff),
		emergency_cutoff_reason: formData.emergency_cutoff_reason || null,
		penerima_dana_type: formData.penerima_dana_type || null,
		penerima_dana_nama: formData.penerima_dana_nama || null,
		bank_account_number: formData.bank_account_number || null,
		bank_name: formData.bank_name || null,
		bank_account_name: formData.bank_account_name || null,
		rekening_penerima_id: formData.rekening_penerima_id || null,
		payment_method: formData.payment_method || 'Transfer',
		nama_pengaju: formData.nama_pengaju || null,
		...(Array.isArray(formData.manpower_rows) ? { manpower_rows: formData.manpower_rows } : {}),
		eval_scope: 'blocking_only'
	};

	let valRes: { ok: boolean; status: number; data?: any; reason?: string };
	try {
		valRes = await validatePa(validatePayload, authHeader);
	} catch (e: any) {
		valRes = { ok: false, status: 503, reason: e?.message || 'Koneksi ke pemeriksa gate terputus.' };
	}

	// Tutup celah fail-open senyap: bila pemeriksa gate gagal/timeout, tolak 503 retryable
	// (user tinggal klik Coba Lagi dengan idempotency_key yang sama — tidak pernah lolos tanpa cek gate).
	if (!valRes.ok || !valRes.data || !Array.isArray(valRes.data.gates)) {
		return {
			ok: false,
			httpStatus: 503,
			retryable: true,
			message:
				valRes.reason ||
				'Pemeriksa gate tidak dapat dihubungi saat ini. Pengajuan tidak dikirim untuk menjaga keamanan gate — silakan coba kirim lagi beberapa saat lagi.'
		};
	}

	const gates: any[] = valRes.data.gates;
	const preflightPayload = { available: true, ...valRes.data };

	// Jalur Gate v2: server ERP sudah menegakkan override_mode (none/reason/permission) & menulis gate_audit_log.
	if (valRes.data.engine === 'gate_v2') {
		const v2Blocked = Array.isArray(valRes.data.v2_blocked) ? valRes.data.v2_blocked : [];
		const v2NeedsReason = Array.isArray(valRes.data.v2_needs_reason) ? valRes.data.v2_needs_reason : [];
		if (v2Blocked.length > 0) {
			return {
				ok: false,
				httpStatus: 422,
				blocked: true,
				message: `Pengajuan tidak bisa dikirim: ${v2Blocked.map((g: any) => g.message || g.rule_key).join('; ')}`,
				gates,
				preflight: preflightPayload
			};
		}
		if (v2NeedsReason.length > 0) {
			return {
				ok: false,
				httpStatus: 422,
				blocked: true,
				needs_reason: true,
				message: `Pengajuan memerlukan alasan tertulis (minimal 20 karakter): ${v2NeedsReason.map((g: any) => g.message || g.rule_key).join('; ')}`,
				gates,
				preflight: preflightPayload
			};
		}
	} else {
	// 1. Cek Gate Feedback Manajerial (G_MGR_FEEDBACK_LOCK) di server
	const feedbackLock = gates.find(
		(g) => g.gate_key === 'G_MGR_FEEDBACK_LOCK' && g.status === 'failed' && (g.mode === 'hard' || g.severity === 'WAJIB')
	);
	if (feedbackLock) {
		return {
			ok: false,
			httpStatus: 422,
			blocked: true,
			message: `Pengajuan tidak bisa dikirim: ${feedbackLock.message || 'Terdapat feedback manajerial (G_MGR_FEEDBACK_LOCK) yang belum selesai.'}`,
			gates,
			preflight: preflightPayload
		};
	}

	// 2. Cek Dual Gate PA (soft): wajib pernyataan tertulis >= 20 karakter
	const needPernyataan = gatesNeedingPernyataan(gates);
	if (needPernyataan.length > 0 && !hasValidPernyataan(formData.dynamic_fields?._gate_pernyataan)) {
		return {
			ok: false,
			httpStatus: 422,
			blocked: true,
			message: `Pengajuan tidak bisa dikirim: ${needPernyataan.map((g: any) => g.message).join('; ')} Isi pernyataan tertulis (minimal 20 karakter) di panel "Periksa Sebelum Kirim", atau lengkapi laporannya.`,
			gates,
			preflight: preflightPayload
		};
	}

	// 3. Evaluasi keputusan blokir otoritatif (Satu Otak Penegakan)
	const decision = evaluateSubmitDecision(gates, { canOverrideProjectData: actor.canOverrideProjectData });
	if (decision.blockedForActor.length > 0) {
		const msgs = decision.blockedForActor.map((g) => g.message || g.gate_key).join('; ');
		return {
			ok: false,
			httpStatus: 422,
			blocked: true,
			message: `Pengajuan tidak bisa dikirim: ${msgs}`,
			gates,
			preflight: preflightPayload
		};
	}
	}

	// Catat override GM bila ada gate G9/G10/G11 yang diloloskan oleh izin GM (best-effort di server)
	const overriddenProjectGates = gates.filter(
		(g) => ['G9', 'G10', 'G11'].includes(g.gate_key) && g.status === 'failed' && g.severity === 'WAJIB'
	);
	if (actor.canOverrideProjectData && overriddenProjectGates.length > 0) {
		dx('/items/activity_log', {
			method: 'POST',
			body: JSON.stringify({
				module: 'project',
				collection: 'pengajuan_anggaran',
				action: 'update',
				description: `Override Gerbang Kelengkapan Data Proyek (server lapangan) untuk project_id=${formData.project_id}: ${overriddenProjectGates.map((g) => g.message).join('; ')}`,
				actor_id: actor.uid || 'system',
				actor_name: actor.displayName || actor.email || 'system',
				actor_role: actor.roleId || '',
				changes: { after: { project_id: formData.project_id, failed_gates: overriddenProjectGates.map((g) => g.gate_key) } },
				created_at: new Date().toISOString()
			})
		}).catch((e: any) => console.warn('[pengajuanAnggaranSubmit] gagal catat override GM (diabaikan):', e?.message));
	}

	// 4. Alokasi nomor & simpan header (sudah langsung memuat snapshot interlocking dari validasi barusan)
	const now = deps.now ? deps.now() : new Date();
	let nomorPengajuan = (await allocatePengajuanNumberServer(dx, now)).nomor_pengajuan;

	const parentPayloadBase: Record<string, any> = {
		idempotency_key: key,
		pengaju_id: formData.pengaju_id || null,
		nama_pengaju: formData.nama_pengaju,
		department: formData.department || 'Project',
		department_id: formData.department_id || null,
		kategori: formData.kategori,
		kategori_belanja: valRes.data.kategori_belanja || formData.kategori_belanja || null,
		dynamic_fields: formData.dynamic_fields || null,
		pr_id: formData.dynamic_fields?.pr_id || null,
		urgency: formData.urgency || 'Normal',
		tujuan_pengajuan: formData.tujuan_pengajuan,
		tanggal_dibutuhkan: formData.tanggal_dibutuhkan,
		payment_method: formData.payment_method || 'Transfer',
		total_amount: totalDariItem,
		comments: formData.comments || '',
		project_id: formData.project_id || null,
		budget_axis: formData.project_id ? 'project' : 'department',
		penerima_dana_type: formData.penerima_dana_type || null,
		penerima_dana_nama: formData.penerima_dana_nama || '',
		bank_name: formData.bank_name || '',
		bank_account_number: formData.bank_account_number || '',
		bank_account_name: formData.bank_account_name || '',
		rekening_penerima_id: formData.rekening_penerima_id || null,
		batch_rilis_target: valRes.data.batch_rilis_target || formData.batch_rilis_target || null,
		is_emergency_cutoff: Boolean(formData.is_emergency_cutoff),
		emergency_cutoff_reason: formData.emergency_cutoff_reason || null,
		created_by_email: formData.created_by_email || actor.email || null,
		petty_cash_fund_id: formData.petty_cash_fund_id || null,
		source_payable_id: formData.source_payable_id ?? null,
		lampiran:
			Array.isArray(formData.lampiran_file_ids) && formData.lampiran_file_ids.length > 0
				? formData.lampiran_file_ids.map((fileId: string) => ({ directus_files_id: fileId }))
				: formData.lampiran_file_id
					? [{ directus_files_id: formData.lampiran_file_id }]
					: [],
		lampiran_exception_reason: formData.lampiran_exception_reason || null,
		lampiran_exception_note: formData.lampiran_exception_note || null,
		interlocking_status: valRes.data.status || null,
		interlocking_gates: gates,
		threshold_tier: valRes.data.tier || null,
		budget_check_result: valRes.data.budget || null,
		...(formData.is_on_behalf
			? {
					status: 'Menunggu Konfirmasi Pemohon',
					is_on_behalf: true,
					pemohon_status: 'menunggu',
					pengaju_id: formData.pengaju_id,
					pengisi_karyawan_id: formData.pengisi_karyawan_id,
					alasan_darurat: formData.alasan_darurat
				}
			: { status: 'Pending' }),
		finance_processed: false
	};

	let createdParent: Record<string, any> | null = null;
	const MAX_CREATE_ATTEMPTS = 3;
	for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
		try {
			const createRes: any = await dx('/items/pengajuan_anggaran', {
				method: 'POST',
				body: JSON.stringify({ ...parentPayloadBase, nomor_pengajuan: nomorPengajuan })
			});
			createdParent = createRes?.data || null;
			break;
		} catch (createErr: any) {
			if (!isUniqueConstraintError(createErr)) throw createErr;
			// Cek dulu apakah bentroknya di idempotency_key (race lintas worker/process)
			const raceExisting = await findExistingByIdempotencyKey(dx, key);
			if (raceExisting?.id) {
				return {
					ok: true,
					httpStatus: 200,
					idempotent: true,
					data: raceExisting,
					approval_request_id: raceExisting.approval_request_id || null
				};
			}
			if (attempt === MAX_CREATE_ATTEMPTS - 1) throw createErr;
			nomorPengajuan = (await allocatePengajuanNumberServer(dx, now)).nomor_pengajuan;
		}
	}

	if (!createdParent?.id) {
		return { ok: false, httpStatus: 500, message: 'Gagal membuat header pengajuan anggaran.' };
	}

	const parentId = createdParent.id;

	// 5. Simpan items_pengajuan_anggaran (terpisah per relasi — Aturan #3)
	for (const item of items) {
		const resolvedCoa = item.account_code || resolveCoaForFieldItem(item, formData.kategori_belanja);
		const itemPayload: Record<string, any> = {
			pengajuan_anggaran_id: parentId,
			deskripsi: item.deskripsi || '',
			kategori_item: item.kategori_item || 'lain_lain',
			vendor_name: item.vendor_name || '',
			quantity: Number(item.quantity) || 1,
			units: item.units || 'Pcs',
			harga: Number(item.harga) || 0,
			total: (Number(item.quantity) || 1) * (Number(item.harga) || 0),
			notes: item.notes || '',
			account_code: resolvedCoa,
			...(item.rab_budget_id ? { rab_budget_id: Number(item.rab_budget_id) } : {})
		};
		const itemRes: any = await dx('/items/items_pengajuan_anggaran', {
			method: 'POST',
			body: JSON.stringify(itemPayload)
		});
		const createdItem = itemRes?.data;
		if (createdItem?.id && createdItem.pengajuan_anggaran_id !== parentId) {
			await dx(`/items/items_pengajuan_anggaran/${createdItem.id}`, {
				method: 'PATCH',
				body: JSON.stringify({ pengajuan_anggaran_id: parentId })
			}).catch((e: any) => console.error('[pengajuanAnggaranSubmit] Fallback patch item gagal:', e?.message));
		}
	}

	// 6. Finalisasi alur: Atas Nama (notifikasi pemohon) vs Normal (daftar approval_requests)
	if (formData.is_on_behalf) {
		if (deps.notifyOnBehalf) {
			await deps.notifyOnBehalf(Number(parentId)).catch((e: any) =>
				console.warn('[pengajuanAnggaranSubmit] notifyOnBehalf gagal (diabaikan):', e?.message)
			);
		}
		return {
			ok: true,
			httpStatus: 200,
			idempotent: false,
			data: createdParent,
			approval_request_id: null,
			preflight: preflightPayload
		};
	}

	try {
		const reg = await registerPengajuanApprovalServer(
			{
				pengajuanId: parentId,
				nomorPengajuan,
				totalAmount: totalDariItem,
				departmentKey: formData.department || null,
				summary: formData.tujuan_pengajuan || formData.comments || null,
				requesterId: formData.pengaju_id || null,
				userEmail: actor.email || null,
				userUid: actor.uid || null
			},
			dx
		);
		return {
			ok: true,
			httpStatus: 200,
			idempotent: false,
			data: { ...createdParent, approval_request_id: reg.approval_request_id },
			approval_request_id: reg.approval_request_id,
			preflight: preflightPayload
		};
	} catch (approvalErr: any) {
		return {
			ok: false,
			httpStatus: 500,
			message: `Pengajuan ${nomorPengajuan} tersimpan (#${parentId}) tapi GAGAL didaftarkan ke alur approval: ${approvalErr?.message || 'error tidak diketahui'}. Hubungi Admin — JANGAN kirim ulang pengajuan yang sama.`
		};
	}
}

/**
 * Jalur server untuk draf otomatis biaya berulang (recurringProjectApi.ts) — status 'Draft' saja,
 * tidak masuk approval sebelum disubmit melalui jalur normal.
 */
export async function createDraftRecurringPaServer(
	payload: Record<string, any>,
	idempotencyKey: string | null,
	dx: DirectusJsonFn
): Promise<{ id: number; idempotent: boolean }> {
	const key = idempotencyKey ? sanitizeIdempotencyKey(idempotencyKey) : null;
	if (key) {
		const existing = await findExistingByIdempotencyKey(dx, key);
		if (existing?.id) return { id: Number(existing.id), idempotent: true };
	}
	const body: Record<string, any> = {
		...payload,
		status: 'Draft', // kunci paksa hanya boleh Draft lewat jalur ini
		...(key ? { idempotency_key: key } : {})
	};
	const res: any = await dx('/items/pengajuan_anggaran', {
		method: 'POST',
		body: JSON.stringify(body)
	});
	const id = Number(res?.data?.id);
	if (!id) throw new Error('Gagal membuat draf pengajuan biaya rutin.');
	return { id, idempotent: false };
}

/**
 * Jalur server untuk pembuatan PA otomatis dari rekap upah manpower yang disetujui (manpowerPayroll.ts).
 * Memakai idempotency_key berbasis payroll.id agar approve 2x tidak pernah menggandakan PA upah.
 */
export async function createPayrollRunPaServer(
	input: {
		payrollId: number;
		manpowerId: number;
		assignmentId: number | null;
		projectId: number | null;
		namaManpower: string;
		periodeMulai?: string | null;
		periodeSelesai?: string | null;
		slipNo?: string | null;
		lokasi?: string | null;
		bankNama?: string | null;
		bankRekening?: string | null;
		bankAtasNama?: string | null;
		totalDibayar: number;
		upahPokok?: number;
		lembur?: number;
		bonus?: number;
		kasbonPotongan?: number;
		potonganLain?: number;
	},
	dx: DirectusJsonFn
): Promise<{ pengajuanId: number; idempotent: boolean }> {
	const key = `payroll-run-${input.payrollId}`;
	const existing = await findExistingByIdempotencyKey(dx, key);
	if (existing?.id) return { pengajuanId: Number(existing.id), idempotent: true };

	const periode = `${input.periodeMulai || '-'} – ${input.periodeSelesai || '-'}`;
	const { nomor_pengajuan: nomorPengajuan } = await allocatePengajuanNumberServer(dx);
	const totalAmount = Number(input.totalDibayar || 0);

	const paRes: any = await dx('/items/pengajuan_anggaran', {
		method: 'POST',
		body: JSON.stringify({
			idempotency_key: key,
			nomor_pengajuan: nomorPengajuan,
			nama_pengaju: 'Sistem Rekap Upah Manpower (Lapangan)',
			kategori: 'jasa',
			kategori_belanja: 'gaji_manpower',
			urgency: 'Normal',
			tujuan_pengajuan: `Upah ${input.namaManpower} periode ${periode} (slip ${input.slipNo || input.payrollId})`,
			payment_method: input.bankRekening ? 'Transfer' : 'Cash',
			project_id: input.projectId || null,
			budget_axis: input.projectId ? 'project' : 'department',
			total_amount: totalAmount,
			lokasi_kebutuhan: input.lokasi || '',
			penerima_dana_type: 'individu',
			penerima_dana_nama: input.namaManpower,
			bank_name: input.bankNama || '',
			bank_account_number: input.bankRekening || '',
			bank_account_name: input.bankAtasNama || input.namaManpower,
			status: 'pending',
			source: 'lapangan'
		})
	});
	const pengajuanId = Number(paRes?.data?.id);
	if (!pengajuanId) throw new Error('Gagal membuat pengajuan kas payroll.');

	await dx('/items/items_pengajuan_anggaran', {
		method: 'POST',
		body: JSON.stringify({
			pengajuan_anggaran_id: pengajuanId,
			deskripsi: `Upah manpower — ${input.namaManpower} (${periode})`,
			kategori_item: 'jasa',
			quantity: 1,
			harga: totalAmount,
			total: totalAmount,
			account_code: '6131-001'
		})
	});

	const grossBasis = Number(input.upahPokok || 0) + Number(input.lembur || 0) + Number(input.bonus || 0);
	await dx('/items/pengajuan_anggaran_manpower', {
		method: 'POST',
		body: JSON.stringify({
			pengajuan_anggaran_id: pengajuanId,
			assignment_id: input.assignmentId,
			manpower_id: input.manpowerId,
			project_id: input.projectId,
			periode_dari: input.periodeMulai || null,
			periode_sampai: input.periodeSelesai || null,
			jumlah: totalAmount,
			payroll_id: input.payrollId,
			basis_gross: grossBasis,
			potongan_kasbon: Number(input.kasbonPotongan || 0),
			potongan_lain: Number(input.potonganLain || 0)
		})
	});

	return { pengajuanId, idempotent: false };
}

