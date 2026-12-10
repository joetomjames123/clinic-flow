import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  dedupeStaffMembers,
  doesSoftDeleteEntryMatchInvite,
  getStaffEmailRoleClinicKey,
  getStaffInvitedAtStorageKey,
  getStaffMemberKey,
  resolveInviteTimeFromSources,
  shouldApplyEmailSoftDeleteFallback,
  type StaffVisibilityMember,
} from "./staff-visibility.ts";

test("dedupeStaffMembers keeps Clinical Admin rows across multiple clinics with the same email or user id", () => {
  const sameEmailClinicA: StaffVisibilityMember = {
    id: "user-1",
    clinicId: "clinic-a",
    email: "admin@clinicflow.in",
    role: "clinic_admin",
    status: "Active",
  };
  const invitedSecondClinic: StaffVisibilityMember = {
    id: "invite-token-b",
    clinicId: "clinic-b",
    email: "admin@clinicflow.in",
    role: "clinic_admin",
    status: "Invited",
  };
  const activatedSecondClinic: StaffVisibilityMember = {
    id: "user-1",
    clinicId: "clinic-b",
    email: "admin@clinicflow.in",
    role: "clinic_admin",
    status: "Active",
  };

  const pendingResult = dedupeStaffMembers([sameEmailClinicA, invitedSecondClinic]);
  assert.equal(pendingResult.length, 2);
  assert.deepEqual(
    pendingResult.map((m) => m.clinicId),
    ["clinic-a", "clinic-b"],
  );

  const activeResult = dedupeStaffMembers([sameEmailClinicA, activatedSecondClinic]);
  assert.equal(activeResult.length, 2);
  assert.deepEqual(
    activeResult.map((m) => getStaffMemberKey(m)),
    ["user-1-clinic_admin-clinic-a", "user-1-clinic_admin-clinic-b"],
  );
  assert.equal(
    getStaffEmailRoleClinicKey(activatedSecondClinic),
    "admin@clinicflow.in-clinic_admin-clinic-b",
  );
});

test("dedupeStaffMembers collapses duplicates in the same clinic+role by keeping Active over Invited/Expired", () => {
  const expiredInvite: StaffVisibilityMember = {
    id: "invite-old",
    clinicId: "clinic-a",
    email: "admin@clinicflow.in",
    role: "clinic_admin",
    status: "Expired",
  };
  const activeRole: StaffVisibilityMember = {
    id: "user-1",
    clinicId: "clinic-a",
    email: "admin@clinicflow.in",
    role: "clinic_admin",
    status: "Active",
  };

  const result = dedupeStaffMembers([expiredInvite, activeRole]);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.status, "Active");
  assert.equal(result[0]?.id, "user-1");
});

test("stale email caches from another clinic or previous deletion do not hide a newly invited Clinical Admin", () => {
  const freshClinicAdminInvite: StaffVisibilityMember = {
    id: "token-md5-uuid",
    clinicId: "clinic-b",
    email: "admin@clinicflow.in",
    role: "clinic_admin",
    status: "Invited",
  };

  const oldTimestamp = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const staleBareEmailTime = resolveInviteTimeFromSources(
    freshClinicAdminInvite,
    { "admin@clinicflow.in": oldTimestamp },
    [{ recipientEmail: "admin@clinicflow.in", clinicId: "clinic-a", sentAt: oldTimestamp }],
  );
  assert.equal(staleBareEmailTime, null);

  const freshTs = new Date().toISOString();
  const scopedKey = getStaffInvitedAtStorageKey("admin@clinicflow.in", "clinic-b", "clinic_admin");
  const resolvedFresh = resolveInviteTimeFromSources(
    freshClinicAdminInvite,
    { [scopedKey]: freshTs, "admin@clinicflow.in": oldTimestamp },
    [],
  );
  assert.equal(resolvedFresh, new Date(freshTs).getTime());

  assert.equal(
    shouldApplyEmailSoftDeleteFallback(freshClinicAdminInvite, {
      previousClinicId: "clinic-a",
      member: { email: "admin@clinicflow.in", clinicId: "clinic-a", role: "clinic_admin" },
    }),
    false,
  );

  assert.equal(
    doesSoftDeleteEntryMatchInvite(
      "admin@clinicflow.in",
      { previousClinicId: "clinic-a", member: { email: "admin@clinicflow.in", clinicId: "clinic-a", role: "clinic_admin" } },
      "admin@clinicflow.in",
      "clinic_admin",
      "clinic-b",
    ),
    false,
  );
  assert.equal(
    doesSoftDeleteEntryMatchInvite(
      "admin@clinicflow.in",
      { previousClinicId: "clinic-b", member: { email: "admin@clinicflow.in", clinicId: "clinic-b", role: "clinic_admin" } },
      "admin@clinicflow.in",
      "clinic_admin",
      "clinic-b",
    ),
    true,
  );
});

test("users page, workspace data provider, and invite RPCs scope dedup and invite tokens by role and clinic", async () => {
  const [usersSource, workspaceDataSource, migrationSource, edgeFnSource] = await Promise.all([
    readFile(new URL("../routes/app.users.tsx", import.meta.url), "utf8"),
    readFile(new URL("./workspace-data.tsx", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../../supabase/migrations/20261210153000_fix_role_scoped_invites.sql",
        import.meta.url,
      ),
      "utf8",
    ),
    readFile(new URL("../../supabase/functions/invite-staff/index.ts", import.meta.url), "utf8"),
  ]);

  assert.match(usersSource, /dedupeStaffMembers\(visibleStaff\)/);
  assert.match(usersSource, /getStaffMemberKey\(member\)/);
  assert.match(usersSource, /getStaffEmailRoleClinicKey\(member\)/);
  assert.doesNotMatch(usersSource, /existingByEmail/);

  assert.match(workspaceDataSource, /inviteClinicAdmin:[\s\S]*?clearStaleStaffDeletionForInvite\(/);
  assert.match(workspaceDataSource, /inviteClinicAdmin:[\s\S]*?saveInvitedAt\(/);
  assert.match(migrationSource, /and newer\.role_code = invite\.role_code/);
  assert.match(migrationSource, /and role_code = p_role_code/);
  assert.match(edgeFnSource, /\.eq\("role_code", roleCode\)/);
});
