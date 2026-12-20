export const PQC_GROUP = /ML-?KEM|KYBER/i;
export const DEFAULT_SETTINGS = { auto: false, notify: true };

export const scanKey = (tabId) => `scan:${tabId}`;
export const siteKey = (origin) => `site:${origin}`;

export function kindOf(group) {
  return !group ? "unknown" : PQC_GROUP.test(group) ? "pqc" : "classic";
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch (_) {
    return "";
  }
}
