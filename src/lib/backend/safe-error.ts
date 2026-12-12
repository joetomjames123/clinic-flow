export type BackendErrorCode =
  | "access_denied"
  | "conflict"
  | "invalid_request"
  | "not_found"
  | "service_unavailable"
  | "unknown";

type BackendErrorLike = {
  code?: string;
  message?: string;
  status?: number;
};

const SAFE_MESSAGE_PATTERNS: ReadonlyArray<RegExp> = [
  /^10-Day Hold active:/,
  /^A clinic workspace is required$/,
  /^A hospital must be selected$/,
  /^An active hospital membership is required$/,
  /^An account or invitation already exists/,
  /^Appointment (?:not found|changed since it was loaded)$/,
  /^Assigned doctor is not active in this hospital$/,
  /^Cannot delete permanent test accounts$/,
  /^Clinic (?:name|details|admin|workspace|not found|is currently in Trash)/,
  /^ClinicFlow/,
  /^Clinical admin/,
  /^Create an active facility/,
  /^Database update required:/,
  /^Diagnosis is required$/,
  /^Diagnosis and at least one medicine are required$/,
  /^Doctor is not active/,
  /^Email and full name/,
  /^Every medicine requires /,
  /^Failed to generate/,
  /^Idempotency key is already used/,
  /^Invalid (?:appointment|blood group|clinic|facility|department|idempotency key|invitation redirect|patient sex)/,
  /^Invoice (?:database identifier is missing|not found)/,
  /^Only super admin or clinical admin/,
  /^Password must be at least/,
  /^Patient (?:contact details|medical lists) exceed/,
  /^Patient record not found$/,
  /^Platform administrator permission is required$/,
  /^Please enter/,
  /^Prescription not found$/,
  /^Saved (?:record|invoice) is not visible/,
  /^Signed prescriptions are immutable/,
  /^Test name and structured result are required$/,
  /^The active hospital could not be loaded$/,
  /^The doctor has no active hospital facility$/,
  /^The invitation service returned an invalid response$/,
  /^Two-step verification is required$/,
  /^Unable to/,
  /^Updated invoice is not visible/,
  /^Use the payment workflow/,
  /^Valid patient name and date of birth are required$/,
  /^Version conflict/,
  /^You (?:cannot|do not have permission)/,
];

function isSafeMessage(message: string) {
  return SAFE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message));
}

function classify(error: BackendErrorLike): BackendErrorCode {
  if (error.status === 401 || error.status === 403 || error.code === "42501") {
    return "access_denied";
  }
  if (
    error.status === 409 ||
    error.code === "23505" ||
    error.code === "23P01" ||
    error.code === "40001" ||
    error.message?.toLowerCase().includes("version conflict")
  ) {
    return "conflict";
  }
  if (
    error.status === 400 ||
    error.status === 422 ||
    error.code === "22001" ||
    error.code === "22003" ||
    error.code === "22023" ||
    error.code === "22P02" ||
    error.code === "23502" ||
    error.code === "23503" ||
    error.code === "23514" ||
    error.code === "PGRST102"
  ) {
    return "invalid_request";
  }
  if (error.status === 404 || error.code === "PGRST116" || error.code === "P0002") return "not_found";
  if (
    error.status === 429 ||
    (error.status != null && error.status >= 500) ||
    error.code === "PGRST202" ||
    error.code === "PGRST200" ||
    error.code === "42883" ||
    error.code === "42703" ||
    error.code === "42P01" ||
    error.message?.toLowerCase().includes("failed to fetch")
  ) {
    return "service_unavailable";
  }
  return "unknown";
}

function extractSafeSchemaDetail(error: BackendErrorLike): string {
  const msg = typeof error.message === "string" ? error.message.trim() : "";
  if (!msg) return "";
  const fieldMatch = msg.match(/record\s+"(?:new|old)"\s+has no field\s+"?([a-z0-9_]+)"?/i);
  if (fieldMatch?.[1]) return ` (missing trigger field "${fieldMatch[1]}")`;
  const colMatch = msg.match(/column\s+"?([a-z0-9_.]+)"?\s+does not exist/i);
  if (colMatch?.[1]) {
    const colName = colMatch[1].includes(".") ? colMatch[1].split(".").pop() : colMatch[1];
    if (colName) return ` (missing column "${colName}")`;
  }
  const fnMatch = msg.match(/function\s+([a-z0-9_.]+)\s*\(/i);
  if (fnMatch?.[1]) return ` (missing function "${fnMatch[1]}")`;
  const rpcMatch = msg.match(/Could not find the function\s+([a-z0-9_.]+)/i);
  if (rpcMatch?.[1]) return ` (missing RPC "${rpcMatch[1]}")`;
  return "";
}

function specificFallback(error: BackendErrorLike, code: BackendErrorCode): string {
  const schemaDetail = extractSafeSchemaDetail(error);
  switch (error.code) {
    case "23503":
      return "A referenced clinic, facility, doctor, patient, or staff assignment could not be verified for the active clinic";
    case "23502":
      return "A required field is missing for this operation";
    case "22P02":
      return "An invalid record identifier or value was submitted";
    case "22001":
      return "One of the entered text values exceeds the maximum allowed length";
    case "40001":
      return "This record changed since it was loaded; please refresh and try again";
    case "PGRST202":
      return `Database update required [PGRST202${schemaDetail}]: database function signature or schema cache is out of date; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.`;
    case "PGRST200":
      return `Database update required [PGRST200${schemaDetail}]: relationship metadata cache is out of date; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.`;
    case "42883":
      return `Database update required [42883${schemaDetail}]: required database helper function is missing or mismatched; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.`;
    case "42703":
      return `Database update required [42703${schemaDetail}]: database column or trigger field mismatch; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.`;
    case "42P01":
      return `Database update required [42P01${schemaDetail}]: required database object is missing; run the 20261211143000 SQL migration in Supabase SQL Editor and retry.`;
    default:
      return defaultMessage(code);
  }
}

function defaultMessage(code: BackendErrorCode) {
  switch (code) {
    case "access_denied":
      return "You do not have permission to perform this operation";
    case "conflict":
      return "This record changed or conflicts with an existing record";
    case "invalid_request":
      return "The submitted information is invalid";
    case "not_found":
      return "The requested record was not found";
    case "service_unavailable":
      return "The hospital service is temporarily unavailable";
    default:
      return "Unable to complete the operation";
  }
}

export class SafeBackendError extends Error {
  readonly code: BackendErrorCode;
  readonly requestId?: string;

  constructor(
    code: BackendErrorCode,
    message = defaultMessage(code),
    requestId?: string,
  ) {
    super(message);
    this.name = "SafeBackendError";
    this.code = code;
    this.requestId = requestId;
  }
}

export function toSafeBackendError(error: unknown, fallback?: string) {
  if (error instanceof SafeBackendError) return error;
  const candidate =
    error && typeof error === "object" ? (error as BackendErrorLike) : {};
  const code = classify(candidate);
  const rawMessage = typeof candidate.message === "string" ? candidate.message.trim() : "";
  const message = rawMessage && isSafeMessage(rawMessage)
    ? rawMessage
    : fallback || specificFallback(candidate, code);
  return new SafeBackendError(code, message);
}
