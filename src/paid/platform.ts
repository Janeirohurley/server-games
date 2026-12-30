/**
 * What the game server says to the site about paid matches. The site alone
 * moves points; this process only says who sits, who leaves and who won.
 */
import { platformBaseUrl, sign } from "../profile/profile-reporting.js";

const TIMEOUT_MS = 8_000;
const ATTEMPTS = 3;

export type Answer =
  | { ok: true; body: Record<string, unknown> }
  /** `unavailable`: nobody answered, so nobody knows whether it was done. */
  | { ok: false; reason: string };

/** Why the site said no, in the words the table shows. */
function reasonOf(status: number, body: any): string {
  const { code, details } = body?.error ?? {};
  if (typeof details?.reason === "string") return details.reason;
  if (code === "insufficient_funds") return "no-points";
  if (status === 403) return "account";
  return status >= 500 || status === 429 ? "unavailable" : "refused";
}

/** Sent again with the same numbers: the site does each thing once. */
export async function tell(
  path: string,
  payload: object,
  attempts = ATTEMPTS,
): Promise<Answer> {
  const body = JSON.stringify(payload);
  for (let attempt = 1; ; attempt++) {
    let reason = "unavailable";
    try {
      const response = await fetch(`${platformBaseUrl()}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-realtime-signature": `sha256=${await sign(body)}`,
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const answer = await response.json().catch(() => ({}));
      if (response.ok) return { ok: true, body: answer };
      reason = reasonOf(response.status, answer);
    } catch (error) {
      console.warn(`[paid] ${path} attempt ${attempt} failed:`, error);
    }
    if (reason !== "unavailable" || attempt >= attempts) return { ok: false, reason };
    await new Promise((done) => setTimeout(done, attempt * 500));
  }
}

export const ENTRIES = "/api/internal/paid-matches";
export const RESULTS = "/api/profile/match-results";
