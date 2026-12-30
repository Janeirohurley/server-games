import assert from "assert";
import { JWT } from "@colyseus/auth";

import { getTestServer, type TestServer } from "./test-server.js";
import { checkPaidTables } from "../src/paid/check.js";
import { forgetLiveRooms } from "../src/rooms/public-list.js";
import {
  roomSnapshotStore,
  type PersistedRoomSnapshot,
} from "../src/rooms/room-snapshot-store.js";
import type { LudoRoom } from "../src/games/ludo/ludo-room.js";

const SECRET = "test-secret-for-the-realtime-suite-0123456789";
process.env.REALTIME_TOKEN_SECRET = SECRET;
delete process.env.DATABASE_URL;

const mint = (id: string, more = {}) => {
  JWT.settings.secret = SECRET;
  return JWT.sign({ sub: id, name: id, iss: "game-platform", ...more }, { expiresIn: "1h" });
};
const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
type Row = Record<string, any>;

describe("the public list of the tables", () => {
  let colyseus: TestServer;
  let open = true;
  const realFetch = globalThis.fetch;

  before(async () => (colyseus = await getTestServer()));
  beforeEach(async () => {
    await colyseus.cleanup();
    forgetLiveRooms();
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input?.url ?? input);
      if (!url.includes("/api/internal/") && !url.includes("/api/profile/")) {
        return realFetch(input, init);
      }
      const { action } = JSON.parse(init.body);
      return Response.json(
        action === "open" ? { rakeBps: 500, returnSeconds: 30 } : action === "check" ? { close: [], open } : {},
      );
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const ask = async (path: string, headers = {}) => {
    forgetLiveRooms();
    return (await colyseus.http.get(path, { headers })).data as Row;
  };
  const list = async (path = "/api/rooms"): Promise<Row[]> => (await ask(path)).rooms;
  const seat = async (userId: string) =>
    (await ask(`/api/admin/seat?userId=${userId}`, { "x-realtime-token-secret": SECRET })).seat;

  async function table(game: string, host: string, options = {}, claims = {}) {
    const room = (await colyseus.createRoom(game, { targetPlayers: 2, ...options })) as unknown as LudoRoom;
    room.startCountdownMs = 0;
    const client = await colyseus.connectTo(room, { token: await mint(host, claims) });
    await tick();
    return { room, client };
  }
  async function sit(room: LudoRoom, host: any, name: string) {
    const client = await colyseus.connectTo(room, { token: await mint(name) });
    if (room.state.stake.amount) {
      client.send("requestJoinAsPlayer", {
        requestId: `r-${name}`,
        agreed: `${room.state.stake.amount}:${[...room.state.stake.split].join(",")}`,
      });
    }
    await tick();
    host.send("approveJoin", { userId: name });
    await tick();
    return client;
  }

  it("gives every game at once, with the hours, and nobody's id", async () => {
    const before = Date.now();
    const ludo = await table("ludo", "id-of-the-host", {}, { gamerTag: "Aline", country: "BI", avatarUrl: "/a.png" });
    await table("chess", "id-of-another", {}, { gamerTag: "Kevin", country: "not a country" });

    const answer = await ask("/api/rooms");
    assert.ok(answer.now >= before && answer.now <= Date.now());
    assert.deepStrictEqual(answer.rooms.map((r: Row) => r.metadata.gameId).sort(), ["chess", "ludo"]);
    const one = answer.rooms.find((r: Row) => r.metadata.gameId === "ludo").metadata;
    assert.deepStrictEqual(
      [one.hostName, one.hostAvatar, one.hostCountry, one.startedAt],
      ["Aline", "/a.png", "BI", 0],
    );
    assert.ok(one.openedAt >= before && one.openedAt <= Date.now());
    assert.strictEqual(answer.rooms.find((r: Row) => r.metadata.gameId === "chess").metadata.hostCountry, "");

    await sit(ludo.room, ludo.client, "id-of-a-guest");
    const watcher = await colyseus.connectTo(ludo.room, { token: await mint("id-of-a-watcher"), mode: "watch" });
    ludo.client.send("startGame");
    await tick(150);
    const all = JSON.stringify(await ask("/api/rooms"));
    assert.ok(!/id-of-|playerIds|spectatorIds|away/.test(all), all);
    const [playing] = await list("/api/rooms/ludo");
    assert.strictEqual(playing.metadata.phase, "playing");
    assert.strictEqual(playing.metadata.spectators, 1);
    assert.ok(playing.metadata.startedAt >= playing.metadata.openedAt);
    assert.strictEqual((await list("/api/rooms/tetris")).length, 0);
    await watcher.leave(true);
  });

  it("hides the prices while the paid matches are closed", async () => {
    open = true;
    await checkPaidTables();
    const { room } = await table("ludo", "a", { entry: { amount: 100, split: [100], unit: "points" } });
    let [row] = await list();
    assert.deepStrictEqual([row.metadata.stake, row.metadata.unit, row.metadata.rakeBps], [100, "points", 500]);

    open = false;
    await checkPaidTables();
    [row] = await list();
    assert.deepStrictEqual([row.metadata.stake, row.metadata.unit, row.metadata.rakeBps], [0, "hidden", 0]);
    assert.strictEqual(room.state.stake.amount, 100, "the table itself does not change");
  });

  it("nobody left, or closed: not in the list", async () => {
    const { client } = await table("ludo", "a");
    assert.strictEqual((await list()).length, 1);
    client.send("closeRoom");
    await tick();
    assert.strictEqual((await list()).length, 0);
  });

  it("knows where a player sits, and for how long after a cut", async () => {
    await assert.rejects(ask("/api/admin/seat?userId=a"));
    const { room, client } = await table("ludo", "a", { entry: { amount: 100, split: [100], unit: "points" } });
    const b = await sit(room, client, "b");
    assert.strictEqual((await seat("b")).roomId, room.roomId);
    assert.strictEqual((await seat("b")).leftMs, null);
    assert.strictEqual(await seat("somebody"), null);

    client.send("startGame");
    await tick(150);
    b.reconnection.enabled = false;
    b.connection.close(4_010);
    await tick(150);
    const { leftMs, hostName, players, gameId } = await seat("b");
    assert.ok(leftMs > 25_000 && leftMs <= 30_000, String(leftMs));
    assert.deepStrictEqual([hostName, players, gameId], ["a", 2, "ludo"]);

    const back = await colyseus.connectTo(room, { token: await mint("b") });
    await tick();
    assert.strictEqual((await seat("b")).leftMs, null);
    await back.leave(true);
    await tick();
    assert.strictEqual(await seat("b"), null, "the seat is given up");
  });

  it("keeps the hour of opening and the country after a restart", async () => {
    const saves: PersistedRoomSnapshot[] = [];
    const { save, remove } = roomSnapshotStore;
    roomSnapshotStore.save = async (snapshot) => (saves.push(JSON.parse(JSON.stringify(snapshot))), true);
    roomSnapshotStore.remove = async () => {};
    try {
      await table("ludo", "a", {}, { country: "BI" });
      const saved = saves[saves.length - 1];
      const hour = saved.options.openedAt! - 3_600_000;
      await colyseus.cleanup();
      await roomSnapshotStore.restoreSnapshot({ ...saved, options: { ...saved.options, openedAt: hour } });
      const [row] = await list();
      assert.strictEqual(row.roomId, saved.roomId);
      assert.strictEqual(row.metadata.openedAt, hour);
      assert.strictEqual(row.metadata.hostCountry, "BI");
    } finally {
      Object.assign(roomSnapshotStore, { save, remove });
    }
  });
});
