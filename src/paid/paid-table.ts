import { randomUUID } from "node:crypto";

import type { MatchReport, StakePayout } from "../profile/profile-reporting.js";
import { canKeepResults, settleResult } from "./results.js";
import { ENTRIES, tell } from "./platform.js";

/** What the creator asks for when opening a paid table. */
export interface PaidEntry {
  amount: number;
  split: number[];
  unit: "points";
}

export interface Terms {
  rakeBps: number;
  returnSeconds: number;
}

export type VoidReason = "closed" | "outage" | "abandoned";

/** Undefined when it makes no sense; the site checks the price and the rest. */
export function readPaidEntry(value: unknown): PaidEntry | undefined {
  const { amount, split, unit } = (value ?? {}) as Record<string, unknown>;
  if (
    !Number.isInteger(amount) ||
    Number(amount) <= 0 ||
    unit !== "points" ||
    !Array.isArray(split) ||
    split.length < 1 ||
    split.length > 10 ||
    !split.every((part) => Number.isInteger(part) && part >= 0 && part <= 100)
  ) {
    return undefined;
  }
  return { amount: Number(amount), split: [...split], unit };
}

/** Every paid table with entries still at stake, by room id. */
export const paidTables = new Map<string, PaidTable>();

/**
 * The paid seats of one table. A seat has its own number, drawn here: the
 * same number sent twice pays once, and coming back is another number.
 */
export class PaidTable {
  private readonly seats = new Map<string, string>();
  opened = false;

  constructor(
    readonly roomId: string,
    readonly gameId: string,
    readonly entry: PaidEntry,
    /** The entries are gone, says the site: the room must close. */
    readonly close: () => void,
  ) {}

  seatIds() {
    return [...this.seats.values()];
  }

  has(userId: string) {
    return this.seats.has(userId);
  }

  /** Gives the terms frozen by the site, or why it refuses. */
  async open(userId: string, players: number): Promise<Terms | string> {
    if (!canKeepResults()) return "unavailable";
    const seatId = randomUUID();
    const { roomId, gameId } = this;
    // Known from now on: a lost answer is cleaned up by the check.
    paidTables.set(roomId, this);
    const answer = await tell(ENTRIES, {
      action: "open", roomId, gameId, ...this.entry, players, userId, seatId,
    });
    if (answer.ok === false) {
      if (answer.reason === "unavailable") void this.giveBack("closed");
      else paidTables.delete(roomId);
      return answer.reason;
    }
    this.opened = true;
    this.seats.set(userId, seatId);
    return {
      rakeBps: Number(answer.body.rakeBps) || 0,
      returnSeconds: Number(answer.body.returnSeconds),
    };
  }

  /** Empty when paid, otherwise why not. */
  async enter(userId: string, hostId: string): Promise<string> {
    const seatId = randomUUID();
    const answer = await tell(ENTRIES, {
      action: "enter",
      roomId: this.roomId,
      amount: this.entry.amount,
      userId,
      seatId,
      hostId,
    });
    if (answer.ok === true) {
      this.seats.set(userId, seatId);
      return "";
    }
    // No answer does not mean nothing was taken.
    if (answer.reason === "unavailable") void this.giveSeatBack(seatId);
    return answer.reason;
  }

  /** The site gives the entry back before the start, and keeps it after. */
  leave(userId: string) {
    const seatId = this.seats.get(userId);
    this.seats.delete(userId);
    if (seatId) void this.giveSeatBack(seatId);
  }

  private giveSeatBack(seatId: string) {
    return tell(ENTRIES, { action: "leave", roomId: this.roomId, seatId });
  }

  /** Empty once the match is under way for the site too. */
  async start(): Promise<string> {
    const answer = await tell(ENTRIES, {
      action: "start",
      roomId: this.roomId,
      seatIds: this.seatIds(),
    });
    return answer.ok === true ? "" : answer.reason;
  }

  /** Every entry goes back. If the site is down, its own check does it. */
  async giveBack(reason: VoidReason): Promise<void> {
    paidTables.delete(this.roomId);
    this.seats.clear();
    await tell(ENTRIES, { action: "void", roomId: this.roomId, reason });
  }

  async settle(report: MatchReport, onPaid: (payouts: StakePayout[]) => void) {
    // Listed as a waiting result from here on, no longer as a live table.
    const sent = settleResult(report, onPaid);
    paidTables.delete(this.roomId);
    this.seats.clear();
    await sent;
  }
}
