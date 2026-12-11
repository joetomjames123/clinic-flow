import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  doesStaffMemberMatchTarget,
  findMatchingSoftDeleteEntry,
  findMatchingStaffRoleMember,
  getStaffMemberKey,
  hasOtherActiveStaffRoles,
  isScopedStaffStorageKey,
  normalizePermDeletedStaffIds,
  normalizeSoftDeletedStaffMap,
  resolveSelectedStaffTargets,
  type StaffVisibilityMember,
} from "./staff-visibility.ts";

const usersSource = await readFile(new URL("../routes/app.users.tsx", import.meta.url), "utf8");
const binSource = await readFile(new URL("../routes/app.clinics.bin.tsx", import.meta.url), "utf8");
const workspaceDataSource = await readFile(new URL("./workspace-data.tsx", import.meta.url), "utf8");
const repositorySource = await readFile(
  new URL("./supabase/workspace-repository.ts", import.meta.url),
  "utf8",
);
const authSource = await readFile(new URL("./auth.tsx", import.meta.url), "utf8");
const appShellSource = await readFile(
  new URL("../components/layout/app-shell.tsx", import.meta.url),
  "utf8",
);
const migrationSource = await readFile(
  new URL("../../supabase/migrations/20261211120000_role_scoped_staff_deletion_and_trash.sql", import.meta.url),
  "utf8",
);

const multiRoleMembers: StaffVisibilityMember[] = [
  {
    id: "user-1",
    clinicId: "clinic-a",
    email: "shared@clinicflow.in",
    role: "clinic_admin",
    status: "Active",
  },
  {
    id: "user-1",
    clinicId: "clinic-a",
    email: "shared@clinicflow.in",
    role: "doctor",
    status: "Active",
  },
  {
    id: "user-1",
    clinicId: "clinic-b",
    email: "shared@clinicflow.in",
    role: "doctor",
    status: "Active",
  },
  {
    id: "user-1",
    clinicId: null,
    email: "shared@clinicflow.in",
    role: "super_admin",
    status: "Active",
  },
];

test("doesStaffMemberMatchTarget matches strictly by role and clinic without touching sibling roles for same user or email", () => {
  const doctorInClinicATarget = {
    userId: "user-1",
    role: "doctor",
    clinicId: "clinic-a",
    email: "shared@clinicflow.in",
  };

  const matched = multiRoleMembers.filter((m) => doesStaffMemberMatchTarget(m, doctorInClinicATarget));
  assert.equal(matched.length, 1);
  assert.equal(matched[0]?.role, "doctor");
  assert.equal(matched[0]?.clinicId, "clinic-a");

  const superAdminTarget = {
    userId: "user-1",
    role: "super_admin",
    clinicId: null,
    email: "shared@clinicflow.in",
  };
  const matchedSuper = multiRoleMembers.filter((m) => doesStaffMemberMatchTarget(m, superAdminTarget));
  assert.equal(matchedSuper.length, 1);
  assert.equal(matchedSuper[0]?.role, "super_admin");
});

test("resolveSelectedStaffTargets preserves multiple distinct role targets when the same user holds multiple selected roles", () => {
  const keyClinicAdminA = getStaffMemberKey(multiRoleMembers[0]);
  const keyDoctorB = getStaffMemberKey(multiRoleMembers[2]);
  const selected = new Set([keyClinicAdminA, keyDoctorB]);

  const targets = resolveSelectedStaffTargets(multiRoleMembers, selected);
  assert.equal(targets.length, 2);
  assert.deepEqual(
    targets.map((t) => `${t.role}@${t.clinicId}`),
    ["clinic_admin@clinic-a", "doctor@clinic-b"],
  );
});

test("normalizeSoftDeletedStaffMap and normalizePermDeletedStaffIds clean legacy unscoped keys and isolate soft deletes to the deleted role", () => {
  const doctorA = multiRoleMembers[1];
  const adminA = multiRoleMembers[0];
  const doctorB = multiRoleMembers[2];
  const scopedDoctorAKey = getStaffMemberKey(doctorA);

  const { normalized: softNormalized, changed: softChanged } = normalizeSoftDeletedStaffMap({
    "shared@clinicflow.in": {
      deletedAt: new Date().toISOString(),
      previousClinicId: "clinic-a",
      member: {
        id: "user-1",
        email: "shared@clinicflow.in",
        role: "doctor",
        clinicId: "clinic-a",
      },
    },
    "orphan-uuid-only": {
      deletedAt: new Date().toISOString(),
    },
  });

  assert.equal(softChanged, true);
  assert.ok(softNormalized[scopedDoctorAKey]);
  assert.equal(softNormalized["orphan-uuid-only"], undefined);
  assert.ok(findMatchingSoftDeleteEntry(softNormalized, doctorA));
  assert.equal(findMatchingSoftDeleteEntry(softNormalized, adminA), undefined);
  assert.equal(findMatchingSoftDeleteEntry(softNormalized, doctorB), undefined);

  const { normalized: permNormalized, changed: permChanged } = normalizePermDeletedStaffIds([
    "user-1",
    "shared@clinicflow.in",
    scopedDoctorAKey,
  ]);
  assert.equal(permChanged, true);
  assert.deepEqual(permNormalized, [scopedDoctorAKey]);
  assert.equal(isScopedStaffStorageKey(scopedDoctorAKey), true);
  assert.equal(isScopedStaffStorageKey("shared@clinicflow.in"), false);
});

test("hasOtherActiveStaffRoles keeps auth account active while sibling roles remain active", () => {
  const excludingDoctorA = [
    {
      userId: "user-1",
      role: "doctor",
      clinicId: "clinic-a",
      email: "shared@clinicflow.in",
    },
  ];
  assert.equal(hasOtherActiveStaffRoles(multiRoleMembers, "shared@clinicflow.in", excludingDoctorA), true);

  const excludingAll = multiRoleMembers.map((m) => ({
    userId: m.id,
    role: m.role,
    clinicId: m.clinicId,
    email: m.email,
  }));
  assert.equal(hasOtherActiveStaffRoles(multiRoleMembers, "shared@clinicflow.in", excludingAll), false);
});

test("findMatchingStaffRoleMember matches doctor/receptionist cards against their own role and clinic only", () => {
  const membersWithDeletedSibling: StaffVisibilityMember[] = [
    {
      id: "user-1",
      clinicId: "clinic-a",
      email: "shared@clinicflow.in",
      role: "receptionist",
      status: "Inactive",
      deletedAt: new Date().toISOString(),
    },
    {
      id: "user-1",
      clinicId: "clinic-a",
      email: "shared@clinicflow.in",
      role: "doctor",
      status: "Active",
    },
  ];

  const matchedDoctor = findMatchingStaffRoleMember(membersWithDeletedSibling, {
    id: "user-1",
    role: "doctor",
    clinicId: "clinic-a",
    email: "shared@clinicflow.in",
  });
  assert.equal(matchedDoctor?.role, "doctor");
  assert.equal(matchedDoctor?.status, "Active");
});

test("Users list and Trash UI pass role-scoped targets and key Trash rows by role and clinic", () => {
  assert.match(usersSource, /resolveSelectedStaffTargets\(deletableStaff,\s*selectedIds\)/);
  assert.match(usersSource, /softDeleteStaff\(deleteTarget\.id,\s*\{[\s\S]*?role:\s*deleteTarget\.role/);

  assert.match(binSource, /const memberKey = getStaffMemberKey\(member\)/);
  assert.match(binSource, /<TableRow key=\{memberKey\}/);
  assert.match(binSource, /toggleSelectOneUser\(memberKey\)/);
  assert.match(binSource, /restoreStaff\(restoreUserTarget\.id,\s*\{[\s\S]*?role:\s*restoreUserTarget\.role/);
  assert.match(binSource, /permanentlyDeleteStaff\(deleteUserTarget\.id,\s*\{[\s\S]*?role:\s*deleteUserTarget\.role/);
  assert.match(binSource, /resolveSelectedStaffTargets\(visibleStaffMembers,\s*selectedUserIds\)/);
  assert.match(binSource, /m\.role !== "super_admin"/);
});

test("Supabase workspace repository avoids PostgrestFilterBuilder .catch and delegates to role-scoped RPCs", () => {
  assert.doesNotMatch(repositorySource, /\.from\("invite_tokens"\)[\s\S]*?\.catch\(/);
  assert.match(repositorySource, /async softDeleteStaffRole\(target: StaffRoleTarget\)/);
  assert.match(repositorySource, /async restoreStaffRole\(target: StaffRoleTarget\)/);
  assert.match(repositorySource, /async permanentlyDeleteStaffRole\(target: StaffRoleTarget\)/);
  assert.match(repositorySource, /p_role_code:\s*target\.role \?\? null/);
  assert.match(repositorySource, /p_hospital_id:\s*hospitalId/);

  assert.match(workspaceDataSource, /repository\?\.softDeleteStaffRole/);
  assert.match(workspaceDataSource, /repository\?\.restoreStaffRole/);
  assert.match(workspaceDataSource, /repository\?\.permanentlyDeleteStaffRole/);
});

test("Doctors and Receptionists pages also pass role and clinic scopes on deletion and safe-error allows lifecycle messages", async () => {
  const doctorsSource = await readFile(new URL("../routes/app.doctors.tsx", import.meta.url), "utf8");
  const receptionistsSource = await readFile(
    new URL("../routes/app.receptionists.tsx", import.meta.url),
    "utf8",
  );
  const safeErrorSource = await readFile(
    new URL("./backend/safe-error.ts", import.meta.url),
    "utf8",
  );

  assert.match(doctorsSource, /softDeleteStaff\(deleteTarget\.id,\s*\{[\s\S]*?role:\s*"doctor"/);
  assert.match(receptionistsSource, /softDeleteStaff\(deleteTarget\.id,\s*\{[\s\S]*?role:\s*"receptionist"/);
  assert.match(safeErrorSource, /Cannot delete permanent test accounts/);
  assert.match(safeErrorSource, /is currently in Trash/);
  assert.match(safeErrorSource, /Database update required:/);
  assert.match(repositorySource, /Database update required:/);
});

test("Auth and AppShell exclude soft-deleted staff_roles with backward-compatible column fallback", () => {
  assert.match(authSource, /\.is\("deleted_at",\s*null\)/);
  assert.match(appShellSource, /\.is\("deleted_at",\s*null\)/);
});

test("SQL migration scopes deletion/restoration per role and fixes permanent deletion & Trash listing", () => {
  assert.match(migrationSource, /alter table public\.staff_roles[\s\S]*?add column if not exists deleted_at timestamptz/);
  assert.match(migrationSource, /drop function if exists public\.soft_delete_staff_member\(uuid\)/);
  assert.match(migrationSource, /drop function if exists public\.restore_staff_member\(uuid\)/);
  assert.match(migrationSource, /drop function if exists public\.permanently_delete_staff_user\(uuid\)/);
  assert.match(migrationSource, /create or replace function public\.soft_delete_staff_member\(\s*p_user_id uuid,\s*p_role_code text default null,\s*p_hospital_id uuid default null/i);
  assert.match(migrationSource, /create or replace function public\.restore_staff_member\(\s*p_user_id uuid,\s*p_role_code text default null,\s*p_hospital_id uuid default null/i);
  assert.match(migrationSource, /create or replace function public\.permanently_delete_staff_user\(\s*p_user_id uuid,\s*p_role_code text default null,\s*p_hospital_id uuid default null/i);
  const sqlBodyOnly = migrationSource.replace(/^--.*$/gm, "");
  assert.doesNotMatch(sqlBodyOnly, /gen_random_bytes/);
  assert.match(migrationSource, /expires_at = now\(\) \+ interval '24 hours'/);
  assert.match(migrationSource, /invite\.deleted_at is not null and private\.has_permission\('people\.manage'\)/);
  assert.match(migrationSource, /raw_app_meta_data->>'permanently_deleted', 'false'\) <> 'true'/);
});
