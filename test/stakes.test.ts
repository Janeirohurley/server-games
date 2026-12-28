import assert from "assert";
import { JWT } from "@colyseus/auth";
import { CloseCode } from "colyseus";

import { getTestServer, type TestServer } from "./test-server.js";
import { readStake } from "../src/stakes/stake.js";
import type { LudoRoom } from "../src/games/ludo/ludo-room.js";
import type { TetrisRoom } from "../src/games/tetris/tetris-room.js";
import type { ChessRoom } from "../src/games/chess/chess-room.js";

process.env.REALTIME_TOKEN_SECRET =
  "test-secret-for-the-realtime-suite-0123456789";

const mintToken = (id: string) => {
  JWT.settings.secret = process.env.REALTIME_TOKEN_SECRET!;
  return JWT.sign({ sub: id, name: id, iss: "game-platform" }, { expiresIn: "1h" });
};
const tick = (ms = 80) => new Promise((resolve) => setTimeout(resolve, ms));

type Call = Record<string, any>;

describe("stakes", () => {
  let colyseus: TestServer;
  const realFetch = globalThis.fetch;
  /** What the platform was asked to do with the stakes, and the results. */
  let stakes: Call[] = [];
  let reports: Call[] = [];
  let answer: (body: Call) => { status: number; body: unknown } | undefined;

  before(async () => (colyseus = await getTestServer()));
  beforeEach(async () => {
    await colyseus.cleanup();
    stakes = [];
    reports = [];
    answer = () => undefined;
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input?.url ?? input);
      if (!url.includes("/api/internal/") && !url.includes("/api/profile/")) {
        return realFetch(input, init);
      }
      const body = JSON.parse(init.body) as Call;
      if (url.endsWith("/match-stakes")) stakes.push(body);
      if (url.endsWith("/match-results")) reports.push(body);
      const custom = answer(body);
      return Response.json(custom?.body ?? {}, { status: custom?.status ?? 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const ask = { requestId: "request-1234", agreed: "" };

  /** A table with a stake, everyone seated. */
  async function table<R = LudoRoom>(
    game: string,
    names: string[],
    stake: { amount: number; split: number[] },
  ) {
    const room = (await colyseus.createRoom(game, {
      targetPlayers: names.length,
    })) as unknown as LudoRoom;
    room.startCountdownMs = 0;
    const clients = [
      await colyseus.connectTo(room, { token: await mintToken(names[0]) }),
    ];
    clients[0].send("updateLobbySettings", { stake });
    await tick();
    for (const name of names.slice(1)) {
      const client = await colyseus.connectTo(room, {
        token: await mintToken(name),
      });
      client.send("requestJoinAsPlayer", {
        requestId: `request-${name}-1`,
        agreed: `${stake.amount}:${stake.split.join(",")}`,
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

  it("only takes stakes a table can play", () => {
    assert.deepStrictEqual(readStake({ amount: 50, split: [70, 30] }, 2), {
      amount: 50,
      split: [70, 30],
    });
    for (const wrong of [
      { amount: 5, split: [100] },
      { amount: 50, split: [70, 20] },
      { amount: 50, split: [50, 30, 20] },
      { amount: 50.5, split: [100] },
      { amount: 50, split: [0, 100] },
      { amount: "50", split: [100] },
      null,
    ]) {
      assert.strictEqual(readStake(wrong, 2), undefined);
    }
  });

  it("nobody asks for a seat without having agreed to the stake, then it is frozen", async () => {
    const room = (await colyseus.createRoom("ludo", {
      targetPlayers: 2,
    })) as LudoRoom;
    const host = await colyseus.connectTo(room, { token: await mintToken("a") });
    host.send("updateLobbySettings", { stake: { amount: 50, split: [70, 30] } });
    await tick();
    assert.strictEqual(room.metadata?.stake, 50);

    const guest = await colyseus.connectTo(room, { token: await mintToken("b") });
    await tick();
    assert.ok(room.state.spectators.has("b"));
    assert.strictEqual(room.state.pendingPlayerRequests.size, 0);
    guest.send("requestJoinAsPlayer", { ...ask, agreed: "50:100" });
    await tick();
    assert.strictEqual(room.state.pendingPlayerRequests.size, 0);
    guest.send("requestJoinAsPlayer", { ...ask, agreed: "50:70,30" });
    await tick();
    assert.strictEqual(room.state.pendingPlayerRequests.size, 1);

    host.send("updateLobbySettings", { stake: { amount: 5_000, split: [100] } });
    await tick();
    assert.strictEqual(room.state.stake.amount, 50);
    assert.strictEqual(stakes.length, 0, "nobody pays while the table waits");
  });

  it("everyone pays at the start; no start when one cannot", async () => {
    const { room, clients } = await table<ChessRoom>("chess", ["a", "b"], {
      amount: 100,
      split: [100],
    });
    const refused: Call[] = [];
    clients[1].onMessage("startRefused", (m: Call) => refused.push(m));
    answer = () => ({
      status: 409,
      body: { error: { code: "insufficient_funds", details: { userId: "b" } } },
    });
    await start(clients);
    assert.strictEqual(room.state.phase, "ready");
    assert.deepStrictEqual(refused, [
      { reason: "no-tokens", userId: "b", name: "b" },
    ]);

    answer = () => undefined;
    await start(clients);
    assert.strictEqual(room.state.phase, "playing");
    assert.strictEqual(room.state.stake.pot, 200);
    assert.deepStrictEqual(stakes[1].userIds, ["a", "b"]);

    // The leaver loses the stake: no place, whatever the split.
    answer = () => ({
      status: 200,
      body: { payouts: [{ userId: "a", amountMinor: 200 }] },
    });
    await clients[1].leave(true);
    await tick();
    assert.deepStrictEqual(places(), { a: 1, b: undefined });
    assert.strictEqual(room.state.stake.payouts.get("a"), 200);
    assert.strictEqual(stakes.length, 2, "nothing to give back");
  });

  it("gives the stakes back when someone leaves while they are paid", async () => {
    const { room, clients } = await table("ludo", ["a", "b"], {
      amount: 100,
      split: [100],
    });
    let release = () => {};
    const paying = new Promise<void>((resolve) => (release = resolve));
    const stub = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      const response = await stub(input, init);
      if (String(init?.body).includes('"fund"')) await paying;
      return response;
    }) as typeof fetch;
    await start(clients);
    await clients[1].leave(true);
    await tick();
    release();
    await tick();
    assert.strictEqual(room.state.phase, "waiting");
    assert.deepStrictEqual(
      stakes.map(({ action }) => action),
      ["fund", "refund"],
    );
  });

  it("Ludo goes on until every share is won, and a ranked player may leave", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c", "d"], {
      amount: 100,
      split: [70, 30],
    });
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

  it("without a stake, Ludo still ends with the first arrival", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c"], {
      amount: 0,
      split: [100],
    });
    await start(clients);
    await finish(room, clients[0], "a");
    assert.strictEqual(room.state.phase, "finished");
    assert.strictEqual(stakes.length, 0);
  });

  it("a newcomer pays to take over a seat, or does not sit", async () => {
    const { room, clients } = await table("ludo", ["a", "b", "c"], {
      amount: 100,
      split: [100],
    });
    await start(clients);
    await clients[2].leave(true);
    const dora = await colyseus.connectTo(room, { token: await mintToken("d") });
    const sit = async (requestId: string) => {
      dora.send("requestJoinAsPlayer", { requestId, agreed: "100:100" });
      await tick();
      clients[0].send("approveJoin", { userId: "d" });
      await tick();
    };
    answer = ({ action }) =>
      action === "fund"
        ? {
            status: 409,
            body: { error: { code: "insufficient_funds", details: { userId: "d" } } },
          }
        : undefined;
    await sit("request-d-1");
    assert.ok(!room.state.players.has("d"));
    answer = () => undefined;
    await sit("request-d-2");
    assert.ok(room.state.players.has("d"));
    assert.strictEqual(room.state.stake.pot, 400);
    assert.deepStrictEqual(stakes[stakes.length - 1].userIds, ["d"]);
  });

  it("the host closing a running match leaves the stakes to the others", async () => {
    const { clients } = await table("ludo", ["a", "b", "c"], {
      amount: 100,
      split: [100],
    });
    await start(clients);
    clients[0].send("closeRoom");
    await tick();
    assert.deepStrictEqual(places(), { a: undefined, b: 1, c: 1 });
    assert.ok(!stakes.some(({ action }) => action === "refund"));
  });

  it("a server shutting down mid-match gives the stakes back", async () => {
    const { room, clients } = await table("ludo", ["a", "b"], {
      amount: 100,
      split: [100],
    });
    await start(clients);
    await room.disconnect(CloseCode.SERVER_SHUTDOWN);
    await tick();
    assert.strictEqual(clients.length, 2);
    assert.strictEqual(reports.length, 0);
    assert.strictEqual(stakes[stakes.length - 1].action, "refund");
  });

  it("Tetris ranks everyone, except who left", async () => {
    const { room, clients } = await table<TetrisRoom>("tetris", ["a", "b", "c"], {
      amount: 100,
      split: [70, 30],
    });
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
