/**
 * The stakes of a match, taken and given back by the platform: this process
 * never holds a balance. Paying the winners comes with the match report (see
 * profile-reporting.ts). Nothing here ever throws.
 */
import { platformBaseUrl, sign } from "../profile/profile-reporting.js";

const TIMEOUT_MS = 8_000;

export type FundResult =
  | { ok: true }
  | { ok: false; reason: "no-tokens"; userId: string }
  | { ok: false; reason: "unavailable" };

async function post(payload: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`${platformBaseUrl()}/api/internal/match-stakes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-realtime-signature": `sha256=${await sign(body)}`,
    },
    body,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** Takes the stake of these seats: all of them pay, or none. */
export async function fundSeats(input: {
  roomId: string;
  gameId: string;
  stake: number;
  split: number[];
  userIds: string[];
}): Promise<FundResult> {
  try {
    const response = await post({ action: "fund", ...input });
    if (response.ok) return { ok: true };
    const { error } = (await response.json()) as {
      error?: { code?: string; details?: { userId?: string } };
    };
    if (error?.code === "insufficient_funds" && error.details?.userId) {
      return { ok: false, reason: "no-tokens", userId: error.details.userId };
    }
    console.error(`[stakes] fund refused (HTTP ${response.status})`, error);
  } catch (error) {
    console.error("[stakes] fund failed:", error);
  }
  return { ok: false, reason: "unavailable" };
}

/**
 * Gives a stake back, or all of them. When the platform never answers, it
 * finds the forgotten match by itself later.
 */
export async function refundStakes(
  roomId: string,
  userId?: string,
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await post({ action: "refund", roomId, userId });
      // 404: there was nothing to give back.
      if (response.ok || response.status === 404) return;
      console.error(`[stakes] refund refused (HTTP ${response.status})`);
    } catch (error) {
      console.error("[stakes] refund failed:", error);
    }
    if (attempt < 3) await new Promise((done) => setTimeout(done, attempt * 1_000));
  }
}
