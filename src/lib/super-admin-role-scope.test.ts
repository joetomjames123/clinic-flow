import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("super_admin migration prevents clinic-scoped super_admin roles and preserves global listing", async () => {
  const migrationSource = await readFile(
    new URL(
      "../../supabase/migrations/20261210121500_fix_super_admin_role_and_listing.sql",
      import.meta.url,
    ),
    "utf8",
  );

  assert.match(migrationSource, /delete from public\.staff_roles\s*where role_code = 'super_admin'/);
  assert.match(migrationSource, /if new\.role_code <> 'super_admin' then/);
  assert.match(migrationSource, /if p_role_code = 'super_admin' then[\s\S]*?'hospital_id', null/);
  assert.match(migrationSource, /where sr\.role_code <> 'super_admin'/);
  assert.match(
    migrationSource,
    /select\s+pa\.user_id,\s+null::uuid as hospital_id,\s+'super_admin'::text as role_code[\s\S]*?from public\.platform_admins pa[\s\S]*?where private\.is_platform_admin\(\)/,
  );
});

test("auth provider and role switcher treat super_admin as platform-wide across all clinics", async () => {
  const [authSource, shellSource] = await Promise.all([
    readFile(new URL("./auth.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/layout/app-shell.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(authSource, /const effectiveClinicId = effectiveRole === "super_admin" \? null :/);
  assert.match(shellSource, /\.filter\(\(d\) => d\.role_code !== "super_admin"\)/);
  assert.match(shellSource, /role_code:\s*"super_admin",\s*hospital_id:\s*"",\s*hospital_name:\s*"All Clinics"/);
  assert.match(shellSource, /p_hospital_id:\s*newRole === "super_admin" \? null : \(newHospitalId \|\| null\)/);
});

test("workspace and users page include global super_admin entries in users list", async () => {
  const [workspaceSource, usersSource] = await Promise.all([
    readFile(new URL("./workspace-data.tsx", import.meta.url), "utf8"),
    readFile(new URL("../routes/app.users.tsx", import.meta.url), "utf8"),
  ]);

  assert.match(workspaceSource, /if \(isSuperAdmin\) \{\s*state\.staffMembers\s*\.filter\(\(m\) => \{[\s\S]*?m\.role !== "super_admin"/);
  assert.match(usersSource, /const isSuperAdminMember = m\.role === "super_admin";/);
  assert.match(usersSource, /if \(!isSuperAdminMember && \(!m\.clinicId/);
  assert.match(usersSource, /member\.role === "super_admin" \? \([\s\S]*?<span>All Clinics<\/span>/);
});
