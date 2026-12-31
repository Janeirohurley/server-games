/**
 * At the start, then every minute: results are sent again, and the site
 * compares its open pots with the tables really alive here. When this process
 * is down nothing is sent, so nothing is given back too early.
 */
import { paidTables } from "./paid-table.js";
import { ENTRIES, tell } from "./platform.js";
import { setClosedRules } from "../site-rules.js";
import { sendWaitingResults, waitingResults } from "./results.js";

const EVERY_MS = 60_000;
let running: Promise<void> | undefined;

/** What the site last said. Closed until it answers: no price shows. */
let open = false;
export const paidMatchesOpen = () => open;

async function run() {
  await sendWaitingResults();
  const answer = await tell(
    ENTRIES,
    {
      action: "check",
      rooms: [
        ...[...paidTables].map(([roomId, table]) => ({ roomId, seatIds: table.seatIds() })),
        // Finished, not settled yet: not lost.
        ...waitingResults().map((roomId) => ({ roomId, seatIds: [] as string[] })),
      ],
    },
    1,
  );
  if (answer.ok === false) return;
  open = answer.body.open === true;
  if (Array.isArray(answer.body.closed)) setClosedRules(answer.body.closed.map(String));
  for (const roomId of (answer.body.close as string[] | undefined) ?? []) {
    paidTables.get(roomId)?.close();
  }
}

export function checkPaidTables(): Promise<void> {
  running ??= run()
    .catch((error) => console.error("[paid] check failed:", error))
    .finally(() => (running = undefined));
  return running;
}

/** Something just changed on the site: a check already under way may have missed it. */
export async function checkAgain(): Promise<void> {
  await running;
  await checkPaidTables();
}

export function startPaidChecks() {
  void checkPaidTables();
  setInterval(() => void checkPaidTables(), EVERY_MS).unref();
}
