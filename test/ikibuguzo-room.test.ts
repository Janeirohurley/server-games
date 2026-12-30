import assert from "assert";
import { JWT } from "@colyseus/auth";

import { movesOf, play, startPits, USUAL_RULES, type Side } from "../src/games/ikibuguzo/engine.js";
import type { IkibuguzoRoom } from "../src/games/ikibuguzo/ikibuguzo-room.js";
import { getTestServer, type TestServer } from "./test-server.js";

process.env.REALTIME_TOKEN_SECRET =
  "test-secret-for-the-realtime-suite-0123456789";

async function mintToken(userId: string, name: string): Promise<string> {
  JWT.settings.secret = process.env.REALTIME_TOKEN_SECRET!;
  return JWT.sign({ sub: userId, name, iss: "game-platform" }, { expiresIn: "1h" });
}

const tick = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));
/** An arrangement nobody else has: 17 + 15 pebbles. */
const SECRET = [17, 15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

/** So much time goes by for the room, at once. */
const pass = (room: IkibuguzoRoom, ms: number) => {
  room.clock.currentTime -= ms;
  room.clock.tick();
};

describe("IkibuguzoRoom", () => {
  let colyseus: TestServer;

  before(async () => (colyseus = await getTestServer()));
  beforeEach(async () => {
    await colyseus.cleanup();
  });

  async function seatTwo(settings: Record<string, unknown> = {}) {
    const room = (await colyseus.createRoom("ikibuguzo", {
      targetPlayers: 2,
    })) as unknown as IkibuguzoRoom;
    room.startCountdownMs = 0;
    const join = async (id: string, mode = "play") =>
      colyseus.connectTo(room, { token: await mintToken(id, id), mode });
    const a = await join("user-a");
    a.send("updateLobbySettings", settings);
    const b = await join("user-b");
    a.send("approveJoin", { userId: "user-b" });
    await tick();
    return { room, a, b, join };
  }

  async function started(settings: Record<string, unknown> = {}) {
    const seated = await seatTwo(settings);
    const { room, a, b } = seated;
    b.send("acceptRules", { rules: room.state.rules });
    await tick();
    a.send("startGame", {});
    await tick();
    const clients = [a, b] as const;
    /** The client that plays now. */
    const playing = () => clients[room.state.currentTurn === "user-a" ? 0 : 1];
    const waiting = () => clients[room.state.currentTurn === "user-a" ? 1 : 0];
    return { ...seated, playing, waiting };
  }

  const firstMove = (room: IkibuguzoRoom) => {
    const board = JSON.parse(room.state.board);
    const side = room.state.turnSide as Side;
    return movesOf(board[side], USUAL_RULES)[0];
  };

  it("starts only once the other player has accepted these very rules", async () => {
    const { room, a, b } = await seatTwo({ temps: 30 });
    assert.deepStrictEqual(JSON.parse(room.state.rules), {
      ...USUAL_RULES,
      temps: 30,
    });

    a.send("startGame", {});
    await tick();
    assert.strictEqual(room.state.phase, "waiting");

    const old = room.state.rules;
    b.send("acceptRules", { rules: old });
    await tick();
    assert.strictEqual(room.state.phase, "ready");

    // A rule changes: yes to the old ones is worth nothing any more.
    a.send("updateLobbySettings", { manches: 1 });
    b.send("acceptRules", { rules: old });
    await tick();
    assert.strictEqual(room.state.phase, "waiting");
    assert.strictEqual(room.state.accepted.length, 0);

    // Only the host changes them, and nothing unknown gets in.
    const now = room.state.rules;
    b.send("updateLobbySettings", { manches: 2 });
    a.send("updateLobbySettings", { manches: 40, temps: 1, prise: null });
    await tick();
    assert.strictEqual(room.state.rules, now);
  });

  it("locks the rules at the start", async () => {
    const { room, a } = await started();
    const now = room.state.rules;
    a.send("updateLobbySettings", { manches: 1 });
    await tick();
    assert.strictEqual(room.state.rules, now);
  });

  it("never shows a preparation to the other player nor to a spectator", async () => {
    const { room, a, b, join } = await started();
    const c = await join("user-c", "watch");
    assert.strictEqual(room.state.stage, "prep");

    const heard: string[] = [];
    for (const client of [b, c]) {
      client.onMessage("*", (type, message) =>
        heard.push(JSON.stringify([type, message])),
      );
      client.onStateChange((state) => heard.push(JSON.stringify(state)));
    }
    a.send("prep", { pits: SECRET });
    a.send("prepReady", { pits: SECRET });
    c.send("prepSync", {});
    b.send("prepSync", {});
    await tick();

    assert.strictEqual(room.state.players.get("user-a")?.ready, true);
    assert.strictEqual(room.state.board, "");
    assert.ok(heard.some((text) => text.includes("prepState")));
    assert.ok(!heard.some((text) => text.includes("17,15")), "the secret is out");
    assert.ok(!JSON.stringify(room.state).includes("17,15"));
    assert.ok(!JSON.stringify(room.metadata).includes("17,15"));

    b.send("prepReady", {});
    await tick();
    assert.deepStrictEqual(JSON.parse(room.state.board), [SECRET, startPits()]);
  });

  it("gives their own preparation back to a player who returns", async () => {
    const { room, a, join } = await started();
    a.send("prep", { pits: SECRET });
    await tick();
    a.connection.close();
    await tick();

    const back = await join("user-a");
    const received = new Promise((resolve) => back.onMessage("prepState", resolve));
    back.send("prepSync", {});
    assert.deepStrictEqual(await received, { pits: SECRET });
    assert.strictEqual(room.state.stage, "prep");
  });

  it("refuses a wrong preparation, and lets a player change again", async () => {
    const { room, a, b } = await started();
    for (const pits of [[32], Array(16).fill(3), [33, -1, ...Array(14).fill(0)], "32", null]) {
      a.send("prepReady", { pits });
    }
    await tick();
    assert.strictEqual(room.state.players.get("user-a")?.ready, false);

    a.send("prepReady", { pits: SECRET });
    a.send("prepChange", {});
    b.send("prepReady", { pits: startPits() });
    await tick();
    assert.strictEqual(room.state.stage, "prep");
    a.send("prepReady", { pits: startPits() });
    await tick();
    assert.deepStrictEqual(JSON.parse(room.state.board), [startPits(), startPits()]);
  });

  it("takes the last arrangement received when the time is over", async () => {
    const { room, a } = await started();
    a.send("prep", { pits: SECRET });
    await tick();
    pass(room, 61_000);
    assert.deepStrictEqual(JSON.parse(room.state.board), [SECRET, startPits()]);
    assert.strictEqual(room.state.stage, "show");
  });

  it("plays the same turn as the engine, and only for the one who plays", async () => {
    const { room, playing, waiting } = await started({ prep: "quatre" });
    assert.strictEqual(room.state.stage, "show");
    const before = {
      board: JSON.parse(room.state.board),
      side: room.state.turnSide as Side,
      turns: 0,
      withoutCapture: 0,
    };
    const move = firstMove(room);

    waiting().send("sow", move);
    playing().send("sow", { pit: 0 });
    playing().send("sow", { pit: "8" });
    await tick();
    assert.strictEqual(room.state.turns, 0);

    playing().send("sow", move);
    await tick();
    const after = play(before, move, USUAL_RULES).round;
    assert.deepStrictEqual(JSON.parse(room.state.board), after.board);
    assert.strictEqual(room.state.turnSide, after.side);
    assert.deepStrictEqual(JSON.parse(room.state.lastMove), { side: before.side, ...move });
  });

  it("starts the time of a turn when its player has seen it all", async () => {
    const { room, playing, waiting } = await started({ prep: "quatre" });
    const { shown } = room.state;
    waiting().send("shown", { shown });
    playing().send("shown", { shown: shown - 1 });
    await tick();
    assert.strictEqual(room.state.stage, "show");
    assert.strictEqual(room.state.turnSecondsLeft, 0);

    playing().send("shown", { shown });
    await tick();
    assert.strictEqual(room.state.stage, "turn");
    assert.ok(room.state.turnSecondsLeft >= 59);
  });

  it("loses the round when the time is over, then the other one starts", async () => {
    const { room, a, b, playing } = await started({ prep: "quatre" });
    const late = room.state.turnSide;
    playing().send("shown", { shown: room.state.shown });
    await tick();
    pass(room, 61_000);

    assert.deepStrictEqual(JSON.parse(room.state.ends), [
      { winner: late ? 0 : 1, reason: "time", turns: 0 },
    ]);
    assert.strictEqual(room.state.stage, "roundEnd");

    a.send("nextRound", {});
    await tick();
    assert.strictEqual(room.state.stage, "roundEnd");
    b.send("nextRound", {});
    await tick();
    assert.strictEqual(room.state.stage, "show");
    assert.strictEqual(room.state.turnSide, late ? 0 : 1);
  });

  it("plays a whole match to its end", async function () {
    this.timeout(60_000);
    const { room, playing } = await started({ prep: "quatre" });
    for (let turn = 0; turn < 2_000 && room.state.stage !== "over"; turn += 1) {
      if (room.state.stage === "roundEnd") {
        pass(room, 300_000);
        continue;
      }
      const { shown } = room.state;
      playing().send("sow", firstMove(room));
      for (let wait = 0; wait < 100 && room.state.shown === shown; wait += 1) await tick(2);
      assert.notStrictEqual(room.state.shown, shown, "the turn was not played");
      const all = JSON.parse(room.state.board).flat();
      assert.strictEqual(all.reduce((x: number, y: number) => x + y, 0), 64);
    }
    assert.strictEqual(room.state.phase, "finished");
    assert.strictEqual(JSON.parse(room.state.ends).length, 2);
    assert.ok(["rounds", "faster", "even"].includes(room.state.outcomeReason));
    assert.strictEqual(room.state.winnerUserId === "", room.state.outcome === "draw");
  });

  it("gives the match to the one who stays", async () => {
    const { room, a } = await started();
    await a.leave();
    await tick();
    assert.strictEqual(room.state.phase, "finished");
    assert.strictEqual(room.state.outcomeReason, "forfeit");
    assert.strictEqual(room.state.winnerUserId, "user-b");
  });
});
