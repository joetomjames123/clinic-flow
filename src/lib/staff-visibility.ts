export type StaffVisibilityStatus = "Active" | "Invited" | "Inactive" | "Expired";

export interface StaffVisibilityMember {
  id: string;
  clinicId: string | null;
  previousClinicId?: string | null;
  email: string;
  role: string;
  status: StaffVisibilityStatus;
  invitedAt?: string;
  deletedAt?: string;
}

export interface SoftDeleteCacheEntry {
  previousClinicId?: string | null;
  member?: {
    email?: string;
    clinicId?: string | null;
    role?: string;
  } | null;
}

export interface SentInvitationCacheRecord {
  recipientEmail?: string;
  clinicId?: string;
  sentAt?: string;
}

export function getStaffScopeClinicKey(
  member: Pick<StaffVisibilityMember, "role" | "clinicId" | "previousClinicId">,
): string {
  if (member.role === "super_admin") return "platform";
  return member.clinicId || member.previousClinicId || "unassigned";
}

export function getStaffMemberKey(
  member: Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId">,
): string {
  return `${member.id}-${member.role}-${getStaffScopeClinicKey(member)}`;
}

export function toggleStaffSelectionKey(
  selectedKeys: ReadonlySet<string>,
  memberKey: string,
): Set<string> {
  const next = new Set(selectedKeys);
  if (next.has(memberKey)) {
    next.delete(memberKey);
  } else {
    next.add(memberKey);
  }
  return next;
}

export function resolveSelectedStaffUserIds<
  T extends Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId">,
>(members: readonly T[], selectedKeys: ReadonlySet<string>): string[] {
  return Array.from(
    new Set(
      members
        .filter((member) => selectedKeys.has(getStaffMemberKey(member)))
        .map((member) => member.id),
    ),
  );
}

export function getStaffEmailRoleClinicKey(
  member: Pick<StaffVisibilityMember, "email" | "role" | "clinicId" | "previousClinicId">,
): string {
  const email = member.email?.trim().toLowerCase();
  return email ? `${email}-${member.role}-${getStaffScopeClinicKey(member)}` : "";
}

export function getStaffInvitedAtStorageKey(
  email: string,
  clinicId?: string | null,
  role?: string,
): string {
  const normalizedEmail = email.trim().toLowerCase();
  const scope = role === "super_admin" ? "platform" : (clinicId || "platform");
  return `${normalizedEmail}::${role || ""}::${scope}`;
}

export function getStaffStatusPriority(status: StaffVisibilityStatus | string | undefined): number {
  switch (status) {
    case "Active":
      return 3;
    case "Invited":
      return 2;
    case "Expired":
      return 1;
    default:
      return 0;
  }
}

export function dedupeStaffMembers<T extends StaffVisibilityMember>(members: readonly T[]): T[] {
  const result: T[] = [];
  const indexByKey = new Map<string, number>();

  for (const member of members) {
    const memberKey = getStaffMemberKey(member);
    const emailRoleClinicKey = getStaffEmailRoleClinicKey(member);
    const existingIndex =
      (emailRoleClinicKey ? indexByKey.get(emailRoleClinicKey) : undefined) ??
      indexByKey.get(memberKey);

    if (existingIndex === undefined) {
      const nextIndex = result.length;
      result.push(member);
      indexByKey.set(memberKey, nextIndex);
      if (emailRoleClinicKey) {
        indexByKey.set(emailRoleClinicKey, nextIndex);
      }
      continue;
    }

    const existing = result[existingIndex];
    if (getStaffStatusPriority(member.status) > getStaffStatusPriority(existing.status)) {
      result[existingIndex] = member;
      indexByKey.set(memberKey, existingIndex);
      if (emailRoleClinicKey) {
        indexByKey.set(emailRoleClinicKey, existingIndex);
      }
    }
  }

  return result;
}

export function doesSoftDeleteEntryMatchInvite(
  key: string,
  entry: SoftDeleteCacheEntry,
  normalizedEmail: string,
  role?: string,
  clinicId?: string | null,
): boolean {
  const normalizedClinicId = role === "super_admin" ? null : (clinicId || null);
  const entryEmail = entry.member?.email?.trim().toLowerCase();
  const matchesEmail = Boolean(
    normalizedEmail && (key === normalizedEmail || entryEmail === normalizedEmail),
  );
  if (!matchesEmail) return false;

  const entryClinicId = entry.previousClinicId || entry.member?.clinicId || null;
  const entryRole = entry.member?.role;
  return (
    (!role || !entryRole || entryRole === role) &&
    (!normalizedClinicId || !entryClinicId || entryClinicId === normalizedClinicId)
  );
}

export function shouldApplyEmailSoftDeleteFallback(
  member: Pick<StaffVisibilityMember, "role" | "clinicId" | "status" | "deletedAt">,
  emailSoftInfo: SoftDeleteCacheEntry | undefined,
): boolean {
  if (!emailSoftInfo) return false;
  if (member.status === "Invited" && !member.deletedAt) return false;
  const softRole = emailSoftInfo.member?.role;
  if (softRole && softRole !== member.role) return false;
  const softClinicId = emailSoftInfo.previousClinicId || emailSoftInfo.member?.clinicId || null;
  if (softClinicId && member.clinicId && softClinicId !== member.clinicId) return false;
  return true;
}

function parseTimestampMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = new Date(raw).getTime();
  return Number.isNaN(parsed) ? null : parsed;
}

export function resolveInviteTimeFromSources(
  member: Pick<StaffVisibilityMember, "id" | "email" | "clinicId" | "role" | "status" | "invitedAt">,
  invitedMap: Record<string, string>,
  sentInvitations: readonly SentInvitationCacheRecord[],
): number | null {
  const directTime = parseTimestampMs(member.invitedAt);
  if (directTime !== null) return directTime;

  const byIdTime = parseTimestampMs(invitedMap[member.id]);
  if (byIdTime !== null) return byIdTime;

  if (member.email) {
    const normalizedEmail = member.email.trim().toLowerCase();
    const scopedKey = getStaffInvitedAtStorageKey(normalizedEmail, member.clinicId, member.role);
    const scopedTime = parseTimestampMs(invitedMap[scopedKey]);
    if (scopedTime !== null) return scopedTime;

    if (member.status !== "Invited") {
      const bareEmailTime = parseTimestampMs(invitedMap[normalizedEmail]);
      if (bareEmailTime !== null) return bareEmailTime;

      const sentMatch = sentInvitations.find(
        (s) =>
          s.recipientEmail?.trim().toLowerCase() === normalizedEmail &&
          (!s.clinicId || !member.clinicId || s.clinicId === member.clinicId),
      );
      const sentTime = parseTimestampMs(sentMatch?.sentAt);
      if (sentTime !== null) return sentTime;
    }
  }

  return null;
}
