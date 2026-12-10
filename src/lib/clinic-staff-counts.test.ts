import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("list_visible_clinics counts active confirmed roles across clinics without filtering by active session hospital", async () => {
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261210133000_fix_list_visible_clinics_counts.sql",
      import.meta.url,
    ),
    "utf8",
  );

  const functionBody = migrationSource.split(/as\s+\$\$/i)[1] ?? migrationSource;

  assert.doesNotMatch(functionBody, /m\.hospital_id\s*=\s*sr\.hospital_id/);
  assert.match(migrationSource, /left join public\.staff_memberships m on m\.user_id = sr\.user_id/);
  assert.match(migrationSource, /left join auth\.users u on u\.id = sr\.user_id/);
  assert.match(migrationSource, /sr\.role_code = 'clinic_admin'[\s\S]*?coalesce\(m\.active, true\)[\s\S]*?m\.deleted_at is null[\s\S]*?u\.email_confirmed_at is not null/);
  assert.match(migrationSource, /sr\.role_code = 'doctor'[\s\S]*?coalesce\(m\.active, true\)[\s\S]*?m\.deleted_at is null[\s\S]*?u\.email_confirmed_at is not null/);
  assert.match(migrationSource, /sr\.role_code = 'receptionist'[\s\S]*?coalesce\(m\.active, true\)[\s\S]*?m\.deleted_at is null[\s\S]*?u\.email_confirmed_at is not null/);
});
