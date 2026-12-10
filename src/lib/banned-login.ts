export interface AuthErrorLike {
  code?: string | null;
  message?: string | null;
}

export interface BannedCredentialVerifier {
  rpc: (
    fn: "verify_banned_user_credentials",
    args: { p_email: string; p_password: string },
  ) => PromiseLike<{ data: unknown; error: unknown }>;
}

/**
 * Returns true when a Supabase Auth error indicates the account is banned.
 */
export function isBannedAuthError(error: AuthErrorLike | null | undefined): boolean {
  if (!error) return false;
  return error.code === "user_banned" || /\bbanned\b/i.test(error.message ?? "");
}

/**
 * Verifies a banned account's credentials before deciding whether to disclose
 * the ban status or report invalid login credentials.
 */
export async function resolveBannedLoginErrorMessage(
  verifier: BannedCredentialVerifier,
  email: string,
  password: string,
): Promise<string> {
  try {
    const { data, error } = await verifier.rpc("verify_banned_user_credentials", {
      p_email: email,
      p_password: password,
    });
    if (!error && data === true) {
      return "The user is banned";
    }
  } catch {
    // Fail closed with invalid credentials when verification cannot complete.
  }

  return "Invalid login credentials";
}
