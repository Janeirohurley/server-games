import { schema, t } from "@colyseus/schema";

/**
 * What a paid table is played for: the entry of each player, in points, and
 * the percentages of the pot for the first, the second… The platform alone
 * moves the points. Mirrored by the site (`game-platform/src/lib/games/stake.ts`).
 */
export const StakeSchema = schema({
  /** Points per player, 0 for a free game. */
  amount: t.uint32().default(0),
  split: t.array("uint8"),
  /** What the players have put in. */
  pot: t.uint32().default(0),
  /** What each one received, by user id, once the platform has paid. */
  payouts: t.map("uint32"),
  /** « points », or empty for a free game. */
  unit: t.string().default(""),
  /** The part of the site, in hundredths of a percent, frozen. */
  rakeBps: t.uint16().default(0),
  /** Seconds to come back after a lost connection, 0 for the usual. */
  returnSeconds: t.uint8().default(0),
  /** Why every entry went back; empty as long as the match counts. */
  refunded: t.string().default(""),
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
  unit: string;
  rakeBps: number;
  returnSeconds: number;
  refunded: string;
}

/** What a player says yes to when asking for a seat. */
export const termsOf = (stake: StakeLike) =>
  `${stake.amount}:${stake.split.join(",")}`;
