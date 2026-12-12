import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAuth, type AuthUser } from "./auth";
import { hasPermission, type Permission } from "./access-control";
import { supabaseConfig } from "./supabase/config";
import { getSupabaseBrowserClient } from "./supabase/client";
import { subscribeToWorkspaceChanges } from "./supabase/workspace-realtime";
import { SupabaseWorkspaceRepository } from "./supabase/workspace-repository";
import type {
  PatientPage,
  PatientSearch,
  RecordPage,
  RecordPageInput,
} from "./backend/workspace-repository";
import { toSafeBackendError } from "./backend/safe-error";
import { localRecordPage } from "./record-page";
import { sendInvitationEmail, registerLocalInviteToken, getAppBaseUrl } from "./email-service";
import { formatAuditAction } from "./prescription-fields";
import {
  dedupeStaffMembers,
  doesSoftDeleteEntryMatchInvite,
  doesStaffMemberMatchTarget,
  findMatchingSoftDeleteEntry,
  findMatchingStaffRoleMember,
  getStaffEmailRoleClinicKey,
  getStaffInvitedAtStorageKey,
  getStaffMemberKey,
  getStaffScopeClinicKey,
  hasOtherActiveStaffRoles,
  normalizePermDeletedStaffIds,
  normalizeSoftDeletedStaffMap,
  resolveInviteTimeFromSources,
  resolveSelectedStaffTargets,
  resolveSelectedStaffUserIds,
  shouldApplyEmailSoftDeleteFallback,
  toggleStaffSelectionKey,
  toStaffRoleTarget,
  type SentInvitationCacheRecord,
  type StaffActionScope,
  type StaffRoleTarget,
} from "./staff-visibility";

export {
  dedupeStaffMembers,
  getStaffEmailRoleClinicKey,
  getStaffMemberKey,
  getStaffScopeClinicKey,
  resolveSelectedStaffTargets,
  resolveSelectedStaffUserIds,
  toggleStaffSelectionKey,
  type StaffActionScope,
  type StaffRoleTarget,
};
import {
  deactivateClinicAccounts,
  reactivateClinicAccounts,
  deleteClinicAccounts,
  deactivateUserAccount,
  reactivateUserAccount,
  deleteUserAccount,
  updateRegisteredPassword,
} from "./account-store";

const STORAGE_KEY_SOFT_DELETED_STAFF = "cf_soft_deleted_staff";
const STORAGE_KEY_PERM_DELETED_STAFF = "cf_perm_deleted_staff";
const STORAGE_KEY_SOFT_DELETED_PATIENTS = "cf_soft_deleted_patients";
const STORAGE_KEY_PERM_DELETED_PATIENTS = "cf_perm_deleted_patients";
const STORAGE_KEY_SOFT_DELETED_BILLS = "cf_soft_deleted_bills";
const STORAGE_KEY_PERM_DELETED_BILLS = "cf_perm_deleted_bills";
const STORAGE_KEY_SOFT_DELETED_PRESCRIPTIONS = "cf_soft_deleted_prescriptions";
const STORAGE_KEY_PERM_DELETED_PRESCRIPTIONS = "cf_perm_deleted_prescriptions";
export const STORAGE_KEY_PATIENT_DOCUMENTS = "cf_patient_documents";

export interface PatientDocument {
  id: string;
  patientId: string;
  clinicId?: string;
  name: string;
  size: string;
  type: string;
  date: string;
  uploadedBy: string;
  fileData?: string;
  source?: "document" | "lab_report";
}

export function loadPatientDocumentsFromStorage(patientId?: string): PatientDocument[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PATIENT_DOCUMENTS);
    if (!raw) return [];
    const list: PatientDocument[] = JSON.parse(raw);
    if (patientId) return list.filter((doc) => doc.patientId === patientId);
    return list;
  } catch {
    return [];
  }
}

export function savePatientDocumentToStorage(doc: PatientDocument): void {
  if (typeof window === "undefined") return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PATIENT_DOCUMENTS);
    const list: PatientDocument[] = raw ? JSON.parse(raw) : [];
    const updated = [doc, ...list.filter((d) => d.id !== doc.id)];
    localStorage.setItem(STORAGE_KEY_PATIENT_DOCUMENTS, JSON.stringify(updated));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function deletePatientDocumentFromStorage(docId: string): void {
  if (typeof window === "undefined") return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PATIENT_DOCUMENTS);
    if (!raw) return;
    const list: PatientDocument[] = JSON.parse(raw);
    localStorage.setItem(STORAGE_KEY_PATIENT_DOCUMENTS, JSON.stringify(list.filter((d) => d.id !== docId)));
  } catch {
    // Ignore quota or disabled storage
  }
}

export interface StoredSoftDeletedStaff {
  deletedAt: string;
  deletedBy?: string;
  previousClinicId?: string | null;
  previousClinicName?: string | null;
  member?: StaffMember;
}

export interface StoredSoftDeletedPatient {
  deletedAt: string;
  deletedBy?: string;
  clinicId?: string;
}

export interface StoredSoftDeletedBill {
  deletedAt: string;
  deletedBy?: string;
  clinicId?: string;
  bill?: Bill;
}

export interface StoredSoftDeletedPrescription {
  deletedAt: string;
  deletedBy?: string;
  clinicId?: string;
  prescription?: Prescription;
}

export function loadSoftDeletedStaffFromStorage(): Record<string, StoredSoftDeletedStaff> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SOFT_DELETED_STAFF);
    if (!raw) return {};
    const parsed: Record<string, StoredSoftDeletedStaff> = JSON.parse(raw);
    // Items in Trash are automatically purged after 60 days
    const { normalized, changed, expiredKeys } = normalizeSoftDeletedStaffMap(parsed);
    if (changed) {
      saveSoftDeletedStaffToStorage(normalized);
    }
    if (expiredKeys.length > 0) {
      const perm = new Set(loadPermDeletedStaffFromStorage());
      expiredKeys.forEach((id) => perm.add(id));
      savePermDeletedStaffToStorage(Array.from(perm));
    }
    return normalized;
  } catch {
    return {};
  }
}

export function saveSoftDeletedStaffToStorage(data: Record<string, StoredSoftDeletedStaff>): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_SOFT_DELETED_STAFF, JSON.stringify(data));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadPermDeletedStaffFromStorage(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PERM_DELETED_STAFF);
    if (!raw) return [];
    const parsed: string[] = JSON.parse(raw);
    const { normalized, changed } = normalizePermDeletedStaffIds(Array.isArray(parsed) ? parsed : []);
    if (changed) {
      savePermDeletedStaffToStorage(normalized);
    }
    return normalized;
  } catch {
    return [];
  }
}

export function savePermDeletedStaffToStorage(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_PERM_DELETED_STAFF, JSON.stringify(ids));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadSoftDeletedPatientsFromStorage(): Record<string, StoredSoftDeletedPatient> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SOFT_DELETED_PATIENTS);
    if (!raw) return {};
    const parsed: Record<string, StoredSoftDeletedPatient> = JSON.parse(raw);
    const now = Date.now();
    const purgedIds: string[] = [];
    const valid: Record<string, StoredSoftDeletedPatient> = {};
    for (const [id, item] of Object.entries(parsed)) {
      const daysOld = (now - new Date(item.deletedAt).getTime()) / (1000 * 60 * 60 * 24);
      if (daysOld >= 60) {
        purgedIds.push(id);
      } else {
        valid[id] = item;
      }
    }
    if (purgedIds.length > 0) {
      saveSoftDeletedPatientsToStorage(valid);
      const perm = new Set(loadPermDeletedPatientsFromStorage());
      purgedIds.forEach((id) => perm.add(id));
      savePermDeletedPatientsToStorage(Array.from(perm));
    }
    return valid;
  } catch {
    return {};
  }
}

export function saveSoftDeletedPatientsToStorage(data: Record<string, StoredSoftDeletedPatient>): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_SOFT_DELETED_PATIENTS, JSON.stringify(data));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadPermDeletedPatientsFromStorage(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PERM_DELETED_PATIENTS);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function savePermDeletedPatientsToStorage(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_PERM_DELETED_PATIENTS, JSON.stringify(ids));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadSoftDeletedBillsFromStorage(): Record<string, StoredSoftDeletedBill> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SOFT_DELETED_BILLS);
    if (!raw) return {};
    const parsed: Record<string, StoredSoftDeletedBill> = JSON.parse(raw);
    const now = Date.now();
    const purgedIds: string[] = [];
    const valid: Record<string, StoredSoftDeletedBill> = {};
    for (const [id, item] of Object.entries(parsed)) {
      const daysOld = (now - new Date(item.deletedAt).getTime()) / (1000 * 60 * 60 * 24);
      if (daysOld >= 60) {
        purgedIds.push(id);
      } else {
        valid[id] = item;
      }
    }
    if (purgedIds.length > 0) {
      saveSoftDeletedBillsToStorage(valid);
      const perm = new Set(loadPermDeletedBillsFromStorage());
      purgedIds.forEach((id) => perm.add(id));
      savePermDeletedBillsToStorage(Array.from(perm));
    }
    return valid;
  } catch {
    return {};
  }
}

export function saveSoftDeletedBillsToStorage(data: Record<string, StoredSoftDeletedBill>): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_SOFT_DELETED_BILLS, JSON.stringify(data));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadPermDeletedBillsFromStorage(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PERM_DELETED_BILLS);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function savePermDeletedBillsToStorage(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_PERM_DELETED_BILLS, JSON.stringify(ids));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadSoftDeletedPrescriptionsFromStorage(): Record<string, StoredSoftDeletedPrescription> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SOFT_DELETED_PRESCRIPTIONS);
    if (!raw) return {};
    const parsed: Record<string, StoredSoftDeletedPrescription> = JSON.parse(raw);
    const now = Date.now();
    const purgedIds: string[] = [];
    const valid: Record<string, StoredSoftDeletedPrescription> = {};
    for (const [id, item] of Object.entries(parsed)) {
      const daysOld = (now - new Date(item.deletedAt).getTime()) / (1000 * 60 * 60 * 24);
      if (daysOld >= 60) {
        purgedIds.push(id);
      } else {
        valid[id] = item;
      }
    }
    if (purgedIds.length > 0) {
      saveSoftDeletedPrescriptionsToStorage(valid);
      const perm = new Set(loadPermDeletedPrescriptionsFromStorage());
      purgedIds.forEach((id) => perm.add(id));
      savePermDeletedPrescriptionsToStorage(Array.from(perm));
    }
    return valid;
  } catch {
    return {};
  }
}

export function saveSoftDeletedPrescriptionsToStorage(
  data: Record<string, StoredSoftDeletedPrescription>,
): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_SOFT_DELETED_PRESCRIPTIONS, JSON.stringify(data));
  } catch {
    // Ignore quota or disabled storage
  }
}

export function loadPermDeletedPrescriptionsFromStorage(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PERM_DELETED_PRESCRIPTIONS);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function savePermDeletedPrescriptionsToStorage(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY_PERM_DELETED_PRESCRIPTIONS, JSON.stringify(ids));
  } catch {
    // Ignore quota or disabled storage
  }
}

import {
  STORAGE_KEY_INVOICE_NOTES,
  loadInvoiceNotesFromStorage,
  saveInvoiceNoteToStorage,
} from "./invoice-notes";

export {
  STORAGE_KEY_INVOICE_NOTES,
  loadInvoiceNotesFromStorage,
  saveInvoiceNoteToStorage,
};

const DEFAULT_CLINIC_ID = "CL-001";

export type Clinic = {
  id: string;
  shortId?: string;
  name: string;
  city: string;
  doctors: number;
  receptionists: number;
  clinicalAdmins: number;
  patients: number;
  plan: string;
  status: string;
  expires: string;
  price: number;
  access: "Allowed" | "Suspended";
  deletedAt?: string;
  deletedBy?: string;
  setupUrl?: string;
  email?: string;
  phone?: string;
  address?: string;
  logoName?: string;
  adminName?: string;
  adminEmail?: string;
  adminPhone?: string;
  emailSent?: boolean;
  emailId?: string;
  emailError?: string;
  shift?: string;
  specialty?: string;
};
export type Patient = {
  id: string;
  clinicId: string;
  name: string;
  age: number;
  dateOfBirth: string;
  gender: string;
  phone: string;
  bloodGroup?: string;
  email?: string;
  whatsappPhone?: string;
  address?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  allergies?: string[];
  chronicConditions?: string[];
  doctor: string;
  lastVisit: string;
  status: string;
  version?: number;
  medicalRecordNumber?: string;
  deletedAt?: string;
  deletedBy?: string;
};
export type Doctor = {
  id: string;
  clinicId: string;
  name: string;
  specialty: string;
  email: string;
  phone: string;
  gender: string | undefined;
  qualification: string | undefined;
  medicalRegistrationNumber: string | undefined;
  experienceYears: number | undefined;
  consultationFee: number | undefined;
  workingHours: string | undefined;
  notes: string | undefined;
  avatarPath: string | undefined;
  avatarUrl: string | undefined;
  photoWarning: string | undefined;
  patients: number;
  status: string;
};
export type Receptionist = {
  id: string;
  clinicId: string;
  name: string;
  email: string;
  phone: string;
  shift: string;
  status: string;
};
export type Facility = {
  id: string;
  clinicId: string;
  code: string;
  name: string;
  timezone: string | undefined;
  phone: string | undefined;
  email: string | undefined;
  address: string | undefined;
  active: boolean;
};
export type Appointment = {
  id: string;
  clinicId: string;
  patientId: string;
  patient: string;
  doctor: string;
  doctorId: string;
  date: string;
  time: string;
  durationMinutes: number;
  type: string;
  status: string;
  notes: string | undefined;
  version?: number;
};
export type Prescription = {
  id: string;
  clinicId: string;
  patientId: string;
  patient: string;
  doctorId?: string;
  doctor: string;
  date: string;
  presentingComplaints?: string;
  pastIllnessHistory?: string;
  clinicalFindings?: string;
  diagnosis: string;
  treatmentNotes?: string;
  notes: string | undefined;
  followUp: string | undefined;
  medicines: { name: string; dosage: string; frequency: string; duration: string; unitPrice?: number }[];
  deletedAt?: string;
  deletedBy?: string;
};
export type LabReport = {
  id: string;
  clinicId: string;
  patientId: string;
  patient: string;
  test: string;
  date: string;
  result: string;
  reference: string;
  notes?: string;
  prescriptionId?: string;
  fileName?: string;
  fileData?: string;
  uploadedBy: string;
};
export type WorkspaceDocument = {
  id: string;
  clinicId: string;
  patientId?: string;
  patient: string;
  name: string;
  category: string;
  contentType: string;
  sizeBytes: number;
  date: string;
  status: string;
  storageBucket: string;
  storagePath: string;
  uploadedBy: string;
};
export type Bill = {
  id: string;
  clinicId: string;
  patientId: string;
  patient: string;
  date: string;
  amount: number;
  subtotal: number;
  discount: number;
  tax: number;
  items: BillLineInput[];
  status: string;
  method: string;
  notes?: string;
  databaseId?: string;
  version?: number;
  deletedAt?: string;
  deletedBy?: string;
};
export type AuditEntry = {
  id: string;
  clinicId: string | null;
  user: string;
  action: string;
  date: string;
  time: string;
};
export type StaffMember = {
  id: string;
  clinicId: string | null;
  name: string;
  email: string;
  phone: string;
  role: AuthUser["role"];
  status: "Active" | "Invited" | "Inactive" | "Expired";
  invitedAt?: string;
  tempPassword?: string;
  deletedAt?: string;
  deletedBy?: string;
  employeeNumber?: string;
  previousClinicId?: string | null;
  previousClinicName?: string | null;
  emailSent?: boolean;
  emailId?: string;
  emailError?: string;
};


export const STORAGE_KEY_STAFF_DETAILS = "cf_staff_profile_details";

export interface StoredStaffDetails {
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
}

export function loadStaffDetailsMap(): Record<string, StoredStaffDetails> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_STAFF_DETAILS);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function saveStaffDetails(identifier: string, details: StoredStaffDetails, secondaryIdentifier?: string) {
  if (typeof window === "undefined") return;
  try {
    const map = loadStaffDetailsMap();
    const existing = map[identifier] || (secondaryIdentifier ? map[secondaryIdentifier.toLowerCase()] : {}) || {};
    const merged = { ...existing, ...details };
    map[identifier] = merged;
    if (secondaryIdentifier) {
      map[secondaryIdentifier.toLowerCase()] = merged;
    }
    if (merged.name) {
      map[merged.name] = merged;
      map[merged.name.toLowerCase()] = merged;
      const clean = merged.name.replace(/^Dr\.?\s+/i, "").trim().toLowerCase();
      if (clean) map[clean] = merged;
    }
    localStorage.setItem(STORAGE_KEY_STAFF_DETAILS, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function getStoredStaffDetails(identifier?: string, secondaryIdentifier?: string): StoredStaffDetails | null {
  if (!identifier && !secondaryIdentifier) return null;
  const map = loadStaffDetailsMap();
  if (identifier && map[identifier]) return map[identifier];
  if (identifier && map[identifier.toLowerCase()]) return map[identifier.toLowerCase()];
  if (secondaryIdentifier && map[secondaryIdentifier.toLowerCase()]) return map[secondaryIdentifier.toLowerCase()];
  
  const cleanId = (identifier || "").replace(/^Dr\.?\s+/i, "").trim().toLowerCase();
  if (cleanId && map[cleanId]) return map[cleanId];

  for (const item of Object.values(map)) {
    if (item?.name) {
      const cleanItem = item.name.replace(/^Dr\.?\s+/i, "").trim().toLowerCase();
      if (cleanId && cleanItem === cleanId) return item;
    }
  }

  // Also check individual cf_profile_doctor_* and cf_profile_receptionist_* items in localStorage
  if (typeof window !== "undefined") {
    try {
      if (identifier) {
        const directDoc = localStorage.getItem(`cf_profile_doctor_${identifier}`);
        if (directDoc) return JSON.parse(directDoc);
        const directRec = localStorage.getItem(`cf_profile_receptionist_${identifier}`);
        if (directRec) return JSON.parse(directRec);
      }
      if (secondaryIdentifier) {
        const directDocSec = localStorage.getItem(`cf_profile_doctor_${secondaryIdentifier.toLowerCase()}`);
        if (directDocSec) return JSON.parse(directDocSec);
        const directRecSec = localStorage.getItem(`cf_profile_receptionist_${secondaryIdentifier.toLowerCase()}`);
        if (directRecSec) return JSON.parse(directRecSec);
      }
    } catch {
      // ignore
    }
  }

  return null;
}

export const STORAGE_KEY_INVITED_AT = "cf_staff_invited_at";

export function loadInvitedAtMap(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_INVITED_AT);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function clearStaleStaffDeletionForInvite(
  email: string,
  clinicId?: string | null,
  role?: string,
  userId?: string
): void {
  if (typeof window === "undefined") return;
  const normalizedEmail = email.trim().toLowerCase();

  const storedSoft = loadSoftDeletedStaffFromStorage();
  let softChanged = false;
  for (const [key, entry] of Object.entries(storedSoft)) {
    const scopedMatch = Boolean(
      userId && role && key === getStaffMemberKey({ id: userId, role, clinicId: clinicId ?? null }),
    );
    if (
      scopedMatch ||
      doesSoftDeleteEntryMatchInvite(key, entry, normalizedEmail, role, clinicId)
    ) {
      delete storedSoft[key];
      softChanged = true;
    }
  }
  if (softChanged) {
    saveSoftDeletedStaffToStorage(storedSoft);
  }

  const storedPerm = new Set(loadPermDeletedStaffFromStorage());
  let permChanged = false;
  if (userId && role) {
    const scopedPermKey = getStaffMemberKey({ id: userId, role, clinicId: clinicId ?? null });
    if (storedPerm.delete(scopedPermKey)) permChanged = true;
  }
  if (userId && storedPerm.delete(userId)) permChanged = true;
  if (normalizedEmail && storedPerm.delete(normalizedEmail)) permChanged = true;
  if (permChanged) {
    savePermDeletedStaffToStorage(Array.from(storedPerm));
  }
}

export function saveInvitedAt(
  userId: string,
  email: string,
  isoTimestamp = new Date().toISOString(),
  clinicId?: string | null,
  role?: string
) {
  if (typeof window === "undefined") return;
  try {
    const map = loadInvitedAtMap();
    if (userId) map[userId] = isoTimestamp;
    if (email) {
      const normalizedEmail = email.trim().toLowerCase();
      map[normalizedEmail] = isoTimestamp;
      if (role) {
        map[getStaffInvitedAtStorageKey(normalizedEmail, clinicId, role)] = isoTimestamp;
      }
    }
    localStorage.setItem(STORAGE_KEY_INVITED_AT, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function removeInvitedAt(userId: string, email?: string, clinicId?: string | null, role?: string) {
  if (typeof window === "undefined") return;
  try {
    const map = loadInvitedAtMap();
    delete map[userId];
    if (email) {
      if (role) {
        delete map[getStaffInvitedAtStorageKey(email, clinicId, role)];
      } else {
        delete map[email.toLowerCase()];
      }
    }
    localStorage.setItem(STORAGE_KEY_INVITED_AT, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function getStaffInvitationTime(member: StaffMember): number | null {
  let sentInvitations: SentInvitationCacheRecord[] = [];
  if (typeof window !== "undefined" && member.email && member.status !== "Invited") {
    try {
      const raw = localStorage.getItem("cf_sent_invitations");
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        sentInvitations = parsed as SentInvitationCacheRecord[];
      }
    } catch {
      sentInvitations = [];
    }
  }
  return resolveInviteTimeFromSources(member, loadInvitedAtMap(), sentInvitations);
}

export function evaluateStaffInviteStatus(
  member: StaffMember,
  now = Date.now(),
  isClinicalAdmin = false
): {
  isExpired: boolean;
  shouldAutoDelete: boolean;
  status: "Active" | "Invited" | "Inactive" | "Expired";
} {
  if (member.status === "Active" || member.status === "Inactive") {
    return { isExpired: false, shouldAutoDelete: false, status: member.status };
  }

  if (member.status === "Expired") {
    return { isExpired: true, shouldAutoDelete: isClinicalAdmin, status: "Expired" };
  }

  const inviteTime = getStaffInvitationTime(member);
  if (!inviteTime) {
    return { isExpired: false, shouldAutoDelete: false, status: member.status };
  }

  const elapsedMs = now - inviteTime;
  const elapsedHours = elapsedMs / (1000 * 60 * 60);

  // In the clinical admin portal, if the invite link is expired (>= 24 hours),
  // delete the user from the clinic immediately (don't keep anything for the role showing as invited in any place)
  if (isClinicalAdmin && elapsedHours >= 24) {
    return { isExpired: true, shouldAutoDelete: true, status: "Expired" };
  }

  // If > 24 hours plus next 1 hour (>= 25 hours): delete from role and delete from user list
  if (elapsedHours >= 25) {
    return { isExpired: true, shouldAutoDelete: true, status: "Expired" };
  }

  // If >= 24 hours: show Expired in user list
  if (elapsedHours >= 24) {
    return { isExpired: true, shouldAutoDelete: false, status: "Expired" };
  }

  return { isExpired: false, shouldAutoDelete: false, status: "Invited" };
}

export interface WorkspaceSnapshot {
  clinics: Clinic[];
  patients: Patient[];
  doctors: Doctor[];
  receptionists: Receptionist[];
  appointments: Appointment[];
  prescriptions: Prescription[];
  labReports: LabReport[];
  documents: WorkspaceDocument[];
  bills: Bill[];
  auditLogs: AuditEntry[];
  staffMembers: StaffMember[];
  facilities: Facility[];
  permanentlyDeletedIds?: Set<string>;
}

export interface PatientInput {
  name: string;
  dateOfBirth: string;
  gender: string;
  phone: string;
  doctorId?: string;
  bloodGroup?: string;
  email?: string;
  whatsappPhone?: string;
  address?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  allergies?: string[];
  chronicConditions?: string[];
}

export interface AppointmentInput {
  patientId: string;
  doctorId: string;
  date: string;
  time: string;
  type: string;
  durationMinutes?: number;
  notes?: string;
}

export interface PrescriptionInput {
  id?: string;
  patientId: string;
  doctorId: string;
  presentingComplaints?: string;
  pastIllnessHistory?: string;
  clinicalFindings?: string;
  diagnosis: string;
  treatmentNotes?: string;
  notes?: string;
  followUp?: string;
  medicines: { name: string; dosage: string; frequency: string; duration: string; unitPrice?: number }[];
}

export interface BillInput {
  patientId: string;
  method?: string;
  notes?: string;
  subtotal: number;
  discount: number;
  taxRate: number;
  items: BillLineInput[];
}

export interface BillLineInput {
  category: "Consultation" | "Procedure" | "Medicine" | "Lab" | "Other";
  name: string;
  qty: number;
  unit: number;
}

export interface DoctorInput {
  name: string;
  specialty?: string;
  email: string;
  phone: string;
  gender?: "female" | "male" | "other" | "";
  qualification: string;
  medicalRegistrationNumber?: string;
  experienceYears?: number;
  consultationFee?: number;
  workingHours?: string;
  notes?: string;
  photo?: File | null;
  hospitalId?: string;
}

export interface ReceptionistInput {
  name: string;
  email: string;
  phone: string;
  shift: string;
  hospitalId?: string;
}

export interface ClinicAdminInput {
  name: string;
  email: string;
  phone: string;
  hospitalId?: string;
  tempPassword?: string;
}

export interface SuperAdminInput {
  name: string;
  email: string;
  phone: string;
  tempPassword: string;
  hospitalId?: string;
}

export interface ClinicInput {
  id?: string;
  name: string;
  city: string;
  email?: string;
  phone?: string;
  address?: string;
  logoName?: string;
  logo?: File | null;
  adminName?: string;
  adminEmail?: string;
  adminPhone?: string;
  tempPassword?: string;
}
export interface FacilityInput {
  code: string;
  name: string;
  timezone?: string;
  phone?: string;
  email?: string;
  address?: string;
}

type Command =
  | { type: "snapshot.loaded"; value: WorkspaceSnapshot }
  | { type: "clinic.created"; value: Clinic; actor: AuthUser }
  | { type: "doctor.created"; value: Doctor; actor: AuthUser }
  | { type: "receptionist.created"; value: Receptionist; actor: AuthUser }
  | { type: "patient.created"; value: Patient; actor: AuthUser }
  | { type: "appointment.created"; value: Appointment; actor: AuthUser }
  | { type: "appointment.updated"; value: Appointment; actor: AuthUser }
  | { type: "prescription.saved"; value: Prescription; actor: AuthUser }
  | { type: "prescription.deleted"; id: string; actor: AuthUser }
  | { type: "labs.saved"; values: LabReport[]; actor: AuthUser }
  | { type: "bill.created"; value: Bill; actor: AuthUser }
  | { type: "bill.updated"; value: Bill; actor: AuthUser }
  | { type: "staff.invited"; value: StaffMember; actor: AuthUser }
  | { type: "staff.deactivated"; userId: string; actor: AuthUser }
  | { type: "facility.created"; value: Facility; actor: AuthUser }
  | { type: "clinic.soft_deleted"; id: string; actor: AuthUser }
  | { type: "clinic.restored"; id: string; actor: AuthUser }
  | { type: "clinic.permanently_deleted"; id: string; actor: AuthUser }
  | { type: "clinic.updated"; value: ClinicInput; actor: AuthUser }
  | { type: "clinic.bulk_soft_deleted"; ids: string[]; actor: AuthUser }
  | { type: "clinic.bulk_restored"; ids: string[]; actor: AuthUser }
  | { type: "clinic.bulk_permanently_deleted"; ids: string[]; actor: AuthUser }
  | { type: "staff.soft_deleted"; userId: string; scope?: StaffActionScope; actor: AuthUser }
  | { type: "staff.restored"; userId: string; scope?: StaffActionScope; actor: AuthUser }
  | { type: "staff.permanently_deleted"; userId: string; scope?: StaffActionScope; actor: AuthUser }
  | { type: "staff.invitation_resent"; userId: string; actor: AuthUser; invitedAt?: string }
  | { type: "staff.bulk_soft_deleted"; userIds: Array<string | StaffRoleTarget>; actor: AuthUser }
  | { type: "staff.bulk_restored"; userIds: Array<string | StaffRoleTarget>; actor: AuthUser }
  | { type: "staff.bulk_permanently_deleted"; userIds: Array<string | StaffRoleTarget>; actor: AuthUser }
  | { type: "patient.soft_deleted"; patientId: string; actor: AuthUser }
  | { type: "patient.restored"; patientId: string; actor: AuthUser }
  | { type: "patient.permanently_deleted"; patientId: string; actor: AuthUser }
  | { type: "patient.bulk_soft_deleted"; patientIds: string[]; actor: AuthUser }
  | { type: "patient.bulk_restored"; patientIds: string[]; actor: AuthUser }
  | { type: "patient.bulk_permanently_deleted"; patientIds: string[]; actor: AuthUser }
  | { type: "bill.soft_deleted"; billId: string; actor: AuthUser }
  | { type: "bill.restored"; billId: string; actor: AuthUser }
  | { type: "bill.permanently_deleted"; billId: string; actor: AuthUser }
  | { type: "bill.bulk_soft_deleted"; billIds: string[]; actor: AuthUser }
  | { type: "bill.bulk_restored"; billIds: string[]; actor: AuthUser }
  | { type: "bill.bulk_permanently_deleted"; billIds: string[]; actor: AuthUser }
  | { type: "prescription.soft_deleted"; prescriptionId: string; actor: AuthUser; snapshot?: Prescription }
  | { type: "prescription.restored"; prescriptionId: string; actor: AuthUser }
  | { type: "prescription.permanently_deleted"; prescriptionId: string; actor: AuthUser }
  | { type: "prescription.bulk_soft_deleted"; prescriptionIds: string[]; actor: AuthUser }
  | { type: "prescription.bulk_restored"; prescriptionIds: string[]; actor: AuthUser }
  | { type: "prescription.bulk_permanently_deleted"; prescriptionIds: string[]; actor: AuthUser }
  | { type: "patient.updated"; value: Patient; actor: AuthUser }
  | {
      type: "staff.updated";
      value: {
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
      };
      actor: AuthUser;
    };

function createId(prefix: string, clinicHint?: string | null) {
  const suffix = globalThis.crypto?.randomUUID?.().slice(0, 8).toUpperCase()
    ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const clMatch = (clinicHint || "").trim().match(/^CL-?(\d+)/i);
  const clPrefix = clMatch ? `CL-${clMatch[1]}` : (clinicHint?.startsWith("CL-") ? clinicHint : "");
  return clPrefix ? `${clPrefix}-${prefix}-${suffix}` : `${prefix}-${suffix}`;
}



function emptySnapshot(): WorkspaceSnapshot {
  return {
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
}

function resolveStaffMemberForTarget(
  state: WorkspaceSnapshot,
  target: StaffRoleTarget,
): StaffMember | undefined {
  const fromStaff = state.staffMembers.find((m) => doesStaffMemberMatchTarget(m, target));
  if (fromStaff) return fromStaff;

  if (!target.role || target.role === "doctor") {
    const doc = state.doctors.find((d) =>
      doesStaffMemberMatchTarget(
        { id: d.id, role: "doctor", clinicId: d.clinicId, email: d.email },
        { ...target, role: target.role ?? "doctor" },
      ),
    );
    if (doc) {
      return {
        id: doc.id,
        clinicId: doc.clinicId,
        name: doc.name,
        email: doc.email,
        phone: doc.phone,
        role: "doctor",
        status: (doc.status as StaffMember["status"]) || "Inactive",
        specialty: doc.specialty,
      };
    }
  }

  if (!target.role || target.role === "receptionist") {
    const rec = state.receptionists.find((r) =>
      doesStaffMemberMatchTarget(
        { id: r.id, role: "receptionist", clinicId: r.clinicId, email: r.email },
        { ...target, role: target.role ?? "receptionist" },
      ),
    );
    if (rec) {
      return {
        id: rec.id,
        clinicId: rec.clinicId,
        name: rec.name,
        email: rec.email,
        phone: rec.phone,
        role: "receptionist",
        status: (rec.status as StaffMember["status"]) || "Inactive",
        shift: rec.shift,
      };
    }
  }

  return undefined;
}

function resolveStaffTargets(
  state: WorkspaceSnapshot,
  inputs: Array<string | StaffRoleTarget>,
): { targets: StaffRoleTarget[]; members: StaffMember[] } {
  const members: StaffMember[] = [];
  const targets: StaffRoleTarget[] = [];

  for (const input of inputs) {
    const base = toStaffRoleTarget(input);
    const matched = resolveStaffMemberForTarget(state, base);
    if (matched) {
      members.push(matched);
      targets.push({
        userId: matched.id || base.userId,
        role: matched.role || base.role,
        clinicId: matched.clinicId ?? base.clinicId,
        previousClinicId: matched.previousClinicId ?? base.previousClinicId,
        email: matched.email || base.email,
      });
    } else {
      targets.push(base);
    }
  }

  return { targets, members };
}

function applyStaffSoftDelete(
  state: WorkspaceSnapshot,
  rawTargets: Array<string | StaffRoleTarget>,
  actor: AuthUser,
  auditMessage: string,
): WorkspaceSnapshot {
  const { targets, members } = resolveStaffTargets(state, rawTargets);
  const emailsToCheck = new Set(
    targets.map((t) => t.email?.trim().toLowerCase()).filter((email): email is string => Boolean(email)),
  );
  emailsToCheck.forEach((email) => {
    if (!hasOtherActiveStaffRoles(state.staffMembers, email, targets)) {
      deactivateUserAccount(email);
    }
  });

  const now = new Date().toISOString();
  const clinicMap = new Map(state.clinics.map((c) => [c.id, c.name]));
  const storedSoft = loadSoftDeletedStaffFromStorage();

  const updatedStateStaff = state.staffMembers.map((m) => {
    if (!targets.some((t) => doesStaffMemberMatchTarget(m, t))) return m;
    const prevClinicId = m.clinicId || m.previousClinicId || null;
    const prevClinicName =
      (prevClinicId ? clinicMap.get(prevClinicId) : null) || m.previousClinicName || null;
    const updatedMember: StaffMember = {
      ...m,
      status: "Inactive",
      deletedAt: now,
      deletedBy: actor.name,
      previousClinicId: prevClinicId,
      previousClinicName: prevClinicName,
    };
    storedSoft[getStaffMemberKey(updatedMember)] = {
      deletedAt: now,
      deletedBy: actor.name,
      previousClinicId: prevClinicId,
      previousClinicName: prevClinicName,
      member: updatedMember,
    };
    return updatedMember;
  });

  const existingKeys = new Set(updatedStateStaff.map((m) => getStaffMemberKey(m)));
  for (const fallbackMember of members) {
    const prevClinicId = fallbackMember.clinicId || fallbackMember.previousClinicId || null;
    const prevClinicName =
      (prevClinicId ? clinicMap.get(prevClinicId) : null) || fallbackMember.previousClinicName || null;
    const updatedMember: StaffMember = {
      ...fallbackMember,
      status: "Inactive",
      deletedAt: now,
      deletedBy: actor.name,
      previousClinicId: prevClinicId,
      previousClinicName: prevClinicName,
    };
    const key = getStaffMemberKey(updatedMember);
    storedSoft[key] = {
      deletedAt: now,
      deletedBy: actor.name,
      previousClinicId: prevClinicId,
      previousClinicName: prevClinicName,
      member: updatedMember,
    };
    if (!existingKeys.has(key)) {
      updatedStateStaff.push(updatedMember);
      existingKeys.add(key);
    }
  }

  saveSoftDeletedStaffToStorage(storedSoft);

  return appendAudit(
    {
      ...state,
      staffMembers: updatedStateStaff,
      doctors: state.doctors.map((d) =>
        targets.some(
          (t) =>
            (!t.role || t.role === "doctor") &&
            doesStaffMemberMatchTarget({ id: d.id, role: "doctor", clinicId: d.clinicId, email: d.email }, t),
        )
          ? { ...d, status: "Inactive" }
          : d,
      ),
      receptionists: state.receptionists.map((r) =>
        targets.some(
          (t) =>
            (!t.role || t.role === "receptionist") &&
            doesStaffMemberMatchTarget({ id: r.id, role: "receptionist", clinicId: r.clinicId, email: r.email }, t),
        )
          ? { ...r, status: "Inactive" }
          : r,
      ),
    },
    actor,
    auditMessage,
  );
}

function applyStaffRestore(
  state: WorkspaceSnapshot,
  rawTargets: Array<string | StaffRoleTarget>,
  actor: AuthUser,
  auditMessage: string,
): WorkspaceSnapshot {
  const { targets } = resolveStaffTargets(state, rawTargets);
  targets.forEach((t) => {
    if (t.email) reactivateUserAccount(t.email);
  });

  const storedSoft = loadSoftDeletedStaffFromStorage();
  for (const [key, entry] of Object.entries(storedSoft)) {
    const entryMatches = entry.member
      ? targets.some((t) => doesStaffMemberMatchTarget(entry.member!, t))
      : targets.some((t) => key === t.userId);
    const keyMatches = targets.some((t) =>
      t.role
        ? key === getStaffMemberKey({ id: t.userId, role: t.role, clinicId: t.clinicId ?? null, previousClinicId: t.previousClinicId })
        : key === t.userId,
    );
    if (entryMatches || keyMatches) {
      delete storedSoft[key];
    }
  }
  saveSoftDeletedStaffToStorage(storedSoft);

  return appendAudit(
    {
      ...state,
      staffMembers: state.staffMembers.map((m) =>
        targets.some((t) => doesStaffMemberMatchTarget(m, t))
          ? {
              ...m,
              status: m.tempPassword ? "Invited" : "Active",
              deletedAt: undefined,
              deletedBy: undefined,
            }
          : m,
      ),
      doctors: state.doctors.map((d) =>
        targets.some(
          (t) =>
            (!t.role || t.role === "doctor") &&
            doesStaffMemberMatchTarget({ id: d.id, role: "doctor", clinicId: d.clinicId, email: d.email }, t),
        )
          ? { ...d, status: "Active" }
          : d,
      ),
      receptionists: state.receptionists.map((r) =>
        targets.some(
          (t) =>
            (!t.role || t.role === "receptionist") &&
            doesStaffMemberMatchTarget({ id: r.id, role: "receptionist", clinicId: r.clinicId, email: r.email }, t),
        )
          ? { ...r, status: "Active" }
          : r,
      ),
    },
    actor,
    auditMessage,
  );
}

function applyStaffPermanentDelete(
  state: WorkspaceSnapshot,
  rawTargets: Array<string | StaffRoleTarget>,
  actor: AuthUser,
  auditMessage: string,
): WorkspaceSnapshot {
  const { targets, members } = resolveStaffTargets(state, rawTargets);
  const emailsToCheck = new Set(
    targets.map((t) => t.email?.trim().toLowerCase()).filter((email): email is string => Boolean(email)),
  );
  emailsToCheck.forEach((email) => {
    if (!hasOtherActiveStaffRoles(state.staffMembers, email, targets)) {
      deleteUserAccount(email);
    }
  });

  const storedSoft = loadSoftDeletedStaffFromStorage();
  const storedPerm = new Set(loadPermDeletedStaffFromStorage());

  for (const [key, entry] of Object.entries(storedSoft)) {
    const entryMatches = entry.member
      ? targets.some((t) => doesStaffMemberMatchTarget(entry.member!, t))
      : targets.some((t) => key === t.userId);
    const keyMatches = targets.some((t) =>
      t.role
        ? key === getStaffMemberKey({ id: t.userId, role: t.role, clinicId: t.clinicId ?? null, previousClinicId: t.previousClinicId })
        : key === t.userId,
    );
    if (entryMatches || keyMatches) {
      delete storedSoft[key];
    }
  }
  saveSoftDeletedStaffToStorage(storedSoft);

  state.staffMembers.forEach((m) => {
    if (targets.some((t) => doesStaffMemberMatchTarget(m, t))) {
      storedPerm.add(getStaffMemberKey(m));
    }
  });
  members.forEach((m) => storedPerm.add(getStaffMemberKey(m)));
  targets.forEach((t) => {
    if (t.role) {
      storedPerm.add(
        getStaffMemberKey({
          id: t.userId,
          role: t.role,
          clinicId: t.clinicId ?? null,
          previousClinicId: t.previousClinicId,
        }),
      );
    }
  });
  savePermDeletedStaffToStorage(Array.from(storedPerm));

  return appendAudit(
    {
      ...state,
      staffMembers: state.staffMembers.filter((m) => !targets.some((t) => doesStaffMemberMatchTarget(m, t))),
      doctors: state.doctors.filter(
        (d) =>
          !targets.some(
            (t) =>
              (!t.role || t.role === "doctor") &&
              doesStaffMemberMatchTarget({ id: d.id, role: "doctor", clinicId: d.clinicId, email: d.email }, t),
          ),
      ),
      receptionists: state.receptionists.filter(
        (r) =>
          !targets.some(
            (t) =>
              (!t.role || t.role === "receptionist") &&
              doesStaffMemberMatchTarget({ id: r.id, role: "receptionist", clinicId: r.clinicId, email: r.email }, t),
          ),
      ),
    },
    actor,
    auditMessage,
  );
}

function appendAudit(state: WorkspaceSnapshot, actor: AuthUser, action: string): WorkspaceSnapshot {
  const now = new Date();
  const formattedAction = formatAuditAction(action, actor.clinicId);
  const entry: AuditEntry = {
    id: createId("AUD"),
    user: actor.name,
    action: formattedAction,
    date: now.toISOString().slice(0, 10),
    time: now.toTimeString().slice(0, 5),
    clinicId: actor.clinicId,
  };
  return { ...state, auditLogs: [entry, ...state.auditLogs] };
}

function reducer(state: WorkspaceSnapshot, command: Command): WorkspaceSnapshot {
  switch (command.type) {
    case "snapshot.loaded": {
      const softDeletedMap = new Map<string, string>();
      (state.clinics || []).forEach((c) => {
        if (c.deletedAt) {
          softDeletedMap.set(c.id, c.deletedAt);
        }
      });
      const permDeleted = state.permanentlyDeletedIds || new Set<string>();

      const storedSoftStaff = loadSoftDeletedStaffFromStorage();
      const storedPermStaff = new Set(loadPermDeletedStaffFromStorage());

      const updatedClinics = command.value.clinics
        .filter((c) => !permDeleted.has(c.id))
        .map((c) => {
          const localDeletedAt = softDeletedMap.get(c.id);
          if (localDeletedAt && !c.deletedAt) {
            return { ...c, access: "Suspended" as const, deletedAt: localDeletedAt };
          }
          return c;
        });

      const deletedClinicIds = new Set(
        updatedClinics.filter((c) => Boolean(c.deletedAt)).map((c) => c.id)
      );
      const clinicNameMap = new Map(updatedClinics.map((c) => [c.id, c.name]));

      const resolveMemberWithInviteTime = (m: StaffMember): StaffMember => {
        if (m.invitedAt) return m;
        const inviteTimeMs = getStaffInvitationTime(m);
        return inviteTimeMs ? { ...m, invitedAt: new Date(inviteTimeMs).toISOString() } : m;
      };

      const updatedStaffMembers = command.value.staffMembers
        .filter((m) => {
          const memberWithInv = resolveMemberWithInviteTime(m);
          const evalResult = evaluateStaffInviteStatus(memberWithInv);
          const scopedKey = getStaffMemberKey(memberWithInv);
          if (evalResult.shouldAutoDelete) {
            storedPermStaff.add(scopedKey);
            savePermDeletedStaffToStorage(Array.from(storedPermStaff));
            removeInvitedAt(m.id, m.email, m.clinicId, m.role);
            return false;
          }
          if (storedPermStaff.has(scopedKey)) {
            if (m.status === "Active" || (m.status === "Invited" && !evalResult.isExpired)) {
              storedPermStaff.delete(scopedKey);
              savePermDeletedStaffToStorage(Array.from(storedPermStaff));
              return true;
            }
            return false;
          }
          return true;
        })
        .map((m) => {
          const memberWithInv = resolveMemberWithInviteTime(m);
          const evalResult = evaluateStaffInviteStatus(memberWithInv);
          const currentMember = evalResult.status === "Expired" && memberWithInv.status !== "Expired"
            ? { ...memberWithInv, status: "Expired" as const }
            : memberWithInv;

          // Check if associated clinic is soft-deleted
          const isClinicDeleted = Boolean(
            currentMember.role !== "super_admin" &&
            currentMember.clinicId &&
            deletedClinicIds.has(currentMember.clinicId),
          );
          const clinicDeletedAt = currentMember.clinicId
            ? softDeletedMap.get(currentMember.clinicId) || updatedClinics.find((c) => c.id === currentMember.clinicId)?.deletedAt
            : undefined;

          // Check if this specific (user, role, clinic) assignment was soft-deleted
          const softStaffInfo = findMatchingSoftDeleteEntry(storedSoftStaff, currentMember);

          if (isClinicDeleted) {
            return {
              ...currentMember,
              status: "Inactive" as const,
              deletedAt: currentMember.deletedAt || clinicDeletedAt || new Date().toISOString(),
              deletedBy: currentMember.deletedBy || softStaffInfo?.deletedBy || "Super Admin",
              previousClinicId: currentMember.clinicId,
              previousClinicName: (currentMember.clinicId ? clinicNameMap.get(currentMember.clinicId) : null) || currentMember.previousClinicName || "Clinic",
            };
          }

          if (softStaffInfo) {
            return {
              ...currentMember,
              status: "Inactive" as const,
              deletedAt: currentMember.deletedAt || softStaffInfo.deletedAt,
              deletedBy: currentMember.deletedBy || softStaffInfo.deletedBy || "Super Admin",
              previousClinicId: currentMember.previousClinicId || softStaffInfo.previousClinicId || currentMember.clinicId,
              previousClinicName: currentMember.previousClinicName || softStaffInfo.previousClinicName || (currentMember.clinicId ? clinicNameMap.get(currentMember.clinicId) : null),
            };
          }

          return currentMember;
        });

      // Ensure all receptionists are represented in updatedStaffMembers
      const staffMemberKeys = new Set(updatedStaffMembers.map((m) => getStaffMemberKey(m)));
      const staffMemberEmailRoles = new Set(updatedStaffMembers.map((m) => getStaffEmailRoleClinicKey(m)));

      (command.value.receptionists || []).forEach((r) => {
        const recStaff: StaffMember = {
          id: r.id,
          clinicId: r.clinicId,
          name: r.name,
          email: r.email,
          phone: r.phone,
          role: "receptionist",
          status: (r.status as StaffMember["status"]) || "Invited",
          shift: r.shift,
        };
        const isSoft = findMatchingSoftDeleteEntry(storedSoftStaff, recStaff);
        const isPerm = storedPermStaff.has(getStaffMemberKey(recStaff));
        if (r.status === "Inactive" || isSoft || isPerm) return;
        const matchingStaff = findMatchingStaffRoleMember(updatedStaffMembers, {
          id: r.id,
          role: "receptionist",
          clinicId: r.clinicId,
          email: r.email,
        });
        if (matchingStaff && (matchingStaff.deletedAt || matchingStaff.status === "Inactive")) return;
        const key = getStaffMemberKey(recStaff);
        const emailRole = getStaffEmailRoleClinicKey(recStaff);
        if (!staffMemberKeys.has(key) && (!emailRole || !staffMemberEmailRoles.has(emailRole))) {
          const memberWithInv = resolveMemberWithInviteTime(recStaff);
          const evalResult = evaluateStaffInviteStatus(memberWithInv);
          if (!evalResult.shouldAutoDelete) {
            updatedStaffMembers.push(recStaff);
            staffMemberKeys.add(key);
            if (emailRole) staffMemberEmailRoles.add(emailRole);
          }
        }
      });

      // Ensure all doctors are represented in updatedStaffMembers
      (command.value.doctors || []).forEach((d) => {
        const docStaff: StaffMember = {
          id: d.id,
          clinicId: d.clinicId,
          name: d.name,
          email: d.email,
          phone: d.phone,
          role: "doctor",
          status: (d.status as StaffMember["status"]) || "Invited",
          specialty: d.specialty,
        };
        const isSoft = findMatchingSoftDeleteEntry(storedSoftStaff, docStaff);
        const isPerm = storedPermStaff.has(getStaffMemberKey(docStaff));
        if (d.status === "Inactive" || isSoft || isPerm) return;
        const matchingStaff = findMatchingStaffRoleMember(updatedStaffMembers, {
          id: d.id,
          role: "doctor",
          clinicId: d.clinicId,
          email: d.email,
        });
        if (matchingStaff && (matchingStaff.deletedAt || matchingStaff.status === "Inactive")) return;
        const key = getStaffMemberKey(docStaff);
        const emailRole = getStaffEmailRoleClinicKey(docStaff);
        if (!staffMemberKeys.has(key) && (!emailRole || !staffMemberEmailRoles.has(emailRole))) {
          const memberWithInv = resolveMemberWithInviteTime(docStaff);
          const evalResult = evaluateStaffInviteStatus(memberWithInv);
          if (!evalResult.shouldAutoDelete) {
            updatedStaffMembers.push(docStaff);
            staffMemberKeys.add(key);
            if (emailRole) staffMemberEmailRoles.add(emailRole);
          }
        }
      });

      // Ensure any soft-deleted role entries from storage are preserved in updatedStaffMembers
      // without touching active sibling roles for the same user ID or email.
      for (const [key, soft] of Object.entries(storedSoftStaff)) {
        if (!soft.member || storedPermStaff.has(key)) continue;
        const memberKey = getStaffMemberKey(soft.member);
        const emailRoleKey = getStaffEmailRoleClinicKey(soft.member);
        if (
          storedPermStaff.has(memberKey) ||
          staffMemberKeys.has(memberKey) ||
          (emailRoleKey && staffMemberEmailRoles.has(emailRoleKey))
        ) {
          continue;
        }
        updatedStaffMembers.push({
          ...soft.member,
          status: "Inactive",
          deletedAt: soft.member.deletedAt || soft.deletedAt,
          deletedBy: soft.member.deletedBy || soft.deletedBy || "Super Admin",
          previousClinicId: soft.member.previousClinicId || soft.previousClinicId || soft.member.clinicId,
          previousClinicName:
            soft.member.previousClinicName ||
            soft.previousClinicName ||
            (soft.member.clinicId ? clinicNameMap.get(soft.member.clinicId) : null),
        });
        staffMemberKeys.add(memberKey);
        if (emailRoleKey) staffMemberEmailRoles.add(emailRoleKey);
      }

      const storedSoftPatients = loadSoftDeletedPatientsFromStorage();
      const storedPermPatients = new Set(loadPermDeletedPatientsFromStorage());

      const updatedPatients = (command.value.patients || [])
        .filter((p) => !storedPermPatients.has(p.id))
        .map((p) => {
          const softPatientInfo = storedSoftPatients[p.id];
          if (softPatientInfo) {
            return {
              ...p,
              deletedAt: p.deletedAt || softPatientInfo.deletedAt,
              deletedBy: p.deletedBy || softPatientInfo.deletedBy || "Clinical Admin",
            };
          }
          return p;
        });

      const storedDetailsMap = loadStaffDetailsMap();
      const updatedStaffMembersEnriched = updatedStaffMembers.map((m) => {
        const stored = storedDetailsMap[m.id]
          || (m.email ? storedDetailsMap[m.email.toLowerCase()] : null)
          || getStoredStaffDetails(m.id, m.email);
        if (stored?.name && stored.name !== m.name) {
          return { ...m, name: stored.name, phone: stored.phone || m.phone };
        }
        return m;
      });

      const enrichedDoctors = (command.value.doctors || []).map((d) => {
        const dCleanName = (d.name || "").replace(/^Dr\.?\s+/i, "").trim().toLowerCase();
        const stored = storedDetailsMap[d.id]
          || (d.email ? storedDetailsMap[d.email.toLowerCase()] : null)
          || (d.name ? storedDetailsMap[d.name] || storedDetailsMap[d.name.toLowerCase()] : null)
          || (dCleanName ? storedDetailsMap[dCleanName] : null)
          || getStoredStaffDetails(d.id, d.email || d.name);
        if (!stored) return d;
        return {
          ...d,
          name: stored.name || d.name,
          phone: stored.phone || d.phone,
          specialty: stored.specialty || d.specialty,
          gender: stored.gender !== undefined ? stored.gender : d.gender,
          qualification: stored.qualification !== undefined ? stored.qualification : d.qualification,
          medicalRegistrationNumber: stored.medicalRegistrationNumber !== undefined ? stored.medicalRegistrationNumber : d.medicalRegistrationNumber,
          experienceYears: stored.experienceYears !== undefined ? stored.experienceYears : d.experienceYears,
          consultationFee: stored.consultationFee !== undefined ? stored.consultationFee : d.consultationFee,
          workingHours: stored.workingHours !== undefined ? stored.workingHours : d.workingHours,
          notes: stored.notes !== undefined ? stored.notes : d.notes,
        };
      });

      const enrichedReceptionists = (command.value.receptionists || []).map((r) => {
        const stored = storedDetailsMap[r.id]
          || (r.email ? storedDetailsMap[r.email.toLowerCase()] : null)
          || getStoredStaffDetails(r.id, r.email);
        if (!stored) return r;
        return {
          ...r,
          name: stored.name || r.name,
          phone: stored.phone || r.phone,
          shift: stored.shift || r.shift,
        };
      });

      // Synchronize doctor name changes across appointments, prescriptions, and patients
      const doctorIdToNameMap = new Map<string, string>();
      const doctorOldNameToNewMap = new Map<string, string>();
      enrichedDoctors.forEach((d) => {
        doctorIdToNameMap.set(d.id, d.name);
        if (d.email) doctorIdToNameMap.set(d.email.toLowerCase(), d.name);
        const origDoctor = (command.value.doctors || []).find((od) => od.id === d.id);
        if (origDoctor && origDoctor.name && origDoctor.name !== d.name) {
          doctorOldNameToNewMap.set(origDoctor.name, d.name);
          const cleanOld = origDoctor.name.replace(/^Dr\.?\s+/i, "").trim();
          if (cleanOld) doctorOldNameToNewMap.set(cleanOld, d.name);
        }
      });

      const syncedAppointments = (command.value.appointments || []).map((a) => {
        const newName = (a.doctorId ? doctorIdToNameMap.get(a.doctorId) : null) || doctorOldNameToNewMap.get(a.doctor);
        if (newName && newName !== a.doctor) {
          return { ...a, doctor: newName };
        }
        return a;
      });

      const storedSoftPrescriptions = loadSoftDeletedPrescriptionsFromStorage();
      const storedPermPrescriptions = new Set(loadPermDeletedPrescriptionsFromStorage());

      const syncedPrescriptions = (command.value.prescriptions || [])
        .filter((pr) => !storedPermPrescriptions.has(pr.id))
        .map((pr) => {
          const newName = (pr.doctorId ? doctorIdToNameMap.get(pr.doctorId) : null) || doctorOldNameToNewMap.get(pr.doctor);
          const softRxInfo = storedSoftPrescriptions[pr.id];
          return {
            ...pr,
            doctor: newName && newName !== pr.doctor ? newName : pr.doctor,
            deletedAt: pr.deletedAt || softRxInfo?.deletedAt,
            deletedBy: pr.deletedBy || (softRxInfo ? softRxInfo.deletedBy || "Clinical Admin" : undefined),
          };
        });

      const syncedPatients = updatedPatients.map((p) => {
        const newName = (p.doctorId ? doctorIdToNameMap.get(p.doctorId) : null) || (p.doctor ? doctorOldNameToNewMap.get(p.doctor) : null);
        if (newName && newName !== p.doctor) {
          return { ...p, doctor: newName };
        }
        return p;
      });

      const syncedClinics = updatedClinics.map((c) => {
        const matchingAdmin = updatedStaffMembersEnriched.find(
          (m) => m.clinicId === c.id && m.role === "clinic_admin"
        );
        if (matchingAdmin?.name && matchingAdmin.name !== c.adminName) {
          return { ...c, adminName: matchingAdmin.name };
        }
        return c;
      });

      const storedSoftBills = loadSoftDeletedBillsFromStorage();
      const storedPermBills = new Set(loadPermDeletedBillsFromStorage());

      const updatedBills = (command.value.bills || [])
        .filter((b) => !storedPermBills.has(b.id))
        .map((b) => {
          const softBillInfo = storedSoftBills[b.id];
          if (softBillInfo) {
            return {
              ...b,
              deletedAt: b.deletedAt || softBillInfo.deletedAt,
              deletedBy: b.deletedBy || softBillInfo.deletedBy || "Clinical Admin",
            };
          }
          return b;
        });

      return {
        ...command.value,
        clinics: syncedClinics,
        doctors: enrichedDoctors,
        receptionists: enrichedReceptionists,
        staffMembers: updatedStaffMembersEnriched,
        patients: syncedPatients,
        bills: updatedBills,
        appointments: syncedAppointments,
        prescriptions: syncedPrescriptions,
        permanentlyDeletedIds: permDeleted,
      };
    }
    case "clinic.created":
      return appendAudit(
        { ...state, clinics: [command.value, ...state.clinics] },
        command.actor,
        `Created clinic ${command.value.id}`,
      );
    case "doctor.created": {
      const clinics = state.clinics.map(clinic =>
        clinic.id === command.value.clinicId ? { ...clinic, doctors: clinic.doctors + 1 } : clinic
      );
      return appendAudit(
        { ...state, clinics, doctors: [command.value, ...state.doctors] },
        command.actor,
        `Added doctor ${command.value.id}`,
      );
    }
    case "receptionist.created": {
      const clinics = state.clinics.map(clinic =>
        clinic.id === command.value.clinicId ? { ...clinic, receptionists: clinic.receptionists + 1 } : clinic
      );
      return appendAudit(
        { ...state, clinics, receptionists: [command.value, ...state.receptionists] },
        command.actor,
        `Added receptionist ${command.value.id}`,
      );
    }
    case "patient.created": {
      const clinics = state.clinics.map(clinic =>
        clinic.id === command.value.clinicId ? { ...clinic, patients: clinic.patients + 1 } : clinic
      );
      return appendAudit(
        { ...state, clinics, patients: [command.value, ...state.patients] },
        command.actor,
        `Registered patient ${command.value.id}`,
      );
    }
    case "patient.updated": {
      return appendAudit(
        {
          ...state,
          patients: state.patients.map((p) => p.id === command.value.id ? { ...p, ...command.value } : p),
        },
        command.actor,
        `Updated patient ${command.value.name} (${command.value.id})`,
      );
    }
    case "staff.updated": {
      const {
        id,
        name,
        phone,
        specialty,
        gender,
        qualification,
        medicalRegistrationNumber,
        experienceYears,
        consultationFee,
        workingHours,
        notes,
        shift,
        status,
      } = command.value;

      const targetMember = state.staffMembers.find((m) => m.id === id)
        || state.doctors.find((d) => d.id === id)
        || state.receptionists.find((r) => r.id === id);
      saveStaffDetails(
        id,
        {
          ...(name ? { name } : {}),
          ...(phone !== undefined ? { phone } : {}),
          ...(specialty ? { specialty } : {}),
          ...(gender !== undefined ? { gender } : {}),
          ...(qualification !== undefined ? { qualification } : {}),
          ...(medicalRegistrationNumber !== undefined ? { medicalRegistrationNumber } : {}),
          ...(experienceYears !== undefined ? { experienceYears } : {}),
          ...(consultationFee !== undefined ? { consultationFee } : {}),
          ...(workingHours !== undefined ? { workingHours } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(shift !== undefined ? { shift } : {}),
        },
        targetMember?.email
      );

      // Keep individual cf_profile_doctor_* and cf_profile_receptionist_* in sync
      if (typeof window !== "undefined") {
        try {
          const docKeyId = `cf_profile_doctor_${id}`;
          const recKeyId = `cf_profile_receptionist_${id}`;
          const existingDoc = localStorage.getItem(docKeyId);
          if (existingDoc || specialty !== undefined || qualification !== undefined) {
            const parsed = existingDoc ? JSON.parse(existingDoc) : {};
            const updated = {
              ...parsed,
              id,
              ...(name ? { name } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(specialty !== undefined ? { specialty } : {}),
              ...(gender !== undefined ? { gender } : {}),
              ...(qualification !== undefined ? { qualification } : {}),
              ...(medicalRegistrationNumber !== undefined ? { medicalRegistrationNumber } : {}),
              ...(experienceYears !== undefined ? { experienceYears } : {}),
              ...(consultationFee !== undefined ? { consultationFee } : {}),
              ...(workingHours !== undefined ? { workingHours } : {}),
              ...(notes !== undefined ? { notes } : {}),
            };
            localStorage.setItem(docKeyId, JSON.stringify(updated));
            if (targetMember?.email) {
              localStorage.setItem(`cf_profile_doctor_${targetMember.email.toLowerCase()}`, JSON.stringify(updated));
            }
          }

          const existingRec = localStorage.getItem(recKeyId);
          if (existingRec || shift !== undefined || (targetMember && (targetMember as any).role === "receptionist")) {
            const parsed = existingRec ? JSON.parse(existingRec) : {};
            const updated = {
              ...parsed,
              id,
              ...(name ? { name } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(shift !== undefined ? { shift } : {}),
            };
            localStorage.setItem(recKeyId, JSON.stringify(updated));
            if (targetMember?.email) {
              localStorage.setItem(`cf_profile_receptionist_${targetMember.email.toLowerCase()}`, JSON.stringify(updated));
            }
          }
        } catch {
          // ignore
        }
      }

      const oldDoctor = state.doctors.find((d) => d.id === id);
      const oldDoctorName = oldDoctor?.name || targetMember?.name;
      const cleanOldDoctorName = oldDoctorName ? oldDoctorName.replace(/^Dr\.?\s+/i, "").trim() : null;
      const newDoctorName = name && oldDoctorName && oldDoctorName !== name ? name : null;

      const isClinicAdmin = targetMember?.role === "clinic_admin";
      const newAdminName = name && isClinicAdmin ? name : null;

      return appendAudit(
        {
          ...state,
          staffMembers: state.staffMembers.map((m) => {
            if (m.id !== id && (!targetMember?.email || !m.email || m.email.toLowerCase() !== targetMember.email.toLowerCase())) return m;
            return {
              ...m,
              ...(name ? { name } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(status ? { status } : {}),
            };
          }),
          doctors: state.doctors.map((d) => {
            if (d.id !== id && (!targetMember?.email || !d.email || d.email.toLowerCase() !== targetMember.email.toLowerCase())) return d;
            return {
              ...d,
              ...(name ? { name } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(specialty ? { specialty } : {}),
              ...(gender !== undefined ? { gender } : {}),
              ...(qualification !== undefined ? { qualification } : {}),
              ...(medicalRegistrationNumber !== undefined ? { medicalRegistrationNumber } : {}),
              ...(experienceYears !== undefined ? { experienceYears } : {}),
              ...(consultationFee !== undefined ? { consultationFee } : {}),
              ...(workingHours !== undefined ? { workingHours } : {}),
              ...(notes !== undefined ? { notes } : {}),
              ...(status ? { status } : {}),
            };
          }),
          receptionists: state.receptionists.map((r) => {
            if (r.id !== id && (!targetMember?.email || !r.email || r.email.toLowerCase() !== targetMember.email.toLowerCase())) return r;
            return {
              ...r,
              ...(name ? { name } : {}),
              ...(phone !== undefined ? { phone } : {}),
              ...(shift ? { shift } : {}),
              ...(status ? { status } : {}),
            };
          }),
          clinics: newAdminName && targetMember?.clinicId
            ? state.clinics.map((c) =>
                c.id === targetMember.clinicId ? { ...c, adminName: newAdminName } : c
              )
            : state.clinics,
          appointments: newDoctorName
            ? state.appointments.map((a) =>
                a.doctorId === id || (oldDoctorName && a.doctor === oldDoctorName) || (cleanOldDoctorName && a.doctor === cleanOldDoctorName)
                  ? { ...a, doctor: newDoctorName }
                  : a
              )
            : state.appointments,
          patients: newDoctorName
            ? state.patients.map((p) =>
                p.doctorId === id || (oldDoctorName && p.doctor === oldDoctorName) || (cleanOldDoctorName && p.doctor === cleanOldDoctorName)
                  ? { ...p, doctor: newDoctorName }
                  : p
              )
            : state.patients,
          prescriptions: newDoctorName
            ? state.prescriptions.map((pr) =>
                pr.doctorId === id || (oldDoctorName && pr.doctor === oldDoctorName) || (cleanOldDoctorName && pr.doctor === cleanOldDoctorName)
                  ? { ...pr, doctor: newDoctorName }
                  : pr
              )
            : state.prescriptions,
        },
        command.actor,
        `Updated staff details for user ${id}`,
      );
    }
    case "appointment.created":
      return appendAudit(
        { ...state, appointments: [command.value, ...state.appointments] },
        command.actor,
        `Created appointment ${command.value.id}`,
      );
    case "appointment.updated":
      return appendAudit(
        {
          ...state,
          appointments: state.appointments.map(item => item.id === command.value.id ? command.value : item),
          patients: command.value.status === "Completed"
            ? state.patients.map((patient) => patient.id === command.value.patientId
              ? { ...patient, lastVisit: command.value.date, status: "Active" }
              : patient)
            : state.patients,
        },
        command.actor,
        `Updated appointment ${command.value.id}`,
      );
    case "prescription.saved": {
      const exists = state.prescriptions.some(item => item.id === command.value.id);
      return appendAudit(
        {
          ...state,
          prescriptions: exists
            ? state.prescriptions.map(item => item.id === command.value.id ? command.value : item)
            : [command.value, ...state.prescriptions],
        },
        command.actor,
        `${exists ? "Updated" : "Signed"} prescription ${command.value.id}`,
      );
    }
    case "prescription.deleted":
      return appendAudit(
        {
          ...state,
          prescriptions: state.prescriptions.filter(item => item.id !== command.id),
        },
        command.actor,
        `Deleted prescription ${command.id}`,
      );
    case "labs.saved":
      return appendAudit(
        { ...state, labReports: [...command.values, ...state.labReports.filter(existing => !command.values.some(item => item.id === existing.id))] },
        command.actor,
        `Saved ${command.values.length} lab report${command.values.length === 1 ? "" : "s"}`,
      );
    case "bill.created":
      return appendAudit(
        { ...state, bills: [command.value, ...state.bills] },
        command.actor,
        `Created invoice ${command.value.id}`,
      );
    case "bill.updated":
      return appendAudit(
        { ...state, bills: state.bills.map(item => item.id === command.value.id ? command.value : item) },
        command.actor,
        `Updated invoice ${command.value.id} to ${command.value.status}`,
      );
    case "staff.invited": {
      const now = command.value.invitedAt || new Date().toISOString();
      clearStaleStaffDeletionForInvite(
        command.value.email,
        command.value.clinicId,
        command.value.role,
        command.value.id,
      );
      saveInvitedAt(
        command.value.id,
        command.value.email,
        now,
        command.value.clinicId,
        command.value.role,
      );
      const nextMember: StaffMember = { ...command.value, invitedAt: now };
      const nextKey = getStaffMemberKey(nextMember);
      const nextEmailRoleKey = getStaffEmailRoleClinicKey(nextMember);
      const remaining = state.staffMembers.filter((existing) => {
        if (getStaffMemberKey(existing) === nextKey) return false;
        const existingEmailRoleKey = getStaffEmailRoleClinicKey(existing);
        if (nextEmailRoleKey && existingEmailRoleKey === nextEmailRoleKey) return false;
        return true;
      });
      return appendAudit(
        { ...state, staffMembers: [nextMember, ...remaining] },
        command.actor,
        `Invited ${command.value.role} ${command.value.email}`,
      );
    }
    case "staff.deactivated":
      return appendAudit(
        {
          ...state,
          staffMembers: state.staffMembers.map((member) =>
            member.id === command.userId ? { ...member, status: "Inactive" } : member
          ),
          doctors: state.doctors.map((doctor) =>
            doctor.id === command.userId ? { ...doctor, status: "Inactive" } : doctor
          ),
          receptionists: state.receptionists.map((receptionist) =>
            receptionist.id === command.userId
              ? { ...receptionist, status: "Inactive" }
              : receptionist
          ),
        },
        command.actor,
        `Deactivated staff member ${command.userId}`,
      );
    case "facility.created":
      return appendAudit(
        { ...state, facilities: [command.value, ...state.facilities] },
        command.actor,
        `Created facility ${command.value.id}`,
      );
    case "clinic.accessChanged": {
      const nextAccess = command.active ? "Allowed" : "Suspended";
      const nextStatus = command.active ? "Active" : "Inactive";
      return appendAudit(
        {
          ...state,
          clinics: state.clinics.map((c) =>
            c.id === command.clinicId
              ? { ...c, access: nextAccess, status: command.active ? (c.status === "Suspended" ? "Active" : c.status) : "Suspended" }
              : c
          ),
          staffMembers: state.staffMembers.map((m) =>
            m.clinicId === command.clinicId
              ? { ...m, status: nextStatus }
              : m
          ),
          doctors: state.doctors.map((d) =>
            d.clinicId === command.clinicId
              ? { ...d, status: nextStatus }
              : d
          ),
          receptionists: state.receptionists.map((r) =>
            r.clinicId === command.clinicId
              ? { ...r, status: nextStatus }
              : r
          ),
        },
        command.actor,
        `${command.active ? "Restored" : "Suspended/Deleted"} clinic ${command.clinicId} and cascaded to all associated users`,
      );
    }
    case "clinic.soft_deleted": {
      deactivateClinicAccounts(command.id);
      const now = new Date().toISOString();
      const clinicObj = state.clinics.find((c) => c.id === command.id);
      const storedSoft = loadSoftDeletedStaffFromStorage();
      state.staffMembers.forEach((m) => {
        if (m.role !== "super_admin" && m.clinicId === command.id) {
          storedSoft[getStaffMemberKey(m)] = {
            deletedAt: now,
            deletedBy: command.actor.name,
            previousClinicId: m.clinicId,
            previousClinicName: clinicObj?.name || "Clinic",
            member: {
              ...m,
              status: "Inactive",
              deletedAt: now,
              deletedBy: command.actor.name,
              previousClinicId: m.clinicId,
              previousClinicName: clinicObj?.name || "Clinic",
            },
          };
        }
      });
      saveSoftDeletedStaffToStorage(storedSoft);
      return appendAudit(
        {
          ...state,
          clinics: state.clinics.map((c) =>
            c.id === command.id
              ? { ...c, access: "Suspended", deletedAt: now, deletedBy: command.actor.name }
              : c
          ),
          staffMembers: state.staffMembers.map((m) =>
            m.role !== "super_admin" && m.clinicId === command.id
              ? {
                  ...m,
                  status: "Inactive",
                  deletedAt: now,
                  deletedBy: command.actor.name,
                  previousClinicId: m.clinicId,
                  previousClinicName: clinicObj?.name || "Clinic",
                }
              : m
          ),
          doctors: state.doctors.map((d) =>
            d.clinicId === command.id ? { ...d, status: "Inactive" } : d
          ),
          receptionists: state.receptionists.map((r) =>
            r.clinicId === command.id ? { ...r, status: "Inactive" } : r
          ),
        },
        command.actor,
        `Soft deleted clinic ${command.id} and deactivated all associated users`,
      );
    }
    case "clinic.restored": {
      reactivateClinicAccounts(command.id);
      const storedSoft = loadSoftDeletedStaffFromStorage();
      state.staffMembers.forEach((m) => {
        if (m.role !== "super_admin" && (m.clinicId === command.id || m.previousClinicId === command.id)) {
          delete storedSoft[getStaffMemberKey(m)];
          delete storedSoft[m.id];
        }
      });
      saveSoftDeletedStaffToStorage(storedSoft);
      return appendAudit(
        {
          ...state,
          clinics: state.clinics.map((c) =>
            c.id === command.id
              ? { ...c, access: "Allowed", deletedAt: undefined, deletedBy: undefined }
              : c
          ),
          staffMembers: state.staffMembers.map((m) =>
            m.role !== "super_admin" && (m.clinicId === command.id || m.previousClinicId === command.id)
              ? {
                  ...m,
                  status: m.tempPassword ? "Invited" : "Active",
                  deletedAt: undefined,
                  deletedBy: undefined,
                }
              : m
          ),
          doctors: state.doctors.map((d) =>
            d.clinicId === command.id ? { ...d, status: "Active" } : d
          ),
          receptionists: state.receptionists.map((r) =>
            r.clinicId === command.id ? { ...r, status: "Active" } : r
          ),
        },
        command.actor,
        `Restored clinic ${command.id} and reactivated associated users`,
      );
    }
    case "clinic.permanently_deleted": {
      deleteClinicAccounts(command.id);
      const nextPerm = new Set(state.permanentlyDeletedIds || []);
      nextPerm.add(command.id);

      const storedSoft = loadSoftDeletedStaffFromStorage();
      const storedPerm = new Set(loadPermDeletedStaffFromStorage());
      state.staffMembers.forEach((m) => {
        if (m.role !== "super_admin" && (m.clinicId === command.id || m.previousClinicId === command.id)) {
          delete storedSoft[getStaffMemberKey(m)];
          delete storedSoft[m.id];
          storedPerm.add(getStaffMemberKey(m));
        }
      });
      saveSoftDeletedStaffToStorage(storedSoft);
      savePermDeletedStaffToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          clinics: state.clinics.filter((c) => c.id !== command.id),
          staffMembers: state.staffMembers.filter(
            (m) => m.role === "super_admin" || (m.clinicId !== command.id && m.previousClinicId !== command.id),
          ),
          doctors: state.doctors.filter((d) => d.clinicId !== command.id),
          receptionists: state.receptionists.filter((r) => r.clinicId !== command.id),
          patients: state.patients.filter((p) => p.clinicId !== command.id),
          appointments: state.appointments.filter((a) => a.clinicId !== command.id),
          prescriptions: state.prescriptions.filter((pr) => pr.clinicId !== command.id),
          labReports: state.labReports.filter((lr) => lr.clinicId !== command.id),
          bills: state.bills.filter((b) => b.clinicId !== command.id),
          facilities: state.facilities.filter((f) => f.clinicId !== command.id),
          permanentlyDeletedIds: nextPerm,
        },
        command.actor,
        `Permanently deleted clinic ${command.id} and removed all associated users`,
      );
    }
    case "clinic.updated": {
      const updated = command.value;
      return appendAudit(
        {
          ...state,
          clinics: state.clinics.map((c) =>
            c.id === updated.id
              ? {
                  ...c,
                  name: updated.name,
                  city: updated.city,
                  email: updated.email ?? c.email,
                  phone: updated.phone ?? c.phone,
                  address: updated.address ?? c.address,
                  logoName: updated.logoName ?? c.logoName,
                  adminName: updated.adminName ?? c.adminName,
                  adminEmail: updated.adminEmail ?? c.adminEmail,
                  adminPhone: updated.adminPhone ?? c.adminPhone,
                }
              : c
          ),
          staffMembers: state.staffMembers.map((m) =>
            m.clinicId === updated.id && m.role === "clinic_admin"
              ? {
                  ...m,
                  name: updated.adminName || m.name,
                  email: updated.adminEmail || m.email,
                  phone: updated.adminPhone || m.phone,
                }
              : m
          ),
        },
        command.actor,
        `Updated clinic ${updated.id}`,
      );
    }
    case "clinic.bulk_soft_deleted": {
      const idSet = new Set(command.ids);
      command.ids.forEach((id) => deactivateClinicAccounts(id));
      const now = new Date().toISOString();
      const clinicMap = new Map(state.clinics.map((c) => [c.id, c.name]));

      const storedSoft = loadSoftDeletedStaffFromStorage();
      state.staffMembers.forEach((m) => {
        if (m.role !== "super_admin" && m.clinicId && idSet.has(m.clinicId)) {
          const prevClinicName = clinicMap.get(m.clinicId) || "Clinic";
          storedSoft[getStaffMemberKey(m)] = {
            deletedAt: now,
            deletedBy: command.actor.name,
            previousClinicId: m.clinicId,
            previousClinicName: prevClinicName,
            member: {
              ...m,
              status: "Inactive",
              deletedAt: now,
              deletedBy: command.actor.name,
              previousClinicId: m.clinicId,
              previousClinicName: prevClinicName,
            },
          };
        }
      });
      saveSoftDeletedStaffToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          clinics: state.clinics.map((c) =>
            idSet.has(c.id)
              ? { ...c, access: "Suspended", deletedAt: now, deletedBy: command.actor.name }
              : c
          ),
          staffMembers: state.staffMembers.map((m) =>
            m.role !== "super_admin" && m.clinicId && idSet.has(m.clinicId)
              ? {
                  ...m,
                  status: "Inactive",
                  deletedAt: now,
                  deletedBy: command.actor.name,
                  previousClinicId: m.clinicId,
                  previousClinicName: clinicMap.get(m.clinicId) || "Clinic",
                }
              : m
          ),
          doctors: state.doctors.map((d) =>
            idSet.has(d.clinicId) ? { ...d, status: "Inactive" } : d
          ),
          receptionists: state.receptionists.map((r) =>
            idSet.has(r.clinicId) ? { ...r, status: "Inactive" } : r
          ),
        },
        command.actor,
        `Soft deleted ${command.ids.length} clinics and deactivated associated users`,
      );
    }
    case "clinic.bulk_restored": {
      const idSet = new Set(command.ids);
      command.ids.forEach((id) => reactivateClinicAccounts(id));

      const storedSoft = loadSoftDeletedStaffFromStorage();
      state.staffMembers.forEach((m) => {
        if (m.role !== "super_admin" && ((m.clinicId && idSet.has(m.clinicId)) || (m.previousClinicId && idSet.has(m.previousClinicId)))) {
          delete storedSoft[getStaffMemberKey(m)];
          delete storedSoft[m.id];
        }
      });
      saveSoftDeletedStaffToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          clinics: state.clinics.map((c) =>
            idSet.has(c.id)
              ? { ...c, access: "Allowed", deletedAt: undefined, deletedBy: undefined }
              : c
          ),
          staffMembers: state.staffMembers.map((m) =>
            m.role !== "super_admin" && ((m.clinicId && idSet.has(m.clinicId)) || (m.previousClinicId && idSet.has(m.previousClinicId)))
              ? {
                  ...m,
                  status: m.tempPassword ? "Invited" : "Active",
                  deletedAt: undefined,
                  deletedBy: undefined,
                }
              : m
          ),
          doctors: state.doctors.map((d) =>
            idSet.has(d.clinicId) ? { ...d, status: "Active" } : d
          ),
          receptionists: state.receptionists.map((r) =>
            idSet.has(r.clinicId) ? { ...r, status: "Active" } : r
          ),
        },
        command.actor,
        `Restored ${command.ids.length} clinics and reactivated associated users`,
      );
    }
    case "clinic.bulk_permanently_deleted": {
      const idSet = new Set(command.ids);
      command.ids.forEach((id) => deleteClinicAccounts(id));
      const nextPerm = new Set(state.permanentlyDeletedIds || []);
      command.ids.forEach((id) => nextPerm.add(id));

      const storedSoft = loadSoftDeletedStaffFromStorage();
      const storedPerm = new Set(loadPermDeletedStaffFromStorage());
      state.staffMembers.forEach((m) => {
        if (m.role !== "super_admin" && ((m.clinicId && idSet.has(m.clinicId)) || (m.previousClinicId && idSet.has(m.previousClinicId)))) {
          delete storedSoft[getStaffMemberKey(m)];
          delete storedSoft[m.id];
          storedPerm.add(getStaffMemberKey(m));
        }
      });
      saveSoftDeletedStaffToStorage(storedSoft);
      savePermDeletedStaffToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          clinics: state.clinics.filter((c) => !idSet.has(c.id)),
          staffMembers: state.staffMembers.filter(
            (m) => m.role === "super_admin" || ((!m.clinicId || !idSet.has(m.clinicId)) && (!m.previousClinicId || !idSet.has(m.previousClinicId))),
          ),
          doctors: state.doctors.filter((d) => !idSet.has(d.clinicId)),
          receptionists: state.receptionists.filter((r) => !idSet.has(r.clinicId)),
          patients: state.patients.filter((p) => !idSet.has(p.clinicId)),
          appointments: state.appointments.filter((a) => !idSet.has(a.clinicId)),
          prescriptions: state.prescriptions.filter((pr) => !idSet.has(pr.clinicId)),
          labReports: state.labReports.filter((lr) => !idSet.has(lr.clinicId)),
          bills: state.bills.filter((b) => !idSet.has(b.clinicId)),
          facilities: state.facilities.filter((f) => !idSet.has(f.clinicId)),
          permanentlyDeletedIds: nextPerm,
        },
        command.actor,
        `Permanently deleted ${command.ids.length} clinics and removed all associated users`,
      );
    }
    case "staff.soft_deleted": {
      return applyStaffSoftDelete(
        state,
        [toStaffRoleTarget(command.userId, command.scope)],
        command.actor,
        `Soft deleted staff user ${command.userId}${command.scope?.role ? ` (${command.scope.role})` : ""}`,
      );
    }
    case "staff.restored": {
      return applyStaffRestore(
        state,
        [toStaffRoleTarget(command.userId, command.scope)],
        command.actor,
        `Restored staff user ${command.userId}${command.scope?.role ? ` (${command.scope.role})` : ""}`,
      );
    }
    case "staff.permanently_deleted": {
      return applyStaffPermanentDelete(
        state,
        [toStaffRoleTarget(command.userId, command.scope)],
        command.actor,
        `Permanently deleted staff user ${command.userId}${command.scope?.role ? ` (${command.scope.role})` : ""}`,
      );
    }
    case "staff.invitation_resent": {
      const resentAt = command.invitedAt || new Date().toISOString();
      return appendAudit(
        {
          ...state,
          staffMembers: state.staffMembers.map((m) =>
            m.id === command.userId ? { ...m, status: "Invited", invitedAt: resentAt } : m
          ),
        },
        command.actor,
        `Resent invitation to staff user ${command.userId}`,
      );
    }
    case "staff.bulk_soft_deleted": {
      return applyStaffSoftDelete(
        state,
        command.userIds,
        command.actor,
        `Soft deleted ${command.userIds.length} staff members`,
      );
    }
    case "staff.bulk_restored": {
      return applyStaffRestore(
        state,
        command.userIds,
        command.actor,
        `Restored ${command.userIds.length} staff members`,
      );
    }
    case "staff.bulk_permanently_deleted": {
      return applyStaffPermanentDelete(
        state,
        command.userIds,
        command.actor,
        `Permanently deleted ${command.userIds.length} staff members`,
      );
    }
    case "patient.soft_deleted": {
      const now = new Date().toISOString();
      const patient = state.patients.find((p) => p.id === command.patientId);
      const storedSoft = loadSoftDeletedPatientsFromStorage();
      storedSoft[command.patientId] = {
        deletedAt: now,
        deletedBy: command.actor.name,
        clinicId: patient?.clinicId,
      };
      saveSoftDeletedPatientsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          patients: state.patients.map((p) =>
            p.id === command.patientId
              ? { ...p, deletedAt: now, deletedBy: command.actor.name }
              : p
          ),
        },
        command.actor,
        `Soft deleted patient ${command.patientId}`,
      );
    }
    case "patient.restored": {
      const storedSoft = loadSoftDeletedPatientsFromStorage();
      delete storedSoft[command.patientId];
      saveSoftDeletedPatientsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          patients: state.patients.map((p) =>
            p.id === command.patientId
              ? { ...p, deletedAt: undefined, deletedBy: undefined }
              : p
          ),
        },
        command.actor,
        `Restored patient ${command.patientId}`,
      );
    }
    case "patient.permanently_deleted": {
      const storedSoft = loadSoftDeletedPatientsFromStorage();
      delete storedSoft[command.patientId];
      saveSoftDeletedPatientsToStorage(storedSoft);

      const storedPerm = new Set(loadPermDeletedPatientsFromStorage());
      storedPerm.add(command.patientId);
      savePermDeletedPatientsToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          patients: state.patients.filter((p) => p.id !== command.patientId),
        },
        command.actor,
        `Permanently deleted patient ${command.patientId}`,
      );
    }
    case "patient.bulk_soft_deleted": {
      const idSet = new Set(command.patientIds);
      const now = new Date().toISOString();
      const storedSoft = loadSoftDeletedPatientsFromStorage();
      state.patients.forEach((p) => {
        if (idSet.has(p.id)) {
          storedSoft[p.id] = {
            deletedAt: now,
            deletedBy: command.actor.name,
            clinicId: p.clinicId,
          };
        }
      });
      saveSoftDeletedPatientsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          patients: state.patients.map((p) =>
            idSet.has(p.id)
              ? { ...p, deletedAt: now, deletedBy: command.actor.name }
              : p
          ),
        },
        command.actor,
        `Soft deleted ${command.patientIds.length} patients`,
      );
    }
    case "patient.bulk_restored": {
      const idSet = new Set(command.patientIds);
      const storedSoft = loadSoftDeletedPatientsFromStorage();
      command.patientIds.forEach((id) => {
        delete storedSoft[id];
      });
      saveSoftDeletedPatientsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          patients: state.patients.map((p) =>
            idSet.has(p.id)
              ? { ...p, deletedAt: undefined, deletedBy: undefined }
              : p
          ),
        },
        command.actor,
        `Restored ${command.patientIds.length} patients`,
      );
    }
    case "patient.bulk_permanently_deleted": {
      const idSet = new Set(command.patientIds);
      const storedSoft = loadSoftDeletedPatientsFromStorage();
      command.patientIds.forEach((id) => {
        delete storedSoft[id];
      });
      saveSoftDeletedPatientsToStorage(storedSoft);

      const storedPerm = new Set(loadPermDeletedPatientsFromStorage());
      command.patientIds.forEach((id) => {
        storedPerm.add(id);
      });
      savePermDeletedPatientsToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          patients: state.patients.filter((p) => !idSet.has(p.id)),
        },
        command.actor,
        `Permanently deleted ${command.patientIds.length} patients`,
      );
    }
    case "bill.soft_deleted": {
      const now = new Date().toISOString();
      const bill = state.bills.find((b) => b.id === command.billId);
      const storedSoft = loadSoftDeletedBillsFromStorage();
      storedSoft[command.billId] = {
        deletedAt: now,
        deletedBy: command.actor.name,
        clinicId: bill?.clinicId,
        bill: bill ? { ...bill, deletedAt: now, deletedBy: command.actor.name } : undefined,
      };
      saveSoftDeletedBillsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          bills: state.bills.map((b) =>
            b.id === command.billId
              ? { ...b, deletedAt: now, deletedBy: command.actor.name }
              : b
          ),
        },
        command.actor,
        `Soft deleted bill ${command.billId}`,
      );
    }
    case "bill.restored": {
      const storedSoft = loadSoftDeletedBillsFromStorage();
      delete storedSoft[command.billId];
      saveSoftDeletedBillsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          bills: state.bills.map((b) =>
            b.id === command.billId
              ? { ...b, deletedAt: undefined, deletedBy: undefined }
              : b
          ),
        },
        command.actor,
        `Restored bill ${command.billId}`,
      );
    }
    case "bill.permanently_deleted": {
      const storedSoft = loadSoftDeletedBillsFromStorage();
      delete storedSoft[command.billId];
      saveSoftDeletedBillsToStorage(storedSoft);

      const storedPerm = new Set(loadPermDeletedBillsFromStorage());
      storedPerm.add(command.billId);
      savePermDeletedBillsToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          bills: state.bills.filter((b) => b.id !== command.billId),
        },
        command.actor,
        `Permanently deleted bill ${command.billId}`,
      );
    }
    case "bill.bulk_soft_deleted": {
      const idSet = new Set(command.billIds);
      const now = new Date().toISOString();
      const storedSoft = loadSoftDeletedBillsFromStorage();
      state.bills.forEach((b) => {
        if (idSet.has(b.id)) {
          storedSoft[b.id] = {
            deletedAt: now,
            deletedBy: command.actor.name,
            clinicId: b.clinicId,
            bill: { ...b, deletedAt: now, deletedBy: command.actor.name },
          };
        }
      });
      saveSoftDeletedBillsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          bills: state.bills.map((b) =>
            idSet.has(b.id)
              ? { ...b, deletedAt: now, deletedBy: command.actor.name }
              : b
          ),
        },
        command.actor,
        `Soft deleted ${command.billIds.length} bills`,
      );
    }
    case "bill.bulk_restored": {
      const idSet = new Set(command.billIds);
      const storedSoft = loadSoftDeletedBillsFromStorage();
      command.billIds.forEach((id) => {
        delete storedSoft[id];
      });
      saveSoftDeletedBillsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          bills: state.bills.map((b) =>
            idSet.has(b.id)
              ? { ...b, deletedAt: undefined, deletedBy: undefined }
              : b
          ),
        },
        command.actor,
        `Restored ${command.billIds.length} bills`,
      );
    }
    case "bill.bulk_permanently_deleted": {
      const idSet = new Set(command.billIds);
      const storedSoft = loadSoftDeletedBillsFromStorage();
      command.billIds.forEach((id) => {
        delete storedSoft[id];
      });
      saveSoftDeletedBillsToStorage(storedSoft);

      const storedPerm = new Set(loadPermDeletedBillsFromStorage());
      command.billIds.forEach((id) => {
        storedPerm.add(id);
      });
      savePermDeletedBillsToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          bills: state.bills.filter((b) => !idSet.has(b.id)),
        },
        command.actor,
        `Permanently deleted ${command.billIds.length} bills`,
      );
    }
    case "prescription.soft_deleted": {
      const now = new Date().toISOString();
      const existing = state.prescriptions.find((pr) => pr.id === command.prescriptionId);
      const base = existing || command.snapshot;
      const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
      storedSoft[command.prescriptionId] = {
        deletedAt: now,
        deletedBy: command.actor.name,
        clinicId: base?.clinicId,
        prescription: base ? { ...base, deletedAt: now, deletedBy: command.actor.name } : undefined,
      };
      saveSoftDeletedPrescriptionsToStorage(storedSoft);

      const hasInState = state.prescriptions.some((pr) => pr.id === command.prescriptionId);
      const nextPrescriptions = hasInState
        ? state.prescriptions.map((pr) =>
            pr.id === command.prescriptionId
              ? { ...pr, deletedAt: now, deletedBy: command.actor.name }
              : pr,
          )
        : command.snapshot
          ? [{ ...command.snapshot, deletedAt: now, deletedBy: command.actor.name }, ...state.prescriptions]
          : state.prescriptions;

      return appendAudit(
        {
          ...state,
          prescriptions: nextPrescriptions,
        },
        command.actor,
        `Moved prescription ${command.prescriptionId} to Trash`,
      );
    }
    case "prescription.restored": {
      const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
      const restoredSnapshot = storedSoft[command.prescriptionId]?.prescription;
      delete storedSoft[command.prescriptionId];
      saveSoftDeletedPrescriptionsToStorage(storedSoft);

      const hasInState = state.prescriptions.some((pr) => pr.id === command.prescriptionId);
      const nextPrescriptions = hasInState
        ? state.prescriptions.map((pr) =>
            pr.id === command.prescriptionId
              ? { ...pr, deletedAt: undefined, deletedBy: undefined }
              : pr,
          )
        : restoredSnapshot
          ? [{ ...restoredSnapshot, deletedAt: undefined, deletedBy: undefined }, ...state.prescriptions]
          : state.prescriptions;

      return appendAudit(
        {
          ...state,
          prescriptions: nextPrescriptions,
        },
        command.actor,
        `Restored prescription ${command.prescriptionId}`,
      );
    }
    case "prescription.permanently_deleted": {
      const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
      delete storedSoft[command.prescriptionId];
      saveSoftDeletedPrescriptionsToStorage(storedSoft);

      const storedPerm = new Set(loadPermDeletedPrescriptionsFromStorage());
      storedPerm.add(command.prescriptionId);
      savePermDeletedPrescriptionsToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          prescriptions: state.prescriptions.filter((pr) => pr.id !== command.prescriptionId),
        },
        command.actor,
        `Permanently deleted prescription ${command.prescriptionId}`,
      );
    }
    case "prescription.bulk_soft_deleted": {
      const idSet = new Set(command.prescriptionIds);
      const now = new Date().toISOString();
      const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
      state.prescriptions.forEach((pr) => {
        if (idSet.has(pr.id)) {
          storedSoft[pr.id] = {
            deletedAt: now,
            deletedBy: command.actor.name,
            clinicId: pr.clinicId,
            prescription: { ...pr, deletedAt: now, deletedBy: command.actor.name },
          };
        }
      });
      saveSoftDeletedPrescriptionsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          prescriptions: state.prescriptions.map((pr) =>
            idSet.has(pr.id)
              ? { ...pr, deletedAt: now, deletedBy: command.actor.name }
              : pr,
          ),
        },
        command.actor,
        `Moved ${command.prescriptionIds.length} prescriptions to Trash`,
      );
    }
    case "prescription.bulk_restored": {
      const idSet = new Set(command.prescriptionIds);
      const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
      const restoredItems: Prescription[] = [];
      command.prescriptionIds.forEach((id) => {
        const snap = storedSoft[id]?.prescription;
        if (snap && !state.prescriptions.some((pr) => pr.id === id)) {
          restoredItems.push({ ...snap, deletedAt: undefined, deletedBy: undefined });
        }
        delete storedSoft[id];
      });
      saveSoftDeletedPrescriptionsToStorage(storedSoft);

      return appendAudit(
        {
          ...state,
          prescriptions: [
            ...restoredItems,
            ...state.prescriptions.map((pr) =>
              idSet.has(pr.id)
                ? { ...pr, deletedAt: undefined, deletedBy: undefined }
                : pr,
            ),
          ],
        },
        command.actor,
        `Restored ${command.prescriptionIds.length} prescriptions`,
      );
    }
    case "prescription.bulk_permanently_deleted": {
      const idSet = new Set(command.prescriptionIds);
      const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
      command.prescriptionIds.forEach((id) => {
        delete storedSoft[id];
      });
      saveSoftDeletedPrescriptionsToStorage(storedSoft);

      const storedPerm = new Set(loadPermDeletedPrescriptionsFromStorage());
      command.prescriptionIds.forEach((id) => {
        storedPerm.add(id);
      });
      savePermDeletedPrescriptionsToStorage(Array.from(storedPerm));

      return appendAudit(
        {
          ...state,
          prescriptions: state.prescriptions.filter((pr) => !idSet.has(pr.id)),
        },
        command.actor,
        `Permanently deleted ${command.prescriptionIds.length} prescriptions`,
      );
    }
  }
}

interface WorkspaceData {
  isLoading: boolean;
  error: string | null;
  syncStatus: "connecting" | "live" | "offline" | "error";
  clinics: Clinic[];
  binClinics: Clinic[];
  patients: Patient[];
  allPatients: Patient[];
  doctors: Doctor[];
  receptionists: Receptionist[];
  appointments: Appointment[];
  prescriptions: Prescription[];
  labReports: LabReport[];
  documents: WorkspaceDocument[];
  bills: Bill[];
  auditLogs: AuditEntry[];
  staffMembers: StaffMember[];
  binStaffMembers: StaffMember[];
  binPatients: Patient[];
  binBills: Bill[];
  binPrescriptions: Prescription[];
  facilities: Facility[];
  refresh: () => Promise<void>;
  searchPatients: (input?: PatientSearch) => Promise<PatientPage>;
  getPatient: (id: string) => Promise<Patient | null>;
  listAppointments: (input?: RecordPageInput) => Promise<RecordPage<Appointment>>;
  listPrescriptions: (input?: RecordPageInput) => Promise<RecordPage<Prescription>>;
  listLabReports: (input?: RecordPageInput) => Promise<RecordPage<LabReport>>;
  listBills: (input?: RecordPageInput) => Promise<RecordPage<Bill>>;
  listDocuments: (input?: RecordPageInput) => Promise<RecordPage<WorkspaceDocument>>;
  listAuditLogs: (input?: RecordPageInput) => Promise<RecordPage<AuditEntry>>;
  createClinic: (input: ClinicInput) => Promise<Clinic>;
  updateClinic: (input: ClinicInput) => Promise<void>;
  deleteClinic: (id: string) => Promise<void>;
  softDeleteClinic: (id: string) => Promise<void>;
  bulkSoftDeleteClinics: (ids: string[]) => Promise<void>;
  restoreClinic: (id: string) => Promise<void>;
  bulkRestoreClinics: (ids: string[]) => Promise<void>;
  permanentlyDeleteClinic: (id: string) => Promise<void>;
  bulkPermanentlyDeleteClinics: (ids: string[]) => Promise<void>;
  emptyTrash: () => Promise<void>;
  setClinicAccess: (id: string, active: boolean) => Promise<void>;
  extendSubscription: (id: string, days: number, proofRef?: string) => Promise<void>;
  createDoctor: (input: DoctorInput) => Promise<{ data: Doctor; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }>;
  createReceptionist: (input: ReceptionistInput) => Promise<{ data: Receptionist; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }>;
  inviteSuperAdmin: (input: SuperAdminInput) => Promise<{ data: StaffMember; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }>;
  inviteClinicAdmin: (input: ClinicAdminInput) => Promise<{ data: StaffMember; setupUrl?: string; emailSent?: boolean; emailId?: string; emailError?: string }>;
  deactivateStaff: (userId: string, reason: string) => Promise<void>;
  softDeleteStaff: (userId: string, scope?: StaffActionScope) => Promise<void>;
  bulkSoftDeleteStaff: (targets: Array<string | StaffRoleTarget>) => Promise<void>;
  restoreStaff: (userId: string, scope?: StaffActionScope) => Promise<void>;
  bulkRestoreStaff: (targets: Array<string | StaffRoleTarget>) => Promise<void>;
  permanentlyDeleteStaff: (userId: string, scope?: StaffActionScope) => Promise<void>;
  bulkPermanentlyDeleteStaff: (targets: Array<string | StaffRoleTarget>) => Promise<void>;
  softDeletePatient: (patientId: string) => Promise<void>;
  bulkSoftDeletePatients: (patientIds: string[]) => Promise<void>;
  restorePatient: (patientId: string) => Promise<void>;
  bulkRestorePatients: (patientIds: string[]) => Promise<void>;
  permanentlyDeletePatient: (patientId: string) => Promise<void>;
  bulkPermanentlyDeletePatients: (patientIds: string[]) => Promise<void>;
  softDeleteBill: (billId: string) => Promise<void>;
  bulkSoftDeleteBills: (billIds: string[]) => Promise<void>;
  restoreBill: (billId: string) => Promise<void>;
  bulkRestoreBills: (billIds: string[]) => Promise<void>;
  permanentlyDeleteBill: (billId: string) => Promise<void>;
  bulkPermanentlyDeleteBills: (billIds: string[]) => Promise<void>;
  softDeletePrescription: (prescriptionId: string, snapshot?: Prescription) => Promise<void>;
  bulkSoftDeletePrescriptions: (prescriptionIds: string[]) => Promise<void>;
  restorePrescription: (prescriptionId: string) => Promise<void>;
  bulkRestorePrescriptions: (prescriptionIds: string[]) => Promise<void>;
  permanentlyDeletePrescription: (prescriptionId: string) => Promise<void>;
  bulkPermanentlyDeletePrescriptions: (prescriptionIds: string[]) => Promise<void>;
  resetUserPassword: (email: string, newPassword: string) => Promise<void>;
  resendStaffInvitation: (userId: string) => Promise<{ data: StaffMember; setupUrl: string; emailSent?: boolean; emailId?: string; emailError?: string } | void>;
  createPatient: (input: PatientInput) => Promise<Patient>;
  updatePatient: (input: Partial<PatientInput> & { id: string }) => Promise<Patient>;
  updateStaff: (input: {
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
  }) => Promise<void>;
  createAppointment: (input: AppointmentInput) => Promise<Appointment>;
  updateAppointment: (appointment: Appointment) => Promise<Appointment>;
  savePrescription: (input: PrescriptionInput) => Promise<Prescription>;
  deletePrescription: (id: string, snapshot?: Prescription) => Promise<void>;
  saveLabReports: (reports: Omit<LabReport, "clinicId">[]) => Promise<LabReport[]>;
  createBill: (input: BillInput) => Promise<Bill>;
  updateBill: (bill: Bill) => Promise<Bill>;
  updateBillNotes: (billId: string, notes: string) => Promise<void>;
  createFacility: (input: FacilityInput) => Promise<Facility>;
  listPatientDocuments: (patientId: string) => Promise<PatientDocument[]>;
  uploadPatientDocument: (doc: Omit<PatientDocument, "id" | "date" | "uploadedBy">) => Promise<PatientDocument>;
  deletePatientDocument: (docId: string) => Promise<void>;
}

const WorkspaceCtx = createContext<WorkspaceData | null>(null);

function requireUser(user: AuthUser | null, permission: Permission) {
  if (!user) throw new Error("An authenticated user is required");
  if (!hasPermission(user.role, permission)) throw new Error(`Missing permission: ${permission}`);
  return user;
}

function requireClinic(user: AuthUser) {
  if (!user.clinicId) throw new Error("A clinic workspace is required");
  return user.clinicId;
}

export function isWithinRetentionPeriod(deletedAt?: string, retentionDays = 60): boolean {
  if (!deletedAt) return false;
  const daysOld = (Date.now() - new Date(deletedAt).getTime()) / (1000 * 60 * 60 * 24);
  return daysOld < retentionDays;
}

export function isEligibleForPermanentDelete(deletedAt?: string, minDays = 10): boolean {
  if (!deletedAt) return false;
  const daysOld = (Date.now() - new Date(deletedAt).getTime()) / (1000 * 60 * 60 * 24);
  return daysOld >= minDays;
}

export function getTrashRetentionStatus(deletedAt?: string) {
  if (!deletedAt) return { daysOld: 0, daysUntilEligible: 10, daysUntilPurge: 60, canPermanentlyDelete: false, message: "10 days before permanent deletion" };
  const deletedTime = new Date(deletedAt).getTime();
  const daysOld = Math.floor((Date.now() - deletedTime) / (1000 * 60 * 60 * 24));
  const daysUntilEligible = Math.max(0, 10 - daysOld);
  const daysUntilPurge = Math.max(0, 60 - daysOld);
  const canPermanentlyDelete = daysOld >= 10;
  return {
    daysOld,
    daysUntilEligible,
    daysUntilPurge,
    canPermanentlyDelete,
    message: `${daysUntilEligible} of 10 days before permanent deletion`,
  };
}

function assertEligibleForPermanentDelete(deletedAt?: string, itemLabel = "item"): void {
  const status = getTrashRetentionStatus(deletedAt);
  if (!status.canPermanentlyDelete) {
    throw new Error(
      `10-Day Hold active: ${itemLabel} cannot be permanently deleted until ${status.daysUntilEligible} more day${status.daysUntilEligible === 1 ? "" : "s"} pass in Trash`,
    );
  }
}

export function isPrescriptionOwnedByDoctor(
  prescription: Pick<Prescription, "doctor" | "doctorId">,
  user?: Pick<AuthUser, "userId" | "name" | "role"> | null,
): boolean {
  if (!user || user.role !== "doctor") return true;
  if (prescription.doctorId && user.userId) {
    return prescription.doctorId === user.userId;
  }
  const rxDoc = (prescription.doctor || "").replace(/^Dr\.?\s+/i, "").trim().toLowerCase();
  const userDoc = (user.name || "").replace(/^Dr\.?\s+/i, "").trim().toLowerCase();
  return Boolean(rxDoc && userDoc && rxDoc === userDoc);
}

export function isPatientTreated(
  patient: Patient,
  appointments: Appointment[] = [],
  prescriptions: Prescription[] = [],
  user?: AuthUser | null,
): boolean {
  const isDoctor = user?.role === "doctor";
  const doctorMatches = (nameOrId?: string) => {
    if (!nameOrId || !user) return false;
    const n = nameOrId.toLowerCase().trim();
    return (
      n === user.name?.toLowerCase().trim() ||
      n === user.id?.toLowerCase().trim() ||
      Boolean(user.userId && n === user.userId?.toLowerCase().trim())
    );
  };

  // 1. Any completed appointment
  const hasCompletedAppointment = appointments.some((a) => {
    if (a.patientId !== patient.id) return false;
    const isCompleted = a.status.toLowerCase() === "completed";
    if (!isCompleted) return false;
    if (isDoctor) {
      return doctorMatches(a.doctor) || doctorMatches(a.doctorId) || doctorMatches(patient.doctor);
    }
    return true;
  });
  if (hasCompletedAppointment) return true;

  // 2. Any prescription
  const hasPrescription = prescriptions.some((pr) => {
    if (pr.patientId !== patient.id) return false;
    if (isDoctor) {
      return doctorMatches(pr.doctor) || doctorMatches(patient.doctor);
    }
    return true;
  });
  if (hasPrescription) return true;

  // 3. Status and last visit
  const isAssignedDoctor = !isDoctor || doctorMatches(patient.doctor);
  if (isAssignedDoctor) {
    if (patient.status === "Active" || patient.status === "Follow-up") {
      return true;
    }
    if (
      patient.status !== "New" &&
      Boolean(patient.lastVisit && patient.lastVisit !== "-" && patient.lastVisit !== "")
    ) {
      return true;
    }
  }

  return false;
}

export function WorkspaceDataProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [state, dispatch] = useReducer(
    reducer,
    false,
    () => emptySnapshot(),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<WorkspaceData["syncStatus"]>(() => {
    if (typeof navigator !== "undefined" && !navigator.onLine) return "offline";
    return "connecting";
  });
  const loadSequence = useRef(0);
  const visibleLoads = useRef(0);
  const repository = useMemo(() => {
    if (typeof window === "undefined" || !supabaseConfig.configured) {
      return null;
    }
    try {
      return new SupabaseWorkspaceRepository();
    } catch {
      return null;
    }
  }, []);

  const loadSnapshot = useCallback(async (showLoading: boolean) => {
    if (!repository || !user) return;
    const sequence = ++loadSequence.current;
    if (showLoading) {
      visibleLoads.current += 1;
      setIsLoading(true);
      setError(null);
    }
    try {
      const snapshot = await repository.load();
      if (sequence === loadSequence.current) {
        dispatch({ type: "snapshot.loaded", value: snapshot });
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Unable to load hospital data";
      if (showLoading && sequence === loadSequence.current) {
        setError(message);
      }
      throw cause;
    } finally {
      if (showLoading) {
        visibleLoads.current = Math.max(0, visibleLoads.current - 1);
        if (visibleLoads.current === 0) setIsLoading(false);
      }
    }
  }, [repository, user]);

  const refresh = useCallback(() => loadSnapshot(true), [loadSnapshot]);

  useEffect(() => {
    if (!repository) {
      setIsLoading(false);
      return;
    }
    if (!user) {
      dispatch({ type: "snapshot.loaded", value: emptySnapshot() });
      setIsLoading(false);
      return;
    }
    void refresh().catch(() => undefined);
  }, [refresh, repository, user]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOffline = () => setSyncStatus("offline");
    const handleOnline = () => {
      setSyncStatus("connecting");
      void refresh().catch(() => setSyncStatus("error"));
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [refresh]);

  useEffect(() => {
    if (!repository || !user?.clinicId) return;

    let disposed = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshInFlight = false;
    let refreshPending = false;

    const runRefresh = async () => {
      if (refreshInFlight) {
        refreshPending = true;
        return;
      }

      refreshInFlight = true;
      do {
        refreshPending = false;
        await loadSnapshot(false).catch(() => undefined);
      } while (!disposed && refreshPending);
      refreshInFlight = false;
    };

    const scheduleRefresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        if (!disposed) void runRefresh();
      }, 250);
    };

    const unsubscribe = subscribeToWorkspaceChanges({
      client: getSupabaseBrowserClient(),
      hospitalId: user.clinicId,
      role: user.role,
      userId: user.userId,
      onChange: scheduleRefresh,
      onStatus: (status) => {
        if (typeof navigator !== "undefined" && !navigator.onLine) {
          setSyncStatus("offline");
        } else {
          setSyncStatus(status);
        }
      },
    });

    return () => {
      disposed = true;
      clearTimeout(refreshTimer);
      void unsubscribe();
    };
  }, [loadSnapshot, repository, user?.clinicId, user?.role, user?.userId]);

  useEffect(() => {
    if (user?.role !== "clinic_admin") return;
    const expiredMembers = state.staffMembers.filter((m) => {
      if (m.deletedAt || m.status === "Inactive") return false;
      if (m.role === "super_admin") return false;
      if (user.clinicId && m.clinicId && m.clinicId !== user.clinicId) return false;
      if (m.status !== "Invited" && m.status !== "Expired") return false;
      const evalResult = evaluateStaffInviteStatus(m, undefined, true);
      return evalResult.isExpired || evalResult.shouldAutoDelete || m.status === "Expired";
    });
    if (expiredMembers.length > 0) {
      const storedPermStaff = new Set(loadPermDeletedStaffFromStorage());
      const expiredTargets: StaffRoleTarget[] = expiredMembers.map((m) => ({
        userId: m.id,
        role: m.role,
        clinicId: m.clinicId,
        previousClinicId: m.previousClinicId,
        email: m.email,
      }));
      expiredMembers.forEach((m, idx) => {
        storedPermStaff.add(getStaffMemberKey(m));
        removeInvitedAt(m.id, m.email, m.clinicId, m.role);
        if (m.email && !hasOtherActiveStaffRoles(state.staffMembers, m.email, expiredTargets)) {
          deleteUserAccount(m.email);
        }
        const target = expiredTargets[idx];
        if (repository?.softDeleteStaffRole) {
          repository.softDeleteStaffRole(target).catch(() => undefined);
        }
      });
      savePermDeletedStaffToStorage(Array.from(storedPermStaff));
    }
  }, [user?.role, user?.clinicId, state.staffMembers, repository]);

  const value = useMemo<WorkspaceData>(() => {
    const clinicId = user?.clinicId;
    const isSuperAdmin = user?.role === "super_admin";
    const isClinicalAdmin = user?.role === "clinic_admin";
    const userClinic = state.clinics.find(
      (c) =>
        (clinicId && (c.id === clinicId || c.shortId === clinicId)) ||
        (user?.clinic && c.name?.toLowerCase() === user.clinic.toLowerCase())
    );
    const allowedClinicIds = new Set<string>();
    if (clinicId) allowedClinicIds.add(clinicId);
    if (userClinic?.id) allowedClinicIds.add(userClinic.id);
    if (userClinic?.shortId) allowedClinicIds.add(userClinic.shortId);

    const clinicScope = <T extends { clinicId: string | null }>(items: T[]) =>
      isSuperAdmin ? items : (clinicId ? items.filter(item => !item.clinicId || allowedClinicIds.has(item.clinicId) || item.clinicId === clinicId) : items);
    const clinicPatients = user && hasPermission(user.role, "patients.read")
      ? clinicScope(state.patients)
      : [];
    const clinicAppointments = user && hasPermission(user.role, "appointments.read")
      ? clinicScope(state.appointments)
      : [];
    const clinicPrescriptions = (user && hasPermission(user.role, "prescriptions.read")
      ? clinicScope(state.prescriptions)
      : []).slice().sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.id.localeCompare(a.id));

    const activeClinicPatients = clinicPatients.filter((p) => !p.deletedAt);
    const patients = user?.role === "doctor"
      ? activeClinicPatients.filter(patient => patient.doctor === user.name)
      : activeClinicPatients;
    const appointments = user?.role === "doctor"
      ? clinicAppointments.filter(appointment => appointment.doctor === user.name)
      : clinicAppointments;
    const activeClinicPrescriptions = clinicPrescriptions.filter((prescription) => !prescription.deletedAt);
    const prescriptions = user?.role === "doctor"
      ? activeClinicPrescriptions.filter((prescription) => isPrescriptionOwnedByDoctor(prescription, user))
      : activeClinicPrescriptions;

    const validClinicIds = new Set(state.clinics.map((c) => c.id));
    const clinicAssigned = <T extends { clinicId: string | null }>(items: T[]) =>
      items.filter((item) => Boolean(item.clinicId && validClinicIds.has(item.clinicId)));

    return {
      isLoading,
      error,
      syncStatus,
      refresh,
      clinics: state.clinics.filter((c) => !c.deletedAt),
      binClinics: state.clinics.filter((c) => isWithinRetentionPeriod(c.deletedAt, 60)),
      patients,
      allPatients: activeClinicPatients,
      doctors: clinicScope(clinicAssigned(state.doctors)).filter((d) => {
        if (d.status === "Inactive") return false;
        const matchingStaff = findMatchingStaffRoleMember(state.staffMembers, {
          id: d.id,
          role: "doctor",
          clinicId: d.clinicId,
          email: d.email,
        });
        if (matchingStaff) {
          if (matchingStaff.deletedAt || matchingStaff.status === "Inactive") return false;
          const evalResult = evaluateStaffInviteStatus(matchingStaff, undefined, isClinicalAdmin);
          if (evalResult.shouldAutoDelete) return false;
          if (isClinicalAdmin && (evalResult.isExpired || evalResult.status === "Expired")) return false;
        }
        if (isClinicalAdmin && (d.status === "Expired" || (d.status === "Invited" && matchingStaff && evaluateStaffInviteStatus(matchingStaff, undefined, isClinicalAdmin).isExpired))) {
          return false;
        }
        return true;
      }),
      receptionists: clinicScope(clinicAssigned(state.receptionists)).filter((r) => {
        if (r.status === "Inactive") return false;
        const matchingStaff = findMatchingStaffRoleMember(state.staffMembers, {
          id: r.id,
          role: "receptionist",
          clinicId: r.clinicId,
          email: r.email,
        });
        if (matchingStaff) {
          if (matchingStaff.deletedAt || matchingStaff.status === "Inactive") return false;
          const evalResult = evaluateStaffInviteStatus(matchingStaff, undefined, isClinicalAdmin);
          if (evalResult.shouldAutoDelete) return false;
          if (isClinicalAdmin && (evalResult.isExpired || evalResult.status === "Expired")) return false;
        }
        if (isClinicalAdmin && (r.status === "Expired" || (r.status === "Invited" && matchingStaff && evaluateStaffInviteStatus(matchingStaff, undefined, isClinicalAdmin).isExpired))) {
          return false;
        }
        return true;
      }),
      appointments,
      prescriptions,
      labReports: user && (hasPermission(user.role, "labs.write") || hasPermission(user.role, "prescriptions.read"))
        ? clinicScope(state.labReports).filter(report =>
            user.role !== "doctor" || patients.some(patient => patient.id === report.patientId)
          )
        : [],
      documents: user && hasPermission(user.role, "files.read")
        ? clinicScope(state.documents).filter(document =>
            user.role !== "doctor" || !document.patientId || patients.some(patient => patient.id === document.patientId)
          )
        : [],
      bills: user && hasPermission(user.role, "billing.read")
        ? clinicScope(state.bills)
            .filter((b) => !b.deletedAt && !loadPermDeletedBillsFromStorage().includes(b.id))
            .map((b) => {
              const storedNotes = loadInvoiceNotesFromStorage();
              const note = b.notes ?? storedNotes[b.id] ?? (b.databaseId ? storedNotes[b.databaseId] : undefined);
              return note !== undefined ? { ...b, notes: note } : b;
            })
        : [],
      auditLogs: isSuperAdmin
        ? state.auditLogs
        : state.auditLogs.filter(entry => !entry.clinicId || allowedClinicIds.has(entry.clinicId) || entry.clinicId === clinicId),
      staffMembers: user && hasPermission(user.role, "people.manage")
        ? (() => {
            const rawFiltered = clinicScope(clinicAssigned(state.staffMembers)).filter((m) => {
              if (m.deletedAt || m.status === "Inactive") return false;
              if (m.clinicId && state.clinics.some((c) => (c.id === m.clinicId || c.shortId === m.clinicId) && Boolean(c.deletedAt))) {
                return false;
              }
              const evalResult = evaluateStaffInviteStatus(m, undefined, isClinicalAdmin);
              if (evalResult.shouldAutoDelete) {
                return false;
              }
              if (isClinicalAdmin && (evalResult.isExpired || evalResult.status === "Expired" || m.status === "Expired")) {
                return false;
              }
              return true;
            }).map((m) => {
              const evalResult = evaluateStaffInviteStatus(m, undefined, isClinicalAdmin);
              if (evalResult.status === "Expired" && m.status !== "Expired") {
                return { ...m, status: "Expired" as const };
              }
              return m;
            });

            const candidateStaff: StaffMember[] = rawFiltered.filter((m) => m.role !== "super_admin");

            if (isSuperAdmin) {
              state.staffMembers
                .filter((m) => {
                  if (m.role !== "super_admin" || m.deletedAt || m.status === "Inactive") return false;
                  const evalResult = evaluateStaffInviteStatus(m, undefined, false);
                  return !evalResult.shouldAutoDelete;
                })
                .forEach((m) => {
                  const evalResult = evaluateStaffInviteStatus(m, undefined, false);
                  candidateStaff.push({
                    ...m,
                    clinicId: null,
                    ...(evalResult.status === "Expired" && m.status !== "Expired"
                      ? { status: "Expired" as const }
                      : {}),
                  });
                });
            }

            const list = dedupeStaffMembers(candidateStaff);

            const currentKeys = new Set(list.map((m) => getStaffMemberKey(m)));
            const currentEmailRoles = new Set(list.map((m) => getStaffEmailRoleClinicKey(m)));

            clinicScope(clinicAssigned(state.receptionists)).forEach((r) => {
              if (r.status === "Inactive") return;
              const matchingStaff = findMatchingStaffRoleMember(state.staffMembers, {
                id: r.id,
                role: "receptionist",
                clinicId: r.clinicId,
                email: r.email,
              });
              if (matchingStaff && (matchingStaff.deletedAt || matchingStaff.status === "Inactive")) return;
              const staffObj: StaffMember = {
                id: r.id,
                clinicId: r.clinicId,
                name: r.name,
                email: r.email,
                phone: r.phone,
                role: "receptionist",
                status: (r.status as StaffMember["status"]) || "Invited",
                shift: r.shift,
              };
              const key = getStaffMemberKey(staffObj);
              const emailRole = getStaffEmailRoleClinicKey(staffObj);
              if (!currentKeys.has(key) && (!emailRole || !currentEmailRoles.has(emailRole))) {
                const evalResult = evaluateStaffInviteStatus(staffObj, undefined, isClinicalAdmin);
                if (evalResult.shouldAutoDelete) return;
                if (isClinicalAdmin && (evalResult.isExpired || evalResult.status === "Expired" || staffObj.status === "Expired")) return;
                list.push(staffObj);
                currentKeys.add(key);
                if (emailRole) currentEmailRoles.add(emailRole);
              }
            });

            clinicScope(clinicAssigned(state.doctors)).forEach((d) => {
              if (d.status === "Inactive") return;
              const matchingStaff = findMatchingStaffRoleMember(state.staffMembers, {
                id: d.id,
                role: "doctor",
                clinicId: d.clinicId,
                email: d.email,
              });
              if (matchingStaff && (matchingStaff.deletedAt || matchingStaff.status === "Inactive")) return;
              const staffObj: StaffMember = {
                id: d.id,
                clinicId: d.clinicId,
                name: d.name,
                email: d.email,
                phone: d.phone,
                role: "doctor",
                status: (d.status as StaffMember["status"]) || "Invited",
                specialty: d.specialty,
              };
              const key = getStaffMemberKey(staffObj);
              const emailRole = getStaffEmailRoleClinicKey(staffObj);
              if (!currentKeys.has(key) && (!emailRole || !currentEmailRoles.has(emailRole))) {
                const evalResult = evaluateStaffInviteStatus(staffObj, undefined, isClinicalAdmin);
                if (evalResult.shouldAutoDelete) return;
                if (isClinicalAdmin && (evalResult.isExpired || evalResult.status === "Expired" || staffObj.status === "Expired")) return;
                list.push(staffObj);
                currentKeys.add(key);
                if (emailRole) currentEmailRoles.add(emailRole);
              }
            });

            return list;
          })()
        : [],
      binStaffMembers: user && hasPermission(user.role, "people.manage")
        ? (() => {
            const storedPermStaff = new Set(loadPermDeletedStaffFromStorage());
            const filtered = (isSuperAdmin
              ? state.staffMembers
              : state.staffMembers.filter((m) =>
                  m.role !== "super_admin" &&
                  (
                    !clinicId ||
                    !m.clinicId ||
                    allowedClinicIds.has(m.clinicId) ||
                    m.clinicId === clinicId ||
                    (m.previousClinicId && (allowedClinicIds.has(m.previousClinicId) || m.previousClinicId === clinicId))
                  )
                )
            )
              .filter((m) => {
                if (storedPermStaff.has(getStaffMemberKey(m))) {
                  return false;
                }
                if (Boolean(m.deletedAt) || m.status === "Inactive") {
                  return !m.deletedAt || isWithinRetentionPeriod(m.deletedAt, 60);
                }
                const evalResult = evaluateStaffInviteStatus(m, undefined, isClinicalAdmin);
                if (evalResult.shouldAutoDelete) return false;
                if (isClinicalAdmin && (evalResult.isExpired || evalResult.status === "Expired" || m.status === "Expired")) {
                  return false;
                }
                if (m.role !== "super_admin" && m.clinicId && state.clinics.some((c) => c.id === m.clinicId && Boolean(c.deletedAt))) {
                  return true;
                }
                return false;
              })
              .map((m) => {
                if (!m.previousClinicName && m.clinicId) {
                  const c = state.clinics.find((clinic) => clinic.id === m.clinicId);
                  if (c?.name) return { ...m, previousClinicName: c.name };
                }
                return m;
              });
            return dedupeStaffMembers(filtered);
          })()
        : [],
      binPatients: user && (hasPermission(user.role, "people.manage") || hasPermission(user.role, "patients.read"))
        ? (() => {
            const storedPermPatients = new Set(loadPermDeletedPatientsFromStorage());
            return (isSuperAdmin ? state.patients : clinicScope(state.patients))
              .filter((p) => !storedPermPatients.has(p.id) && Boolean(p.deletedAt) && isWithinRetentionPeriod(p.deletedAt, 60));
          })()
        : [],
      binBills: user && (user.role === "clinic_admin" || user.role === "super_admin")
        ? (() => {
            const storedSoft = loadSoftDeletedBillsFromStorage();
            const storedPerm = new Set(loadPermDeletedBillsFromStorage());
            const pool = isSuperAdmin ? state.bills : clinicScope(state.bills);
            const billMap = new Map<string, Bill>();
            pool.forEach((b) => {
              if (b.deletedAt && !storedPerm.has(b.id)) {
                billMap.set(b.id, b);
              }
            });
            for (const [id, item] of Object.entries(storedSoft)) {
              if (storedPerm.has(id)) continue;
              if (item.bill) {
                const targetClinicId = item.bill.clinicId || item.clinicId;
                if (isSuperAdmin || !targetClinicId || !clinicId || targetClinicId === clinicId) {
                  if (!billMap.has(id)) {
                    billMap.set(id, item.bill);
                  }
                }
              }
            }
            return Array.from(billMap.values()).filter((b) =>
              Boolean(b.deletedAt) && isWithinRetentionPeriod(b.deletedAt!, 60)
            );
          })()
        : [],
      binPrescriptions: user && (user.role === "clinic_admin" || user.role === "super_admin")
        ? (() => {
            const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
            const storedPerm = new Set(loadPermDeletedPrescriptionsFromStorage());
            const pool = isSuperAdmin ? state.prescriptions : clinicScope(state.prescriptions);
            const rxMap = new Map<string, Prescription>();
            pool.forEach((pr) => {
              if (pr.deletedAt && !storedPerm.has(pr.id)) {
                rxMap.set(pr.id, pr);
              }
            });
            for (const [id, item] of Object.entries(storedSoft)) {
              if (storedPerm.has(id)) continue;
              if (item.prescription) {
                const targetClinicId = item.prescription.clinicId || item.clinicId;
                if (isSuperAdmin || !targetClinicId || !clinicId || targetClinicId === clinicId) {
                  if (!rxMap.has(id)) {
                    rxMap.set(id, item.prescription);
                  }
                }
              }
            }
            return Array.from(rxMap.values()).filter((pr) =>
              Boolean(pr.deletedAt) && isWithinRetentionPeriod(pr.deletedAt!, 60),
            );
          })()
        : [],
      facilities: user && hasPermission(user.role, "facilities.manage")
        ? clinicScope(state.facilities)
        : [],
      searchPatients: async (input = {}) => {
        requireUser(user, "patients.read");
        const softDeletedPatients = loadSoftDeletedPatientsFromStorage();
        const permDeletedPatients = new Set(loadPermDeletedPatientsFromStorage());

        const query = input.query?.trim().toLocaleLowerCase().replace(/\s/g, "") ?? "";
        const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
        const offset = Math.max(input.offset ?? 0, 0);
        const scope = input.scope ?? (user?.role === "doctor" && !input.query ? "my" : "all");

        if (repository) {
          const result = await repository.searchPatients(input);
          const filteredRows = result.rows.filter(
            (p) => !softDeletedPatients[p.id] && !permDeletedPatients.has(p.id)
          );
          if (scope === "my") {
            const treatedRows = filteredRows.filter((p) =>
              isPatientTreated(p, clinicAppointments, clinicPrescriptions, user)
            );
            return {
              ...result,
              rows: treatedRows,
              total: treatedRows.length,
            };
          }
          return {
            ...result,
            rows: filteredRows,
            total: Math.max(0, result.total - (result.rows.length - filteredRows.length)),
          };
        }

        let baseList = scope === "my"
          ? activeClinicPatients.filter((p) =>
              isPatientTreated(p, clinicAppointments, clinicPrescriptions, user)
            )
          : activeClinicPatients;

        baseList = baseList.filter(
          (p) => !softDeletedPatients[p.id] && !permDeletedPatients.has(p.id)
        );

        const matches = query
          ? baseList.filter((patient) =>
              [
                patient.id,
                patient.medicalRecordNumber ?? "",
                patient.name,
                patient.phone,
              ].some((value) =>
                value.toLocaleLowerCase().replace(/\s/g, "").includes(query),
              ),
            )
          : baseList;

        return {
          rows: matches.slice(offset, offset + limit),
          total: matches.length,
          limit,
          offset,
        };
      },
      getPatient: async (id) => {
        requireUser(user, "patients.read");
        const softDeletedPatients = loadSoftDeletedPatientsFromStorage();
        const permDeletedPatients = new Set(loadPermDeletedPatientsFromStorage());
        if (softDeletedPatients[id] || permDeletedPatients.has(id)) {
          return null;
        }
        if (repository) return repository.getPatient(id);
        return patients.find((patient) => patient.id === id) ?? null;
      },
      listAppointments: async (input = {}) => {
        requireUser(user, "appointments.read");
        if (repository) return repository.listAppointments(input);
        return localRecordPage(
          appointments.filter(
            (item) =>
              (!input.patientId || item.patientId === input.patientId) &&
              (!input.recordId || item.id === input.recordId) &&
              (!input.date || item.date === input.date),
          ),
          input,
        );
      },
      listPrescriptions: async (input = {}) => {
        if (!user || !hasPermission(user.role, "prescriptions.read")) {
          return localRecordPage([], input);
        }
        const softDeletedPrescriptions = loadSoftDeletedPrescriptionsFromStorage();
        const permDeletedPrescriptions = new Set(loadPermDeletedPrescriptionsFromStorage());

        if (repository) {
          const result = await repository.listPrescriptions(
            user.role === "doctor"
              ? { ...input, doctorId: user.userId }
              : input,
          );
          const filteredRows = result.rows.filter(
            (pr) =>
              !pr.deletedAt &&
              !softDeletedPrescriptions[pr.id] &&
              !permDeletedPrescriptions.has(pr.id) &&
              isPrescriptionOwnedByDoctor(pr, user),
          );
          return {
            ...result,
            rows: filteredRows,
            total: Math.max(0, result.total - (result.rows.length - filteredRows.length)),
          };
        }
        return localRecordPage(
          prescriptions
            .filter(
              (item) =>
                !softDeletedPrescriptions[item.id] &&
                !permDeletedPrescriptions.has(item.id) &&
                (!input.patientId || item.patientId === input.patientId),
            )
            .slice()
            .sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.id.localeCompare(a.id)),
          input,
        );
      },
      listLabReports: async (input = {}) => {
        if (!user) return localRecordPage([], input);
        const actor = user;
        if (
          !hasPermission(actor.role, "labs.write")
          && !hasPermission(actor.role, "prescriptions.read")
        ) {
          return localRecordPage([], input);
        }
        if (repository) return repository.listLabReports(input);
        const reports = clinicScope(state.labReports).filter(
          (item) => !input.patientId || item.patientId === input.patientId,
        );
        return localRecordPage(reports, input);
      },
      listBills: async (input = {}) => {
        if (!user || !hasPermission(user.role, "billing.read")) {
          return localRecordPage([], input);
        }
        const softDeletedBills = loadSoftDeletedBillsFromStorage();
        const permDeletedBills = new Set(loadPermDeletedBillsFromStorage());

        if (repository) {
          const result = await repository.listBills(input);
          const filteredRows = result.rows.filter(
            (b) => !b.deletedAt && !softDeletedBills[b.id] && !permDeletedBills.has(b.id)
          );
          return {
            ...result,
            rows: filteredRows,
            total: Math.max(0, result.total - (result.rows.length - filteredRows.length)),
          };
        }
        return localRecordPage(
          clinicScope(state.bills).filter(
            (item) =>
              (!input.patientId || item.patientId === input.patientId) &&
              !item.deletedAt &&
              !softDeletedBills[item.id] &&
              !permDeletedBills.has(item.id),
          ),
          input,
        );
      },
      listDocuments: async (input = {}) => {
        if (!user || !hasPermission(user.role, "files.read")) {
          return localRecordPage([], input);
        }
        if (repository) return repository.listDocuments(input);
        const visiblePatients = user.role === "doctor" ? new Set(patients.map((patient) => patient.id)) : null;
        return localRecordPage(
          clinicScope(state.documents).filter(
            (item) =>
              (!input.patientId || item.patientId === input.patientId)
              && (!visiblePatients || !item.patientId || visiblePatients.has(item.patientId)),
          ),
          input,
        );
      },
      listAuditLogs: async (input = {}) => {
        const actor = requireUser(user, "audit.read");
        const scoped = actor.role === "super_admin"
          ? state.auditLogs
          : state.auditLogs.filter((entry) => entry.clinicId === clinicId);
        if (repository) return repository.listAuditLogs(input);
        const query = input.query?.trim().toLocaleLowerCase() ?? "";
        return localRecordPage(
          query
            ? scoped.filter((entry) =>
                `${entry.user} ${entry.action}`.toLocaleLowerCase().includes(query),
              )
            : scoped,
          input,
        );
      },
      createClinic: async (input) => {
        const actor = requireUser(user, "platform.clinics.manage");
        const origin = getAppBaseUrl();
        if (repository) {
          const { id, setupUrl, emailSent, emailId, emailError, membership } = await repository.createClinic(input);
            if (membership) {
              dispatch({ type: "staff.invited", value: membership, actor });
            }
            await refresh().catch(() => undefined);
          const finalSetupUrl = setupUrl || (supabaseConfig.configured && !supabaseConfig.demoMode ? "" : `${origin}/setup?token=TOK-${id}`);
          const saved = state.clinics.find((clinic) => clinic.id === id);
          if (saved) return {
            ...saved,
            setupUrl: finalSetupUrl,
            email: input.email || saved.email,
            phone: input.phone || saved.phone,
            address: input.address || saved.address,
            logoName: input.logoName || saved.logoName,
            adminName: input.adminName || saved.adminName,
            adminEmail: input.adminEmail || saved.adminEmail,
            adminPhone: input.adminPhone || saved.adminPhone,
            emailSent,
            emailId,
            emailError,
          };
          const expires = new Date();
          expires.setDate(expires.getDate() + 14);
          return {
            id,
            name: input.name,
            city: input.city,
            doctors: 0,
            receptionists: 0,
            clinicalAdmins: 0,
            patients: 0,
            plan: "ClinicFlow",
            status: "Active",
            expires: expires.toISOString().slice(0, 10),
            price: 499,
            access: "Allowed",
            setupUrl: finalSetupUrl,
            email: input.email,
            phone: input.phone,
            address: input.address,
            logoName: input.logoName,
            adminName: input.adminName,
            adminEmail: input.adminEmail,
            adminPhone: input.adminPhone,
            emailSent,
            emailId,
            emailError,
          };
        }
        const expires = new Date();
        expires.setDate(expires.getDate() + 14);
        const dummyToken = createId("TOK");
        const setupUrl = `${origin}/setup?token=${dummyToken}`;

        let emailSent = false;
        let emailId: string | undefined;
        let emailError: string | undefined;

        if (input.adminName && input.adminEmail) {
          registerLocalInviteToken({
            token: dummyToken,
            email: input.adminEmail,
            name: input.adminName,
            phone: input.adminPhone,
            clinicName: input.name,
            clinicId: "",
            clinicAddress: input.address,
            clinicCity: input.city,
            clinicPhone: input.adminPhone || input.phone,
            clinicEmail: input.email,
            roleCode: "clinic_admin",
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
          });

          try {
            const sendResult = await sendInvitationEmail({
              recipientEmail: input.adminEmail,
              recipientName: input.adminName,
              clinicName: input.name,
              clinicId: "",
              clinicAddress: input.address,
              clinicCity: input.city,
              clinicPhone: input.adminPhone || input.phone,
              clinicEmail: input.email,
              setupUrl,
              roleTitle: "Clinical Admin",
              expiresInHours: 24,
            });
            emailSent = sendResult.success;
            emailId = sendResult.emailId;
          } catch (err) {
            emailError = err instanceof Error ? err.message : "Failed to deliver email";
            console.error("[Clinic Creation] Failed to send invitation email:", emailError);
          }
        }

        const clinic: Clinic = {
          id: createId("CL"),
          name: input.name,
          city: input.city,
          doctors: 0,
          receptionists: 0,
          clinicalAdmins: 0,
          patients: 0,
          plan: "ClinicFlow",
          status: "Active",
          expires: expires.toISOString().slice(0, 10),
          price: 499,
          access: "Allowed",
          setupUrl,
          email: input.email,
          phone: input.phone,
          address: input.address,
          logoName: input.logoName,
          adminName: input.adminName,
          adminEmail: input.adminEmail,
          adminPhone: input.adminPhone,
          emailSent,
          emailId,
          emailError,
        };
        dispatch({ type: "clinic.created", value: clinic, actor });
        if (input.adminName && input.adminEmail) {
          const membership: StaffMember = {
            id: createId("AD"),
            clinicId: clinic.id,
            name: input.adminName,
            email: input.adminEmail,
            phone: input.adminPhone ?? "",
            role: "clinic_admin",
            status: "Invited",
            tempPassword: input.tempPassword,
            emailSent,
            emailId,
            emailError,
          };
          dispatch({ type: "staff.invited", value: membership, actor });
        }
        return clinic;
      },
      updateClinic: async (input) => {
        if (!input.id) throw new Error("Clinic ID is required");
        const isClinicAdminSelf =
          user?.role === "clinic_admin" &&
          (user.clinicId === input.id ||
            state.clinics.some((c) => c.id === input.id && (c.id === user.clinicId || c.shortId === user.clinicId)));
        const actor = isClinicAdminSelf
          ? requireUser(user, "settings.manage")
          : requireUser(user, "platform.clinics.manage");
        dispatch({ type: "clinic.updated", value: input, actor });
        if (repository) {
          await repository.updateClinic(input);
          await refresh().catch(() => undefined);
        }
      },
      deleteClinic: async (id) => {
        const actor = requireUser(user, "platform.clinics.manage");
        dispatch({ type: "clinic.soft_deleted", id, actor });
        if (repository) {
          await repository.deleteClinic(id);
          await refresh().catch(() => undefined);
        }
      },
      softDeleteClinic: async (id) => {
        const actor = requireUser(user, "platform.clinics.manage");
        dispatch({ type: "clinic.soft_deleted", id, actor });
        if (repository) {
          await repository.softDeleteClinic(id);
          await refresh().catch(() => undefined);
        }
      },
      bulkSoftDeleteClinics: async (ids) => {
        const actor = requireUser(user, "platform.clinics.manage");
        if (!ids.length) return;
        dispatch({ type: "clinic.bulk_soft_deleted", ids, actor });
        if (repository) {
          if (repository.bulkSoftDeleteClinics) {
            await repository.bulkSoftDeleteClinics(ids);
          } else {
            await Promise.all(ids.map((id) => repository.softDeleteClinic(id)));
          }
          await refresh().catch(() => undefined);
        }
      },
      restoreClinic: async (id) => {
        const actor = requireUser(user, "platform.clinics.manage");
        dispatch({ type: "clinic.restored", id, actor });
        if (repository) {
          await repository.restoreClinic(id);
          await refresh().catch(() => undefined);
        }
      },
      bulkRestoreClinics: async (ids) => {
        const actor = requireUser(user, "platform.clinics.manage");
        if (!ids.length) return;
        dispatch({ type: "clinic.bulk_restored", ids, actor });
        if (repository) {
          if (repository.bulkRestoreClinics) {
            await repository.bulkRestoreClinics(ids);
          } else {
            await Promise.all(ids.map((id) => repository.restoreClinic(id)));
          }
          await refresh().catch(() => undefined);
        }
      },
      permanentlyDeleteClinic: async (id) => {
        const actor = requireUser(user, "platform.clinics.manage");
        const target = state.clinics.find((c) => c.id === id);
        assertEligibleForPermanentDelete(target?.deletedAt, "clinic");
        dispatch({ type: "clinic.permanently_deleted", id, actor });
        if (repository) {
          await repository.permanentlyDeleteClinic(id);
          await refresh().catch(() => undefined);
        }
      },
      bulkPermanentlyDeleteClinics: async (ids) => {
        const actor = requireUser(user, "platform.clinics.manage");
        if (!ids.length) return;
        for (const id of ids) {
          const target = state.clinics.find((c) => c.id === id);
          assertEligibleForPermanentDelete(target?.deletedAt, "clinic");
        }
        dispatch({ type: "clinic.bulk_permanently_deleted", ids, actor });
        if (repository) {
          if (repository.bulkPermanentlyDeleteClinics) {
            await repository.bulkPermanentlyDeleteClinics(ids);
          } else {
            await Promise.all(ids.map((id) => repository.permanentlyDeleteClinic(id)));
          }
          await refresh().catch(() => undefined);
        }
      },
      emptyTrash: async () => {
        const actor = requireUser(user, "platform.clinics.manage");
        const trashClinics = state.clinics.filter((c) => Boolean(c.deletedAt));
        if (!trashClinics.length) return;
        const trashIds = trashClinics
          .filter((c) => isEligibleForPermanentDelete(c.deletedAt, 10))
          .map((c) => c.id);
        if (!trashIds.length) {
          throw new Error("10-Day Hold active: clinics must remain in Trash for at least 10 days before permanent deletion");
        }
        dispatch({ type: "clinic.bulk_permanently_deleted", ids: trashIds, actor });
        if (repository) {
          if (repository.bulkPermanentlyDeleteClinics) {
            await repository.bulkPermanentlyDeleteClinics(trashIds);
          } else {
            await Promise.all(trashIds.map((id) => repository.permanentlyDeleteClinic(id)));
          }
          await refresh().catch(() => undefined);
        }
      },
      setClinicAccess: async (id, active) => {
        const actor = requireUser(user, "platform.clinics.manage");
        if (repository) {
          await repository.setClinicAccess(id, active);
          await refresh();
          return;
        }
        dispatch({ type: "clinic.accessChanged", clinicId: id, active, actor });
      },
      extendSubscription: async (id, days, proofRef) => {
        requireUser(user, "platform.subscriptions.manage");
        if (!repository) throw new Error("Subscription changes require Supabase");
        await repository.extendSubscription(id, days, proofRef);
        await refresh();
      },
      createDoctor: async (input) => {
          const actor = requireUser(user, "people.manage");
          const targetHospitalId = input.hospitalId || actor.clinicId || state.clinics[0]?.id;
          if (!targetHospitalId) throw new Error("A clinic workspace is required");
          saveStaffDetails(
            input.email.trim().toLowerCase(),
            {
              name: input.name,
              phone: input.phone,
              specialty: input.specialty,
              gender: input.gender,
              qualification: input.qualification,
              medicalRegistrationNumber: input.medicalRegistrationNumber,
              experienceYears: input.experienceYears,
              consultationFee: input.consultationFee ?? 0,
              workingHours: input.workingHours,
              notes: input.notes,
            },
            input.email.trim().toLowerCase()
          );
          if (repository) {
            const res = await repository.createDoctor({ ...input, hospitalId: targetHospitalId });
            const invitedAt = new Date().toISOString();
            const doctorId = res.data?.id || input.email.trim().toLowerCase();
            if (res.data?.id) {
              saveStaffDetails(
                res.data.id,
                {
                  name: input.name,
                  phone: input.phone,
                  specialty: input.specialty,
                  gender: input.gender,
                  qualification: input.qualification,
                  medicalRegistrationNumber: input.medicalRegistrationNumber,
                  experienceYears: input.experienceYears,
                  consultationFee: input.consultationFee ?? 0,
                  workingHours: input.workingHours,
                  notes: input.notes,
                },
                input.email.trim().toLowerCase()
              );
            }
            clearStaleStaffDeletionForInvite(input.email, targetHospitalId, "doctor", doctorId);
            saveInvitedAt(doctorId, input.email, invitedAt, targetHospitalId, "doctor");
            dispatch({
              type: "staff.invited",
              value: {
                id: doctorId,
                clinicId: targetHospitalId,
                name: input.name.trim(),
                email: input.email.trim().toLowerCase(),
                phone: input.phone || "",
                role: "doctor",
                status: "Invited",
                invitedAt,
              },
              actor,
            });
            await refresh();
            return res;
          }
          const doctor: Doctor = {
            ...input,
            specialty: input.specialty?.trim() || "General Medicine",
            gender: input.gender || undefined,
            qualification: input.qualification.trim(),
            medicalRegistrationNumber: input.medicalRegistrationNumber?.trim() || undefined,
            experienceYears: input.experienceYears,
            consultationFee: input.consultationFee ?? 0,
            workingHours: input.workingHours?.trim() || undefined,
            notes: input.notes?.trim() || undefined,
            id: createId("DR"),
            clinicId: targetHospitalId,
            patients: 0,
            status: "Active",
            avatarPath: undefined,
            avatarUrl: undefined,
            photoWarning: undefined,
          };
          dispatch({ type: "doctor.created", value: doctor, actor });
          const staff: StaffMember = {
            id: doctor.id,
            clinicId: targetHospitalId,
            name: doctor.name,
            email: doctor.email,
            phone: doctor.phone,
            role: "doctor",
            status: "Active",
          };
          dispatch({ type: "staff.invited", value: staff, actor });
          return { data: doctor };
        },
        createReceptionist: async (input) => {
          const actor = requireUser(user, "people.manage");
          const targetHospitalId = input.hospitalId || actor.clinicId || state.clinics[0]?.id;
          if (!targetHospitalId) throw new Error("A clinic workspace is required");
          saveStaffDetails(
            input.email.trim().toLowerCase(),
            {
              name: input.name,
              phone: input.phone,
              shift: input.shift,
            },
            input.email.trim().toLowerCase()
          );
          if (repository) {
            const res = await repository.createReceptionist({ ...input, hospitalId: targetHospitalId });
            const invitedAt = new Date().toISOString();
            const recId = res.data?.id || input.email.trim().toLowerCase();
            if (res.data?.id) {
              saveStaffDetails(
                res.data.id,
                {
                  name: input.name,
                  phone: input.phone,
                  shift: input.shift,
                },
                input.email.trim().toLowerCase()
              );
            }
            clearStaleStaffDeletionForInvite(input.email, targetHospitalId, "receptionist", recId);
            saveInvitedAt(recId, input.email, invitedAt, targetHospitalId, "receptionist");
            dispatch({
              type: "staff.invited",
              value: {
                id: recId,
                clinicId: targetHospitalId,
                name: input.name.trim(),
                email: input.email.trim().toLowerCase(),
                phone: input.phone || "",
                role: "receptionist",
                status: "Invited",
                invitedAt,
              },
              actor,
            });
            await refresh();
            return res;
          }
          const receptionist: Receptionist = {
            ...input,
            id: createId("RC"),
            clinicId: targetHospitalId,
            status: "Active",
          };
          dispatch({ type: "receptionist.created", value: receptionist, actor });
          const staff: StaffMember = {
            id: receptionist.id,
            clinicId: targetHospitalId,
            name: receptionist.name,
            email: receptionist.email,
            phone: receptionist.phone,
            role: "receptionist",
            status: "Active",
          };
          dispatch({ type: "staff.invited", value: staff, actor });
          return { data: receptionist };
        },
        inviteSuperAdmin: async (input) => {
          const actor = requireUser(user, "platform.clinics.manage");
          if (actor.role !== "super_admin") {
            throw new Error("Only a super admin can add a super admin");
          }
          if (repository) {
            const res = await repository.inviteSuperAdmin(input);
            const invitedAt = new Date().toISOString();
            const staffId = res.data?.id || input.email.trim().toLowerCase();
            clearStaleStaffDeletionForInvite(input.email, null, "super_admin", staffId);
            saveInvitedAt(staffId, input.email, invitedAt, null, "super_admin");
            dispatch({
              type: "staff.invited",
              value: {
                id: staffId,
                clinicId: null,
                name: input.name.trim(),
                email: input.email.trim().toLowerCase(),
                phone: input.phone || "",
                role: "super_admin",
                status: "Invited",
                invitedAt,
              },
              actor,
            });
            await refresh();
            return res;
          }
          const membership: StaffMember = {
            id: createId("SA"),
            clinicId: null,
            name: input.name,
            email: input.email,
            phone: input.phone,
            role: "super_admin",
            status: "Invited",
            tempPassword: input.tempPassword,
          };
          dispatch({ type: "staff.invited", value: membership, actor });
          return { data: membership };
        },
        inviteClinicAdmin: async (input) => {
          const actor = requireUser(user, "people.manage");
          if (actor.role !== "super_admin") {
            throw new Error("Only a super admin can invite a clinic admin");
          }
          const targetHospitalId = input.hospitalId || actor.clinicId;
          if (!targetHospitalId) throw new Error("A hospital must be selected");
          if (repository) {
            const res = await repository.inviteClinicAdmin({ ...input, hospitalId: targetHospitalId });
            const invitedAt = new Date().toISOString();
            clearStaleStaffDeletionForInvite(input.email, targetHospitalId, "clinic_admin", res.data.id);
            saveInvitedAt(
              res.data.id,
              input.email,
              invitedAt,
              targetHospitalId,
              "clinic_admin",
            );
            dispatch({
              type: "staff.invited",
              value: {
                id: res.data.id,
                clinicId: targetHospitalId,
                name: input.name.trim(),
                email: input.email.trim().toLowerCase(),
                phone: input.phone || "",
                role: "clinic_admin",
                status: "Invited",
                invitedAt,
              },
              actor,
            });
            await refresh();
            return res;
          }
          const origin = getAppBaseUrl();
          const membership: StaffMember = {
            id: createId("CA"),
            clinicId: targetHospitalId,
            name: input.name,
            email: input.email,
            phone: input.phone,
            role: "clinic_admin",
            status: "Invited",
          };
          dispatch({ type: "staff.invited", value: membership, actor });
          return { data: membership, setupUrl: `${origin}/setup?token=mock_local_token` };
        },
        deactivateStaff: async (userId, reason) => {
        const actor = requireUser(user, "people.manage");
        const target = state.staffMembers.find((member) => member.id === userId);
        if (!target) throw new Error("Staff member was not found");
        if (target.id === actor.userId) throw new Error("You cannot deactivate your own account");
        if (
          target.role === "super_admin"
          || (actor.role === "clinic_admin" && target.role === "clinic_admin")
        ) {
          throw new Error("You cannot deactivate this staff role");
        }
        const normalizedReason = reason.trim();
        if (normalizedReason.length < 8 || normalizedReason.length > 500) {
          throw new Error("Enter a reason between 8 and 500 characters");
        }
        if (repository) {
          await repository.deactivateStaff(userId, normalizedReason);
          await refresh();
          return;
        }
        dispatch({ type: "staff.deactivated", userId, actor });
      },
      updateStaff: async (input) => {
        const target = state.staffMembers.find((m) => m.id === input.id);
        const isSelf = Boolean(
          (user?.userId && user.userId === input.id) ||
          (user?.email && target?.email && user.email.toLowerCase() === target.email.toLowerCase())
        );
        let actor: User;
        if (isSelf && user) {
          actor = user;
        } else {
          actor = requireUser(user, "people.manage");
          if (
            actor.role !== "super_admin" &&
            target?.clinicId &&
            actor.clinicId &&
            target.clinicId !== actor.clinicId
          ) {
            throw new Error("You can only manage users within your clinic");
          }
        }
        dispatch({ type: "staff.updated", value: input, actor });
        if (repository?.updateStaff) {
          try {
            await repository.updateStaff(input);
          } catch (err) {
            console.warn("Backend updateStaff failed, local state updated:", err);
          }
          await refresh().catch(() => undefined);
        }
      },
      softDeleteStaff: async (userId: string, scope?: StaffActionScope) => {
        const actor = requireUser(user, "people.manage");
        const { targets, members } = resolveStaffTargets(state, [toStaffRoleTarget(userId, scope)]);
        const targetSpec = targets[0];
        const target = members[0];
        if (!target) throw new Error("Staff member was not found");
        if (target.id === actor.userId) throw new Error("You cannot delete your own account");
        const targetClinicId = target.clinicId ?? target.previousClinicId ?? targetSpec.clinicId;
        if (
          actor.role !== "super_admin" &&
          (target.role === "super_admin" || (targetClinicId && actor.clinicId && targetClinicId !== actor.clinicId))
        ) {
          throw new Error("You can only manage users within your clinic");
        }

        if (repository?.softDeleteStaffRole) {
          await repository.softDeleteStaffRole(targetSpec);
        } else if (repository?.softDeleteStaff) {
          await repository.softDeleteStaff(userId);
        }

        dispatch({ type: "staff.soft_deleted", userId: targetSpec.userId, scope: targetSpec, actor });
        if (repository) {
          await refresh().catch(() => undefined);
        }
      },
      restoreStaff: async (userId: string, scope?: StaffActionScope) => {
        const actor = requireUser(user, "people.manage");
        const { targets, members } = resolveStaffTargets(state, [toStaffRoleTarget(userId, scope)]);
        const targetSpec = targets[0];
        const target = members[0];
        if (!target) throw new Error("Staff member was not found");
        const targetClinicId = target.clinicId || target.previousClinicId || targetSpec.clinicId || targetSpec.previousClinicId;
        if (
          actor.role !== "super_admin" &&
          (target.role === "super_admin" || (targetClinicId && actor.clinicId && targetClinicId !== actor.clinicId))
        ) {
          throw new Error("You can only manage users within your clinic");
        }

        if (targetClinicId) {
          const clinicInTrash = state.clinics.find((c) => c.id === targetClinicId && Boolean(c.deletedAt));
          if (clinicInTrash) {
            throw new Error("Clinic is currently in Trash. Restore the clinic first.");
          }
        }

        if (repository?.restoreStaffRole) {
          await repository.restoreStaffRole(targetSpec);
        } else if (repository?.restoreStaff) {
          await repository.restoreStaff(userId);
        }

        dispatch({ type: "staff.restored", userId: targetSpec.userId, scope: targetSpec, actor });
        if (repository) {
          await refresh().catch(() => undefined);
        }
      },
      permanentlyDeleteStaff: async (userId: string, scope?: StaffActionScope) => {
        const actor = requireUser(user, "people.manage");
        const { targets, members } = resolveStaffTargets(state, [toStaffRoleTarget(userId, scope)]);
        const targetSpec = targets[0];
        const target = members[0];
        const targetClinicId = target?.clinicId ?? target?.previousClinicId ?? targetSpec.clinicId ?? targetSpec.previousClinicId;
        if (
          actor.role !== "super_admin" &&
          (target?.role === "super_admin" || targetSpec.role === "super_admin" || (targetClinicId && actor.clinicId && targetClinicId !== actor.clinicId))
        ) {
          throw new Error("You can only manage users within your clinic");
        }
        const storedSoft = loadSoftDeletedStaffFromStorage();
        const staffDeletedAt =
          target?.deletedAt ??
          (target ? storedSoft[getStaffMemberKey(target)]?.deletedAt : undefined) ??
          storedSoft[targetSpec.userId]?.deletedAt ??
          (targetClinicId ? state.clinics.find((c) => c.id === targetClinicId)?.deletedAt : undefined);
        assertEligibleForPermanentDelete(staffDeletedAt, "user");

        if (repository?.permanentlyDeleteStaffRole) {
          await repository.permanentlyDeleteStaffRole(targetSpec);
        } else if (repository?.permanentlyDeleteStaff) {
          await repository.permanentlyDeleteStaff(userId);
        }

        dispatch({ type: "staff.permanently_deleted", userId: targetSpec.userId, scope: targetSpec, actor });
        if (repository) {
          await refresh().catch(() => undefined);
        }
      },
      bulkSoftDeleteStaff: async (items: Array<string | StaffRoleTarget>) => {
        const actor = requireUser(user, "people.manage");
        const { targets } = resolveStaffTargets(state, items);
        const filteredTargets = targets.filter((t) => {
          if (t.userId === actor.userId) return false;
          if (actor.role === "super_admin") return true;
          if (t.role === "super_admin") return false;
          const targetClinicId = t.clinicId ?? t.previousClinicId;
          return !targetClinicId || !actor.clinicId || targetClinicId === actor.clinicId;
        });
        if (!filteredTargets.length) return;

        if (repository?.bulkSoftDeleteStaffRoles) {
          await repository.bulkSoftDeleteStaffRoles(filteredTargets);
        } else if (repository?.softDeleteStaffRole) {
          for (const target of filteredTargets) {
            await repository.softDeleteStaffRole(target);
          }
        } else if (repository?.bulkSoftDeleteStaff) {
          await repository.bulkSoftDeleteStaff(filteredTargets.map((t) => t.userId));
        } else if (repository?.softDeleteStaff) {
          for (const target of filteredTargets) {
            await repository.softDeleteStaff(target.userId);
          }
        }

        dispatch({ type: "staff.bulk_soft_deleted", userIds: filteredTargets, actor });
        if (repository) {
          await refresh().catch(() => undefined);
        }
      },
      bulkRestoreStaff: async (items: Array<string | StaffRoleTarget>) => {
        const actor = requireUser(user, "people.manage");
        const { targets } = resolveStaffTargets(state, items);
        const filteredTargets = targets.filter((t) => {
          if (actor.role === "super_admin") return true;
          if (t.role === "super_admin") return false;
          const targetClinicId = t.clinicId ?? t.previousClinicId;
          return !targetClinicId || !actor.clinicId || targetClinicId === actor.clinicId;
        });
        if (!filteredTargets.length) return;

        for (const target of filteredTargets) {
          const targetClinicId = target.clinicId ?? target.previousClinicId;
          if (targetClinicId && state.clinics.some((c) => c.id === targetClinicId && Boolean(c.deletedAt))) {
            throw new Error("Clinic is currently in Trash. Restore the clinic first.");
          }
        }

        if (repository?.bulkRestoreStaffRoles) {
          await repository.bulkRestoreStaffRoles(filteredTargets);
        } else if (repository?.restoreStaffRole) {
          for (const target of filteredTargets) {
            await repository.restoreStaffRole(target);
          }
        } else if (repository?.bulkRestoreStaff) {
          await repository.bulkRestoreStaff(filteredTargets.map((t) => t.userId));
        } else if (repository?.restoreStaff) {
          for (const target of filteredTargets) {
            await repository.restoreStaff(target.userId);
          }
        }

        dispatch({ type: "staff.bulk_restored", userIds: filteredTargets, actor });
        if (repository) {
          await refresh().catch(() => undefined);
        }
      },
      bulkPermanentlyDeleteStaff: async (items: Array<string | StaffRoleTarget>) => {
        const actor = requireUser(user, "people.manage");
        const { targets, members } = resolveStaffTargets(state, items);
        const filteredTargets = targets.filter((t) => {
          if (actor.role === "super_admin") return true;
          if (t.role === "super_admin") return false;
          const targetClinicId = t.clinicId ?? t.previousClinicId;
          return !targetClinicId || !actor.clinicId || targetClinicId === actor.clinicId;
        });
        if (!filteredTargets.length) return;
        const storedSoft = loadSoftDeletedStaffFromStorage();
        for (const targetSpec of filteredTargets) {
          const matchedMember = members.find((m) =>
            m.id === targetSpec.userId &&
            (!targetSpec.role || m.role === targetSpec.role),
          );
          const targetClinicId = matchedMember?.clinicId ?? matchedMember?.previousClinicId ?? targetSpec.clinicId ?? targetSpec.previousClinicId;
          const staffDeletedAt =
            matchedMember?.deletedAt ??
            (matchedMember ? storedSoft[getStaffMemberKey(matchedMember)]?.deletedAt : undefined) ??
            storedSoft[targetSpec.userId]?.deletedAt ??
            (targetClinicId ? state.clinics.find((c) => c.id === targetClinicId)?.deletedAt : undefined);
          assertEligibleForPermanentDelete(staffDeletedAt, "user");
        }

        if (repository?.bulkPermanentlyDeleteStaffRoles) {
          await repository.bulkPermanentlyDeleteStaffRoles(filteredTargets);
        } else if (repository?.permanentlyDeleteStaffRole) {
          for (const target of filteredTargets) {
            await repository.permanentlyDeleteStaffRole(target);
          }
        } else if (repository?.bulkPermanentlyDeleteStaff) {
          await repository.bulkPermanentlyDeleteStaff(filteredTargets.map((t) => t.userId));
        } else if (repository?.permanentlyDeleteStaff) {
          for (const target of filteredTargets) {
            await repository.permanentlyDeleteStaff(target.userId);
          }
        }

        dispatch({ type: "staff.bulk_permanently_deleted", userIds: filteredTargets, actor });
        if (repository) {
          await refresh().catch(() => undefined);
        }
      },
      softDeletePatient: async (patientId: string) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins and Super Admins can move patients to Trash");
        }
        const actor = user;
        const target = state.patients.find((p) => p.id === patientId);
        if (
          actor.role !== "super_admin" &&
          target &&
          target.clinicId &&
          actor.clinicId &&
          target.clinicId !== actor.clinicId
        ) {
          throw new Error("You can only manage patients within your clinic");
        }
        dispatch({ type: "patient.soft_deleted", patientId, actor });
        await refresh().catch(() => undefined);
      },
      bulkSoftDeletePatients: async (patientIds: string[]) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins and Super Admins can move patients to Trash");
        }
        const actor = user;
        const filteredIds = patientIds.filter((id) => {
          if (actor.role === "super_admin") return true;
          const target = state.patients.find((p) => p.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        dispatch({ type: "patient.bulk_soft_deleted", patientIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      restorePatient: async (patientId: string) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins and Super Admins can restore patients");
        }
        const actor = user;
        const target = state.patients.find((p) => p.id === patientId);
        if (
          actor.role !== "super_admin" &&
          target &&
          target.clinicId &&
          actor.clinicId &&
          target.clinicId !== actor.clinicId
        ) {
          throw new Error("You can only manage patients within your clinic");
        }
        dispatch({ type: "patient.restored", patientId, actor });
        await refresh().catch(() => undefined);
      },
      bulkRestorePatients: async (patientIds: string[]) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins and Super Admins can restore patients");
        }
        const actor = user;
        const filteredIds = patientIds.filter((id) => {
          if (actor.role === "super_admin") return true;
          const target = state.patients.find((p) => p.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        dispatch({ type: "patient.bulk_restored", patientIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      permanentlyDeletePatient: async (patientId: string) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins and Super Admins can permanently delete patients");
        }
        const actor = user;
        const target = state.patients.find((p) => p.id === patientId);
        if (
          actor.role !== "super_admin" &&
          target &&
          target.clinicId &&
          actor.clinicId &&
          target.clinicId !== actor.clinicId
        ) {
          throw new Error("You can only manage patients within your clinic");
        }
        const storedSoftPatients = loadSoftDeletedPatientsFromStorage();
        assertEligibleForPermanentDelete(
          target?.deletedAt ?? storedSoftPatients[patientId]?.deletedAt,
          "patient",
        );

        dispatch({ type: "patient.permanently_deleted", patientId, actor });
        await refresh().catch(() => undefined);
      },
      bulkPermanentlyDeletePatients: async (patientIds: string[]) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins and Super Admins can permanently delete patients");
        }
        const actor = user;
        const filteredIds = patientIds.filter((id) => {
          if (actor.role === "super_admin") return true;
          const target = state.patients.find((p) => p.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        const storedSoftPatients = loadSoftDeletedPatientsFromStorage();
        for (const id of filteredIds) {
          const target = state.patients.find((p) => p.id === id);
          assertEligibleForPermanentDelete(
            target?.deletedAt ?? storedSoftPatients[id]?.deletedAt,
            "patient",
          );
        }

        dispatch({ type: "patient.bulk_permanently_deleted", patientIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      softDeleteBill: async (billId: string) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins can move bills to Trash");
        }
        const actor = user;
        const target = state.bills.find((b) => b.id === billId);
        if (
          actor.role !== "super_admin" &&
          target &&
          target.clinicId &&
          actor.clinicId &&
          target.clinicId !== actor.clinicId
        ) {
          throw new Error("You can only manage bills within your clinic");
        }
        dispatch({ type: "bill.soft_deleted", billId, actor });
        await refresh().catch(() => undefined);
      },
      bulkSoftDeleteBills: async (billIds: string[]) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins can move bills to Trash");
        }
        const actor = user;
        const filteredIds = billIds.filter((id) => {
          if (actor.role === "super_admin") return true;
          const target = state.bills.find((b) => b.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        dispatch({ type: "bill.bulk_soft_deleted", billIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      restoreBill: async (billId: string) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins can restore bills");
        }
        const actor = user;
        const target = state.bills.find((b) => b.id === billId);
        if (
          actor.role !== "super_admin" &&
          target &&
          target.clinicId &&
          actor.clinicId &&
          target.clinicId !== actor.clinicId
        ) {
          throw new Error("You can only manage bills within your clinic");
        }
        dispatch({ type: "bill.restored", billId, actor });
        await refresh().catch(() => undefined);
      },
      bulkRestoreBills: async (billIds: string[]) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins can restore bills");
        }
        const actor = user;
        const filteredIds = billIds.filter((id) => {
          if (actor.role === "super_admin") return true;
          const target = state.bills.find((b) => b.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        dispatch({ type: "bill.bulk_restored", billIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      permanentlyDeleteBill: async (billId: string) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins can permanently delete bills");
        }
        const actor = user;
        const target = state.bills.find((b) => b.id === billId);
        if (
          actor.role !== "super_admin" &&
          target &&
          target.clinicId &&
          actor.clinicId &&
          target.clinicId !== actor.clinicId
        ) {
          throw new Error("You can only manage bills within your clinic");
        }
        const storedSoftBills = loadSoftDeletedBillsFromStorage();
        assertEligibleForPermanentDelete(
          target?.deletedAt ?? storedSoftBills[billId]?.deletedAt,
          "bill",
        );

        dispatch({ type: "bill.permanently_deleted", billId, actor });
        await refresh().catch(() => undefined);
      },
      bulkPermanentlyDeleteBills: async (billIds: string[]) => {
        if (!user) throw new Error("An authenticated user is required");
        if (user.role !== "super_admin" && user.role !== "clinic_admin") {
          throw new Error("Only Clinical Admins can permanently delete bills");
        }
        const actor = user;
        const filteredIds = billIds.filter((id) => {
          if (actor.role === "super_admin") return true;
          const target = state.bills.find((b) => b.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        const storedSoftBills = loadSoftDeletedBillsFromStorage();
        for (const id of filteredIds) {
          const target = state.bills.find((b) => b.id === id);
          assertEligibleForPermanentDelete(
            target?.deletedAt ?? storedSoftBills[id]?.deletedAt,
            "bill",
          );
        }

        dispatch({ type: "bill.bulk_permanently_deleted", billIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      softDeletePrescription: async (prescriptionId: string, snapshot?: Prescription) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const actor = user;
        const target = state.prescriptions.find((pr) => pr.id === prescriptionId) ?? snapshot;
        if (target?.clinicId && actor.clinicId && target.clinicId !== actor.clinicId) {
          throw new Error("You can only manage prescriptions within your clinic");
        }
        dispatch({ type: "prescription.soft_deleted", prescriptionId, actor, snapshot: target });
        await refresh().catch(() => undefined);
      },
      bulkSoftDeletePrescriptions: async (prescriptionIds: string[]) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const actor = user;
        const filteredIds = prescriptionIds.filter((id) => {
          const target = state.prescriptions.find((pr) => pr.id === id);
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        dispatch({ type: "prescription.bulk_soft_deleted", prescriptionIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      restorePrescription: async (prescriptionId: string) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const actor = user;
        const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
        const target =
          state.prescriptions.find((pr) => pr.id === prescriptionId) ??
          storedSoft[prescriptionId]?.prescription;
        if (target?.clinicId && actor.clinicId && target.clinicId !== actor.clinicId) {
          throw new Error("You can only manage prescriptions within your clinic");
        }
        dispatch({ type: "prescription.restored", prescriptionId, actor });
        await refresh().catch(() => undefined);
      },
      bulkRestorePrescriptions: async (prescriptionIds: string[]) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const actor = user;
        const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
        const filteredIds = prescriptionIds.filter((id) => {
          const target =
            state.prescriptions.find((pr) => pr.id === id) ?? storedSoft[id]?.prescription;
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        dispatch({ type: "prescription.bulk_restored", prescriptionIds: filteredIds, actor });
        await refresh().catch(() => undefined);
      },
      permanentlyDeletePrescription: async (prescriptionId: string) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const actor = user;
        const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
        const target =
          state.prescriptions.find((pr) => pr.id === prescriptionId) ??
          storedSoft[prescriptionId]?.prescription;
        if (target?.clinicId && actor.clinicId && target.clinicId !== actor.clinicId) {
          throw new Error("You can only manage prescriptions within your clinic");
        }
        assertEligibleForPermanentDelete(
          target?.deletedAt ?? storedSoft[prescriptionId]?.deletedAt,
          "prescription",
        );
        if (repository?.deletePrescription) {
          await repository.deletePrescription(prescriptionId);
        }
        dispatch({ type: "prescription.permanently_deleted", prescriptionId, actor });
        await refresh().catch(() => undefined);
      },
      bulkPermanentlyDeletePrescriptions: async (prescriptionIds: string[]) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const actor = user;
        const storedSoft = loadSoftDeletedPrescriptionsFromStorage();
        const filteredIds = prescriptionIds.filter((id) => {
          const target =
            state.prescriptions.find((pr) => pr.id === id) ?? storedSoft[id]?.prescription;
          return !target || !target.clinicId || !actor.clinicId || target.clinicId === actor.clinicId;
        });
        if (!filteredIds.length) return;
        for (const id of filteredIds) {
          const target =
            state.prescriptions.find((pr) => pr.id === id) ?? storedSoft[id]?.prescription;
          assertEligibleForPermanentDelete(
            target?.deletedAt ?? storedSoft[id]?.deletedAt,
            "prescription",
          );
        }
        if (repository?.deletePrescription) {
          await Promise.all(filteredIds.map((id) => repository.deletePrescription!(id)));
        }
        dispatch({
          type: "prescription.bulk_permanently_deleted",
          prescriptionIds: filteredIds,
          actor,
        });
        await refresh().catch(() => undefined);
      },
      resetUserPassword: async (email: string, newPassword: string) => {
        const actor = requireUser(user, "people.manage");
        if (actor.role !== "super_admin" && actor.role !== "clinic_admin") {
          throw new Error("Only administrators can reset passwords");
        }
        if (newPassword.length < 8) {
          throw new Error("Password must be at least 8 characters long");
        }

        const cleanEmail = email.trim().toLowerCase();
        const targetMember =
          state.staffMembers.find(
            (m) =>
              m.email?.trim().toLowerCase() === cleanEmail &&
              (actor.role === "super_admin" || !actor.clinicId || m.clinicId === actor.clinicId),
          ) ??
          state.staffMembers.find(
            (m) => m.email?.trim().toLowerCase() === cleanEmail,
          );

        if (actor.role === "clinic_admin") {
          if (!targetMember) {
            throw new Error("User not found in your clinic");
          }
          if (targetMember.role === "super_admin") {
            throw new Error("Clinical admin cannot reset Super Admin passwords");
          }
          if (targetMember.clinicId && actor.clinicId && targetMember.clinicId !== actor.clinicId) {
            throw new Error("You can only reset passwords for users within your clinic");
          }
        }

        if (supabaseConfig.configured && !supabaseConfig.demoMode) {
          const supabase = getSupabaseBrowserClient();
          let rpcSuccess = false;
          let shouldTryTokenFallback = false;

          const { data, error } = await supabase.rpc("admin_reset_user_password", {
            p_email: cleanEmail,
            p_new_password: newPassword,
          });

          if (!error && data) {
            const res = data as { success?: boolean; error?: string };
            if (res.success === false) {
              throw new Error(res.error || "Failed to update user password");
            }
            rpcSuccess = true;
          } else if (error) {
            const msg = error.message || "";
            const isMissingFn =
              error.code === "42883" ||
              error.code === "PGRST202" ||
              msg.includes("Could not find the function") ||
              msg.includes("does not exist");
            if (isMissingFn) {
              shouldTryTokenFallback = true;
            } else {
              throw toSafeBackendError(error, "Unable to reset user password");
            }
          }

          if (!rpcSuccess && shouldTryTokenFallback) {
            try {
              const targetHospitalId =
                actor.role === "clinic_admin"
                  ? actor.clinicId || targetMember?.clinicId || null
                  : targetMember?.clinicId || null;

              const { data: tokens } = await supabase
                .from("invite_tokens")
                .select("token")
                .eq("email", cleanEmail)
                .order("created_at", { ascending: false })
                .limit(1);

              let tokenToActivate = tokens?.[0]?.token;

              if (!tokenToActivate) {
                const { data: createdTokenData } = await supabase.rpc("create_staff_invite_token", {
                  p_email: cleanEmail,
                  p_full_name: targetMember?.name || cleanEmail.split("@")[0],
                  p_role_code: targetMember?.role || "doctor",
                  p_hospital_id: targetHospitalId,
                });

                if (createdTokenData) {
                  tokenToActivate =
                    typeof createdTokenData === "string"
                      ? createdTokenData
                      : (createdTokenData as Record<string, string>)?.token;
                }
              }

              if (tokenToActivate) {
                const { data: actData, error: actErr } = await supabase.rpc("activate_invited_user", {
                  p_token: tokenToActivate,
                  p_password: newPassword,
                  p_full_name: targetMember?.name || null,
                });
                if (!actErr) {
                  const actRes = actData as { success?: boolean };
                  if (actRes?.success !== false) {
                    rpcSuccess = true;
                  }
                }
              }
            } catch (fallbackErr) {
              console.warn("[AdminPasswordReset] Supabase token activation fallback warning:", fallbackErr);
            }
          }

          if (!rpcSuccess) {
            throw new Error(
              "Database update required: run the latest SQL migration in Supabase SQL Editor and retry password reset",
            );
          }
        }

        // Sync to local account storage so fallback/offline/demo login matches
        updateRegisteredPassword(cleanEmail, newPassword, {
          name: targetMember?.name,
          role: targetMember?.role,
          clinicId: targetMember?.clinicId,
          clinicName: targetMember?.clinicId
            ? state.clinics.find((c) => c.id === targetMember.clinicId)?.name
            : undefined,
        });

        await refresh().catch(() => undefined);
      },
      resendStaffInvitation: async (userId: string) => {
        const actor = requireUser(user, "people.manage");
        let target = state.staffMembers.find((member) => member.id === userId);
        if (!target) {
          const doc = state.doctors.find((d) => d.id === userId);
          if (doc) {
            target = {
              id: doc.id,
              clinicId: doc.clinicId,
              name: doc.name,
              email: doc.email,
              phone: doc.phone,
              role: "doctor",
              status: "Invited",
            };
          }
          const rec = state.receptionists.find((r) => r.id === userId);
          if (rec) {
            target = {
              id: rec.id,
              clinicId: rec.clinicId,
              name: rec.name,
              email: rec.email,
              phone: rec.phone,
              role: "receptionist",
              status: "Invited",
            };
          }
        }
        if (!target) throw new Error("Staff member was not found");
        if (actor.role !== "super_admin" && target.clinicId && actor.clinicId && target.clinicId !== actor.clinicId) {
          throw new Error("You can only manage users within your clinic");
        }

        const clinicId = target.clinicId || target.previousClinicId;
        const clinic = clinicId ? state.clinics.find((c) => c.id === clinicId) : null;

        let setupUrl = "";
        let emailSent = false;
        let emailId: string | undefined;
        let emailError: string | undefined;

        // If repository is available, generate invitation link as when inviting for the first time
        if (repository && typeof repository.resendStaffInvitation === "function") {
          try {
            const repoRes = await repository.resendStaffInvitation(target);
            if (repoRes?.setupUrl) {
              setupUrl = repoRes.setupUrl;
              emailSent = Boolean(repoRes.emailSent);
              emailId = repoRes.emailId;
              emailError = repoRes.emailError;
            }
          } catch (repoErr) {
            console.warn("Repository resendStaffInvitation notice:", repoErr);
          }
        }

        // If setupUrl was not generated by repository (or in demo / fallback mode), generate standard token
        if (!setupUrl) {
          const origin = getAppBaseUrl();
          const token = (globalThis.crypto?.randomUUID?.().replace(/-/g, "") ?? Math.random().toString(36).slice(2)) +
            (globalThis.crypto?.randomUUID?.().replace(/-/g, "") ?? Math.random().toString(36).slice(2));
          setupUrl = `${origin}/setup?token=${token}`;

          registerLocalInviteToken({
            token,
            email: target.email.trim().toLowerCase(),
            name: target.name,
            phone: target.phone || "",
            clinicName: clinic?.name || "ClinicFlow Health",
            clinicId: clinic?.id || target.clinicId || "",
            clinicAddress: clinic?.address,
            clinicCity: clinic?.city,
            clinicPhone: target.phone || clinic?.phone,
            clinicEmail: clinic?.email,
            roleCode: target.role,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            used: false,
          });
        }

        // Dispatch invitation email, but do not fail setup link generation if email service is unavailable
        try {
          const emailResult = await sendInvitationEmail({
            recipientEmail: target.email,
            recipientName: target.name,
            clinicName: clinic?.name || "ClinicFlow Health",
            clinicId: clinic?.id,
            clinicAddress: clinic?.address,
            clinicCity: clinic?.city,
            clinicPhone: target.phone || clinic?.phone,
            clinicEmail: clinic?.email,
            setupUrl,
            roleTitle: target.role === "doctor" ? "Doctor" : target.role === "receptionist" ? "Receptionist" : target.role === "clinic_admin" ? "Clinical Admin" : "Super Admin",
            expiresInHours: 24,
          });
          emailSent = Boolean(emailResult?.success);
          emailId = emailResult?.emailId;
        } catch (mailErr) {
          emailError = mailErr instanceof Error ? mailErr.message : "Failed to deliver email";
          console.warn("[Resend Invitation] Email delivery notice:", emailError);
        }

        const invitedAt = new Date().toISOString();
        clearStaleStaffDeletionForInvite(target.email, target.clinicId, target.role, userId);
        saveInvitedAt(userId, target.email, invitedAt, target.clinicId, target.role);
        dispatch({ type: "staff.invitation_resent", userId, actor, invitedAt });
        if (repository) {
          await refresh().catch(() => undefined);
        }

        return {
          data: { ...target, status: "Invited" as const, invitedAt },
          setupUrl,
          emailSent,
          emailId,
          emailError,
        };
      },
      createPatient: async (input) => {
        const actor = requireUser(user, "patients.create");
        if (repository) {
          const patient = await repository.createPatient(input);
          await refresh();
          return patient;
        }
        const tenantId = requireClinic(actor);
        const assignedDoctor = input.doctorId
          ? state.doctors.find(
              (item) => item.id === input.doctorId && item.clinicId === tenantId,
            )
          : undefined;
        if (input.doctorId && !assignedDoctor) {
          throw new Error("Assigned doctor must belong to the active clinic");
        }
        const birthDate = new Date(`${input.dateOfBirth}T00:00:00`);
        const today = new Date();
        let age = today.getFullYear() - birthDate.getFullYear();
        if (
          today.getMonth() < birthDate.getMonth()
          || (today.getMonth() === birthDate.getMonth() && today.getDate() < birthDate.getDate())
        ) {
          age -= 1;
        }
        const patient: Patient = {
          name: input.name,
          age,
          dateOfBirth: input.dateOfBirth,
          gender: input.gender,
          phone: input.phone,
          bloodGroup: input.bloodGroup,
          email: input.email,
          whatsappPhone: input.whatsappPhone,
          address: input.address,
          emergencyContactName: input.emergencyContactName,
          emergencyContactPhone: input.emergencyContactPhone,
          allergies: input.allergies,
          chronicConditions: input.chronicConditions,
          doctor: assignedDoctor?.name ?? "General Practice",
          id: (() => {
            const clinicObj = state.clinics.find(c => c.id === tenantId || c.shortId === tenantId);
            const clPrefix = clinicObj?.shortId || (tenantId.startsWith("CL-") ? tenantId : `CL-${tenantId.slice(0, 3)}`);
            const existingNums = state.patients
              .filter(p => p.clinicId === tenantId)
              .map(p => {
                const m = p.id.match(/PT-(\d+)$/i);
                return m ? parseInt(m[1], 10) : 0;
              })
              .filter(n => n >= 100);
            const nextNum = existingNums.length > 0 ? Math.max(...existingNums) + 1 : 101;
            return `${clPrefix}-PT-${nextNum}`;
          })(),
          clinicId: tenantId,
          lastVisit: new Date().toISOString().slice(0, 10),
          status: "New",
        };
        dispatch({ type: "patient.created", value: patient, actor });
        return patient;
      },
      updatePatient: async (input) => {
        const actor = requireUser(user, "patients.read");
        if (repository?.updatePatient) {
          const patient = await repository.updatePatient(input);
          dispatch({ type: "patient.updated", value: patient, actor });
          await refresh().catch(() => undefined);
          return patient;
        }
        const existing = state.patients.find((p) => p.id === input.id);
        if (!existing) throw new Error("Patient not found");
        let age = existing.age;
        if (input.dateOfBirth) {
          const birthDate = new Date(`${input.dateOfBirth}T00:00:00`);
          const today = new Date();
          age = today.getFullYear() - birthDate.getFullYear();
          if (
            today.getMonth() < birthDate.getMonth()
            || (today.getMonth() === birthDate.getMonth() && today.getDate() < birthDate.getDate())
          ) {
            age -= 1;
          }
        }
        const updated: Patient = {
          ...existing,
          ...(input.name ? { name: input.name } : {}),
          ...(input.dateOfBirth ? { dateOfBirth: input.dateOfBirth, age } : {}),
          ...(input.gender ? { gender: input.gender } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          ...(input.whatsappPhone !== undefined ? { whatsappPhone: input.whatsappPhone } : {}),
          ...(input.address !== undefined ? { address: input.address } : {}),
          ...(input.bloodGroup !== undefined ? { bloodGroup: input.bloodGroup } : {}),
          ...(input.emergencyContactName !== undefined ? { emergencyContactName: input.emergencyContactName } : {}),
          ...(input.emergencyContactPhone !== undefined ? { emergencyContactPhone: input.emergencyContactPhone } : {}),
          ...(input.allergies !== undefined ? { allergies: input.allergies } : {}),
          ...(input.chronicConditions !== undefined ? { chronicConditions: input.chronicConditions } : {}),
        };
        dispatch({ type: "patient.updated", value: updated, actor });
        return updated;
      },
      createAppointment: async (input) => {
        const actor = requireUser(user, "appointments.create");
        if (repository) {
          const appointment = await repository.createAppointment(input);
          await refresh();
          return appointment;
        }
        const tenantId = requireClinic(actor);
        const patient = state.patients.find(item => item.id === input.patientId && item.clinicId === tenantId);
        const doctor = state.doctors.find(item => item.id === input.doctorId && item.clinicId === tenantId);
        if (!patient || !doctor) throw new Error("Patient and doctor must belong to the active clinic");
        if (actor.role === "doctor" && doctor.name !== actor.name) {
          throw new Error("Doctors can only book appointments into their own queue");
        }
        const clinicObj = state.clinics.find(c => c.id === tenantId || c.shortId === tenantId);
        const clPrefix = clinicObj?.shortId || tenantId;
        const appointment: Appointment = {
          id: createId("AP", clPrefix),
          clinicId: tenantId,
          patient: patient.name,
          patientId: patient.id,
          doctor: doctor.name,
          doctorId: doctor.id,
          date: input.date,
          time: input.time,
          durationMinutes: input.durationMinutes ?? 30,
          type: input.type,
          status: "Pending",
          notes: input.notes,
        };
        dispatch({ type: "appointment.created", value: appointment, actor });
        return appointment;
      },
      updateAppointment: async (appointment) => {
        const actor = requireUser(user, "appointments.update");
        if (repository) {
          const updated = await repository.updateAppointment(appointment);
          await refresh();
          return updated;
        }
        if (appointment.clinicId !== requireClinic(actor)) throw new Error("Cross-clinic updates are not allowed");
        dispatch({ type: "appointment.updated", value: appointment, actor });
        return appointment;
      },
      savePrescription: async (input) => {
        const actor = requireUser(user, "prescriptions.write");
        if (repository) {
          const prescription = await repository.savePrescription(input);
          await refresh();
          return prescription;
        }
        const tenantId = requireClinic(actor);
        const clinicObj = state.clinics.find(c => c.id === tenantId || c.shortId === tenantId);
        const clPrefix = clinicObj?.shortId || tenantId;
        const patient = state.patients.find(item => item.id === input.patientId && item.clinicId === tenantId);
        const doctor = state.doctors.find(item => item.id === input.doctorId && item.clinicId === tenantId);
        if (!patient || !doctor || doctor.name !== actor.name) throw new Error("Doctors can only sign their own clinic prescriptions");
        const prescription: Prescription = {
          id: input.id ?? createId("RX", clPrefix),
          clinicId: tenantId,
          patient: patient.name,
          patientId: patient.id,
          doctor: doctor.name,
          date: new Date().toISOString().slice(0, 10),
          presentingComplaints: input.presentingComplaints,
          pastIllnessHistory: input.pastIllnessHistory,
          clinicalFindings: input.clinicalFindings,
          diagnosis: input.diagnosis,
          treatmentNotes: input.treatmentNotes,
          notes: input.notes,
          followUp: input.followUp,
          medicines: input.medicines,
        };
        dispatch({ type: "prescription.saved", value: prescription, actor });
        return prescription;
      },
      deletePrescription: async (id, snapshot?: Prescription) => {
        if (!user || user.role !== "clinic_admin") {
          throw new Error("Clinical admin permission is required");
        }
        const target = state.prescriptions.find(item => item.id === id) ?? snapshot;
        if (target?.clinicId && user.clinicId && target.clinicId !== user.clinicId) {
          throw new Error("You can only manage prescriptions within your clinic");
        }
        dispatch({ type: "prescription.soft_deleted", prescriptionId: id, actor: user, snapshot: target });
        await refresh().catch(() => undefined);
      },
      saveLabReports: async (reports) => {
        const actor = requireUser(user, "labs.write");
        if (repository) {
          const saved = await repository.saveLabReports(reports);
          await refresh();
          return saved;
        }
        const tenantId = requireClinic(actor);
        if (reports.some(report => !state.patients.some(patient => patient.id === report.patientId && patient.clinicId === tenantId))) {
          throw new Error("Lab reports must belong to a patient in the active clinic");
        }
        const values = reports.map(report => ({ ...report, clinicId: tenantId }));
        dispatch({ type: "labs.saved", values, actor });
        return values;
      },
      createBill: async (input) => {
        const actor = requireUser(user, "billing.write");
        if (repository) {
          const bill = await repository.createBill(input);
          await refresh();
          return bill;
        }
        const tenantId = requireClinic(actor);
        const clinicObj = state.clinics.find(c => c.id === tenantId || c.shortId === tenantId);
        const clPrefix = clinicObj?.shortId || tenantId;
        const patient = state.patients.find(item => item.id === input.patientId && item.clinicId === tenantId);
        if (!patient) throw new Error("Patient must belong to the active clinic");
        const taxAmount = Math.round(Math.max(0, input.subtotal - input.discount) * input.taxRate) / 100;
        const bill: Bill = {
          id: createId("INV", clPrefix),
          clinicId: tenantId,
          patientId: patient.id,
          patient: patient.name,
          date: new Date().toISOString().slice(0, 10),
          amount: input.subtotal + taxAmount - input.discount,
          subtotal: input.subtotal,
          discount: input.discount,
          tax: taxAmount,
          items: input.items,
          status: "Pending",
          method: input.method ?? "—",
          notes: input.notes?.trim() || undefined,
        };
        if (bill.notes) {
          saveInvoiceNoteToStorage(bill.id, bill.notes);
        }
        dispatch({ type: "bill.created", value: bill, actor });
        return bill;
      },
      updateBill: async (bill) => {
        const actor = requireUser(user, "billing.write");
        if (bill.notes !== undefined) {
          saveInvoiceNoteToStorage(bill.id, bill.notes);
          if (bill.databaseId) {
            saveInvoiceNoteToStorage(bill.databaseId, bill.notes);
          }
        }
        if (repository) {
          const updated = await repository.updateBill(bill);
          await refresh();
          return updated;
        }
        if (bill.clinicId !== requireClinic(actor)) throw new Error("Cross-clinic updates are not allowed");
        dispatch({ type: "bill.updated", value: bill, actor });
        return bill;
      },
      updateBillNotes: async (billId: string, notes: string) => {
        if (!user) throw new Error("Authentication required");
        if (user.role !== "clinic_admin" && user.role !== "receptionist" && user.role !== "super_admin") {
          throw new Error("Only Clinical Admins and Receptionists can add or update invoice notes");
        }
        saveInvoiceNoteToStorage(billId, notes);
        const target = state.bills.find(b => b.id === billId || b.databaseId === billId);
        if (target) {
          if (target.id) saveInvoiceNoteToStorage(target.id, notes);
          if (target.databaseId) saveInvoiceNoteToStorage(target.databaseId, notes);
          dispatch({
            type: "bill.updated",
            value: { ...target, notes: notes.trim() || undefined },
            actor: user,
          });
        }
        await refresh().catch(() => undefined);
      },
      createFacility: async (input) => {
        const actor = requireUser(user, "facilities.manage");
        if (repository) {
          const facility = await repository.createFacility(input);
          await refresh();
          return facility;
        }
        const tenantId = requireClinic(actor);
        const facility: Facility = {
          id: createId("FAC"),
          clinicId: tenantId,
          code: input.code,
          name: input.name,
          timezone: input.timezone,
          phone: input.phone,
          email: input.email,
          address: input.address,
          active: true,
        };
        dispatch({ type: "facility.created", value: facility, actor });
        return facility;
      },
      listPatientDocuments: async (patientId: string) => {
        return loadPatientDocumentsFromStorage(patientId);
      },
      uploadPatientDocument: async (docInput) => {
        const actor = user;
        if (!actor) throw new Error("Authentication required");
        const newDoc: PatientDocument = {
          ...docInput,
          id: `DOC-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          date: new Date().toISOString().slice(0, 10),
          uploadedBy: actor.name ?? "Staff",
          clinicId: docInput.clinicId || actor.clinicId || undefined,
          source: docInput.source || "document",
        };
        savePatientDocumentToStorage(newDoc);
        return newDoc;
      },
      deletePatientDocument: async (docId: string) => {
        deletePatientDocumentFromStorage(docId);
      },
    };
  }, [error, isLoading, refresh, repository, state, syncStatus, user]);

  return <WorkspaceCtx.Provider value={value}>{children}</WorkspaceCtx.Provider>;
}

export function useWorkspaceData() {
  const value = useContext(WorkspaceCtx);
  if (!value) throw new Error("useWorkspaceData must be used inside WorkspaceDataProvider");
  return value;
}

