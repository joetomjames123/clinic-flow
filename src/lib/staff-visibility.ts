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

export interface StaffActionScope {
  role?: string;
  clinicId?: string | null;
  previousClinicId?: string | null;
  email?: string;
}

export interface StaffRoleTarget extends StaffActionScope {
  userId: string;
}

export interface SoftDeleteCacheEntry {
  deletedAt?: string;
  previousClinicId?: string | null;
  member?: {
    id?: string;
    email?: string;
    clinicId?: string | null;
    previousClinicId?: string | null;
    role?: string;
  } | null;
}

const SCOPED_STAFF_STORAGE_KEY_RE = /^.+-(super_admin|clinic_admin|doctor|receptionist|unassigned)-.+$/;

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

export function toStaffRoleTarget(
  input: string | StaffRoleTarget,
  scope?: StaffActionScope,
): StaffRoleTarget {
  if (typeof input === "string") {
    return {
      userId: input,
      ...scope,
    };
  }
  return {
    ...scope,
    ...input,
  };
}

export function resolveSelectedStaffTargets<
  T extends Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId" | "email">,
>(members: readonly T[], selectedKeys: ReadonlySet<string>): StaffRoleTarget[] {
  const seen = new Set<string>();
  const targets: StaffRoleTarget[] = [];
  for (const member of members) {
    const key = getStaffMemberKey(member);
    if (!selectedKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    targets.push({
      userId: member.id,
      role: member.role,
      clinicId: member.clinicId,
      previousClinicId: member.previousClinicId,
      email: member.email,
    });
  }
  return targets;
}

export function isScopedStaffStorageKey(key: string): boolean {
  return SCOPED_STAFF_STORAGE_KEY_RE.test(key);
}

export function doesStaffMemberMatchTarget(
  member: Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId" | "email">,
  target: StaffRoleTarget,
): boolean {
  const normalizedTargetEmail = target.email?.trim().toLowerCase();
  const normalizedMemberEmail = member.email?.trim().toLowerCase();
  const identityMatches =
    member.id === target.userId ||
    Boolean(normalizedTargetEmail && normalizedMemberEmail && normalizedMemberEmail === normalizedTargetEmail);

  if (!target.role) {
    return member.id === target.userId;
  }

  if (member.role !== target.role) {
    return false;
  }

  if (target.role !== "super_admin" && (target.clinicId !== undefined || target.previousClinicId !== undefined)) {
    const targetScope = getStaffScopeClinicKey({
      role: target.role,
      clinicId: target.clinicId ?? null,
      previousClinicId: target.previousClinicId,
    });
    const memberScope = getStaffScopeClinicKey(member);
    if (targetScope !== memberScope) {
      return false;
    }
  }

  return identityMatches;
}

export function findMatchingSoftDeleteEntry<T extends SoftDeleteCacheEntry>(
  storedSoft: Record<string, T>,
  member: Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId" | "email" | "status" | "deletedAt">,
): T | undefined {
  const scopedKey = getStaffMemberKey(member);
  if (storedSoft[scopedKey]) {
    return storedSoft[scopedKey];
  }

  const normalizedEmail = member.email?.trim().toLowerCase();
  const memberScope = getStaffScopeClinicKey(member);

  for (const entry of Object.values(storedSoft)) {
    if (!entry?.member?.role) continue;
    if (entry.member.role !== member.role) continue;
    const entryScope = getStaffScopeClinicKey({
      role: entry.member.role,
      clinicId: entry.member.clinicId ?? null,
      previousClinicId: entry.member.previousClinicId ?? entry.previousClinicId,
    });
    if (entryScope !== memberScope) continue;
    const entryEmail = entry.member.email?.trim().toLowerCase();
    if (
      (entry.member.id && entry.member.id === member.id) ||
      (normalizedEmail && entryEmail && entryEmail === normalizedEmail)
    ) {
      return entry;
    }
  }

  const legacyEmailEntry = normalizedEmail ? storedSoft[normalizedEmail] : undefined;
  if (shouldApplyEmailSoftDeleteFallback(member, legacyEmailEntry)) {
    return legacyEmailEntry;
  }

  return undefined;
}

export function normalizeSoftDeletedStaffMap<T extends SoftDeleteCacheEntry>(
  raw: Record<string, T>,
  now = Date.now(),
): { normalized: Record<string, T>; changed: boolean; expiredKeys: string[] } {
  const normalized: Record<string, T> = {};
  const expiredKeys: string[] = [];
  let changed = false;

  for (const [key, item] of Object.entries(raw)) {
    if (!item || !item.deletedAt) {
      changed = true;
      continue;
    }
    const deletedMs = new Date(item.deletedAt).getTime();
    const daysOld = Number.isNaN(deletedMs) ? 0 : (now - deletedMs) / (1000 * 60 * 60 * 24);
    if (daysOld >= 60) {
      changed = true;
      if (isScopedStaffStorageKey(key)) {
        expiredKeys.push(key);
      } else if (item.member?.role && item.member?.id) {
        expiredKeys.push(
          getStaffMemberKey({
            id: item.member.id,
            role: item.member.role,
            clinicId: item.member.clinicId ?? null,
            previousClinicId: item.member.previousClinicId ?? item.previousClinicId,
          }),
        );
      }
      continue;
    }

    if (isScopedStaffStorageKey(key)) {
      normalized[key] = item;
      continue;
    }

    // Migrate legacy un-scoped ID/email keys into a role+clinic scoped key, or drop unscoped orphans
    changed = true;
    if (item.member?.role && item.member?.id) {
      const migratedKey = getStaffMemberKey({
        id: item.member.id,
        role: item.member.role,
        clinicId: item.member.clinicId ?? null,
        previousClinicId: item.member.previousClinicId ?? item.previousClinicId,
      });
      if (!normalized[migratedKey]) {
        normalized[migratedKey] = item;
      }
    }
  }

  return { normalized, changed, expiredKeys };
}

export function normalizePermDeletedStaffIds(
  ids: readonly string[],
): { normalized: string[]; changed: boolean } {
  const seen = new Set<string>();
  const normalized: string[] = [];
  let changed = false;

  for (const id of ids) {
    if (!isScopedStaffStorageKey(id)) {
      changed = true;
      continue;
    }
    if (seen.has(id)) {
      changed = true;
      continue;
    }
    seen.add(id);
    normalized.push(id);
  }

  return { normalized, changed };
}

export function hasOtherActiveStaffRoles<
  T extends Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId" | "email" | "status" | "deletedAt">,
>(members: readonly T[], email: string, excludedTargets: readonly StaffRoleTarget[]): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return false;
  return members.some((member) => {
    if (member.email?.trim().toLowerCase() !== normalizedEmail) return false;
    if (member.deletedAt || member.status === "Inactive") return false;
    return !excludedTargets.some((target) => doesStaffMemberMatchTarget(member, target));
  });
}

export function findMatchingStaffRoleMember<
  T extends Pick<StaffVisibilityMember, "id" | "role" | "clinicId" | "previousClinicId" | "email">,
>(
  members: readonly T[],
  lookup: { id: string; role: string; clinicId?: string | null; email?: string },
): T | undefined {
  const normalizedEmail = lookup.email?.trim().toLowerCase();
  return members.find((member) => {
    if (member.role !== lookup.role) return false;
    if (lookup.clinicId && member.clinicId && member.clinicId !== lookup.clinicId) return false;
    return (
      member.id === lookup.id ||
      Boolean(normalizedEmail && member.email?.trim().toLowerCase() === normalizedEmail)
    );
  });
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
