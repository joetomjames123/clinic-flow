import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("invite token generation migration handles pgcrypto schema paths and enforces caller authorization", async () => {
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261210150000_fix_invite_token_generation_and_auth.sql",
      import.meta.url,
    ),
    "utf8",
  );

  assert.match(migrationSource, /function private\.generate_invite_token\(\)[\s\S]*?set search_path = ''/);
  assert.match(migrationSource, /to_regprocedure\('extensions\.gen_random_bytes\(integer\)'\)/);
  assert.match(migrationSource, /gen_random_uuid\(\)/);
  assert.match(migrationSource, /if v_uid is null then[\s\S]*?'Authentication required'/);
  assert.match(migrationSource, /private\.is_platform_admin\(\)/);
  assert.match(migrationSource, /private\.has_permission\('people\.manage'\)/);
  assert.match(migrationSource, /public\.assert_staff_role_assignment\(/);
  assert.match(
    migrationSource,
    /revoke all on function public\.create_staff_invite_token\([\s\S]*?\) from public, anon;/,
  );
  assert.match(
    migrationSource,
    /grant execute on function public\.create_staff_invite_token\([\s\S]*?\) to authenticated, service_role;/,
  );
});

test("invite-staff Edge Function allows super_admin cross-clinic doctor and receptionist invitations", async () => {
  const functionSource = await readFile(
    new URL("../../supabase/functions/invite-staff/index.ts", import.meta.url),
    "utf8",
  );

  assert.match(
    functionSource,
    /!\["clinic_admin", "doctor", "receptionist"\]\.includes\(roleCode\)/,
  );
});
