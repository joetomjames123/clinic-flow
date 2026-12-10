export const SITE_URL = "https://clinicflow-organization.vercel.app";

export function absoluteUrl(path = "/") {
  return new URL(path, SITE_URL).toString();
}
