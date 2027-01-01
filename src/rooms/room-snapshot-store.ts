import postgres, { type Sql } from "postgres";

import { matchMaker } from "colyseus";
import { isDevMode, setDevMode } from "@colyseus/core";

const TABLE = "game_room_snapshots";
/**
 * A durable lobby that has seen no activity for a day is dead: the host
 * is gone, nobody can approve or start. Closed rooms share the same
 * window. Without this cap a snapshot restored at boot would live
 * forever, because a room that never had a live client never triggers
 * `onLeave` and therefore never auto-disposes.
 */
export const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1_000;
/**
 * A live room expires its pending join requests after ten minutes
 * (`JOIN_REQUEST_TTL_MS` in base-game-room.ts). A snapshot whose only
 * pending requests are older than that is dead too: nobody is waiting,
 * and restoring it would keep a ghost lobby alive forever because the
 * restore re-saves it with a fresh `savedAt`, resetting the TTL.
 */
const PENDING_REQUEST_TTL_MS = 10 * 60 * 1_000;

export interface PersistedRoomSnapshot {
  roomId: string;
  roomName: string;
  options: {
    targetPlayers?: number;
    creatorUserId?: string;
    reconnectionGrace?: number;
    openedAt?: number;
    countries?: Record<string, string>;
    adminOff?: string[];
  };
  state: Record<string, unknown>;
  savedAt: number;
}

/**
 * Durable lobby snapshots are enabled automatically in production when a
 * DATABASE_URL exists. Tests/development can opt in with
 * REALTIME_ROOM_PERSISTENCE=1. Live matches are never snapshotted here:
 * restoring a lobby is safe, restoring an in-progress game without its
 * simulation timers would be misleading.
 */
class RoomSnapshotStore {
  private sql: Sql | undefined;
  private initialized: Promise<boolean> | undefined;
  private disabled = false;
  /** The snapshots being restored, by the very object handed to the room. */
  private readonly inRestore = new WeakMap<object, PersistedRoomSnapshot>();

  /**
   * The snapshot this process is restoring with that state. A state sent by a
   * client is another object, whatever it contains: it is never found here.
   */
  restoring(state: unknown): PersistedRoomSnapshot | undefined {
    return state && typeof state === "object" ? this.inRestore.get(state) : undefined;
  }

  private get enabled() {
    return (
      process.env.REALTIME_ROOM_PERSISTENCE === "1" ||
      (process.env.NODE_ENV === "production" && Boolean(process.env.DATABASE_URL))
    );
  }

  private async init() {
    if (!this.enabled || this.disabled) return false;
    if (!this.initialized) {
      this.initialized = this.connect();
    }
    return this.initialized;
  }

  private async connect() {
    try {
      this.sql = postgres(process.env.DATABASE_URL as string, {
        max: 1,
        connect_timeout: 5,
        idle_timeout: 30,
        prepare: false,
      });
      await this.sql.unsafe(`
        CREATE TABLE IF NOT EXISTS ${TABLE} (
          room_id TEXT PRIMARY KEY,
          room_name TEXT NOT NULL,
          options JSONB NOT NULL,
          state JSONB NOT NULL,
          saved_at BIGINT NOT NULL
        )
      `);
      return true;
    } catch (error) {
      this.disabled = true;
      console.warn("[realtime] room snapshot persistence disabled:", error);
      return false;
    }
  }

  async save(snapshot: PersistedRoomSnapshot): Promise<boolean> {
    // Memory-only mode is intentional during development. Production must
    // never acknowledge a write that cannot survive a process restart.
    if (!this.enabled) {
      if (process.env.NODE_ENV === "production") {
        console.error(
          "[realtime] refusing durable lobby acknowledgement: DATABASE_URL is not configured",
        );
        return false;
      }
      return true;
    }
    if (!(await this.init()) || !this.sql) return false;
    try {
      await this.sql`
        INSERT INTO ${this.sql(TABLE)} (room_id, room_name, options, state, saved_at)
        VALUES (
          ${snapshot.roomId},
          ${snapshot.roomName},
          ${this.sql.json(snapshot.options as never)},
          ${this.sql.json(snapshot.state as never)},
          ${snapshot.savedAt}
        )
        ON CONFLICT (room_id) DO UPDATE SET
          room_name = EXCLUDED.room_name,
          options = EXCLUDED.options,
          state = EXCLUDED.state,
          saved_at = EXCLUDED.saved_at
      `;
      return true;
    } catch (error) {
      console.warn("[realtime] room snapshot save failed:", error);
      return false;
    }
  }

  async remove(roomId: string) {
    if (!(await this.init()) || !this.sql) return;
    try {
      await this.sql`DELETE FROM ${this.sql(TABLE)} WHERE room_id = ${roomId}`;
    } catch (error) {
      console.warn("[realtime] room snapshot delete failed:", error);
    }
  }

  async loadAll(): Promise<PersistedRoomSnapshot[]> {
    if (!this.enabled) {
      if (process.env.NODE_ENV === "production") {
        throw new Error(
          "DATABASE_URL is required for durable lobby snapshots in production",
        );
      }
      return [];
    }
    if (!(await this.init()) || !this.sql) {
      if (process.env.NODE_ENV === "production") {
        throw new Error("Unable to initialize durable lobby storage during startup");
      }
      return [];
    }
    try {
      // Two kinds of dead rows are purged before restoring:
      //   - stale lobbies/closed rooms older than a day (nobody came back);
      //   - lobbies with no seated player AND no *fresh* pending join
      //     request. They can never be started or approved, so restoring
      //     them would only recreate a ghost visible in the room list. A
      //     fresh pending request is kept: its invite link must survive,
      //     and the first human to arrive becomes the host. An expired
      //     request is not fresh, otherwise a restored ghost would re-save
      //     itself forever with a new `savedAt`.
      const now = Date.now();
      await this.sql`
        DELETE FROM ${this.sql(TABLE)}
        WHERE saved_at < ${now - SNAPSHOT_TTL_MS}
          OR (
            (state->'players' IS NULL OR state->'players' = '{}'::jsonb)
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_each(
                CASE
                  WHEN jsonb_typeof(state->'pendingPlayerRequests') = 'object'
                    THEN state->'pendingPlayerRequests'
                  ELSE '{}'::jsonb
                END
              ) AS pending(key, value)
              WHERE COALESCE((pending.value->>'requestedAt')::bigint, 0)
                > ${now - PENDING_REQUEST_TTL_MS}
            )
          )
      `;
      const rows = await this.sql<{
        room_id: string;
        room_name: string;
        options: PersistedRoomSnapshot["options"];
        state: PersistedRoomSnapshot["state"];
        saved_at: string;
      }[]>`SELECT room_id, room_name, options, state, saved_at FROM ${this.sql(TABLE)}`;
      return rows.map((row) => ({
        roomId: row.room_id,
        roomName: row.room_name,
        options: row.options,
        state: row.state,
        savedAt: Number(row.saved_at),
      }));
    } catch (error) {
      console.warn("[realtime] room snapshot load failed:", error);
      if (process.env.NODE_ENV === "production") {
        throw new Error("Unable to load durable lobby snapshots during startup", {
          cause: error,
        });
      }
      return [];
    }
  }

  async restoreSnapshot(snapshot: PersistedRoomSnapshot) {
    // Colyseus' public createRoom() always generates a new id in production
    // and takes no other one. The internal restoration path is
    // the only supported way to preserve the invite URL. Startup runs before
    // listen() accepts clients, so temporarily enabling its restore branch is
    // race-free and is reverted immediately.
    const previousDevMode = isDevMode;
    setDevMode(true);
    this.inRestore.set(snapshot.state, snapshot);
    try {
      return await matchMaker.handleCreateRoom(
        snapshot.roomName,
        {
          ...snapshot.options,
          restoreState: snapshot.state,
        },
        snapshot.roomId,
      );
    } finally {
      this.inRestore.delete(snapshot.state);
      setDevMode(previousDevMode);
    }
  }

  async restoreRooms() {
    const snapshots = await this.loadAll();
    const failures: Array<{ roomId: string; error: unknown }> = [];
    for (const snapshot of snapshots) {
      try {
        await this.restoreSnapshot(snapshot);
      } catch (error) {
        failures.push({ roomId: snapshot.roomId, error });
        console.warn(
          `[realtime] could not restore room ${snapshot.roomId}:`,
          error,
        );
      }
    }
    if (failures.length > 0 && process.env.NODE_ENV === "production") {
      throw new AggregateError(
        failures.map(({ error }) => error),
        `Unable to restore ${failures.length} durable lobby room(s) before startup`,
      );
    }
    if (snapshots.length > 0) {
      console.info(`[realtime] restored ${snapshots.length} lobby room(s)`);
    }
  }
}

export const roomSnapshotStore = new RoomSnapshotStore();
