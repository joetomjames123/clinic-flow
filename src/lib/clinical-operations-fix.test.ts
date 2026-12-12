import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { toSafeBackendError } from "./backend/safe-error.ts";

test("clinical operations migration repairs facilities, active_doctor_assignment, and clinic doctor scoping", async () => {
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261211130000_fix_clinical_operations_and_doctor_scope.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // Repairs missing/inactive facilities so appointment booking never hits no-facility FK errors
  assert.match(migrationSource, /insert into public\.facilities \(hospital_id, code, name, active\)/);

  // Scopes doctor facility/department lookup to current_hospital_id() rather than another clinic's active row
  assert.match(
    migrationSource,
    /when m\.hospital_id = private\.current_hospital_id\(\)[\s\S]*?then m\.facility_id[\s\S]*?fallback_facility\.id/,
  );
  assert.match(
    migrationSource,
    /when m\.hospital_id = private\.current_hospital_id\(\)[\s\S]*?then m\.department_id/,
  );

  // Restricts clinic-portal doctor directory listing to current_hospital_id() even for platform admins acting inside a clinic
  assert.match(
    migrationSource,
    /private\.is_platform_admin\(\)\s+and coalesce\(private\.current_role_code\(\), 'super_admin'\) = 'super_admin'/,
  );

  // Preserves transactional clinical RPCs and staff hospital triggers
  assert.match(migrationSource, /create or replace function public\.book_appointment\(/);
  assert.match(migrationSource, /create or replace function public\.sign_prescription\(/);
  assert.match(migrationSource, /create or replace function public\.record_lab_result\(/);
  assert.match(migrationSource, /trg_appointments_staff_hospital/);
  assert.match(migrationSource, /trg_encounters_staff_hospital/);
  assert.match(migrationSource, /trg_prescriptions_staff_hospital/);
  assert.match(migrationSource, /trg_lab_orders_staff_hospital/);
});

test("complete clinical workflow repair migration eliminates 42703 trigger field bug and heals drifted schema state", async () => {
  const repairSource = await readFile(
    new URL(
      "../../supabase/migrations/20261211133000_complete_clinical_workflow_repair.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // Must extract polymorphic staff column dynamically via to_jsonb() to avoid 42703 record "new" has no field errors
  assert.match(repairSource, /to_jsonb\(new\)\s*->>\s*v_column_name/);
  assert.match(repairSource, /to_jsonb\(old\)\s*->>\s*v_column_name/);
  assert.doesNotMatch(repairSource, /when 'doctor_user_id' then new\.doctor_user_id/);

  // Drops any stale overloads and recreates canonical RPCs + grants + schema reload
  assert.match(repairSource, /drop function if exists %I\.%I\(%s\)/);
  assert.match(repairSource, /create or replace function public\.book_appointment\(/);
  assert.match(repairSource, /create or replace function public\.update_appointment\(/);
  assert.match(repairSource, /create or replace function public\.sign_prescription\(/);
  assert.match(repairSource, /create or replace function public\.record_lab_result\(/);
  assert.match(repairSource, /create or replace function public\.list_active_doctors_with_counts\(/);
  assert.match(repairSource, /notify pgrst, 'reload schema';/);
});

test("safe-error surfaces actionable domain guidance and distinguishes schema/cache codes without leaking SQL details", () => {
  assert.equal(
    toSafeBackendError({ code: "23503", message: "The doctor has no active hospital facility" }).message,
    "The doctor has no active hospital facility",
  );
  assert.equal(
    toSafeBackendError({
      code: "23503",
      message: 'insert or update on table "appointments" violates foreign key constraint "appointments_facility_id_hospital_id_fkey"',
    }).message,
    "A referenced clinic, facility, doctor, patient, or staff assignment could not be verified for the active clinic",
  );
  assert.equal(
    toSafeBackendError({ code: "40001", message: "Appointment changed since it was loaded" }).message,
    "Appointment changed since it was loaded",
  );
  assert.equal(
    toSafeBackendError({ code: "PGRST202", message: "Could not find the function public.book_appointment in the schema cache" }).message,
    'Database update required [PGRST202 (missing RPC "public.book_appointment")]: database function signature or schema cache is out of date; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.',
  );
  assert.equal(
    toSafeBackendError({ code: "PGRST200", message: "Could not find a relationship between appointments and patients" }).message,
    "Database update required [PGRST200]: relationship metadata cache is out of date; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.",
  );
  assert.equal(
    toSafeBackendError({ code: "42883", message: "function private.claim_command(text, text) does not exist" }).message,
    'Database update required [42883 (missing function "private.claim_command")]: required database helper function is missing or mismatched; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.',
  );
  assert.equal(
    toSafeBackendError({ code: "42703", message: 'record "new" has no field "clinician_user_id"' }).message,
    'Database update required [42703 (missing trigger field "clinician_user_id")]: database column or trigger field mismatch; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.',
  );
  assert.equal(
    toSafeBackendError({ code: "42703", message: 'column "whatsapp_phone" does not exist' }).message,
    'Database update required [42703 (missing column "whatsapp_phone")]: database column or trigger field mismatch; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.',
  );
  assert.equal(
    toSafeBackendError({ code: "42P01", message: 'relation "public.idempotency_keys" does not exist' }).message,
    "Database update required [42P01]: required database object is missing; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.",
  );
  assert.equal(
    toSafeBackendError({ code: "22P02", message: 'invalid input syntax for type uuid: "bad"' }).message,
    "An invalid record identifier or value was submitted",
  );
});

test("repository prefers matching active hospital doctor rows and makes targeted reload non-fatal", async () => {
  const repoSource = await readFile(
    new URL("./supabase/workspace-repository.ts", import.meta.url),
    "utf8",
  );

  assert.match(repoSource, /m\.user_id === row\.user_id && m\.hospital_id === hospital\.id/);
  assert.match(repoSource, /Failed to load doctor names:/);
  assert.match(repoSource, /falling back to snapshot load:/);
});

test("prescription page destructures clinics, allows optional medicines, and leaves lab-mode doctor unselected", async () => {
  const rxPageSource = await readFile(
    new URL("../routes/app.prescriptions.new.tsx", import.meta.url),
    "utf8",
  );
  const optionalMedMigration = await readFile(
    new URL(
      "../../supabase/migrations/20261211140000_allow_optional_prescription_medicines.sql",
      import.meta.url,
    ),
    "utf8",
  );

  assert.match(rxPageSource, /\bclinics\b[\s\S]*?useWorkspaceData\(\)/);
  assert.match(rxPageSource, /isLabMode\s*\?\s*null/);
  assert.match(rxPageSource, /if\s*\(isLabMode\s*&&\s*!seed\)\s*\{\s*setDoctor\(null\);/);
  assert.doesNotMatch(rxPageSource, /Add at least one medicine/);
  assert.match(optionalMedMigration, /raise exception 'Diagnosis is required'/);
  assert.match(optionalMedMigration, /jsonb_array_length\(coalesce\(p_medicines, '\[\]'::jsonb\)\) > 0/);
  assert.equal(
    toSafeBackendError({ code: "22023", message: "Diagnosis is required" }).message,
    "Diagnosis is required",
  );
});

test("prescription deletion is restricted strictly to clinic_admin across SQL RPC, workspace context, and UI", async () => {
  const deleteMigration = await readFile(
    new URL(
      "../../supabase/migrations/20261211150000_clinic_admin_delete_prescription.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const workspaceSource = await readFile(
    new URL("./workspace-data.tsx", import.meta.url),
    "utf8",
  );
  const rxListSource = await readFile(
    new URL("../routes/app.prescriptions.index.tsx", import.meta.url),
    "utf8",
  );
  const patientProfileSource = await readFile(
    new URL("../routes/app.patients.$id.tsx", import.meta.url),
    "utf8",
  );

  assert.match(deleteMigration, /create or replace function public\.delete_prescription\(p_prescription_id uuid\)/);
  assert.match(deleteMigration, /v_role_code <> 'clinic_admin'/);
  assert.match(deleteMigration, /m\.role_code = 'clinic_admin'/);
  assert.match(deleteMigration, /app\.deleting_prescription_id/);
  assert.match(deleteMigration, /grant execute on function public\.delete_prescription\(uuid\) to authenticated;/);

  assert.match(workspaceSource, /deletePrescription:\s*async[\s\S]*?user\.role !== "clinic_admin"/);
  assert.match(rxListSource, /const canDeleteRx = user\?\.role === "clinic_admin";/);
  assert.match(patientProfileSource, /const canDeleteRx = user\?\.role === "clinic_admin";/);
  assert.equal(
    toSafeBackendError({ code: "P0002", message: "Prescription not found" }).message,
    "Prescription not found",
  );
});

test("prescriptions use Trash lifecycle and 10-Day Hold is enforced across Trash UI, state, and SQL", async () => {
  const workspaceSource = await readFile(
    new URL("./workspace-data.tsx", import.meta.url),
    "utf8",
  );
  const binRouteSource = await readFile(
    new URL("../routes/app.clinics.bin.tsx", import.meta.url),
    "utf8",
  );
  const holdMigration = await readFile(
    new URL(
      "../../supabase/migrations/20261211160000_trash_prescriptions_and_10day_hold.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // 10-Day Hold enforcement helper and call sites in workspace-data.tsx
  assert.match(workspaceSource, /function assertEligibleForPermanentDelete\(deletedAt\?: string, itemLabel = "item"\): void/);
  assert.match(workspaceSource, /10-Day Hold active:/);
  assert.match(workspaceSource, /permanentlyDeleteClinic:\s*async[\s\S]*?assertEligibleForPermanentDelete\(/);
  assert.match(workspaceSource, /emptyTrash:\s*async[\s\S]*?isEligibleForPermanentDelete\(/);
  assert.match(workspaceSource, /permanentlyDeleteStaff:\s*async[\s\S]*?assertEligibleForPermanentDelete\(/);
  assert.match(workspaceSource, /permanentlyDeletePatient:\s*async[\s\S]*?assertEligibleForPermanentDelete\(/);
  assert.match(workspaceSource, /permanentlyDeleteBill:\s*async[\s\S]*?assertEligibleForPermanentDelete\(/);
  assert.match(workspaceSource, /permanentlyDeletePrescription:\s*async[\s\S]*?assertEligibleForPermanentDelete\(/);

  // Prescriptions in Trash (binPrescriptions + soft/restore/permanent delete)
  assert.match(workspaceSource, /binPrescriptions:\s*Prescription\[\]/);
  assert.match(workspaceSource, /softDeletePrescription:\s*async/);
  assert.match(workspaceSource, /restorePrescription:\s*async/);
  assert.match(workspaceSource, /permanentlyDeletePrescription:\s*async/);
  assert.match(workspaceSource, /bulkRestorePrescriptions:\s*async/);
  assert.match(workspaceSource, /bulkPermanentlyDeletePrescriptions:\s*async/);
  assert.match(workspaceSource, /deletePrescription:\s*async[\s\S]*?user\.role !== "clinic_admin"[\s\S]*?prescription\.soft_deleted/);

  // Trash UI has Prescriptions tab gated to Clinical Admin and disables permanent delete during 10-day hold
  assert.match(binRouteSource, /<TabsTrigger value="prescriptions"/);
  assert.match(binRouteSource, /<TabsContent value="prescriptions"/);
  assert.match(binRouteSource, /disabled=\{!retention\.canPermanentlyDelete\}/);
  assert.match(binRouteSource, /disabled=\{eligibleClinicsCount === 0\}/);
  assert.match(binRouteSource, /Clinical Admin only/);

  // SQL migration enforces 10-day hold on permanent deletion RPCs
  assert.match(holdMigration, /create or replace function public\.permanently_delete_platform_clinic\(p_hospital_id uuid\)/);
  assert.match(holdMigration, /create or replace function public\.permanently_delete_staff_user\(/);
  assert.match(holdMigration, /now\(\) - interval '10 days'/);
  assert.match(holdMigration, /10-Day Hold active:/);

  // Safe error surface preserves 10-Day Hold message
  assert.equal(
    toSafeBackendError({
      code: "42501",
      message: "10-Day Hold active: record can only be permanently deleted after 10 days (8 day(s) remaining).",
    }).message,
    "10-Day Hold active: record can only be permanently deleted after 10 days (8 day(s) remaining).",
  );
});

test("doctor invite layout uses static grid spans with only name, phone, email, and qualification required", async () => {
  const doctorNewSource = await readFile(
    new URL("../routes/app.doctors.new.tsx", import.meta.url),
    "utf8",
  );
  const usersSource = await readFile(
    new URL("../routes/app.users.tsx", import.meta.url),
    "utf8",
  );

  // Static column classes so Tailwind v4 never strips responsive grid spans
  assert.match(doctorNewSource, /FIELD_SPAN_CLASS/);
  assert.match(doctorNewSource, /xl:grid-cols-3/);
  assert.match(doctorNewSource, /Personal information/);
  assert.doesNotMatch(doctorNewSource, /md:col-span-\$\{/);

  // Only Name, Phone, Email, and Qualification are validated as required
  assert.match(
    doctorNewSource,
    /if \(!name\.trim\(\) \|\| !phone\.trim\(\) \|\| !email\.trim\(\) \|\| !qualification\.trim\(\)\)/,
  );
  assert.match(doctorNewSource, /Specialty \(optional\)/);
  assert.match(doctorNewSource, /Medical registration No\. \(optional\)/);
  assert.match(doctorNewSource, /Consultation fee \(₹\) \(optional\)/);

  // Users modal invite also keeps consultation fee optional without forcing 500
  assert.match(usersSource, /!inviteStaffForm\.phone\.trim\(\) \|\| !inviteStaffForm\.qualification\.trim\(\)/);
  assert.doesNotMatch(usersSource, /consultationFee:\s*inviteStaffForm\.consultationFee\s*\|\|\s*500/);
});

test("consultation fee defaults to 0 when unset and honors invite or settings updates during medicine import", async () => {
  const billingNewSource = await readFile(
    new URL("../routes/app.billing.new.tsx", import.meta.url),
    "utf8",
  );
  const settingsSource = await readFile(
    new URL("../routes/app.settings.tsx", import.meta.url),
    "utf8",
  );
  const repositorySource = await readFile(
    new URL("./supabase/workspace-repository.ts", import.meta.url),
    "utf8",
  );
  const workspaceSource = await readFile(
    new URL("./workspace-data.tsx", import.meta.url),
    "utf8",
  );

  // Authoritative doctor fee (including explicit 0) is respected when importing Rx
  assert.match(billingNewSource, /const resolveDoctorFee = \(docName\?: string, docId\?: string\)/);
  assert.match(billingNewSource, /foundDoc\?\.consultationFee !== undefined && foundDoc\?\.consultationFee !== null/);
  assert.match(billingNewSource, /resolveDoctorFee\(docTarget, rx\.doctorId\)/);

  // Settings syncs explicit 0 too and repository persists staff_memberships updates reliably
  assert.match(settingsSource, /resolvedFee !== undefined && resolvedFee !== null/);
  assert.match(repositorySource, /throwIfError\(memberError\)/);
  assert.match(workspaceSource, /consultationFee:\s*input\.consultationFee \?\? 0/);
});

test("clinical admins can reset passwords for clinic users and doctors only see their own prescriptions", async () => {
  const usersSource = await readFile(
    new URL("../routes/app.users.tsx", import.meta.url),
    "utf8",
  );
  const workspaceSource = await readFile(
    new URL("./workspace-data.tsx", import.meta.url),
    "utf8",
  );
  const repositorySource = await readFile(
    new URL("./supabase/workspace-repository.ts", import.meta.url),
    "utf8",
  );
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261212100000_clinic_admin_password_reset_and_doctor_prescriptions.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // Clinical Admin password reset gating & backend enforcement
  assert.match(usersSource, /const canResetPassword = useCallback/);
  assert.match(usersSource, /user\?\.role === "clinic_admin"/);
  assert.match(usersSource, /canResetPassword\(member\)/);
  assert.match(usersSource, /canResetPassword\(selectedProfile\)/);
  assert.match(workspaceSource, /actor\.role !== "super_admin" && actor\.role !== "clinic_admin"/);
  assert.match(migrationSource, /create or replace function public\.admin_reset_user_password\(/);
  assert.match(migrationSource, /coalesce\(private\.current_role_code\(\), ''\) = 'clinic_admin'/);

  // Doctor prescription isolation across RLS, repository, and context
  assert.match(workspaceSource, /export function isPrescriptionOwnedByDoctor\(/);
  assert.match(workspaceSource, /user\.role === "doctor"\s*\?\s*\{\s*\.\.\.input,\s*doctorId:\s*user\.userId\s*\}/);
  assert.match(workspaceSource, /isPrescriptionOwnedByDoctor\(pr, user\)/);
  assert.match(repositorySource, /if \(input\.doctorId\) query = query\.eq\("prescriber_user_id", input\.doctorId\)/);
  assert.match(repositorySource, /doctorId:\s*row\.prescriber_user_id/);
  assert.match(migrationSource, /drop policy if exists prescriptions_select on public\.prescriptions/);
  assert.match(migrationSource, /prescriber_user_id = auth\.uid\(\)/);
});

test("settings clinic profile loads and saves real clinic data without demo placeholders", async () => {
  const settingsSource = await readFile(
    new URL("../routes/app.settings.tsx", import.meta.url),
    "utf8",
  );
  const workspaceSource = await readFile(
    new URL("./workspace-data.tsx", import.meta.url),
    "utf8",
  );
  const repositorySource = await readFile(
    new URL("./supabase/workspace-repository.ts", import.meta.url),
    "utf8",
  );
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261212110000_fix_clinic_profile_and_invited_staff_visibility.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // Settings uses real clinic data rather than hardcoded Stockholm demo values
  assert.doesNotMatch(settingsSource, /\+46 8 555 0123/);
  assert.doesNotMatch(settingsSource, /hello@northwood\.health/);
  assert.doesNotMatch(settingsSource, /Kungsgatan 32/);
  assert.match(settingsSource, /const currentClinic =/);
  assert.match(settingsSource, /handleSaveClinic/);
  assert.match(settingsSource, /await updateClinic\(/);

  // Clinical admin can update their own clinic profile across provider, repository, and SQL
  assert.match(workspaceSource, /requireUser\(user, "settings\.manage"\)/);
  assert.match(repositorySource, /rpc\("update_platform_clinic"/);
  assert.match(migrationSource, /create or replace function public\.update_platform_clinic/);
  assert.match(migrationSource, /v_actor_role = 'clinic_admin'/);
});

test("invited staff appear immediately as Invited and track live activation status", async () => {
  const workspaceSource = await readFile(
    new URL("./workspace-data.tsx", import.meta.url),
    "utf8",
  );
  const repositorySource = await readFile(
    new URL("./supabase/workspace-repository.ts", import.meta.url),
    "utf8",
  );
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261212110000_fix_clinic_profile_and_invited_staff_visibility.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // Invite paths clear stale deletion entries, record invite timestamp, and dispatch staff.invited immediately
  assert.match(workspaceSource, /createDoctor:[\s\S]*?clearStaleStaffDeletionForInvite\([\s\S]*?type:\s*"staff\.invited"/);
  assert.match(workspaceSource, /createReceptionist:[\s\S]*?clearStaleStaffDeletionForInvite\([\s\S]*?type:\s*"staff\.invited"/);
  assert.match(workspaceSource, /inviteSuperAdmin:[\s\S]*?clearStaleStaffDeletionForInvite\([\s\S]*?type:\s*"staff\.invited"/);
  assert.match(workspaceSource, /inviteClinicAdmin:[\s\S]*?clearStaleStaffDeletionForInvite\([\s\S]*?type:\s*"staff\.invited"/);

  // Repository populates Invited membership metadata and invitedAt from list_current_staff
  assert.match(repositorySource, /invitedAt:\s*row\.invited_at \|\| undefined/);
  assert.match(repositorySource, /const membership: StaffMember \| undefined = setupUrl/);

  // SQL list_current_staff exposes invited_at and supports people.read or people.manage
  assert.match(migrationSource, /create function public\.list_current_staff\(\)/);
  assert.match(migrationSource, /invited_at timestamptz/);
  assert.match(migrationSource, /when invite\.expires_at <= now\(\) then 'Expired'[\s\S]*?else 'Invited'/);
  assert.match(migrationSource, /when invited_user\.email_confirmed_at is null then 'Invited'[\s\S]*?else 'Active'/);
});
