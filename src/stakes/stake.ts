import { schema, t } from "@colyseus/schema";

/**
 * The stake of a table, chosen by its host: what each player puts in, and
 * the percentages of the pot for the first, the second… The amounts are
 * fictional tokens held by the platform, which alone moves them. Mirrored by
 * the site (`game-platform/src/lib/games/stake.ts`).
 */
export const StakeSchema = schema({
  /** Tokens per player, 0 for a game without a stake. */
  amount: t.uint32().default(0),
  split: t.array("uint8"),
  /** What the players have put in; 0 until the match starts. */
  pot: t.uint32().default(0),
  /** What each one received, by user id, once the platform has paid. */
  payouts: t.map("uint32"),
});

export interface StakeLike {
  amount: number;
  split: {
    readonly length: number;
    push(...parts: number[]): unknown;
    clear(): void;
    join(separator: string): string;
    [Symbol.iterator](): Iterator<number>;
  };
  pot: number;
  payouts: { set(userId: string, amount: number): unknown };
}

const MIN_STAKE = 10;
const MAX_STAKE = 100_000;

/** Undefined when the client sent anything the table cannot play. */
export function readStake(
  value: unknown,
  players: number,
): { amount: number; split: number[] } | undefined {
  const { amount, split } = (value ?? {}) as {
    amount?: unknown;
    split?: unknown;
  };
  if (amount === 0) return { amount: 0, split: [100] };
  if (
    !Number.isInteger(amount) ||
    Number(amount) < MIN_STAKE ||
    Number(amount) > MAX_STAKE ||
    !Array.isArray(split) ||
    split.length < 1 ||
    split.length > players ||
    !split.every((part) => Number.isInteger(part) && part >= 0) ||
    split[0] === 0 ||
    split[split.length - 1] === 0 ||
    split.reduce((sum, part) => sum + part, 0) !== 100
  ) {
    return undefined;
  }
  return { amount: Number(amount), split: [...split] };
}

/** What a player says yes to when asking for a seat. */
export const termsOf = (stake: StakeLike) =>
  `${stake.amount}:${stake.split.join(",")}`;
