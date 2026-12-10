import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("role-switch migration resolves unique employee numbers, FKs, overloads, and inactive clinic guards", async () => {
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261210130000_fix_switch_role_constraints.sql",
      import.meta.url,
    ),
    "utf8",
  );

  // Stale 1-argument overload removed
  assert.match(migrationSource, /drop function if exists public\.switch_active_role\(text\);/);

  // Collision-free serialized employee number generation
  assert.match(migrationSource, /function private\.next_staff_employee_number\(/);
  assert.match(migrationSource, /pg_advisory_xact_lock\(/);
  assert.match(migrationSource, /while exists \([\s\S]*?m\.employee_number = v_candidate[\s\S]*?m\.user_id <> p_exclude_user_id/);

  // Trigger handles BOTH inserts and cross-clinic updates safely
  assert.match(
    migrationSource,
    /create or replace function public\.auto_generate_staff_id\(\)[\s\S]*?security definer[\s\S]*?set search_path = ''/,
  );
  assert.match(
    migrationSource,
    /create trigger trigger_auto_generate_staff_id\s+before insert or update on public\.staff_memberships/i,
  );
  assert.match(migrationSource, /new\.facility_id := null;/);
  assert.match(migrationSource, /new\.department_id := null;/);
  assert.match(migrationSource, /new\.medical_registration_number := null;/);

  // Rigid 2-column FKs referencing staff_memberships(user_id, hospital_id) replaced by write-time triggers
  assert.match(migrationSource, /confrelid = 'public\.staff_memberships'::regclass\s+and array_length\(c\.conkey, 1\) = 2/);
  for (const tableTrigger of [
    "trg_appointments_staff_hospital",
    "trg_encounters_staff_hospital",
    "trg_prescriptions_staff_hospital",
    "trg_lab_orders_staff_hospital",
    "trg_documents_staff_hospital",
  ]) {
    assert.match(migrationSource, new RegExp(tableTrigger));
  }

  // Multi-clinic doctor appointment lookup scopes facility/department to current clinic
  assert.match(
    migrationSource,
    /case when m\.hospital_id = private\.current_hospital_id\(\) then m\.facility_id else null end/,
  );
  assert.match(
    migrationSource,
    /case when m\.hospital_id = private\.current_hospital_id\(\) then m\.department_id else null end/,
  );

  // switch_active_role rejects banned callers and deleted/inactive clinics, and refreshes employee_number cleanly
  assert.match(migrationSource, /'The user is banned'/);
  assert.match(migrationSource, /'This clinic is inactive or has been deleted\.'/);
  assert.match(
    migrationSource,
    /facility_id = null,\s*department_id = null,\s*employee_number = private\.next_staff_employee_number\(p_hospital_id, p_role_code, v_uid\)/,
  );
});

test("AppShell role switcher clears cached user state and navigates to /app after switch", async () => {
  const shellSource = await readFile(
    new URL("../components/layout/app-shell.tsx", import.meta.url),
    "utf8",
  );

  assert.match(
    shellSource,
    /localStorage\.removeItem\("cf_user"\)[\s\S]*?window\.location\.assign\("\/app"\)/,
  );
});
