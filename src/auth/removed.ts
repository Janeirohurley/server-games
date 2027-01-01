/**
 * Players an administrator just took out of every table. The site gives them
 * no new token; the ones already in their hands die within this time.
 */
const TOKEN_LIFE_MS = 5 * 60_000 + 5_000;

const until = new Map<string, number>();

export function markRemoved(userId: string) {
  const now = Date.now();
  for (const [id, end] of until) if (end < now) until.delete(id);
  until.set(userId, now + TOKEN_LIFE_MS);
}

/** The exclusion was a mistake: they may sit again at once. */
export const unmarkRemoved = (userId: string) => until.delete(userId);

export const isRemoved = (userId: string) => (until.get(userId) ?? 0) > Date.now();
