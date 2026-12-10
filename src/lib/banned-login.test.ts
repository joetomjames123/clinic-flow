import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  isBannedAuthError,
  resolveBannedLoginErrorMessage,
} from "./banned-login.ts";

test("isBannedAuthError detects user_banned code and banned messages only", () => {
  assert.equal(isBannedAuthError({ code: "user_banned", message: "User is banned" }), true);
  assert.equal(isBannedAuthError({ message: "User is banned" }), true);
  assert.equal(isBannedAuthError({ code: "invalid_credentials", message: "Invalid login credentials" }), false);
  assert.equal(isBannedAuthError(null), false);
});

test("banned user with wrong password receives Invalid login credentials", async () => {
  let calledWith: { fn: string; args: { p_email: string; p_password: string } } | null = null;
  const message = await resolveBannedLoginErrorMessage(
    {
      rpc: async (fn, args) => {
        calledWith = { fn, args };
        return { data: false, error: null };
      },
    },
    "banned@clinic.com",
    "WrongPass123!",
  );

  assert.deepEqual(calledWith, {
    fn: "verify_banned_user_credentials",
    args: { p_email: "banned@clinic.com", p_password: "WrongPass123!" },
  });
  assert.equal(message, "Invalid login credentials");
});

test("banned user with valid credentials receives The user is banned", async () => {
  const message = await resolveBannedLoginErrorMessage(
    {
      rpc: async () => ({ data: true, error: null }),
    },
    "banned@clinic.com",
    "CorrectPass123!",
  );

  assert.equal(message, "The user is banned");
});

test("banned credential verification fails closed on rpc error or exception", async () => {
  const onError = await resolveBannedLoginErrorMessage(
    {
      rpc: async () => ({ data: true, error: { message: "db error" } }),
    },
    "banned@clinic.com",
    "CorrectPass123!",
  );
  const onThrow = await resolveBannedLoginErrorMessage(
    {
      rpc: async () => {
        throw new Error("network failure");
      },
    },
    "banned@clinic.com",
    "CorrectPass123!",
  );

  assert.equal(onError, "Invalid login credentials");
  assert.equal(onThrow, "Invalid login credentials");
});

test("auth provider and migration wire banned credential verification", async () => {
  const [authSource, migrationSource] = await Promise.all([
    readFile(new URL("./auth.tsx", import.meta.url), "utf8"),
    readFile(
      new URL(
        "../../supabase/migrations/20261210120000_verify_banned_user_credentials.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  ]);

  assert.match(authSource, /isBannedAuthError\(error\)/);
  assert.match(authSource, /resolveBannedLoginErrorMessage\(client,\s*cleanEmail,\s*password\)/);
  assert.match(migrationSource, /create or replace function public\.verify_banned_user_credentials/);
  assert.match(migrationSource, /security definer/);
  assert.match(migrationSource, /set search_path = ''/);
  assert.match(migrationSource, /extensions\.crypt\(p_password,\s*v_user\.encrypted_password\)/);
  assert.match(
    migrationSource,
    /grant execute on function public\.verify_banned_user_credentials\(text,\s*text\) to anon,\s*authenticated,\s*service_role/,
  );
});
