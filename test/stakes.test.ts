import assert from "assert";
import { JWT } from "@colyseus/auth";

import { getTestServer, type TestServer } from "./test-server.js";
import type { LudoRoom } from "../src/games/ludo/ludo-room.js";
import type { TetrisRoom } from "../src/games/tetris/tetris-room.js";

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

describe("the places, free games and shared pots", () => {
  let colyseus: TestServer;
  const realFetch = globalThis.fetch;
  /** What the site was told. */
  let told: Call[] = [];
  let reports: Call[] = [];

  before(async () => (colyseus = await getTestServer()));
  beforeEach(async () => {
    await colyseus.cleanup();
    told = [];
    reports = [];
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input?.url ?? input);
      if (!url.includes("/api/internal/") && !url.includes("/api/profile/")) {
        return realFetch(input, init);
      }
      const body = JSON.parse(init.body) as Call;
      told.push(body);
      if (url.endsWith("/match-results")) reports.push(body);
      return Response.json(body.action === "open" ? { rakeBps: 0, returnSeconds: 30 } : {});
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Everyone seated; with shares, each paid 100 points. */
  async function table<R = LudoRoom>(
    game: string,
    names: string[],
    split?: number[],
  ) {
    const room = (await colyseus.createRoom(game, {
      targetPlayers: names.length,
      ...(split && { entry: { amount: 100, split, unit: "points" } }),
    })) as unknown as LudoRoom;
    room.startCountdownMs = 0;
    const clients = [
      await colyseus.connectTo(room, { token: await mintToken(names[0]) }),
    ];
    for (const name of names.slice(1)) {
      const client = await colyseus.connectTo(room, {
        token: await mintToken(name),
      });
      client.send("requestJoinAsPlayer", {
        requestId: `request-${name}-1`,
        agreed: `100:${split}`,
      });
      await tick();
      clients[0].send("approveJoin", { userId: name });
      await tick();
      clients.push(client);
    }
    return { room: room as unknown as R, clients };
  }
  const start = async (clients: { send: (type: string) => unknown }[]) => {
    clients[0].send("startGame");
    await tick(150);
  };
  const places = () =>
    Object.fromEntries(
      reports[0].participants.map((p: Call) => [p.userId, p.place]),
    );
  /** One pawn away from home, a one rolled. */
  const finish = async (
    room: LudoRoom,
    client: { send: (type: string, message: unknown) => unknown },
    userId: string,
  ) => {
    const player = room.state.players.get(userId)!;
    player.pieces.forEach((piece, i) => (piece.position = i === 0 ? 56 : 57));
    player.finished = 3;
    room.state.currentTurn = userId;
    room.state.diceValue = 1;
    client.send("movePiece", { pieceIndex: 0 });
    await tick();
  };

  it("there is no other money than the points, whatever a client sends", async () => {
    const { room, clients } = await table("ludo", ["a", "b"]);
    clients[0].send("updateLobbySettings", { stake: { amount: 50, split: [100] } });
    await tick();
    assert.strictEqual(room.state.stake.amount, 0);
    await start(clients);
    assert.strictEqual(room.state.phase, "playing");
    // « resolve » is about the bots, every start asks for it.
    assert.ok(told.every(({ action }) => action === "resolve"), "nobody pays");
    await assert.rejects(
      colyseus.createRoom("ludo", {
        targetPlayers: 2,
        entry: { amount: 100, split: [100], unit: "tokens" },
      }),
      /price/,
    );
  });

  it("Ludo goes on until every share is won, and a ranked player may leave", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c", "d"], [70, 30]);
    await start(clients);
    await finish(room, clients[0], "a");
    assert.strictEqual(room.state.phase, "playing");
    assert.strictEqual(room.state.winnerUserId, "a");
    assert.notStrictEqual(room.state.currentTurn, "a");

    await clients[0].leave(true);
    await tick();
    assert.strictEqual(room.state.hostUserId, "b");
    assert.strictEqual(room.metadata?.players, 4, "no seat to take over");

    await finish(room, clients[2], "c");
    assert.strictEqual(room.state.phase, "finished");
    assert.deepStrictEqual(places(), { a: 1, b: 3, c: 2, d: 3 });
    assert.deepStrictEqual(
      reports[0].participants.map((p: Call) => p.outcome),
      ["win", "loss", "loss", "loss"],
    );
  });

  it("a free Ludo ends with the first arrival", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c"]);
    await start(clients);
    await finish(room, clients[0], "a");
    assert.strictEqual(room.state.phase, "finished");
  });

  it("the host closing a running match loses, the others are even", async () => {
    const { clients } = await table("ludo", ["a", "b", "c"]);
    await start(clients);
    clients[0].send("closeRoom");
    await tick();
    assert.deepStrictEqual(places(), { a: undefined, b: 1, c: 1 });
  });

  it("Tetris ranks everyone, except who left", async () => {
    const { room, clients } = await table<TetrisRoom>("tetris", ["a", "b", "c"], [70, 30]);
    await start(clients);
    await clients[2].leave(true);
    await tick();
    assert.strictEqual(room.state.phase, "playing");
    await clients[1].leave(true);
    await tick();
    assert.strictEqual(room.state.phase, "finished");
    assert.deepStrictEqual(places(), { a: 1, b: undefined, c: undefined });
  });
});
