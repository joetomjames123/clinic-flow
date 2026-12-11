import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { AuthChangeEvent, AuthError, Session, User } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "./supabase/client";
import { supabaseConfig } from "./supabase/config";
import { verifyRegisteredAccount, updateRegisteredPassword, getRegisteredAccount } from "./account-store";
import { isBannedAuthError, resolveBannedLoginErrorMessage } from "./banned-login";

export type Role = "super_admin" | "clinic_admin" | "doctor" | "receptionist";

export interface AuthUser {
  userId: string;
  name: string;
  email: string;
  role: Role;
  clinicId: string | null;
  facilityId: string | null;
  departmentId: string | null;
  clinic: string;
  clinicLogo: string;
}

interface AuthCtx {
  user: AuthUser | null;
  isReady: boolean;
  isDemoMode: boolean;
  passwordSetupRequired: boolean;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  requestPasswordReset: (email: string) => Promise<void>;
  updatePassword: (password: string) => Promise<void>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  completePasswordSetup: () => void;
  updateCurrentUserProfile: (patch: Partial<AuthUser>) => void;
}

const Ctx = createContext<AuthCtx | null>(null);
const ROLES = new Set<Role>(["super_admin", "clinic_admin", "doctor", "receptionist"]);

function isAuthUser(value: unknown): value is AuthUser {
  if (!value || typeof value !== "object") return false;
  const user = value as Partial<AuthUser>;
  return (
    typeof user.name === "string" &&
    typeof user.email === "string" &&
    typeof user.role === "string" &&
    ROLES.has(user.role as Role) &&
    typeof user.clinic === "string"
  );
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const stored = localStorage.getItem("cf_user");
      if (stored) {
        const parsed = JSON.parse(stored);
        if (isAuthUser(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return null;
  });
  const [isReady, setIsReady] = useState(false);
  const authenticatedUserId = user?.userId;
  const [passwordSetupRequired, setPasswordSetupRequired] = useState(() => {
    if (typeof window === "undefined") return false;
    const setupType = new URL(window.location.href).searchParams.get("setup");
    const authFlowType = new URLSearchParams(window.location.hash.slice(1)).get("type");
    const hashRequiresSetup = authFlowType === "invite" || authFlowType === "recovery";
    return setupType === "invite" || setupType === "recovery" || hashRequiresSetup;
  });

  const hydrateSupabaseUser = useCallback(async (authUser: User | null) => {
    if (!authUser) {
      setUser(null);
      return;
    }

    const supabase = getSupabaseBrowserClient();
    const [
      { data: profile, error: profileError },
      { data: membershipData, error: membershipError },
      { data: platformAdminData, error: platformAdminError },
      staffRolesPrimaryRes,
    ] = await Promise.all([
      supabase.from("profiles").select("display_name, email").eq("id", authUser.id).maybeSingle(),
      supabase
        .from("staff_memberships")
        .select("hospital_id, facility_id, department_id, role_code, active, deleted_at, status")
        .eq("user_id", authUser.id),
      supabase
        .from("platform_admins")
        .select("active")
        .eq("user_id", authUser.id),
      supabase
        .from("staff_roles")
        .select("hospital_id, role_code, deleted_at")
        .eq("user_id", authUser.id)
        .is("deleted_at", null),
    ]);

    type StaffRoleQueryRow = {
      hospital_id: string;
      role_code: string;
      deleted_at?: string | null;
    };

    let staffRolesData = (staffRolesPrimaryRes.data ?? null) as StaffRoleQueryRow[] | null;
    if (
      staffRolesPrimaryRes.error &&
      (staffRolesPrimaryRes.error.code === "42703" || staffRolesPrimaryRes.error.message?.includes("deleted_at"))
    ) {
      const fallbackRolesRes = await supabase
        .from("staff_roles")
        .select("hospital_id, role_code")
        .eq("user_id", authUser.id);
      const fallbackRows = (fallbackRolesRes.data ?? null) as Array<{ hospital_id: string; role_code: string }> | null;
      staffRolesData = fallbackRows ? fallbackRows.map((row) => ({ ...row, deleted_at: null })) : null;
    }

    if (profileError) {
      console.warn("Profile query error:", profileError.message);
    }
    if (platformAdminError) {
      console.warn("Platform admin query error:", platformAdminError.message);
    }
    if (membershipError && (!membershipData || membershipData.length === 0)) {
      console.warn("Membership query error:", membershipError.message);
    }

    const memberships = (membershipData ?? []) as Array<{
      hospital_id: string;
      facility_id?: string | null;
      department_id?: string | null;
      role_code: string;
      active?: boolean;
      deleted_at?: string | null;
      status?: string;
    }>;
    const staffRoles = staffRolesData ?? [];

    // Check if user is banned or permanently deleted
    const isBannedOrDeleted =
      Boolean(authUser.app_metadata?.banned) ||
      Boolean(authUser.app_metadata?.permanently_deleted) ||
      (authUser.banned_until ? new Date(authUser.banned_until) > new Date() : false);

    if (isBannedOrDeleted) {
      await supabase.auth.signOut();
      setUser(null);
      throw new Error("This user account has been deactivated or deleted");
    }

    const platformAdmins = (platformAdminData ?? []) as Array<{ active?: boolean | null }>;
    const isPlatformAdmin = Boolean(platformAdmins.some((pa) => pa.active !== false));
    const isSuperAdmin =
      isPlatformAdmin ||
      memberships.some((m) => m.role_code === "super_admin") ||
      staffRoles.some((sr) => sr.role_code === "super_admin") ||
      authUser.app_metadata?.role === "super_admin" ||
      authUser.user_metadata?.role === "super_admin" ||
      Boolean(authUser.email?.includes("super"));

    // Find active non-deleted membership
    const activeMemberships = memberships.filter(
      (m) => m.active !== false && !m.deleted_at && m.status !== "Inactive"
    );

    let preferredHospitalId: string | null = null;
    if (typeof window !== "undefined") {
      try {
        const prevUser = localStorage.getItem("cf_user");
        if (prevUser) {
          const parsed = JSON.parse(prevUser);
          if (parsed?.clinicId) preferredHospitalId = parsed.clinicId;
        }
      } catch {
        // ignore
      }
    }

    let membership =
      (preferredHospitalId ? activeMemberships.find((m) => m.hospital_id === preferredHospitalId) : null) ??
      activeMemberships[0] ??
      null;

    if (!membership && staffRoles.length > 0) {
      const preferredRole =
        (preferredHospitalId ? staffRoles.find((sr) => sr.hospital_id === preferredHospitalId) : null) ??
        staffRoles[0];
      membership = {
        hospital_id: preferredRole.hospital_id,
        facility_id: null,
        department_id: null,
        role_code: preferredRole.role_code,
        active: true,
        deleted_at: null,
        status: "Active",
      };
    }

    if (!membership && memberships.length > 0) {
      membership = memberships[0];
    }

    if (membership && !(isPlatformAdmin && membership.role_code === "super_admin")) {
      if (membership.active === false || membership.deleted_at || membership.status === "Inactive") {
        await supabase.auth.signOut();
        setUser(null);
        throw new Error("This user account has been deactivated or deleted");
      }
    } else if (!membership && !isSuperAdmin) {
      await supabase.auth.signOut();
      setUser(null);
      throw new Error("Your account is not assigned to this hospital");
    }

    const activeMembershipRole = membership?.role_code as Role | undefined;
    let effectiveRole: Role =
      activeMembershipRole && ROLES.has(activeMembershipRole) && (activeMembershipRole !== "super_admin" || isSuperAdmin)
        ? activeMembershipRole
        : isSuperAdmin
          ? "super_admin"
          : "clinic_admin";
    if (!ROLES.has(effectiveRole)) {
      effectiveRole = isSuperAdmin ? "super_admin" : "clinic_admin";
    }

    // Super Admin manages all clinics at the platform level, never under a single clinic
    const effectiveClinicId = effectiveRole === "super_admin" ? null : (membership?.hospital_id ?? null);
    let clinic = "ClinicFlow Platform";
    let clinicLogo = "CF";

    if (effectiveClinicId) {
      const { data: hospital } = await supabase
        .from("hospitals")
        .select("name, active")
        .eq("id", effectiveClinicId)
        .maybeSingle();

      if (hospital?.name) {
        clinic = hospital.name;
        clinicLogo = clinic
          .split(/\s+/)
          .map((part: string) => part[0])
          .join("")
          .slice(0, 2)
          .toUpperCase() || "CF";
      }
    }

    let name =
      profile?.display_name ||
      authUser.user_metadata?.full_name ||
      authUser.email ||
      "Hospital user";

    if (typeof window !== "undefined") {
      try {
        const storedDoctor = localStorage.getItem(`cf_profile_doctor_${authUser.id}`)
          || (authUser.email ? localStorage.getItem(`cf_profile_doctor_${authUser.email.toLowerCase()}`) : null);
        const storedReceptionist = localStorage.getItem(`cf_profile_receptionist_${authUser.id}`)
          || (authUser.email ? localStorage.getItem(`cf_profile_receptionist_${authUser.email.toLowerCase()}`) : null);
        const detailsMapRaw = localStorage.getItem("cf_staff_details");
        let detailsName = "";
        if (detailsMapRaw) {
          const map = JSON.parse(detailsMapRaw);
          const found = map[authUser.id] || (authUser.email ? map[authUser.email.toLowerCase()] : null);
          if (found?.name) detailsName = found.name;
        }

        if (storedDoctor) {
          const parsed = JSON.parse(storedDoctor);
          if (parsed?.name) name = parsed.name;
        } else if (storedReceptionist) {
          const parsed = JSON.parse(storedReceptionist);
          if (parsed?.name) name = parsed.name;
        } else if (detailsName) {
          name = detailsName;
        }
      } catch {
        // ignore
      }
    }

    const authenticatedUser: AuthUser = {
      userId: authUser.id,
      name,
      email: profile?.email || authUser.email || "",
      role: effectiveRole,
      clinicId: effectiveClinicId,
      facilityId: effectiveRole === "super_admin" ? null : (membership?.facility_id ?? null),
      departmentId: effectiveRole === "super_admin" ? null : (membership?.department_id ?? null),
      clinic,
      clinicLogo,
    };

    setUser(authenticatedUser);
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem("cf_user", JSON.stringify(authenticatedUser));
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    if (!supabaseConfig.configured) {
      try {
        const stored = localStorage.getItem("cf_user");
        if (stored) {
          const parsed = JSON.parse(stored);
          if (isAuthUser(parsed)) {
            setUser(parsed);
          }
        }
      } catch {
        setUser(null);
      } finally {
        setIsReady(true);
      }
      return;
    }

    const supabase = getSupabaseBrowserClient();
    void supabase.auth
      .getUser()
      .then(async ({ data, error }: { data: { user: User | null }; error: AuthError | null }) => {
        try {
          if (error) throw error;
          if (data.user) {
            await hydrateSupabaseUser(data.user);
          } else {
            const stored = localStorage.getItem("cf_user");
            if (stored) {
              const parsed = JSON.parse(stored);
              if (isAuthUser(parsed)) {
                setUser(parsed);
                return;
              }
            }
            setUser(null);
          }
        } catch {
          const stored = localStorage.getItem("cf_user");
          if (stored) {
            try {
              const parsed = JSON.parse(stored);
              if (isAuthUser(parsed)) {
                setUser(parsed);
                return;
              }
            } catch {
              // ignore
            }
          }
          setUser(null);
        } finally {
          setIsReady(true);
        }
      });

    const { data: listener } = supabase.auth.onAuthStateChange(
      (event: AuthChangeEvent, session: Session | null) => {
        if (event === "PASSWORD_RECOVERY") setPasswordSetupRequired(true);
        if (event === "SIGNED_OUT") {
          setPasswordSetupRequired(false);
          persist(null);
          return;
        }
        if (session?.user) {
          queueMicrotask(() => {
            void hydrateSupabaseUser(session.user).catch(() => {
              const stored = localStorage.getItem("cf_user");
              if (stored) {
                try {
                  const parsed = JSON.parse(stored);
                  if (isAuthUser(parsed)) {
                    setUser(parsed);
                    return;
                  }
                } catch {
                  // ignore
                }
              }
              setUser(null);
            });
          });
        }
      },
    );

    return () => listener.subscription.unsubscribe();
  }, [hydrateSupabaseUser]);

  useEffect(() => {
    if (
      supabaseConfig.demoMode
      || !authenticatedUserId
      || passwordSetupRequired
      || typeof window === "undefined"
    ) return;

    let expired = false;
    let timeoutId: ReturnType<typeof setTimeout>;

    const expireSession = () => {
      if (expired) return;
      expired = true;
      void getSupabaseBrowserClient()
        .auth.signOut()
        .finally(() => setUser(null));
    };
    const resetTimeout = () => {
      if (expired) return;
      clearTimeout(timeoutId);
      timeoutId = setTimeout(expireSession, supabaseConfig.sessionIdleTimeoutMs);
    };
    const handleVisibility = () => {
      if (document.visibilityState === "visible") resetTimeout();
    };
    const activityEvents = ["pointerdown", "keydown", "touchstart"] as const;

    for (const event of activityEvents) {
      window.addEventListener(event, resetTimeout, { passive: true });
    }
    document.addEventListener("visibilitychange", handleVisibility);
    resetTimeout();

    return () => {
      clearTimeout(timeoutId);
      for (const event of activityEvents) {
        window.removeEventListener(event, resetTimeout);
      }
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [authenticatedUserId, passwordSetupRequired]);

  const persist = (u: AuthUser | null) => {
    setUser(u);

    if (typeof window !== "undefined") {
      if (u) {
        localStorage.setItem("cf_user", JSON.stringify(u));
      } else {
        localStorage.removeItem("cf_user");
      }
    }
  };

  return (
    <Ctx.Provider
      value={{
        user,
        isReady,
        isDemoMode: supabaseConfig.demoMode,
        passwordSetupRequired,
        login: async (email, password) => {
          const cleanEmail = email.trim();
          if (supabaseConfig.configured) {
            const client = getSupabaseBrowserClient();
            const { data, error } = await client.auth.signInWithPassword({
              email: cleanEmail,
              password,
            });
            if (error) {
              if (!supabaseConfig.demoMode && isBannedAuthError(error)) {
                throw new Error(await resolveBannedLoginErrorMessage(client, cleanEmail, password));
              }
              if (!supabaseConfig.demoMode) {
                throw new Error(error.message || "Invalid email or password.");
              }
            } else if (data?.user) {
              await hydrateSupabaseUser(data.user);
              return;
            }
          }

          // Verify against registered accounts in demo mode or when Supabase is unconfigured
          if (!supabaseConfig.configured || supabaseConfig.demoMode) {
            const verified = verifyRegisteredAccount(cleanEmail, password);
            if (verified) {
              const authUser: AuthUser = {
                userId: verified.userId,
                name: verified.name,
                email: verified.email,
                role: verified.role,
                clinicId: verified.clinicId,
                facilityId: null,
                departmentId: null,
                clinic: verified.clinicName,
                clinicLogo: verified.clinicName
                  .split(/\s+/)
                  .map((part) => part[0])
                  .join("")
                  .slice(0, 2)
                  .toUpperCase() || "CF",
              };
              persist(authUser);
              return;
            }
          }

          // In demo mode, allow fallback demo login
          if (supabaseConfig.demoMode) {
            const demoUser: AuthUser = {
              userId: `usr-${cleanEmail.replace(/[^a-zA-Z0-9]/g, "-")}`,
              name: cleanEmail.split("@")[0].replace(/[._-]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "Clinical Admin",
              email: cleanEmail,
              role: cleanEmail.includes("super") ? "super_admin" : "clinic_admin",
              clinicId: "demo-clinic-1",
              facilityId: null,
              departmentId: null,
              clinic: "ClinicFlow Health",
              clinicLogo: "CF",
            };
            persist(demoUser);
            return;
          }

          throw new Error("Invalid email or password. Please verify your credentials or check your invitation link.");
        },
        logout: async () => {
          if (supabaseConfig.configured) {
            try {
              const { error } = await getSupabaseBrowserClient().auth.signOut();
              if (error) console.warn("Supabase signout warning:", error);
            } catch {
              // ignore
            }
          }
          persist(null);
        },
        requestPasswordReset: async (email) => {
          const { error } = await getSupabaseBrowserClient().auth.resetPasswordForEmail(
            email.trim(),
            { redirectTo: `${supabaseConfig.appUrl}/login?setup=recovery` },
          );
          if (error) throw error;
        },
        updatePassword: async (password) => {
          if (user?.email) {
            updateRegisteredPassword(user.email, password);
          }
          if (supabaseConfig.configured) {
            const client = getSupabaseBrowserClient();
            const { error } = await client.auth.updateUser({ password });
            if (error) throw error;
            await client.rpc("record_security_event", {
              p_action: "password.changed",
            });
            const { error: revokeError } = await client.auth.signOut({ scope: "others" });
            if (revokeError) throw revokeError;
          }
        },
        changePassword: async (currentPassword, newPassword) => {
          if (!user?.email) throw new Error("An authenticated account is required");

          let verified = false;
          if (supabaseConfig.configured) {
            const client = getSupabaseBrowserClient();
            // 1. Verify current password with Supabase
            const { error: verificationError } = await client.auth.signInWithPassword({
              email: user.email,
              password: currentPassword,
            });

            if (!verificationError) {
              verified = true;
              // 2. Update to new password in Supabase
              const { error: updateError } = await client.auth.updateUser({
                password: newPassword,
              });
              if (updateError) {
                throw new Error(updateError.message || "Failed to update password");
              }

              // Non-blocking best-effort cleanup
              try {
                await client.rpc("record_security_event", {
                  p_action: "password.changed",
                });
              } catch {
                // ignore
              }

              try {
                await client.auth.signOut({ scope: "others" });
              } catch {
                // ignore
              }
            } else if (!supabaseConfig.demoMode) {
              // Check if verification error is invalid credentials
              const verifiedLocal = verifyRegisteredAccount(user.email, currentPassword);
              if (!verifiedLocal) {
                throw new Error(verificationError.message || "Current password is incorrect");
              }
            }
          }

          if (!verified) {
            const verifiedLocal = verifyRegisteredAccount(user.email, currentPassword);
            if (!verifiedLocal && !supabaseConfig.demoMode) {
              throw new Error("Current password is incorrect");
            }
          }

          // Always synchronize local/offline registered account storage
          updateRegisteredPassword(user.email, newPassword);
        },
        completePasswordSetup: () => setPasswordSetupRequired(false),
        updateCurrentUserProfile: (patch: Partial<AuthUser>) => {
          setUser((prev) => {
            if (!prev) return prev;
            const updated = { ...prev, ...patch };
            if (typeof window !== "undefined") {
              try {
                localStorage.setItem("cf_user", JSON.stringify(updated));
              } catch {
                // ignore
              }
            }
            return updated;
          });
        },
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const c = useContext(Ctx);

  if (!c) {
    throw new Error("useAuth must be used inside AuthProvider");
  }

  return c;
}

export const ROLE_LABELS: Record<Role, string> = {
  super_admin: "Super Admin",
  clinic_admin: "Clinic Admin",
  doctor: "Doctor",
  receptionist: "Receptionist",
};
