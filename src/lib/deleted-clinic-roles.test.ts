import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("deleted-clinic migration deletes roles and permissions for deleted clinics while preserving restore snapshots", async () => {
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261210140000_cleanup_deleted_clinic_roles.sql",
      import.meta.url,
    ),
    "utf8",
  );

  assert.match(migrationSource, /function private\.cleanup_deleted_clinic_access\(/);
  assert.match(migrationSource, /delete from public\.staff_roles\s+where hospital_id = p_hospital_id;/);
  assert.match(migrationSource, /'deleted_staff_roles'/);
  assert.match(
    migrationSource,
    /create or replace function private\.has_permission\(permission_name text\)[\s\S]*?hospital\.active = true[\s\S]*?deleted_at[\s\S]*?purged/,
  );
  assert.match(
    migrationSource,
    /create or replace function public\.soft_delete_platform_clinic\(p_hospital_id uuid\)[\s\S]*?perform private\.cleanup_deleted_clinic_access\(p_hospital_id, true\);/,
  );
  assert.match(
    migrationSource,
    /create or replace function public\.restore_platform_clinic\(p_hospital_id uuid\)[\s\S]*?deleted_staff_roles/,
  );
  assert.match(
    migrationSource,
    /create or replace function private\.purge_hospital_internal\(p_hospital_id uuid\)/,
  );
  assert.match(
    migrationSource,
    /create or replace function public\.permanently_delete_platform_clinic\(p_hospital_id uuid\)[\s\S]*?perform private\.purge_hospital_internal\(p_hospital_id\);/,
  );
  assert.match(
    migrationSource,
    /set_config\('app\.purging_hospital_id'/,
  );
  assert.match(
    migrationSource,
    /create or replace function private\.protect_signed_prescription\(\)[\s\S]*?app\.purging_hospital_id/,
  );
  assert.match(
    migrationSource,
    /create or replace function private\.protect_signed_prescription_item\(\)[\s\S]*?app\.purging_hospital_id/,
  );
  assert.match(
    migrationSource,
    /create or replace function public\.list_current_staff\(\)[\s\S]*?join public\.hospitals h on h\.id = sr\.hospital_id[\s\S]*?deleted_at/,
  );
  assert.match(
    migrationSource,
    /if v_hospital\.is_purged then[\s\S]*?perform private\.purge_hospital_internal\(v_hospital\.id\);[\s\S]*?else[\s\S]*?perform private\.cleanup_deleted_clinic_access\(v_hospital\.id, true\);/,
  );
});

test("AppShell role switcher filters out inactive, deleted, and purged clinics", async () => {
  const shellSource = await readFile(
    new URL("../components/layout/app-shell.tsx", import.meta.url),
    "utf8",
  );

  assert.match(shellSource, /\.select\("role_code, hospital_id, hospitals\(name, active, configuration\)"\)/);
  assert.match(shellSource, /if \(d\.hospitals\.active === false\) return false;/);
  assert.match(shellSource, /if \(cfg\?\.deleted_at\) return false;/);
  assert.match(shellSource, /if \(cfg\?\.purged === "true" \|\| cfg\?\.purged === true\) return false;/);
});
