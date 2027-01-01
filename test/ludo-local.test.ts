import assert from "assert";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

import { JWT } from "@colyseus/auth";

import type { LudoRoom } from "../src/games/ludo/ludo-room.js";
import { legalMoves, resolveCaptures } from "../src/games/ludo/ludo-rules.js";
import { createTrack, type LudoColor } from "../src/games/ludo/ludo-state.js";
import { setClosedRules } from "../src/site-rules.js";
import { getTestServer, type TestServer } from "./test-server.js";

/** The Ludo of Kinyinya. The same cases as `local-rules.test.ts` on the platform. */

process.env.REALTIME_TOKEN_SECRET = "test-secret-for-the-realtime-suite-0123456789";
const token = (userId: string) => {
  JWT.settings.secret = process.env.REALTIME_TOKEN_SECRET!;
  return JWT.sign({ sub: userId, name: userId, iss: "game-platform" }, { expiresIn: "1h" });
};
const wait = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

const seat = (color: LudoColor, ...positions: number[]) => ({
  color,
  pieces: positions.map((position, index) => ({ index, position })),
});

describe("Ludo of Kinyinya — rules", () => {
  const local = createTrack(4, "kinyinya");
  const classic = createTrack(4);

  it("has no shelter, and takes everyone on the entry", () => {
    const reds = seat("red", 39, 39, 39, 2);
    assert.deepStrictEqual(resolveCaptures(local, "yellow", 0, [reds]), [0, 1, 2]);
    assert.deepStrictEqual(resolveCaptures(classic, "yellow", 0, [reds]), []);
  });

  it("closes the road behind two pawns of another player, not of one's own", () => {
    const yellow = seat("yellow", 10);
    const can = (track: typeof local, other: ReturnType<typeof seat>, dice: number) =>
      legalMoves(track, "yellow", yellow.pieces, dice, [yellow, other]).length === 1;
    const pair = seat("red", 0, 0);
    assert.deepStrictEqual([1, 2, 3, 4, 5, 6].map((dice) => can(local, pair, dice)), [
      true, true, false, false, false, false,
    ]);
    assert.ok(can(local, seat("red", 0, 1), 5));
    assert.ok(can(classic, pair, 5));
    const own = seat("yellow", 10, 13, 13);
    assert.strictEqual(legalMoves(local, "yellow", own.pieces, 5, [own]).length, 3);
  });
});

describe("Ludo of Kinyinya — table", () => {
  let colyseus: TestServer;
  const { randomInt } = crypto;
  /** The next rolls of the server. */
  function rolls(...values: number[]) {
    crypto.randomInt = (() => values.shift() ?? 1) as typeof randomInt;
    syncBuiltinESMExports();
  }

  before(async () => (colyseus = await getTestServer()));
  beforeEach(() => colyseus.cleanup());
  afterEach(() => {
    crypto.randomInt = randomInt;
    syncBuiltinESMExports();
  });

  async function table(variant?: string) {
    const room = (await colyseus.createRoom("ludo", { targetPlayers: 2 })) as LudoRoom;
    room.startCountdownMs = 0;
    const a = await colyseus.connectTo(room, { token: await token("a") });
    const b = await colyseus.connectTo(room, { token: await token("b") });
    a.send("approveJoin", { userId: "b" });
    await wait();
    if (variant) a.send("updateLobbySettings", { variant });
    await wait();
    const start = async () => {
      a.send("startGame", {});
      for (let i = 0; i < 40 && room.state.phase !== "playing"; i += 1) await wait();
    };
    const put = (userId: string, ...positions: number[]) =>
      positions.forEach((position, i) => (room.state.players.get(userId)!.pieces[i].position = position));
    const see = (userId: string) =>
      room.state.players.get(userId)!.pieces.map((piece) => piece.jailedBy || piece.position);
    return { room, a, b, start, put, see };
  }

  it("the host opens the table with or without help", async () => {
    const { room, a, b } = await table();
    assert.strictEqual(room.state.hints, "oui");
    b.send("updateLobbySettings", { hints: "non" });
    a.send("updateLobbySettings", { hints: "toString" });
    await wait();
    assert.strictEqual(room.state.hints, "oui");
    a.send("updateLobbySettings", { hints: "non" });
    await wait();
    assert.strictEqual(room.state.hints, "non");
  });

  it("is chosen by the host only, among those known, and shown in the list", async () => {
    const { room, a, b, start } = await table();
    assert.strictEqual(room.state.variant, "classic");
    b.send("updateLobbySettings", { variant: "kinyinya" });
    a.send("updateLobbySettings", { variant: "toString" });
    await wait();
    assert.strictEqual(room.state.variant, "classic");
    a.send("updateLobbySettings", { variant: "kinyinya" });
    await wait();
    assert.strictEqual(room.metadata?.variant, "kinyinya");

    // Paid and somebody else sits: what was announced stays.
    room.state.stake.amount = 100;
    a.send("updateLobbySettings", { variant: "classic" });
    await wait();
    assert.strictEqual(room.state.variant, "kinyinya");
    room.state.stake.amount = 0;

    await start();
    a.send("updateLobbySettings", { variant: "classic" });
    await wait();
    assert.strictEqual(room.state.variant, "kinyinya");
  });

  it("keeps a taken pawn in jail until a 6, then sends it to its base", async () => {
    const { room, a, b, start, put, see } = await table("kinyinya");
    await start();
    // Two players face each other: the 5th of yellow is the 31st of red.
    put("a", 2, 20);
    put("b", 31, 10);
    rolls(3, 1, 6, 6);
    a.send("rollDice", {});
    await wait();
    a.send("movePiece", { pieceIndex: 0 });
    await wait();
    assert.deepStrictEqual(see("b"), ["yellow", 10, -1, -1]);

    a.send("rollDice", {});
    await wait();
    a.send("movePiece", { pieceIndex: 1 });
    await wait();
    assert.strictEqual(room.state.currentTurn, "b");

    b.send("rollDice", {});
    await wait();
    b.send("movePiece", { pieceIndex: 0 });
    await wait();
    assert.deepStrictEqual(see("b"), [-1, 10, -1, -1]);
    assert.strictEqual(room.state.currentTurn, "b", "a 6 rolls again");
    b.send("rollDice", {});
    await wait();
    b.send("movePiece", { pieceIndex: 0 });
    await wait();
    assert.deepStrictEqual(see("b"), [0, 10, -1, -1]);
  });

  it("opens the jail of a player who leaves for good", async () => {
    const { room, b, start } = await table("kinyinya");
    await start();
    const piece = room.state.players.get("a")!.pieces[0];
    piece.jailedBy = "red";
    await b.leave(true);
    await wait();
    assert.strictEqual(piece.jailedBy, "");
  });

  it("only opens the types the administrators left open", async () => {
    setClosedRules(["variant:ludo:classic"]);
    try {
      const { room, a } = await table();
      assert.strictEqual(room.state.variant, "kinyinya");
      a.send("updateLobbySettings", { variant: "classic" });
      await wait();
      assert.strictEqual(room.state.variant, "kinyinya");
    } finally {
      setClosedRules([]);
    }
  });

  for (const variant of ["classic", "kinyinya"]) {
    it(`plays the only move of a 6 by itself, once (${variant})`, async () => {
      const { room, a, start, put, see } = await table(variant);
      await start();
      put("a", 10, 57, 57, 57);
      put("b", 0);
      rolls(6, 6);
      a.send("rollDice", {});
      await wait(1_650);
      assert.strictEqual(see("a")[0], 16);
      assert.strictEqual(room.state.currentTurn, "a");

      // Played by hand, then the same roll with a choice: the first timer is dead.
      a.send("rollDice", {});
      await wait(300);
      a.send("movePiece", { pieceIndex: 0 });
      await wait();
      assert.strictEqual(see("a")[0], 22);
      put("a", 22, 30);
      rolls(6);
      a.send("rollDice", {});
      await wait(1_500);
      assert.strictEqual(room.state.diceValue, 6, "the choice is still to make");
    }).timeout(8_000);
  }
});
