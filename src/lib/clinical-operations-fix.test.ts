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

test("safe-error surfaces actionable domain guidance and classifies FK/schema/conflict codes without leaking SQL details", () => {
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
    toSafeBackendError({ code: "42703", message: 'column "deleted_at" does not exist' }).message,
    "Database update required: run the 20261211130000 SQL migration in Supabase SQL Editor and retry.",
  );
  assert.equal(
    toSafeBackendError({ code: "22P02", message: 'invalid input syntax for type uuid: "bad"' }).message,
    "An invalid record identifier or value was submitted",
  );
});

test("repository prefers matching active hospital doctor rows and keeps loadDoctorNames non-fatal", async () => {
  const repoSource = await readFile(
    new URL("./supabase/workspace-repository.ts", import.meta.url),
    "utf8",
  );

  assert.match(repoSource, /m\.user_id === row\.user_id && m\.hospital_id === hospital\.id/);
  assert.match(repoSource, /Failed to load doctor names:/);
});
