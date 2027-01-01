import assert from "assert";
import { JWT } from "@colyseus/auth";
import { CloseCode } from "colyseus";

import { getTestServer, type TestServer } from "./test-server.js";
import { checkPaidTables } from "../src/paid/check.js";
import type { LudoRoom } from "../src/games/ludo/ludo-room.js";

process.env.REALTIME_TOKEN_SECRET =
  "test-secret-for-the-realtime-suite-0123456789";
// Never the real base: results wait in memory here.
delete process.env.DATABASE_URL;

const mintToken = (id: string) => {
  JWT.settings.secret = process.env.REALTIME_TOKEN_SECRET!;
  return JWT.sign({ sub: id, name: id, iss: "game-platform" }, { expiresIn: "1h" });
};
const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));
type Call = Record<string, any>;

describe("paid matches", () => {
  let colyseus: TestServer;
  const realFetch = globalThis.fetch;
  /** What the site was told, results included. */
  let told: Call[] = [];
  let answer: (body: Call) => { status: number; body: unknown } | undefined;
  const actions = () => told.map(({ action, participants }) => (participants ? "result" : action));
  const no = (reason: string, status = 403) => ({
    status,
    body: { error: { code: "forbidden", details: { reason } } },
  });

  before(async () => (colyseus = await getTestServer()));
  beforeEach(async () => {
    await colyseus.cleanup();
    told = [];
    answer = () => undefined;
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input?.url ?? input);
      if (!url.includes("/api/internal/") && !url.includes("/api/profile/")) {
        return realFetch(input, init);
      }
      const body = JSON.parse(init.body) as Call;
      const paid = url.endsWith("/paid-matches") || url.endsWith("/match-results");
      if (paid) told.push(body);
      const custom = paid ? answer(body) : undefined;
      const usual = body.action === "open" ? { rakeBps: 0, returnSeconds: 1 } : {};
      return Response.json(custom?.body ?? usual, { status: custom?.status ?? 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const entry = { amount: 100, split: [100], unit: "points" };

  async function table(game: string, names: string[], over: Call = {}) {
    const room = (await colyseus.createRoom(game, {
      targetPlayers: names.length,
      reconnectionGrace: 120,
      entry: { ...entry, ...over },
    })) as unknown as LudoRoom;
    room.startCountdownMs = 0;
    const clients = [await colyseus.connectTo(room, { token: await mintToken(names[0]) })];
    for (const name of names.slice(1)) {
      const client = await colyseus.connectTo(room, { token: await mintToken(name) });
      await sit(room, clients[0], client, name);
      clients.push(client);
    }
    return { room, clients };
  }
  async function sit(room: LudoRoom, host: any, client: any, name: string, agreed?: string) {
    const { amount, split } = room.state.stake;
    client.send("requestJoinAsPlayer", {
      requestId: `request-${name}-${told.length}`,
      agreed: agreed ?? `${amount}:${[...split].join(",")}`,
    });
    await tick();
    host.send("approveJoin", { userId: name });
    await tick();
  }
  const start = async (clients: any[]) => {
    clients[0].send("startGame");
    await tick(150);
  };
  const drop = (client: any) => client.connection.transport.ws.terminate?.() ?? client.connection.close(4_010);
  const result = () => {
    const report = told.find(({ participants }) => participants)!;
    return Object.fromEntries(report.participants.map((p: Call) => [p.userId, [p.outcome, p.place]]));
  };

  it("each pays when sitting down, nothing moves at the start", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c"]);
    assert.deepStrictEqual(actions(), ["open", "enter", "enter"]);
    assert.strictEqual(room.state.stake.pot, 300);
    assert.strictEqual(room.state.stake.returnSeconds, 1, "the site chose it, not the creator");
    assert.strictEqual(room.metadata?.unit, "points");

    await clients[2].leave(true);
    await tick();
    assert.strictEqual(room.state.stake.pot, 200);
    const back = await colyseus.connectTo(room, { token: await mintToken("c") });
    await sit(room, clients[0], back, "c");
    const seats = told.filter(({ userId }) => userId === "c").map(({ seatId }) => seatId);
    assert.notStrictEqual(seats[0], seats[1], "a new seat, a new payment");
    assert.strictEqual(told.find(({ action }) => action === "leave")!.seatId, seats[0]);

    await start(clients);
    assert.strictEqual(room.state.phase, "playing");
    const started = told[told.length - 1];
    assert.strictEqual(started.action, "start");
    assert.strictEqual(started.seatIds.length, 3);
    assert.ok(started.seatIds.includes(seats[1]));

    // Leaving now keeps the entry in the pot; the last one there wins.
    await clients[1].leave(true);
    await tick();
    assert.strictEqual(room.state.phase, "playing");
    await back.leave(true);
    await tick();
    assert.deepStrictEqual(result(), { a: ["win", 1], b: ["loss", undefined], c: ["loss", undefined] });
    assert.ok(!actions().includes("void"));
  });

  it("the site refuses: no table, no seat, and why", async () => {
    answer = ({ action }) => (action === "open" ? no("closed") : undefined);
    await assert.rejects(table("ludo", ["a"]), /closed/);
    await assert.rejects(
      colyseus.createRoom("ludo", { targetPlayers: 2, bots: 1, entry }) as Promise<unknown>,
    );
    await assert.rejects(
      colyseus.createRoom("ludo", { targetPlayers: 2, entry: { ...entry, amount: 10.5 } }) as Promise<unknown>,
    );

    answer = () => undefined;
    const { room, clients } = await table("ludo", ["a"], {});
    room.state.targetPlayers = 3;
    const b = await colyseus.connectTo(room, { token: await mintToken("b") });
    const refused: Call[] = [];
    b.onMessage("joinRequestRejected", (message: Call) => refused.push(message));
    for (const type of ["joinRequestRegistered", "joinRequestApproved", "joinRequested"]) b.onMessage(type, () => {});
    await sit(room, clients[0], b, "b", "10:100");
    answer = ({ action }) =>
      action === "enter"
        ? { status: 409, body: { error: { code: "insufficient_funds" } } }
        : undefined;
    await sit(room, clients[0], b, "b");
    answer = ({ action }) => (action === "enter" ? no("other-match") : undefined);
    await sit(room, clients[0], b, "b");
    assert.deepStrictEqual(refused.map(({ reason }) => reason), ["stake-changed", "no-points", "other-match"]);
    assert.ok(!room.state.players.has("b"));
    assert.strictEqual(room.state.stake.pot, 100);

    // Nothing of a paid table can be changed afterwards.
    clients[0].send("updateLobbySettings", { targetPlayers: 2, stake: { amount: 10, split: [100] } });
    await tick();
    assert.strictEqual(room.state.targetPlayers, 3);
    assert.strictEqual(room.state.stake.amount, 100);
  });

  it("closing before the start gives back; after, closing is leaving", async () => {
    const one = await table("ludo", ["a", "b"]);
    one.clients[0].send("closeRoom");
    await tick();
    assert.strictEqual(told[told.length - 1].action, "void");
    assert.strictEqual(told[told.length - 1].reason, "closed");
    assert.strictEqual(one.room.state.stake.refunded, "closed");

    told = [];
    const two = await table("ludo", ["a", "b", "c"]);
    await start(two.clients);
    two.clients[0].send("closeRoom");
    await tick();
    assert.strictEqual(two.room.state.phase, "playing");
    assert.ok(!two.room.state.players.has("a"));
    assert.ok(!actions().includes("void"));
  });

  it("a creator who leaves an empty table closes it", async () => {
    const { room, clients } = await table("ludo", ["a"], {});
    const watcher = await colyseus.connectTo(room, { token: await mintToken("w"), mode: "watch" });
    await clients[0].leave(true);
    await tick();
    assert.strictEqual(room.isClosed, true);
    assert.ok(actions().includes("void"));
    await watcher.leave(true);
  });

  for (const game of ["ludo", "chess", "checkers", "rally", "tetris", "ikibuguzo"]) {
    for (const lost of [false, true]) {
      it(`${game}: a player excluded by the site, ${lost ? "connection lost" : "at the table"}, leaves and cannot return`, async () => {
        const out = `out-${game}-${lost}`;
        const { room, clients } = await table(game, ["a", out]);
        if (game === "ikibuguzo") clients[1].send("acceptRules", { rules: (room.state as any).rules });
        await start(clients);
        assert.strictEqual(room.state.phase, "playing");
        clients[1].reconnection.enabled = false;
        if (lost) drop(clients[1]);
        await tick();
        const post = (secret: string) =>
          colyseus.http.post("/api/admin/remove-player", {
            body: { userId: out },
            headers: { "x-realtime-token-secret": secret },
          });
        await assert.rejects(post("wrong") as Promise<unknown>);
        assert.ok(room.state.players.has(out));
        await post(process.env.REALTIME_TOKEN_SECRET!);
        await tick();
        assert.strictEqual(room.state.phase, "finished");
        assert.deepStrictEqual(result(), { a: ["win", 1], [out]: ["loss", undefined] });
        await assert.rejects(colyseus.connectTo(room, { token: await mintToken(out) }));
        // Once is enough, and nobody else is touched.
        await post(process.env.REALTIME_TOKEN_SECRET!);
        await tick(1_100);
        assert.strictEqual(told.filter(({ participants }) => participants).length, 1);
        assert.ok(room.state.players.get("a")!.connected);
      });
    }
  }

  it("a removed player waiting for the start is told, gets the seat back, and may return once forgiven", async () => {
    const { room, clients } = await table("ludo", ["a", "waiting", "b"]);
    const post = (body: object) =>
      colyseus.http.post("/api/admin/remove-player", {
        body,
        headers: { "x-realtime-token-secret": process.env.REALTIME_TOKEN_SECRET! },
      });
    let closed = 0;
    clients[1].onMessage("accountClosed", () => closed++);
    await post({ userId: "waiting" });
    await tick();
    assert.strictEqual(closed, 1);
    assert.ok(!room.state.players.has("waiting"));
    assert.strictEqual(actions().filter((action) => action === "leave").length, 1);
    assert.strictEqual(room.state.stake.pot, 200);

    const watch = async () => colyseus.connectTo(room, { token: await mintToken("waiting"), mode: "watch" });
    await assert.rejects(watch());
    await post({ userId: "waiting", back: true });
    await (await watch()).leave(true);
  });

  for (const game of ["ludo", "chess", "checkers", "rally", "tetris"]) {
    it(`${game}: a lost connection keeps the seat, then counts as leaving`, async () => {
      const { room, clients } = await table(game, ["a", "b"]);
      await start(clients);
      clients[1].reconnection.enabled = false;
      drop(clients[1]);
      await tick(300);
      assert.strictEqual(room.state.phase, "playing");
      assert.ok(room.state.players.has("b"), "the seat is kept");
      await tick(1_000);
      assert.strictEqual(room.state.phase, "finished");
      assert.deepStrictEqual(result(), { a: ["win", 1], b: ["loss", undefined] });
    });

    it(`${game}: everybody offline, nobody back: given back`, async () => {
      const { room, clients } = await table(game, ["a", "b"]);
      await start(clients);
      for (const client of clients) client.reconnection.enabled = false;
      drop(clients[1]);
      await tick(250);
      drop(clients[0]);
      await tick(1_500);
      assert.ok(room.state.players);
      assert.ok(!actions().includes("result"), actions().join());
      assert.deepStrictEqual(
        told.filter(({ action }) => action === "void").map(({ reason }) => reason),
        ["abandoned"],
      );
    });

    it(`${game}: the server stops in the middle: nobody has won`, async () => {
      const { room, clients } = await table(game, ["a", "b"]);
      await start(clients);
      await room.disconnect(CloseCode.SERVER_SHUTDOWN);
      await tick();
      assert.ok(!actions().includes("result"), actions().join());
      assert.strictEqual(told[told.length - 1].action, "void");
      assert.strictEqual(told[told.length - 1].reason, "outage");
    });
  }

  it("everybody offline, one comes back in time: they win", async () => {
    const { room, clients } = await table("chess", ["a", "b"]);
    await start(clients);
    for (const client of clients) client.reconnection.enabled = false;
    drop(clients[1]);
    await tick(600);
    drop(clients[0]);
    await tick(600);
    assert.ok(!actions().includes("result"));
    const back = await colyseus.connectTo(room, { token: await mintToken("a") });
    await tick(200);
    assert.deepStrictEqual(result(), { a: ["win", 1], b: ["loss", undefined] });
    await back.leave(true);
  });

  it("a second cut gets its own full time", async () => {
    const { room, clients } = await table("ludo", ["a", "b"]);
    await start(clients);
    clients[1].reconnection.enabled = false;
    drop(clients[1]);
    await tick(500);
    const back = await colyseus.connectTo(room, { token: await mintToken("b") });
    back.reconnection.enabled = false;
    drop(back);
    // The time of the first cut is over, not the one of the second.
    await tick(700);
    assert.strictEqual(room.state.phase, "playing");
    assert.ok(room.state.players.has("b"));
    await tick(600);
    assert.strictEqual(room.state.phase, "finished");
  });

  it("nobody takes over a seat in a running paid match", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c"]);
    await start(clients);
    await clients[2].leave(true);
    await tick();
    await assert.rejects(colyseus.connectTo(room, { token: await mintToken("d") }));
    await assert.rejects(colyseus.connectTo(room, { token: await mintToken("c") }));
  });

  it("a result is sent again until the site settles it", async () => {
    const { room, clients } = await table("chess", ["a", "b"]);
    await start(clients);
    answer = ({ participants }) => (participants ? { status: 502, body: {} } : undefined);
    await clients[1].leave(true);
    await tick(1_700);
    assert.strictEqual(actions().filter((action) => action === "result").length, 3);

    // Still counted as alive, so that nothing is given back meanwhile.
    told = [];
    await checkPaidTables();
    assert.deepStrictEqual(actions(), ["result", "check"]);
    assert.ok(told[1].rooms.some((live: Call) => live.roomId === room.roomId));

    answer = ({ participants }) =>
      participants ? { status: 200, body: { payouts: [{ userId: "a", amountMinor: 200 }] } } : undefined;
    told = [];
    await checkPaidTables();
    assert.strictEqual(room.state.stake.payouts.get("a"), 200);
    assert.deepStrictEqual(told[1].rooms, []);
  });

  it("the check closes a table whose entries are gone", async () => {
    const { room } = await table("ludo", ["a", "b"]);
    answer = ({ action }) =>
      action === "check" ? { status: 200, body: { close: [room.roomId] } } : undefined;
    await checkPaidTables();
    await tick();
    assert.strictEqual(room.isClosed, true);
    assert.strictEqual(room.state.stake.refunded, "closed");
  });

  it("the site gone silent while paying: no seat, and the entry goes back", async () => {
    const { room, clients } = await table("ludo", ["a"], {});
    room.state.targetPlayers = 2;
    const b = await colyseus.connectTo(room, { token: await mintToken("b") });
    answer = ({ action }) => (action === "enter" ? { status: 500, body: {} } : undefined);
    await sit(room, clients[0], b, "b");
    await tick(1_700);
    assert.ok(!room.state.players.has("b"));
    const tries = told.filter(({ action }) => action === "enter");
    assert.strictEqual(tries.length, 3);
    assert.strictEqual(new Set(tries.map(({ seatId }) => seatId)).size, 1, "the same seat each time");
    assert.strictEqual(told[told.length - 1].action, "leave");
    assert.strictEqual(told[told.length - 1].seatId, tries[0].seatId);
  });
});
