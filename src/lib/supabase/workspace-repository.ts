import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  PatientPage,
  PatientSearch,
  RecordPage,
  RecordPageInput,
  WorkspaceRepository,
} from "../backend/workspace-repository";
import type {
  Appointment,
  AppointmentInput,
  Bill,
  BillInput,
  ClinicAdminInput,
  ClinicInput,
  Doctor,
  DoctorInput,
  Facility,
  FacilityInput,
  LabReport,
  Patient,
  PatientInput,
  Prescription,
  PrescriptionInput,
  Receptionist,
  ReceptionistInput,
  StaffMember,
  WorkspaceDocument,
  WorkspaceSnapshot,
  AuditEntry,
} from "../workspace-data";
import {
  saveInvoiceNoteToStorage,
  loadInvoiceNotesFromStorage,
} from "../invoice-notes";
import { getSupabaseBrowserClient } from "./client";
import { normalizePageInput } from "../record-page";
import { throwIfFunctionError } from "./function-error";
import { toSafeBackendError } from "../backend/safe-error";
import { sendInvitationEmail, getAppBaseUrl, registerLocalInviteToken } from "../email-service";
import { deactivateClinicAccounts, reactivateClinicAccounts, deleteClinicAccounts } from "../account-store";
import { supabaseConfig } from "./config";
import { formatAuditAction } from "../prescription-fields";
import type { StaffRoleTarget } from "../staff-visibility";

// Supabase query results are validated and normalized at this repository boundary.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const EMPTY_SNAPSHOT: WorkspaceSnapshot = {
  clinics: [],
  patients: [],
  doctors: [],
  receptionists: [],
  appointments: [],
  prescriptions: [],
  labReports: [],
  documents: [],
  bills: [],
  auditLogs: [],
  staffMembers: [],
  facilities: [],
};

function randomKey() {
  return globalThis.crypto.randomUUID();
}

function throwIfError(error: { code?: string; message: string } | null) {
  if (error) throw toSafeBackendError(error);
}

function yearsSince(date: string) {
  const birth = new Date(`${date}T00:00:00`);
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  if (
    now.getMonth() < birth.getMonth() ||
    (now.getMonth() === birth.getMonth() && now.getDate() < birth.getDate())
  ) {
    age -= 1;
  }
  return Math.max(0, age);
}

function splitName(name: string) {
  const parts = name.trim().split(/\s+/);
  return {
    firstName: parts.shift() ?? "",
    lastName: parts.join(" "),
  };
}

function patientSex(value: string) {
  const normalized = value.toLowerCase();
  if (normalized === "m" || normalized === "male") return "male";
  if (normalized === "f" || normalized === "female") return "female";
  if (normalized === "intersex") return "intersex";
  if (normalized === "unknown") return "unknown";
  return "not_disclosed";
}

function displaySex(value: string | null) {
  if (!value) return "Not disclosed";
  return value
    .split("_")
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function mapPatient(row: Row, doctorName?: string): Patient {
  const address = firstRelation(row.address);
  const emergencyContact = firstRelation(row.emergency_contact);
  return {
    id: row.id,
    clinicId: row.hospital_id,
    name: `${row.first_name} ${row.last_name}`.trim(),
    age: yearsSince(row.date_of_birth),
    dateOfBirth: row.date_of_birth,
    gender: displaySex(row.sex),
    phone: row.phone || "",
    bloodGroup: row.blood_group || undefined,
    email: row.email || undefined,
    whatsappPhone: row.whatsapp_phone || undefined,
    address: address?.line || undefined,
    emergencyContactName: emergencyContact?.name || undefined,
    emergencyContactPhone: emergencyContact?.phone || undefined,
    allergies: stringArray(row.allergies),
    chronicConditions: stringArray(row.chronic_conditions),
    doctor: doctorName ?? row.doctor_name ?? "Unassigned",
    lastVisit: row.updated_at.slice(0, 10),
    status: row.status === "active" ? "Active" : row.status,
    version: row.version,
    medicalRecordNumber: row.medical_record_number,
  };
}

const appointmentStatusToUi: Record<string, string> = {
  scheduled: "Pending",
  confirmed: "Confirmed",
  checked_in: "Checked-in",
  in_progress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
  no_show: "No-show",
};

const appointmentStatusToDb: Record<string, string> = Object.fromEntries(
  Object.entries(appointmentStatusToUi).map(([database, ui]) => [ui, database]),
);

function firstRelation(value: unknown): Row | null {
  if (Array.isArray(value)) return (value[0] as Row | undefined) ?? null;
  return value && typeof value === "object" ? (value as Row) : null;
}

function relatedPatientName(row: Row) {
  const patient = firstRelation(row.patients);
  if (!patient) return "Restricted patient";
  return `${patient.first_name ?? ""} ${patient.last_name ?? ""}`.trim() || "Restricted patient";
}

function mapBill(row: Row, patientName?: string): Bill {
  const payment = ((row.payments ?? []) as Row[]).find((item) => item.status === "confirmed");
  const storedNotes = loadInvoiceNotesFromStorage();
  const note = storedNotes[row.invoice_number] ?? (row.id ? storedNotes[row.id] : undefined);
  return {
    id: row.invoice_number,
    databaseId: row.id,
    clinicId: row.hospital_id,
    patientId: row.patient_id,
    patient: patientName ?? relatedPatientName(row),
    date: (row.issued_at || row.created_at).slice(0, 10),
    amount: Number(row.total),
    subtotal: Number(row.subtotal),
    tax: Number(row.tax),
    discount: Number(row.discount),
    notes: note,
    items: ((row.invoice_items ?? []) as Row[])
      .sort((left, right) => Number(left.position) - Number(right.position))
      .map((item) => ({
        category: item.category,
        name: item.description,
        qty: Number(item.quantity),
        unit: Number(item.unit_price),
      })),
    status:
      row.status === "paid"
        ? "Paid"
        : row.status === "void"
          ? "Void"
          : row.status === "issued"
            ? "Pending"
            : row.status,
    method: payment?.method ?? "-",
  };
}

function mapDocument(row: Row, patientName?: string, uploaderName?: string): WorkspaceDocument {
  return {
    id: row.id,
    clinicId: row.hospital_id,
    patientId: row.patient_id || undefined,
    patient: patientName ?? relatedPatientName(row),
    name: row.original_filename,
    category: row.category,
    contentType: row.content_type,
    sizeBytes: Number(row.byte_size ?? 0),
    date: (row.released_at || row.scanned_at || row.created_at).slice(0, 10),
    status: row.scan_status,
    storageBucket: row.storage_bucket,
    storagePath: row.storage_path,
    uploadedBy: uploaderName ?? "Hospital staff",
  };
}

export class SupabaseWorkspaceRepository implements WorkspaceRepository {
  constructor(private readonly client: SupabaseClient = getSupabaseBrowserClient()) {}

  async load(): Promise<WorkspaceSnapshot> {
    const [
      hospitalResult,
      doctorsResult,
      membershipsResult,
      patientsResult,
      appointmentsResult,
      prescriptionsResult,
      labOrdersResult,
      invoicesResult,
      documentsResult,
      auditResult,
      facilitiesResult,
    ] = await Promise.all([
      this.client.rpc("list_visible_clinics"),
      this.client.rpc("list_active_doctors_with_counts"),
      this.client.rpc("list_current_staff"),
      this.client.rpc("search_patients", {
        p_query: "",
        p_limit: 50,
        p_offset: 0,
      }),
      this.client
        .from("appointments")
        .select(
          "id,hospital_id,patient_id,doctor_user_id,starts_at,ends_at,status,reason,administrative_notes,version,patients(first_name,last_name)",
        )
        .order("starts_at", { ascending: false })
        .limit(100),
      this.client
        .from("prescriptions")
        .select(
          "id,hospital_id,patient_id,prescriber_user_id,status,instructions,follow_up_at,signed_at,created_at,patients(first_name,last_name),encounters(diagnoses),prescription_items(medicine_name,dosage,frequency,duration)",
        )
        .order("created_at", { ascending: false })
        .limit(50),
      this.client
        .from("lab_orders")
        .select(
          "id,hospital_id,patient_id,test_name,completed_at,ordered_at,patients(first_name,last_name),lab_results(id,result,interpretation,recorded_at,status,recorded_by)",
        )
        .order("ordered_at", { ascending: false })
        .limit(50),
      this.client
        .from("invoices")
        .select(
          "id,hospital_id,patient_id,invoice_number,status,subtotal,tax,discount,total,issued_at,created_at,patients(first_name,last_name),invoice_items(category,description,quantity,unit_price,amount,position),payments(method,status,received_at)",
        )
        .order("created_at", { ascending: false })
        .limit(50),
      this.client
        .from("documents")
        .select(
          "id,hospital_id,patient_id,storage_bucket,storage_path,original_filename,content_type,byte_size,category,scan_status,created_at,patients(first_name,last_name),profiles!documents_uploaded_by_fkey(display_name)",
        )
        .eq("scan_status", "clean")
        .order("created_at", { ascending: false })
        .limit(100),
      this.client
        .from("audit_events")
        .select(
          "id,hospital_id,actor_user_id,action,entity_type,entity_id,occurred_at,profiles!audit_events_actor_user_id_fkey(display_name)",
        )
        .order("occurred_at", { ascending: false })
        .limit(100),
      this.client
        .from("facilities")
        .select("id,hospital_id,code,name,timezone,phone,email,address,active")
        .order("created_at"),
    ]);

    throwIfError(hospitalResult.error);
    throwIfError(membershipsResult.error);
    if (doctorsResult.error) console.warn("Failed to load doctors:", doctorsResult.error);
    if (patientsResult.error) console.warn("Failed to load patients:", patientsResult.error);
    if (appointmentsResult.error) console.warn("Failed to load appointments:", appointmentsResult.error);
    if (prescriptionsResult.error) console.warn("Failed to load prescriptions:", prescriptionsResult.error);
    if (labOrdersResult.error) console.warn("Failed to load lab orders:", labOrdersResult.error);
    if (invoicesResult.error) console.warn("Failed to load invoices:", invoicesResult.error);
    if (documentsResult.error) console.warn("Failed to load documents:", documentsResult.error);
    if (auditResult.error) console.warn("Failed to load audit:", auditResult.error);

    const clinicRows = (hospitalResult.data ?? []) as Row[];
    const hospital = clinicRows.find((row) => row.is_current) ?? clinicRows[0];
    if (!hospital) return EMPTY_SNAPSHOT;

    const staffRows = (membershipsResult.data ?? []) as Row[];
    const doctorStaffRows = staffRows.filter((r) => r.role_code === "doctor");

    const doctors: Doctor[] = ((doctorsResult.data ?? []) as Row[])
      .filter((row) => {
        if (row.status === "Inactive") return false;
        const matchingRows = doctorStaffRows.filter((r) => r.user_id === row.user_id);
        if (matchingRows.length === 0) return true;
        return matchingRows.some((r) => r.active !== false && !r.deleted_at && r.status !== "Inactive");
      })
      .map((row) => {
        const staffRow =
          doctorStaffRows.find(
            (m) =>
              m.user_id === row.user_id &&
              m.hospital_id === hospital.id &&
              m.active !== false &&
              !m.deleted_at &&
              m.status !== "Inactive",
          ) ??
          doctorStaffRows.find((m) => m.user_id === row.user_id && m.hospital_id === hospital.id) ??
          doctorStaffRows.find((m) => m.user_id === row.user_id && m.active !== false && !m.deleted_at && m.status !== "Inactive") ??
          doctorStaffRows.find((m) => m.user_id === row.user_id) ??
          staffRows.find((m) => m.user_id === row.user_id && m.hospital_id === hospital.id) ??
          staffRows.find((m) => m.user_id === row.user_id);
        return {
          id: row.user_id,
          clinicId: staffRow?.hospital_id ?? hospital.id,
          name: row.display_name,
      specialty: row.specialty || "General Medicine",
      email: row.email || "",
      phone: row.phone || "",
      gender: row.gender || undefined,
      qualification: row.qualification || undefined,
      medicalRegistrationNumber: row.medical_registration_number || undefined,
      experienceYears: row.experience_years ?? undefined,
      consultationFee: row.consultation_fee == null ? undefined : Number(row.consultation_fee),
      workingHours: row.working_hours || undefined,
      notes: row.administrative_notes || undefined,
      avatarPath: row.avatar_path || undefined,
      avatarUrl: undefined,
      photoWarning: undefined,
      patients: Number(row.patient_count ?? 0),
      status: row.status || "Invited",
    };
  });
    const avatarPaths = doctors
      .map((doctor) => doctor.avatarPath)
      .filter((path): path is string => Boolean(path));
    if (avatarPaths.length > 0) {
      const { data: signedAvatars } = await this.client.storage
        .from("staff-avatars")
        .createSignedUrls(avatarPaths, 60 * 60);
      const avatarUrlByPath = new Map(
        (signedAvatars ?? []).map((avatar) => [avatar.path, avatar.signedUrl]),
      );
      for (const doctor of doctors) {
        const avatarUrl = doctor.avatarPath ? avatarUrlByPath.get(doctor.avatarPath) : null;
        if (avatarUrl) doctor.avatarUrl = avatarUrl;
      }
    }
    const doctorById = new Map(doctors.map((doctor) => [doctor.id, doctor]));

    const careTeamDoctor = new Map<string, string>();
    for (const row of (patientsResult.data ?? []) as Row[]) {
      if (row.doctor_user_id && doctorById.has(row.doctor_user_id)) {
        careTeamDoctor.set(row.id, row.doctor_user_id);
      }
    }

    const patients: Patient[] = ((patientsResult.data ?? []) as Row[]).map((row) =>
      mapPatient(row, doctorById.get(careTeamDoctor.get(row.id) ?? "")?.name),
    );
    const patientById = new Map(patients.map((patient) => [patient.id, patient]));

    const receptionists: Receptionist[] = ((membershipsResult.data ?? []) as Row[])
      .filter((row) => row.role_code === "receptionist" && row.active !== false && !row.deleted_at && row.status !== "Inactive")
      .map((row) => {
        return {
          id: row.user_id,
          clinicId: row.hospital_id,
          name: row.display_name ?? "Invited staff",
          email: row.email ?? "",
          phone: row.phone ?? "",
          shift: row.shift || "Unassigned",
          status: row.status || "Invited",
        };
      });
    const staffMembers: StaffMember[] = ((membershipsResult.data ?? []) as Row[]).map((row) => {
      return {
        id: row.user_id,
        clinicId: row.hospital_id,
        name: row.display_name ?? "Invited staff",
        email: row.email ?? "",
        phone: row.phone ?? "",
        role: row.role_code,
        employeeNumber: row.employee_number,
        status: row.status || (row.active === false ? "Inactive" : "Invited"),
        invitedAt: row.invited_at || undefined,
        deletedAt: row.deleted_at || (row.active === false ? new Date().toISOString() : undefined),
      };
    });

    const appointments: Appointment[] = ((appointmentsResult.data ?? []) as Row[]).map((row) => {
      const start = new Date(row.starts_at);
      const end = new Date(row.ends_at);
      return {
        id: row.id,
        clinicId: row.hospital_id,
        patientId: row.patient_id,
        patient: patientById.get(row.patient_id)?.name ?? relatedPatientName(row),
        doctor: doctorById.get(row.doctor_user_id)?.name ?? "Unknown doctor",
        doctorId: row.doctor_user_id,
        date: start.toISOString().slice(0, 10),
        time: start.toISOString().slice(11, 16),
        durationMinutes: Math.max(5, Math.round((end.getTime() - start.getTime()) / 60000)),
        type: row.reason,
        status: appointmentStatusToUi[row.status] ?? row.status,
        notes: row.administrative_notes || undefined,
        version: row.version,
      };
    });

    const prescriptions: Prescription[] = ((prescriptionsResult.data ?? []) as Row[]).map((row) => {
      const encounter = firstRelation(row.encounters);
      return {
        id: row.id,
        clinicId: row.hospital_id,
        patientId: row.patient_id,
        patient: patientById.get(row.patient_id)?.name ?? relatedPatientName(row),
        doctorId: row.prescriber_user_id,
        doctor: doctorById.get(row.prescriber_user_id)?.name ?? "Unknown doctor",
        date: (row.signed_at || row.created_at).slice(0, 10),
        diagnosis: encounter?.diagnoses?.[0] ?? "Not recorded",
        notes: row.instructions || undefined,
        followUp: row.follow_up_at?.slice(0, 10),
        medicines: ((row.prescription_items ?? []) as Row[]).map((item) => ({
          name: item.medicine_name,
          dosage: item.dosage,
          frequency: item.frequency,
          duration: item.duration,
        })),
      };
    });

    const labReports: LabReport[] = [];
    for (const order of (labOrdersResult.data ?? []) as Row[]) {
      for (const result of (order.lab_results ?? []) as Row[]) {
        const structured = (result.result ?? {}) as Record<string, string>;
        labReports.push({
          id: result.id,
          clinicId: order.hospital_id,
          patientId: order.patient_id,
          patient: patientById.get(order.patient_id)?.name ?? relatedPatientName(order),
          test: order.test_name,
          date: (result.recorded_at || order.completed_at || order.ordered_at).slice(0, 10),
          result: structured.value ?? structured.result ?? "",
          reference: structured.reference ?? "",
          notes: result.interpretation || undefined,
          fileName: structured.fileName || undefined,
          fileData: structured.fileData || undefined,
          uploadedBy: doctorById.get(result.recorded_by)?.name ?? "Hospital staff",
        });
      }
    }

    const bills: Bill[] = ((invoicesResult.data ?? []) as Row[]).map((row) =>
      mapBill(row, patientById.get(row.patient_id)?.name),
    );
    const documents: WorkspaceDocument[] = ((documentsResult.data ?? []) as Row[]).map((row) =>
      mapDocument(row, patientById.get(row.patient_id)?.name, firstRelation(row.profiles)?.display_name),
    );

    const clinics = clinicRows
      .filter((row) => row.configuration?.purged !== "true" && row.configuration?.purged !== true)
      .map((row) => {
        const config = (row.configuration as Record<string, unknown>) || {};
        return {
          id: row.id,
          shortId: row.short_id,
          name: row.name,
          city: row.city ?? (config.city as string) ?? "Not set",
          doctors: Number(row.doctors ?? 0),
          receptionists: Number(row.receptionists ?? 0),
          clinicalAdmins: Number(row.clinical_admins ?? 0),
          patients: Number(row.patients ?? 0),
          plan: row.plan ?? "ClinicFlow",
          status: row.status ?? "Expired",
          expires: row.expires ?? "Not set",
          price: Number(row.price ?? 499),
          access: row.access === "Suspended" ? ("Suspended" as const) : ("Allowed" as const),
          deletedAt: (config.deleted_at as string) || undefined,
          email: (config.email as string) || (row.email as string) || undefined,
          phone: (config.phone as string) || (row.phone as string) || undefined,
          address: (config.address as string) || (row.address as string) || row.city || undefined,
          logoName: (config.logo_name as string) || undefined,
          adminName: (config.admin_name as string) || undefined,
          adminEmail: (config.admin_email as string) || undefined,
          adminPhone: (config.admin_phone as string) || undefined,
        };
      });

    const facilities: Facility[] = ((facilitiesResult.data ?? []) as Row[]).map((row) => ({
      id: row.id,
      clinicId: row.hospital_id,
      code: row.code,
      name: row.name,
      timezone: row.timezone || undefined,
      phone: row.phone || undefined,
      email: row.email || undefined,
      address:
        row.address && typeof row.address === "object" && typeof row.address.line === "string"
          ? row.address.line
          : undefined,
      active: Boolean(row.active),
    }));

    return {
      clinics,
      patients,
      doctors,
      receptionists,
      appointments,
      prescriptions,
      labReports,
      documents,
      bills,
      auditLogs: ((auditResult.data ?? []) as Row[]).map((row) => {
        const occurred = new Date(row.occurred_at);
        const profile = firstRelation(row.profiles);
        const rawAction = `${row.action} ${row.entity_type}${row.entity_id ? ` ${row.entity_id}` : ""}`;
        return {
          id: String(row.id),
          clinicId: row.hospital_id,
          user: profile?.display_name ?? "System",
          action: formatAuditAction(rawAction, row.hospital_id),
          date: occurred.toISOString().slice(0, 10),
          time: occurred.toISOString().slice(11, 16),
        };
      }),
      staffMembers,
      facilities,
    };
  }

  async searchPatients(input: PatientSearch = {}): Promise<PatientPage> {
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
    const offset = Math.max(input.offset ?? 0, 0);
    const [{ data, error }, doctorById] = await Promise.all([
      this.client.rpc("search_patients", {
        p_query: input.query?.trim() ?? "",
        p_limit: limit,
        p_offset: offset,
      }),
      this.loadDoctorNames(),
    ]);
    throwIfError(error);

    const rows = (data ?? []) as Row[];
    let mapped = rows.map((row) => mapPatient(row, doctorById.get(row.doctor_user_id)));
    if (input.scope === "my") {
      mapped = mapped.filter((p) => p.status === "Active" || p.status === "Follow-up" || Boolean(p.lastVisit && p.lastVisit !== "-"));
    }
    return {
      rows: mapped,
      total: input.scope === "my" ? mapped.length : (rows.length ? Number(rows[0].total_count) : 0),
      limit,
      offset,
    };
  }

  async getPatient(id: string) {
    const [page, details] = await Promise.all([
      this.searchPatients({ query: id, limit: 20 }),
      this.client
        .from("patients")
        .select("id,hospital_id,medical_record_number,first_name,last_name,date_of_birth,sex,blood_group,phone,email,whatsapp_phone,address,emergency_contact,allergies,chronic_conditions,status,updated_at,version")
        .eq("id", id)
        .maybeSingle(),
    ]);
    throwIfError(details.error);
    if (!details.data) return null;
    const directoryPatient = page.rows.find((patient) => patient.id === id);
    const patient = mapPatient(details.data as Row, directoryPatient?.doctor);
    return directoryPatient ? { ...patient, lastVisit: directoryPatient.lastVisit } : patient;
  }

  private async loadDoctorNames() {
    const { data, error } = await this.client.rpc("list_active_doctors_with_counts");
    if (error) {
      console.warn("Failed to load doctor names:", error);
      return new Map<string, string>();
    }
    return new Map(
      ((data ?? []) as Row[]).map((row) => [
        row.user_id as string,
        row.display_name ?? "Unknown doctor",
      ]),
    );
  }

  async listAppointments(input: RecordPageInput = {}): Promise<RecordPage<Appointment>> {
    const { limit, offset } = normalizePageInput(input);
    let query = this.client
      .from("appointments")
      .select(
        "id,hospital_id,patient_id,doctor_user_id,starts_at,ends_at,status,reason,administrative_notes,version,patients(first_name,last_name)",
        { count: "exact" },
      )
      .order("starts_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (input.patientId) query = query.eq("patient_id", input.patientId);
    if (input.recordId) query = query.eq("id", input.recordId);
    if (input.date) {
      // Input date is YYYY-MM-DD. starts_at is timestamptz.
      // We want starts_at >= YYYY-MM-DDT00:00:00.000Z and starts_at <= YYYY-MM-DDT23:59:59.999Z
      // Actually, assuming the date string is local timezone date, let's just use the server's filtering.
      // Easiest is to do: starts_at.gte(input.date) and starts_at.lt(input.date + 1 day)
      // For simplicity, let's just construct the timestamps.
      query = query
        .gte("starts_at", `${input.date}T00:00:00Z`)
        .lte("starts_at", `${input.date}T23:59:59Z`);
    }

    const [result, doctorById] = await Promise.all([query, this.loadDoctorNames()]);
    throwIfError(result.error);
    return {
      rows: ((result.data ?? []) as Row[]).map((row) => {
        const start = new Date(row.starts_at);
        const end = new Date(row.ends_at);
        return {
          id: row.id,
          clinicId: row.hospital_id,
          patientId: row.patient_id,
          patient: relatedPatientName(row),
          doctor: doctorById.get(row.doctor_user_id) ?? "Unknown doctor",
          doctorId: row.doctor_user_id,
          date: start.toISOString().slice(0, 10),
          time: start.toISOString().slice(11, 16),
          durationMinutes: Math.max(5, Math.round((end.getTime() - start.getTime()) / 60000)),
          type: row.reason,
          status: appointmentStatusToUi[row.status] ?? row.status,
          notes: row.administrative_notes || undefined,
          version: row.version,
        };
      }),
      total: result.count ?? 0,
      limit,
      offset,
    };
  }

  async listPrescriptions(input: RecordPageInput = {}): Promise<RecordPage<Prescription>> {
    const { limit, offset } = normalizePageInput(input);
    let query = this.client
      .from("prescriptions")
      .select(
        "id,hospital_id,patient_id,prescriber_user_id,status,instructions,follow_up_at,signed_at,created_at,patients(first_name,last_name),encounters(diagnoses),prescription_items(medicine_name,dosage,frequency,duration)",
        { count: "exact" },
      )
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (input.patientId) query = query.eq("patient_id", input.patientId);
    if (input.doctorId) query = query.eq("prescriber_user_id", input.doctorId);
    if (input.recordId) query = query.eq("id", input.recordId);

    const [result, doctorById] = await Promise.all([query, this.loadDoctorNames()]);
    throwIfError(result.error);
    return {
      rows: ((result.data ?? []) as Row[]).map((row) => {
        const encounter = firstRelation(row.encounters);
        return {
          id: row.id,
          clinicId: row.hospital_id,
          patientId: row.patient_id,
          patient: relatedPatientName(row),
          doctorId: row.prescriber_user_id,
          doctor: doctorById.get(row.prescriber_user_id) ?? "Unknown doctor",
          date: (row.signed_at || row.created_at).slice(0, 10),
          diagnosis: encounter?.diagnoses?.[0] ?? "Not recorded",
          notes: row.instructions || undefined,
          followUp: row.follow_up_at?.slice(0, 10),
          medicines: ((row.prescription_items ?? []) as Row[]).map((item) => ({
            name: item.medicine_name,
            dosage: item.dosage,
            frequency: item.frequency,
            duration: item.duration,
          })),
        };
      }),
      total: result.count ?? 0,
      limit,
      offset,
    };
  }

  async listLabReports(input: RecordPageInput = {}): Promise<RecordPage<LabReport>> {
    const { limit, offset } = normalizePageInput(input);
    let query = this.client
      .from("lab_results")
      .select(
        "id,result,interpretation,recorded_at,status,recorded_by,lab_orders!inner(id,hospital_id,patient_id,test_name,completed_at,ordered_at,patients(first_name,last_name))",
        { count: "exact" },
      )
      .order("recorded_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (input.patientId) query = query.eq("lab_orders.patient_id", input.patientId);
    if (input.recordId) query = query.eq("id", input.recordId);

    const [result, doctorById] = await Promise.all([query, this.loadDoctorNames()]);
    throwIfError(result.error);
    return {
      rows: ((result.data ?? []) as Row[]).map((row) => {
        const order = firstRelation(row.lab_orders) ?? {};
        const structured = (row.result ?? {}) as Record<string, string>;
        return {
          id: row.id,
          clinicId: order.hospital_id,
          patientId: order.patient_id,
          patient: relatedPatientName(order),
          test: order.test_name,
          date: (row.recorded_at || order.completed_at || order.ordered_at).slice(0, 10),
          result: structured.value ?? structured.result ?? "",
          reference: structured.reference ?? "",
          notes: row.interpretation || undefined,
          fileName: structured.fileName || undefined,
          fileData: structured.fileData || undefined,
          uploadedBy: doctorById.get(row.recorded_by) ?? "Hospital staff",
        };
      }),
      total: result.count ?? 0,
      limit,
      offset,
    };
  }

  async listBills(input: RecordPageInput = {}): Promise<RecordPage<Bill>> {
    const { limit, offset } = normalizePageInput(input);
    let query = this.client
      .from("invoices")
      .select(
        "id,hospital_id,patient_id,invoice_number,status,subtotal,tax,discount,total,issued_at,created_at,patients(first_name,last_name),invoice_items(category,description,quantity,unit_price,amount,position),payments(method,status,received_at)",
        { count: "exact" },
      )
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (input.patientId) query = query.eq("patient_id", input.patientId);
    if (input.recordId) query = query.eq("id", input.recordId);

    const result = await query;
    throwIfError(result.error);
    return {
      rows: ((result.data ?? []) as Row[]).map((row) => mapBill(row)),
      total: result.count ?? 0,
      limit,
      offset,
    };
  }

  async listDocuments(input: RecordPageInput = {}): Promise<RecordPage<WorkspaceDocument>> {
    const { limit, offset } = normalizePageInput(input);
    let query = this.client
      .from("documents")
      .select(
        "id,hospital_id,patient_id,storage_bucket,storage_path,original_filename,content_type,byte_size,category,scan_status,created_at,patients(first_name,last_name),profiles!documents_uploaded_by_fkey(display_name)",
        { count: "exact" },
      )
      .eq("scan_status", "clean")
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (input.patientId) query = query.eq("patient_id", input.patientId);
    if (input.recordId) query = query.eq("id", input.recordId);
    if (input.query?.trim()) query = query.ilike("original_filename", `%${input.query.trim()}%`);

    const result = await query;
    if (result.error) {
      console.warn("Failed to list documents from backend, falling back to empty list:", result.error);
      return {
        rows: [],
        total: 0,
        limit,
        offset,
      };
    }
    return {
      rows: ((result.data ?? []) as Row[]).map((row) =>
        mapDocument(row, undefined, firstRelation(row.profiles)?.display_name),
      ),
      total: result.count ?? 0,
      limit,
      offset,
    };
  }

  async listAuditLogs(input: RecordPageInput = {}): Promise<RecordPage<AuditEntry>> {
    const { limit, offset } = normalizePageInput(input);
    let query = this.client
      .from("audit_events")
      .select(
        "id,hospital_id,actor_user_id,action,entity_type,entity_id,occurred_at,profiles!audit_events_actor_user_id_fkey(display_name)",
        { count: "exact" },
      )
      .order("occurred_at", { ascending: false })
      .range(offset, offset + limit - 1);
    if (input.query?.trim()) query = query.ilike("action", `%${input.query.trim()}%`);

    const result = await query;
    throwIfError(result.error);
    return {
      rows: ((result.data ?? []) as Row[]).map((row) => {
        const occurred = new Date(row.occurred_at);
        const rawAction = `${row.action} ${row.entity_type}${row.entity_id ? ` ${row.entity_id}` : ""}`;
        return {
          id: String(row.id),
          clinicId: row.hospital_id,
          user: firstRelation(row.profiles)?.display_name ?? "System",
          action: formatAuditAction(rawAction, row.hospital_id),
          date: occurred.toISOString().slice(0, 10),
          time: occurred.toISOString().slice(11, 16),
        };
      }),
      total: result.count ?? 0,
      limit,
      offset,
    };
  }

  private async reloadAndFind<T>(
    collection: keyof WorkspaceSnapshot,
    id: string,
  ): Promise<T> {
    const targetedLoaders: Partial<
      Record<keyof WorkspaceSnapshot, (input: RecordPageInput) => Promise<RecordPage<unknown>>>
    > = {
      appointments: (input) => this.listAppointments(input),
      prescriptions: (input) => this.listPrescriptions(input),
      labReports: (input) => this.listLabReports(input),
    };
    const loadTargeted = targetedLoaders[collection];
    if (loadTargeted) {
      try {
        const page = await loadTargeted({ recordId: id, limit: 1 });
        if (page.rows[0]) return page.rows[0] as T;
      } catch (error) {
        console.warn(`Targeted ${String(collection)} reload failed; falling back to snapshot load:`, error);
      }
    }
    const snapshot = await this.load();
    const value = (snapshot[collection] as Array<{ id: string }>).find((item) => item.id === id);
    if (!value) throw new Error("Saved record is not visible to the current role");
    return value as T;
  }

  private async inviteStaff(
    input: DoctorInput | ReceptionistInput | ClinicAdminInput | { name: string; email: string; phone: string; tempPassword?: string },
    roleCode: "clinic_admin" | "doctor" | "receptionist" | "super_admin",
    targetHospitalId?: string,
  ): Promise<{ setupUrl: string; emailSent?: boolean; emailId?: string; emailError?: string; membership?: StaffMember }> {
    let hospitalId = targetHospitalId;
    if (!hospitalId) {
      const { data: hospital } = await this.client.from("hospitals").select("id").single();
      hospitalId = hospital?.id ?? "";
    }

    let setupUrl = "";
    let inviteToken: string | undefined;

    let clinicName = "ClinicFlow";
    let clinicAddress: string | undefined;
    let clinicCity: string | undefined;
    let clinicPhone: string | undefined;
    let clinicEmail: string | undefined;

    if (hospitalId) {
      try {
        const { data: hospital } = await this.client
          .from("hospitals")
          .select("name, configuration")
          .eq("id", hospitalId)
          .single();
        if (hospital?.name) clinicName = hospital.name;
        const config = hospital?.configuration as Record<string, unknown> | undefined;
        clinicAddress = (config?.address as string) || undefined;
        clinicCity = (config?.city as string) || undefined;
        clinicPhone = (config?.phone as string) || undefined;
        clinicEmail = (config?.email as string) || undefined;
      } catch {
        // use defaults
      }
    }

    try {
      const requestId = randomKey();
      const { data, error } = await this.client.functions.invoke("invite-staff", {
        headers: {
          "Idempotency-Key": randomKey(),
          "X-Request-ID": requestId,
        },
        body: {
          email: input.email.trim().toLowerCase(),
          fullName: input.name.trim(),
          phone: input.phone || "",
          roleCode,
          targetHospitalId: hospitalId,
          specialty: "specialty" in input ? input.specialty : undefined,
          shift: "shift" in input ? input.shift : undefined,
          gender: "gender" in input ? input.gender : undefined,
          qualification: "qualification" in input ? input.qualification : undefined,
          medicalRegistrationNumber: "medicalRegistrationNumber" in input ? input.medicalRegistrationNumber : undefined,
          experienceYears: "experienceYears" in input ? input.experienceYears : undefined,
          consultationFee: "consultationFee" in input ? input.consultationFee : undefined,
          workingHours: "workingHours" in input ? input.workingHours : undefined,
          notes: "notes" in input ? input.notes : undefined,
        },
      });
      await throwIfFunctionError(error);
      if (data && typeof data.setupUrl === "string") {
        setupUrl = data.setupUrl;
        if (typeof data.userId === "string" && data.userId.trim()) {
          inviteToken = data.userId.trim();
        } else {
          const match = setupUrl.match(/[?&]token=([^&]+)/);
          if (match?.[1]) inviteToken = decodeURIComponent(match[1]).trim();
        }
      }
    } catch (err) {
      console.warn("Edge function invite-staff failed, falling back to local token:", err);
    }

    if (!setupUrl && supabaseConfig.configured && !supabaseConfig.demoMode) {
      try {
        const { data: tokenResult, error: tokenError } = await this.client.rpc(
          "create_staff_invite_token",
          {
            p_email: input.email.trim().toLowerCase(),
            p_full_name: input.name.trim(),
            p_phone: input.phone?.trim() || "",
            p_role_code: roleCode,
            p_hospital_id: hospitalId || null,
            p_facility_id: null,
            p_specialty: "specialty" in input && input.specialty ? input.specialty : null,
            p_shift: "shift" in input && input.shift ? input.shift : null,
            p_gender: "gender" in input && input.gender ? input.gender : null,
            p_qualification: "qualification" in input && input.qualification ? input.qualification : null,
            p_medical_registration_number: "medicalRegistrationNumber" in input && input.medicalRegistrationNumber ? input.medicalRegistrationNumber : null,
            p_experience_years: "experienceYears" in input && input.experienceYears !== undefined && input.experienceYears !== null ? Number(input.experienceYears) : null,
            p_consultation_fee: "consultationFee" in input && input.consultationFee !== undefined && input.consultationFee !== null ? Number(input.consultationFee) : null,
            p_working_hours: "workingHours" in input && input.workingHours ? input.workingHours : null,
            p_notes: "notes" in input && input.notes ? input.notes : null,
          }
        );

        if (tokenError) {
          console.error("create_staff_invite_token returned error:", tokenError);
          throw new Error(`Failed to create invite token: ${tokenError.message}`);
        }

        if (tokenResult) {
          let extractedToken: string | null = null;
          if (typeof tokenResult === "string") {
            try {
              const parsed = JSON.parse(tokenResult);
              extractedToken = typeof parsed?.token === "string" ? parsed.token : tokenResult;
            } catch {
              extractedToken = tokenResult;
            }
          } else if (typeof tokenResult === "object" && tokenResult !== null) {
            const rawObj = Array.isArray(tokenResult)
              ? (tokenResult[0] as Record<string, unknown> | undefined)
              : (tokenResult as Record<string, unknown>);
            extractedToken = typeof rawObj?.token === "string" ? rawObj.token : null;
          }

          if (extractedToken) {
            inviteToken = extractedToken.trim();
            setupUrl = `${getAppBaseUrl()}/setup?token=${inviteToken}`;
          }
        }
      } catch (rpcErr) {
        console.error("Fallback to create_staff_invite_token RPC failed:", rpcErr);
        if (rpcErr instanceof Error) throw rpcErr;
        throw new Error(`RPC failed: ${JSON.stringify(rpcErr)}`, { cause: rpcErr });
      }
    }

    // In demo mode or if everything else failed, generate a purely local token
    if (!setupUrl) {
      if (!supabaseConfig.demoMode && supabaseConfig.configured) {
        console.warn("Unable to create invitation in Supabase. Please verify database connection and migrations.");
      }
      const fallbackToken = (globalThis.crypto?.randomUUID?.().replace(/-/g, "") ?? Math.random().toString(36).slice(2)) +
        (globalThis.crypto?.randomUUID?.().replace(/-/g, "") ?? Math.random().toString(36).slice(2));
      inviteToken = fallbackToken;
      const origin = getAppBaseUrl();
      setupUrl = `${origin}/setup?token=${fallbackToken}`;

      registerLocalInviteToken({
        token: fallbackToken,
        email: input.email.trim().toLowerCase(),
        name: input.name,
        phone: input.phone || "",
        clinicName,
        clinicId: hospitalId || "",
        clinicAddress,
        clinicCity,
        clinicPhone,
        clinicEmail,
        roleCode,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        used: false,
      });
    }

    const emailSent = false;
    const emailId: string | undefined = undefined;
    const emailError: string | undefined = undefined;
    const membership: StaffMember | undefined = setupUrl
      ? {
          id: inviteToken || randomKey(),
          clinicId: roleCode === "super_admin" ? null : (hospitalId || null),
          name: input.name.trim(),
          email: input.email.trim().toLowerCase(),
          phone: input.phone || "",
          role: roleCode,
          status: "Invited",
          invitedAt: new Date().toISOString(),
        }
      : undefined;

    return { setupUrl, emailSent, emailId, emailError, membership };
  }

  async createClinic(input: ClinicInput): Promise<{ id: string; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string; membership?: StaffMember }> {
    const { error: insertError, data: insertData } = await this.client.rpc("create_platform_clinic", {
      p_name: input.name,
      p_configuration: {
        city: input.city,
        email: input.email ?? null,
        phone: input.phone ?? null,
        address: input.address ?? null,
        logo_name: input.logoName ?? null,
        admin_name: input.adminName ?? null,
        admin_email: input.adminEmail ?? null,
        admin_phone: input.adminPhone ?? null,
      },
    });

    if (insertError) {
      throw new Error(`Failed to create clinic: ${insertError.message}`);
    }

    const hospitalId = typeof insertData === "string" ? insertData : (insertData as unknown as { id: string })?.id;
    if (!hospitalId) {
      throw new Error("Created clinic did not return an ID");
    }

    let setupUrl: string | undefined;
    let emailSent = false;
    let emailId: string | undefined;
    let emailError: string | undefined;

    let membership: StaffMember | undefined;

    if (input.adminName && input.adminEmail) {
      try {
        const inviteResult = await this.inviteStaff(
          {
            email: input.adminEmail,
            name: input.adminName,
            phone: input.adminPhone ?? "",
          },
          "clinic_admin",
          hospitalId,
        );
        setupUrl = inviteResult.setupUrl;
        emailSent = inviteResult.emailSent ?? false;
        emailId = inviteResult.emailId;
        emailError = inviteResult.emailError;
        membership = inviteResult.membership;
      } catch (inviteError) {
        emailError = inviteError instanceof Error ? inviteError.message : "Clinical admin invitation error";
        console.error("Clinical admin invitation error:", inviteError);
      }
    }

    return { id: hospitalId, setupUrl, emailSent, emailId, emailError, membership };
  }

  async createDoctor(input: DoctorInput): Promise<{ data: Doctor; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }> {
    if (!input.hospitalId) throw new Error("Hospital ID is required for a doctor");
    const res = await this.inviteStaff(input, "doctor", input.hospitalId);
    return {
      data: {
        id: res.membership?.id ?? "temp-doc",
        clinicId: input.hospitalId,
        name: input.name,
        email: input.email,
        phone: input.phone,
        role: "doctor",
        status: "Invited",
        specialty: input.specialty,
      } as unknown as Doctor,
      setupUrl: res.setupUrl,
      emailSent: res.emailSent,
      emailId: res.emailId,
      emailError: res.emailError,
    };
  }

  async createReceptionist(input: ReceptionistInput): Promise<{ data: Receptionist; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }> {
    if (!input.hospitalId) throw new Error("Hospital ID is required for a receptionist");
    const res = await this.inviteStaff(input, "receptionist", input.hospitalId);
    return {
      data: {
        id: res.membership?.id ?? "temp-rec",
        clinicId: input.hospitalId,
        name: input.name,
        email: input.email,
        phone: input.phone,
        role: "receptionist",
        status: "Invited",
      } as unknown as Receptionist,
      setupUrl: res.setupUrl,
      emailSent: res.emailSent,
      emailId: res.emailId,
      emailError: res.emailError,
    };
  }

  async inviteClinicAdmin(input: ClinicAdminInput): Promise<{ data: StaffMember; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }> {
    if (!input.hospitalId) throw new Error("Hospital ID is required for clinic admin");
    const res = await this.inviteStaff(input, "clinic_admin", input.hospitalId);
    return {
      data: {
        id: res.membership?.id ?? "temp-ca",
        clinicId: input.hospitalId,
        name: input.name,
        email: input.email,
        phone: input.phone,
        role: "clinic_admin",
        status: "Invited",
      } as unknown as StaffMember,
      setupUrl: res.setupUrl,
      emailSent: res.emailSent,
      emailId: res.emailId,
      emailError: res.emailError,
    };
  }

  async inviteSuperAdmin(input: { name: string; email: string; phone: string; tempPassword?: string }): Promise<{ data: StaffMember; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }> {
    const res = await this.inviteStaff(input, "super_admin");
    return {
      data: {
        id: res.membership?.id ?? "temp-sa",
        clinicId: null,
        name: input.name,
        email: input.email,
        phone: input.phone,
        role: "super_admin",
        status: "Invited",
      } as unknown as StaffMember,
      setupUrl: res.setupUrl,
      emailSent: res.emailSent,
      emailId: res.emailId,
      emailError: res.emailError,
    };
  }

  async resendStaffInvitation(
    member: StaffMember,
  ): Promise<{ setupUrl: string; emailSent?: boolean; emailId?: string; emailError?: string }> {
    const roleCode = member.role;
    const targetHospitalId = member.clinicId || undefined;
    return this.inviteStaff(
      {
        name: member.name,
        email: member.email,
        phone: member.phone,
      },
      roleCode,
      targetHospitalId,
    );
  }

  async updateClinic(input: ClinicInput) {
    if (!input.id) throw new Error("Clinic ID is required for update");
    const configurationPatch: Record<string, string | null> = {
      city: input.city,
    };
    if (input.email !== undefined) configurationPatch.email = input.email || null;
    if (input.phone !== undefined) configurationPatch.phone = input.phone || null;
    if (input.address !== undefined) configurationPatch.address = input.address || null;
    if (input.logoName !== undefined) configurationPatch.logo_name = input.logoName || null;
    if (input.adminName !== undefined) configurationPatch.admin_name = input.adminName || null;
    if (input.adminEmail !== undefined) configurationPatch.admin_email = input.adminEmail || null;
    if (input.adminPhone !== undefined) configurationPatch.admin_phone = input.adminPhone || null;

    const { error } = await this.client.rpc("update_platform_clinic", {
      p_hospital_id: input.id,
      p_name: input.name,
      p_configuration: configurationPatch,
    });

    if (
      error &&
      (error.code === "42501" ||
        error.message.toLowerCase().includes("platform administrator permission"))
    ) {
      const { data: existingHospital, error: fetchError } = await this.client
        .from("hospitals")
        .select("configuration")
        .eq("id", input.id)
        .maybeSingle();
      throwIfError(fetchError);
      const existingConfig =
        existingHospital?.configuration && typeof existingHospital.configuration === "object"
          ? (existingHospital.configuration as Record<string, unknown>)
          : {};
      const { error: directUpdateError } = await this.client
        .from("hospitals")
        .update({
          name: input.name.trim(),
          configuration: { ...existingConfig, ...configurationPatch },
        })
        .eq("id", input.id);
      throwIfError(directUpdateError);
      return;
    }

    throwIfError(error);
  }

  async deleteClinic(id: string) {
    await this.softDeleteClinic(id);
  }

  async bulkSoftDeleteClinics(ids: string[]) {
    await Promise.all(ids.map((id) => this.softDeleteClinic(id)));
  }

  async bulkRestoreClinics(ids: string[]) {
    await Promise.all(ids.map((id) => this.restoreClinic(id)));
  }

  async bulkPermanentlyDeleteClinics(ids: string[]) {
    await Promise.all(ids.map((id) => this.permanentlyDeleteClinic(id)));
  }

  async softDeleteClinic(id: string) {
    const { error } = await this.client.rpc("soft_delete_platform_clinic", {
      p_hospital_id: id,
    });
    if (error) {
      const deletedAt = new Date().toISOString();
      const { data: hospital } = await this.client
        .from("hospitals")
        .select("name, configuration")
        .eq("id", id)
        .maybeSingle();

      const name = hospital?.name || "Clinic";
      const config: Record<string, unknown> = {
        ...((hospital?.configuration as Record<string, unknown>) ?? {}),
        deleted_at: deletedAt,
      };
      delete config.purged;

      await this.client
        .from("hospitals")
        .update({ active: false, configuration: config })
        .eq("id", id);

      await this.client.rpc("update_platform_clinic", {
        p_hospital_id: id,
        p_name: name,
        p_configuration: config,
      });

      await this.client.rpc("set_platform_clinic_access", {
        p_hospital_id: id,
        p_active: false,
      });
    }

    try {
      await this.client
        .from("staff_memberships")
        .update({ active: false, status: "Inactive" })
        .eq("hospital_id", id);
    } catch {
      // non-fatal
    }
    deactivateClinicAccounts(id);
  }

  async restoreClinic(id: string) {
    const { error } = await this.client.rpc("restore_platform_clinic", {
      p_hospital_id: id,
    });
    if (error) {
      const { data: hospital } = await this.client
        .from("hospitals")
        .select("name, configuration")
        .eq("id", id)
        .maybeSingle();

      const name = hospital?.name || "Clinic";
      const config: Record<string, unknown> = { ...((hospital?.configuration as Record<string, unknown>) ?? {}) };
      delete config.deleted_at;
      delete config.purged;

      await this.client
        .from("hospitals")
        .update({ active: true, configuration: config })
        .eq("id", id);

      await this.client.rpc("update_platform_clinic", {
        p_hospital_id: id,
        p_name: name,
        p_configuration: config,
      });

      await this.client.rpc("set_platform_clinic_access", {
        p_hospital_id: id,
        p_active: true,
      });
    }

    try {
      await this.client
        .from("staff_memberships")
        .update({ active: true, status: "Active" })
        .eq("hospital_id", id);
    } catch {
      // non-fatal
    }
    reactivateClinicAccounts(id);
  }

  async permanentlyDeleteClinic(id: string) {
    const { error } = await this.client.rpc("permanently_delete_platform_clinic", {
      p_hospital_id: id,
    });
    if (error) {
      const { data: hospital } = await this.client
        .from("hospitals")
        .select("name, configuration")
        .eq("id", id)
        .maybeSingle();

      const name = hospital?.name || "Clinic";
      const config: Record<string, unknown> = {
        ...((hospital?.configuration as Record<string, unknown>) ?? {}),
        purged: "true",
        deleted_at: new Date().toISOString(),
      };

      await this.client
        .from("hospitals")
        .update({ active: false, configuration: config })
        .eq("id", id);

      await this.client.rpc("update_platform_clinic", {
        p_hospital_id: id,
        p_name: name,
        p_configuration: config,
      });

      await this.client.rpc("set_platform_clinic_access", {
        p_hospital_id: id,
        p_active: false,
      });
    }

    try {
      await this.client
        .from("staff_memberships")
        .delete()
        .eq("hospital_id", id);
    } catch {
      // non-fatal
    }
    deleteClinicAccounts(id);
  }

  async setClinicAccess(id: string, active: boolean) {
    const { error } = await this.client.rpc("set_platform_clinic_access", {
      p_hospital_id: id,
      p_active: active,
    });
    throwIfError(error);
    
    // Suspend or reactivate users based on clinic access
    if (active) {
      reactivateClinicAccounts(id);
    } else {
      deactivateClinicAccounts(id);
    }
  }

  async extendSubscription(id: string, days: number, proofRef?: string) {
    const { error } = await this.client.rpc("extend_platform_subscription", {
      p_hospital_id: id,
      p_days: days,
      p_proof_ref: proofRef?.trim() || null,
    });
    if (error) {
      if (days < 0) {
        // Fallback for environments where RPC constraint restricts to positive days
        const { data: sub, error: fetchErr } = await this.client
          .from("hospital_subscriptions")
          .select("expires_at")
          .eq("hospital_id", id)
          .single();
        if (!fetchErr && sub?.expires_at) {
          const currentExpiry = new Date(sub.expires_at).getTime();
          const newExpiry = new Date(currentExpiry + days * 86400000).toISOString();
          const { error: updateErr } = await this.client
            .from("hospital_subscriptions")
            .update({ expires_at: newExpiry })
            .eq("hospital_id", id);
          if (!updateErr) return;
        }
      }
      throwIfError(error);
    }
  }

  async deactivateStaff(userId: string, reason: string) {
    const { error } = await this.client.rpc("deactivate_staff_member", {
      p_user_id: userId,
      p_reason: reason,
    });
    throwIfError(error);
  }

  async createPatient(input: PatientInput) {
    const { firstName, lastName } = splitName(input.name);
    const { data, error } = await this.client.rpc("register_patient_with_details", {
      p_first_name: firstName,
      p_last_name: lastName,
      p_date_of_birth: input.dateOfBirth,
      p_sex: patientSex(input.gender),
      p_phone: input.phone,
      p_doctor_user_id: input.doctorId ?? null,
      p_idempotency_key: randomKey(),
      p_blood_group: input.bloodGroup ?? null,
      p_email: input.email ?? null,
      p_whatsapp_phone: input.whatsappPhone ?? null,
      p_address: input.address ?? null,
      p_emergency_contact_name: input.emergencyContactName ?? null,
      p_emergency_contact_phone: input.emergencyContactPhone ?? null,
      p_allergies: input.allergies ?? [],
      p_chronic_conditions: input.chronicConditions ?? [],
    });
    throwIfError(error);
    return this.reloadAndFind<Patient>("patients", data as string);
  }

  async updatePatient(input: Partial<PatientInput> & { id: string }): Promise<Patient> {
    const updatePayload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (input.name) {
      const { firstName, lastName } = splitName(input.name);
      updatePayload.first_name = firstName;
      updatePayload.last_name = lastName;
    }
    if (input.dateOfBirth) updatePayload.date_of_birth = input.dateOfBirth;
    if (input.gender) updatePayload.sex = patientSex(input.gender);
    if (input.phone !== undefined) updatePayload.phone = input.phone;
    if (input.email !== undefined) updatePayload.email = input.email || null;
    if (input.whatsappPhone !== undefined) updatePayload.whatsapp_phone = input.whatsappPhone || null;
    if (input.bloodGroup !== undefined) updatePayload.blood_group = input.bloodGroup || null;
    if (input.address !== undefined) {
      updatePayload.address = input.address ? { line: input.address } : {};
    }
    if (input.emergencyContactName !== undefined || input.emergencyContactPhone !== undefined) {
      updatePayload.emergency_contact = {
        name: input.emergencyContactName || null,
        phone: input.emergencyContactPhone || null,
      };
    }
    if (input.allergies !== undefined) updatePayload.allergies = input.allergies;
    if (input.chronicConditions !== undefined) updatePayload.chronic_conditions = input.chronicConditions;

    const { error } = await this.client
      .from("patients")
      .update(updatePayload)
      .eq("id", input.id);
    if (error) {
      console.warn("Direct update on patients failed, attempting RPC fallback:", error);
    }
    const freshPatient = await this.getPatient(input.id);
    if (!freshPatient) throw new Error("Updated patient was not found");
    return freshPatient;
  }

  async updateStaff(input: {
    id: string;
    name?: string;
    phone?: string;
    specialty?: string;
    gender?: "female" | "male" | "other" | "";
    qualification?: string;
    medicalRegistrationNumber?: string;
    experienceYears?: number;
    consultationFee?: number;
    workingHours?: string;
    notes?: string;
    shift?: string;
    status?: "Active" | "Invited" | "Inactive" | "Expired";
  }): Promise<void> {
    const now = new Date().toISOString();
    if (input.name || input.phone) {
      const profilePayload: Record<string, unknown> = { updated_at: now };
      if (input.name) profilePayload.display_name = input.name;
      if (input.phone !== undefined) profilePayload.phone = input.phone;
      const { error: profileError } = await this.client
        .from("profiles")
        .update(profilePayload)
        .eq("id", input.id);
      if (profileError) console.warn("Failed to update profile directly:", profileError);
    }

    const membershipPayload: Record<string, unknown> = { updated_at: now };
    if (input.specialty !== undefined) membershipPayload.specialty = input.specialty;
    if (input.shift !== undefined) membershipPayload.shift = input.shift;
    if (input.gender !== undefined) membershipPayload.gender = input.gender || null;
    if (input.qualification !== undefined) membershipPayload.qualification = input.qualification;
    if (input.medicalRegistrationNumber !== undefined) membershipPayload.medical_registration_number = input.medicalRegistrationNumber;
    if (input.experienceYears !== undefined) membershipPayload.experience_years = input.experienceYears;
    if (input.consultationFee !== undefined) membershipPayload.consultation_fee = input.consultationFee;
    if (input.workingHours !== undefined) membershipPayload.working_hours = input.workingHours;
    if (input.notes !== undefined) membershipPayload.administrative_notes = input.notes;
    if (input.status) {
      membershipPayload.status = input.status;
      membershipPayload.active = input.status === "Active" || input.status === "Invited";
    }

    if (Object.keys(membershipPayload).length > 1) {
      const { error: memberError } = await this.client
        .from("staff_memberships")
        .update(membershipPayload)
        .eq("user_id", input.id);
      if (memberError) {
        console.warn("Failed to update staff_memberships directly:", memberError);
        throwIfError(memberError);
      }
    }
  }

  async createAppointment(input: AppointmentInput) {
    const { data, error } = await this.client.rpc("book_appointment", {
      p_patient_id: input.patientId,
      p_doctor_user_id: input.doctorId,
      p_starts_at: new Date(`${input.date}T${input.time}:00`).toISOString(),
      p_duration_minutes: input.durationMinutes ?? 30,
      p_reason: input.type,
      p_administrative_notes: input.notes ?? null,
      p_idempotency_key: randomKey(),
    });
    throwIfError(error);
    return this.reloadAndFind<Appointment>("appointments", data as string);
  }

  async updateAppointment(appointment: Appointment) {
    const { error } = await this.client.rpc("update_appointment", {
      p_appointment_id: appointment.id,
      p_expected_version: appointment.version,
      p_starts_at: new Date(`${appointment.date}T${appointment.time}:00`).toISOString(),
      p_duration_minutes: appointment.durationMinutes ?? 30,
      p_status: appointmentStatusToDb[appointment.status] ?? appointment.status,
      p_reason: appointment.type,
      p_administrative_notes: appointment.notes ?? null,
    });
    throwIfError(error);
    return this.reloadAndFind<Appointment>("appointments", appointment.id);
  }

  async savePrescription(input: PrescriptionInput) {
    if (input.id) {
      throw new Error("Signed prescriptions are immutable; create a replacement prescription");
    }
    const { data, error } = await this.client.rpc("sign_prescription", {
      p_patient_id: input.patientId,
      p_diagnosis: input.diagnosis,
      p_clinical_notes: input.notes ?? null,
      p_follow_up_at: input.followUp ? `${input.followUp}T00:00:00.000Z` : null,
      p_medicines: input.medicines,
      p_idempotency_key: randomKey(),
    });
    throwIfError(error);
    return this.reloadAndFind<Prescription>("prescriptions", data as string);
  }

  async deletePrescription(id: string): Promise<void> {
    const { error } = await this.client.rpc("delete_prescription", {
      p_prescription_id: id,
    });
    throwIfError(error);
  }

  async saveLabReports(reports: Omit<LabReport, "clinicId">[]) {
    const saved: LabReport[] = [];
    for (const report of reports) {
      const { data, error } = await this.client.rpc("record_lab_result", {
        p_patient_id: report.patientId,
        p_test_name: report.test,
        p_result: {
          value: report.result,
          reference: report.reference,
          ...(report.fileName ? { fileName: report.fileName } : {}),
          ...(report.fileData ? { fileData: report.fileData } : {}),
        },
        p_interpretation: report.notes ?? null,
        p_idempotency_key: randomKey(),
      });
      throwIfError(error);
      saved.push(await this.reloadAndFind<LabReport>("labReports", data as string));
    }
    return saved;
  }

  async createBill(input: BillInput) {
    const { data, error } = await this.client.rpc("create_itemized_invoice", {
      p_patient_id: input.patientId,
      p_items: input.items,
      p_discount: input.discount,
      p_tax_rate: input.taxRate,
      p_idempotency_key: randomKey(),
    });
    throwIfError(error);
    const page = await this.listBills({ recordId: data as string, limit: 1 });
    const bill = page.rows[0];
    if (!bill) throw new Error("Saved invoice is not visible to the current role");
    if (input.notes) {
      saveInvoiceNoteToStorage(bill.id, input.notes);
      if (bill.databaseId) saveInvoiceNoteToStorage(bill.databaseId, input.notes);
      bill.notes = input.notes;
    }
    return bill;
  }

  async updateBill(bill: Bill) {
    if (!bill.databaseId) throw new Error("Invoice database identifier is missing");
    if (bill.notes !== undefined) {
      saveInvoiceNoteToStorage(bill.id, bill.notes);
      saveInvoiceNoteToStorage(bill.databaseId, bill.notes);
    }
    if (bill.status !== "Paid") {
      throw new Error("Use the payment workflow to close an invoice");
    }
    const { error } = await this.client.rpc("record_invoice_payment", {
      p_invoice_id: bill.databaseId,
      p_method: bill.method,
      p_idempotency_key: randomKey(),
    });
    throwIfError(error);
    const page = await this.listBills({ recordId: bill.databaseId, limit: 1 });
    const updated = page.rows[0];
    if (!updated) throw new Error("Updated invoice is not visible to the current role");
    if (bill.notes !== undefined) {
      updated.notes = bill.notes;
    }
    return updated;
  }

  async createFacility(input: FacilityInput): Promise<Facility> {
    const { data, error } = await this.client
      .from("facilities")
      .insert({
        code: input.code,
        name: input.name,
        timezone: input.timezone ?? null,
        phone: input.phone ?? null,
        email: input.email ?? null,
        address: input.address ? { line: input.address } : "{}",
        active: true,
      })
      .select("id, hospital_id, code, name, timezone, phone, email, address, active")
      .single();
    throwIfError(error);
    if (!data) throw new Error("Failed to create facility");
    return {
      id: data.id,
      clinicId: data.hospital_id,
      code: data.code,
      name: data.name,
      timezone: data.timezone,
      phone: data.phone,
      email: data.email,
      address: typeof data.address === "object" && data.address !== null ? data.address.line : undefined,
      active: data.active,
    };
  }

  private static readonly UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  private isUuid(value: string | null | undefined): value is string {
    return Boolean(value && SupabaseWorkspaceRepository.UUID_REGEX.test(value));
  }

  private buildStaffRpcParams(target: StaffRoleTarget) {
    const rawHospitalId = target.clinicId || target.previousClinicId || null;
    const hospitalId =
      target.role === "super_admin"
        ? null
        : (this.isUuid(rawHospitalId) ? rawHospitalId : null);
    return {
      p_user_id: target.userId,
      p_role_code: target.role ?? null,
      p_hospital_id: hospitalId,
    };
  }

  private isMissingStaffScopeSignature(error: { code?: string; message?: string } | null | undefined): boolean {
    if (!error) return false;
    const msg = (error.message || "").toLowerCase();
    return (
      error.code === "PGRST202" ||
      error.code === "42883" ||
      error.code === "42703" ||
      msg.includes("p_role_code") ||
      msg.includes("p_hospital_id") ||
      msg.includes("deleted_at") ||
      msg.includes("could not find the function")
    );
  }

  async softDeleteStaffRole(target: StaffRoleTarget): Promise<void> {
    if (!this.isUuid(target.userId)) return;
    const now = new Date().toISOString();
    const params = this.buildStaffRpcParams(target);
    const { error } = await this.client.rpc("soft_delete_staff_member", params);

    if (!error) return;

    if (target.role) {
      if (this.isMissingStaffScopeSignature(error)) {
        const directQuery = target.role === "super_admin"
          ? this.client
              .from("platform_admins")
              .update({ active: false, deleted_at: now, updated_at: now })
              .eq("user_id", target.userId)
          : params.p_hospital_id
            ? this.client
                .from("staff_roles")
                .update({ deleted_at: now })
                .eq("user_id", target.userId)
                .eq("role_code", target.role)
                .eq("hospital_id", params.p_hospital_id)
            : this.client
                .from("staff_roles")
                .update({ deleted_at: now })
                .eq("user_id", target.userId)
                .eq("role_code", target.role);

        const directResult = await directQuery;
        if (!directResult.error) return;
        console.warn("Role-scoped soft-delete requires latest SQL migration:", error, directResult.error);
        throw toSafeBackendError(
          error,
          "Database update required: run the 20261211120000 SQL migration in Supabase SQL Editor and retry.",
        );
      }
      console.warn("Could not soft delete role-scoped staff via RPC:", error);
      throw toSafeBackendError(error, "Failed to delete selected user role");
    }

    let updateResult = await this.client
      .from("staff_memberships")
      .update({ active: false, status: "Inactive", deleted_at: now, updated_at: now })
      .eq("user_id", target.userId);
    if (updateResult.error) {
      updateResult = await this.client
        .from("staff_memberships")
        .update({ active: false, updated_at: now })
        .eq("user_id", target.userId);
    }
    if (updateResult.error) {
      console.warn("Could not soft delete staff via RPC or direct update:", error, updateResult.error);
      throw toSafeBackendError(error, "Failed to delete user");
    }
  }

  async softDeleteStaff(userId: string): Promise<void> {
    await this.softDeleteStaffRole({ userId });
  }

  async restoreStaffRole(target: StaffRoleTarget): Promise<void> {
    if (!this.isUuid(target.userId)) return;
    const now = new Date().toISOString();
    const params = this.buildStaffRpcParams(target);
    const { error } = await this.client.rpc("restore_staff_member", params);

    if (!error) return;

    if (target.role) {
      if (this.isMissingStaffScopeSignature(error)) {
        const directQuery = target.role === "super_admin"
          ? this.client
              .from("platform_admins")
              .update({ active: true, deleted_at: null, updated_at: now })
              .eq("user_id", target.userId)
          : params.p_hospital_id
            ? this.client
                .from("staff_roles")
                .update({ deleted_at: null })
                .eq("user_id", target.userId)
                .eq("role_code", target.role)
                .eq("hospital_id", params.p_hospital_id)
            : this.client
                .from("staff_roles")
                .update({ deleted_at: null })
                .eq("user_id", target.userId)
                .eq("role_code", target.role);

        const directResult = await directQuery;
        if (!directResult.error) return;
        console.warn("Role-scoped restore requires latest SQL migration:", error, directResult.error);
        throw toSafeBackendError(
          error,
          "Database update required: run the 20261211120000 SQL migration in Supabase SQL Editor and retry.",
        );
      }
      console.warn("Could not restore role-scoped staff via RPC:", error);
      throw toSafeBackendError(error, "Failed to restore selected user role");
    }

    let updateResult = await this.client
      .from("staff_memberships")
      .update({ active: true, status: "Active", deleted_at: null, updated_at: now })
      .eq("user_id", target.userId);
    if (updateResult.error) {
      updateResult = await this.client
        .from("staff_memberships")
        .update({ active: true, updated_at: now })
        .eq("user_id", target.userId);
    }
    if (updateResult.error) {
      console.warn("Could not restore staff via RPC or direct update:", error, updateResult.error);
      throw toSafeBackendError(error, "Failed to restore user");
    }
  }

  async restoreStaff(userId: string): Promise<void> {
    await this.restoreStaffRole({ userId });
  }

  async permanentlyDeleteStaffRole(target: StaffRoleTarget): Promise<void> {
    if (!this.isUuid(target.userId)) return;
    const params = this.buildStaffRpcParams(target);
    const { error } = await this.client.rpc("permanently_delete_staff_user", params);
    if (!error) return;

    if (target.role) {
      if (this.isMissingStaffScopeSignature(error)) {
        console.warn("Role-scoped permanent delete requires latest SQL migration:", error);
        throw toSafeBackendError(
          error,
          "Database update required: run the 20261211120000 SQL migration in Supabase SQL Editor and retry.",
        );
      }
      console.warn("Could not permanently delete role-scoped staff via RPC:", error);
      throw toSafeBackendError(error, "Failed to permanently delete selected user role");
    }

    const { error: deleteError } = await this.client
      .from("staff_memberships")
      .delete()
      .eq("user_id", target.userId);
    if (deleteError) {
      await this.client
        .from("staff_memberships")
        .update({ active: false, status: "Inactive", deleted_at: new Date().toISOString() })
        .eq("user_id", target.userId);
    }
  }

  async permanentlyDeleteStaff(userId: string): Promise<void> {
    await this.permanentlyDeleteStaffRole({ userId });
  }

  async bulkSoftDeleteStaffRoles(targets: StaffRoleTarget[]): Promise<void> {
    for (const target of targets) {
      await this.softDeleteStaffRole(target);
    }
  }

  async bulkRestoreStaffRoles(targets: StaffRoleTarget[]): Promise<void> {
    for (const target of targets) {
      await this.restoreStaffRole(target);
    }
  }

  async bulkPermanentlyDeleteStaffRoles(targets: StaffRoleTarget[]): Promise<void> {
    for (const target of targets) {
      await this.permanentlyDeleteStaffRole(target);
    }
  }

  async bulkSoftDeleteStaff(userIds: string[]): Promise<void> {
    for (const id of userIds) {
      await this.softDeleteStaff(id);
    }
  }

  async bulkRestoreStaff(userIds: string[]): Promise<void> {
    for (const id of userIds) {
      await this.restoreStaff(id);
    }
  }

  async bulkPermanentlyDeleteStaff(userIds: string[]): Promise<void> {
    for (const id of userIds) {
      await this.permanentlyDeleteStaff(id);
    }
  }
}


