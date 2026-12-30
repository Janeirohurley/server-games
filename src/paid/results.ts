/**
 * The results of paid matches, kept until the site has settled them.
 *
 * Written to the database BEFORE being sent, then sent again every minute and
 * at the start of the server. Giving up here would leave points in a pot.
 */
import postgres, { type Sql } from "postgres";

import type { MatchReport, StakePayout } from "../profile/profile-reporting.js";
import { RESULTS, tell } from "./platform.js";

/** Created by the site's migrations (`match_results_waiting`). */
let sql: Sql | undefined;
const database = () => {
  if (!sql && process.env.DATABASE_URL) {
    sql = postgres(process.env.DATABASE_URL, {
      max: 1,
      connect_timeout: 5,
      idle_timeout: 30,
      prepare: false,
    });
  }
  return sql;
};

/** Without a place to write results, no paid table may open in production. */
export const canKeepResults = () =>
  Boolean(process.env.DATABASE_URL) || process.env.NODE_ENV !== "production";

interface Waiting {
  report: MatchReport;
  onPaid?: (payouts: StakePayout[]) => void;
}
/** Also in memory: the database may be the one that does not answer. */
const waiting = new Map<string, Waiting>();

export const waitingResults = () => [...waiting.keys()];

async function send(roomId: string, attempts?: number): Promise<boolean> {
  const entry = waiting.get(roomId);
  if (!entry) return true;
  const answer = await tell(RESULTS, entry.report, attempts);
  if (answer.ok === false) return false;
  waiting.delete(roomId);
  const db = database();
  if (db) {
    await db`delete from match_results_waiting where room_id = ${roomId}`.catch(
      (error) => console.warn("[paid] result kept, it will be sent again:", error),
    );
  }
  entry.onPaid?.((answer.body.payouts as StakePayout[] | undefined) ?? []);
  return true;
}

/** Resolves once written down and tried; what is not settled is sent again. */
export async function settleResult(
  report: MatchReport,
  onPaid?: Waiting["onPaid"],
): Promise<void> {
  waiting.set(report.roomId, { report, onPaid });
  await write(report);
  await send(report.roomId);
}

async function write(report: MatchReport) {
  const db = database();
  if (!db) return;
  await db`
    insert into match_results_waiting (room_id, report)
    values (${report.roomId}, ${db.json(report as never)})
    on conflict (room_id) do nothing
  `.catch((error) => console.error("[paid] result not written, kept in memory:", error));
}

/** Every result still waiting, those of an earlier run included. */
export async function sendWaitingResults(): Promise<void> {
  const db = database();
  let rows: { report: MatchReport }[] = [];
  try {
    if (db) rows = await db`select report from match_results_waiting`;
  } catch (error) {
    // Checking now could give back what a result we cannot read must pay.
    if (waiting.size === 0) throw error;
    console.warn("[paid] waiting results not read:", error);
  }
  for (const { report } of rows) {
    if (!waiting.has(report.roomId)) waiting.set(report.roomId, { report });
  }
  for (const [roomId, { report }] of [...waiting]) {
    if (!rows.some((row) => row.report.roomId === roomId)) await write(report);
    await send(roomId, 1);
  }
}
