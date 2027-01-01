import { matchMaker } from "colyseus";

import { paidMatchesOpen } from "../paid/check.js";
import { closedGames, closedVariants, isClosed } from "../site-rules.js";
import { LIFECYCLE } from "./schema/lobby-state.js";

/** One count for everybody asking within two seconds. */
const KEEP_MS = 2_000;

type Listed = Awaited<ReturnType<typeof matchMaker.query>>[number];
let kept: { until: number; rooms: Promise<Listed[]> } | undefined;

export function liveRooms(): Promise<Listed[]> {
  if (!kept || kept.until < Date.now()) {
    const rooms = Promise.resolve(matchMaker.query({}));
    kept = { until: Date.now() + KEEP_MS, rooms };
    // A failure is not kept.
    rooms.catch(forgetLiveRooms);
  }
  return kept.rooms;
}

/** Exposed for tests. */
export function forgetLiveRooms(): void {
  kept = undefined;
}

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : [];

/** What anybody may know of a table: never who sits there, only its host. */
function publicRoom({ roomId, metadata: m = {} }: Listed) {
  // While the paid matches are closed, those under way go to their end
  // without showing a price; `unit` still says that no seat can be taken over.
  const hidden = Boolean(m.unit) && !paidMatchesOpen();
  return {
    roomId,
    metadata: {
      gameId: String(m.gameId),
      gameName: String(m.gameName ?? m.gameId),
      hostName: String(m.hostName ?? ""),
      hostAvatar: String(m.hostAvatar ?? ""),
      hostCountry: String(m.hostCountry ?? ""),
      targetPlayers: Number(m.targetPlayers ?? 0),
      variant: String(m.variant ?? ""),
      players: Number(m.players ?? 0),
      maxPlayers: Number(m.maxPlayers ?? 0),
      spectators: Number(m.spectators ?? 0),
      phase: String(m.phase ?? LIFECYCLE.WAITING),
      openedAt: Number(m.openedAt ?? 0),
      startedAt: Number(m.startedAt ?? 0),
      stake: hidden ? 0 : Number(m.stake ?? 0),
      split: hidden ? [100] : (m.split ?? [100]),
      unit: hidden ? "hidden" : String(m.unit ?? ""),
      rakeBps: hidden ? 0 : Number(m.rakeBps ?? 0),
    },
  };
}

/** Every table, or those of one game. */
export async function publicRooms(gameId?: string) {
  const rooms = await liveRooms();
  return {
    /** The elapsed times start from here, not from the clock of a phone. */
    now: Date.now(),
    /** Hidden by the site: no page offers them. */
    closedGames: closedGames(),
    closedVariants: closedVariants(),
    rooms: rooms
      .filter(
        ({ metadata: m }) =>
          m?.gameId !== undefined &&
          (gameId === undefined || m.gameId === gameId) &&
          m.phase !== LIFECYCLE.CLOSED &&
          !isClosed(`game:${m.gameId}`) &&
          !isClosed(`variant:${m.gameId}:${m.variant}`) &&
          // Its creator has not paid yet.
          !m.opening &&
          // Nobody real is left to accept a player.
          ids(m.playerIds).length > 0,
      )
      .map(publicRoom),
  };
}

/** The table where this player still has a seat; for the site only. */
export async function seatOf(userId: string) {
  const phases: string[] = [LIFECYCLE.PLAYING, LIFECYCLE.READY, LIFECYCLE.WAITING];
  const [room] = (await liveRooms())
    .filter(
      ({ metadata: m }) =>
        phases.includes(m?.phase) &&
        !m.opening &&
        ids(m.playerIds).includes(userId) &&
        // Left with a result already known.
        m.away?.[userId] !== 0,
    )
    .sort((a, b) => phases.indexOf(a.metadata.phase) - phases.indexOf(b.metadata.phase));
  if (!room) return null;
  const { metadata: m } = room;
  return {
    gameId: String(m.gameId),
    roomId: room.roomId,
    hostName: String(m.hostName ?? ""),
    players: Number(m.players ?? 0),
    /** Paid match, connection lost: how long the seat is still kept. */
    leftMs: m.unit && m.away?.[userId] ? Math.max(0, m.away[userId] - Date.now()) : null,
  };
}
