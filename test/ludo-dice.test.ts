import assert from "assert";
import { createHash } from "node:crypto";
import RAPIER from "@dimforge/rapier3d-deterministic-compat";

import {
  faceUp,
  packThrow,
  PHYSICS,
  throwDice,
  unpackThrow,
  type PackedThrow,
} from "../src/games/ludo/dice-physics.js";
import { JWT } from "@colyseus/auth";
import { pawnSpot } from "../src/games/ludo/pawn-spots.js";
import { createTrack } from "../src/games/ludo/ludo-state.js";
import { rollDice } from "../src/games/ludo/ludo-dice.js";
import type { LudoRoom } from "../src/games/ludo/ludo-room.js";
import { getTestServer, type TestServer } from "./test-server.js";

/** Always the same numbers, for the same throws. */
const seeded = (seed: number) => () =>
  (seed = (seed * 48271) % 2147483647) / 2147483647;
const toss = (power: number, sides: number, random: () => number) =>
  throwDice(RAPIER, { power, sides, corner: { x: 0.6, z: 0.8 }, random });

/** [players, seat, position, pawn, x, z]: the same list in the other repository. */
const DRAWN = [
  [4, 0, 0, 0, -6, -1], [4, 1, 13, 1, 6, 1], [4, 2, 53, 0, 4, 0], [4, 3, -1, 1, -5.54, 5.54], [2, 1, -1, 0, 3.46, 3.46],
  [6, 0, -1, 2, 3.334, -5.775], [6, 2, 40, 0, -5.443, -4.297], [6, 5, 80, 3, -4.211, -2.431],
  [8, 0, 103, 0, 0, -9.2], [8, 3, 20, 0, -4.384, 5.798], [8, 7, -1, 3, -4.564, -8.186],
] as const;
/** Around the base of who throws. */
const PAWNS = [[-5.54, -5.54], [-5.54, -3.46], [-3.46, -5.54], [-3.46, -3.46], [1, 2], [0, 1], [-1, 0]].map(([x, z]) => ({ x, z }));
const among = (random: () => number, pawns = PAWNS) =>
  throwDice(RAPIER, { power: random(), sides: 4, corner: { x: -0.6, z: -0.8 }, pawns, random });

describe("The throw of the die", () => {
  before(() => RAPIER.init());

  it("gives the same throw here and in the other repository", () => {
    const hash = createHash("sha256");
    const random = seeded(12345);
    for (let i = 0; i < 120; i += 1) {
      hash.update(JSON.stringify(packThrow(toss((i % 11) / 10, [4, 6, 8][i % 3], random))));
    }
    // The same words in the other test: an online throw and a local one never differ.
    assert.strictEqual(hash.digest("hex").slice(0, 24), "e41ebb57bd3fda8465fecd67");
  });

  it("every face comes as often, and the number is the one on top", () => {
    const random = seeded(7);
    const faces = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 900; i += 1) {
      const { value, why, poses, seconds } = toss((i % 6) / 5, 4, random);
      assert.ok(seconds > 0.2 && seconds <= PHYSICS.longest);
      assert.strictEqual(value === null, why !== "flat");
      if (value === null) continue;
      const [w, x, y, z] = poses.slice(-4);
      const seen = faceUp({ w, x, y, z });
      assert.strictEqual(seen.value, value);
      assert.ok(seen.flat >= 0.99);
      faces[value - 1] += 1;
    }
    const mean = faces.reduce((a, b) => a + b) / 6;
    const chi2 = faces.reduce((sum, count) => sum + (count - mean) ** 2 / mean, 0);
    // A fair die goes over this once in a thousand times.
    assert.ok(chi2 < 20.5, String(faces));
  });

  it("a strength from outside 0 to 1 is brought back to it", () => {
    const thrown = (power: number) => packThrow(toss(power, 4, seeded(3)));
    assert.deepStrictEqual(thrown(50), thrown(1));
    assert.deepStrictEqual(thrown(-3), thrown(0));
  });

  it("a die that stays leaning has no number", () => {
    // No face is ever flat enough for these rules.
    const rules = { ...PHYSICS, flat: 1.1 } as unknown as typeof PHYSICS;
    const { value, why } = throwDice(RAPIER, { power: 0.5, corner: { x: 0.6, z: 0.8 }, random: seeded(5), rules });
    assert.deepStrictEqual([value, why], [null, "leaning"]);
  });

  it("knocks against the pawns, as here as in the other repository", () => {
    const hash = createHash("sha256");
    const random = seeded(77);
    let moved = 0;
    for (let i = 0; i < 60; i += 1) {
      const thrown = among(random);
      hash.update(JSON.stringify(packThrow(thrown)));
      // Lying on the board, never on a pawn.
      if (thrown.value !== null) assert.strictEqual(thrown.poses.at(-6)! < PHYSICS.lies, true);
      const end = (pawns?: typeof PAWNS) => among(seeded(i + 1), pawns).poses.slice(-7).join();
      if (end() !== end([])) moved += 1;
    }
    assert.ok(moved > 20, String(moved));
    assert.strictEqual(hash.digest("hex").slice(0, 24), "9d5e56ee46cd0243c6c40d84");
  });

  it("finds the pawns where they are drawn", () => {
    for (const [players, seat, position, pawn, x, z] of DRAWN) {
      const arms = players <= 4 ? 4 : players <= 6 ? 6 : 8;
      const spot = pawnSpot(arms, createTrack(players).offsets.get(createTrack(players).colors[seat])! / 13, position, pawn)!;
      assert.strictEqual(Math.hypot(spot.x - x, spot.z - z) < 0.01, true);
    }
  });

  it("a throw comes out of its message as it went in", () => {
    const thrown = toss(1, 6, seeded(9));
    const packed = packThrow(thrown);
    assert.ok(JSON.stringify(packed).length < 4_000);
    const back = unpackThrow(packed);
    assert.strictEqual(back.value, thrown.value);
    assert.strictEqual(back.poses.length, thrown.poses.length);
    assert.ok(thrown.poses.every((number, index) => Math.abs(number - back.poses[index]) < 0.002));
  });
});

describe("The throw of the die at a table", () => {
  process.env.REALTIME_TOKEN_SECRET = "test-secret-for-the-realtime-suite-0123456789";
  const token = (userId: string) => {
    JWT.settings.secret = process.env.REALTIME_TOKEN_SECRET!;
    return JWT.sign({ sub: userId, name: userId, iss: "game-platform" }, { expiresIn: "1h" });
  };
  const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
  type Rolled = { userId: string; value: number | null; playable: number; passes: boolean; throw: PackedThrow };

  let colyseus: TestServer;
  before(async () => (colyseus = await getTestServer()));
  beforeEach(() => colyseus.cleanup());

  async function table() {
    const room = (await colyseus.createRoom("ludo", { targetPlayers: 2 })) as LudoRoom;
    room.startCountdownMs = 0;
    const a = await colyseus.connectTo(room, { token: await token("a") });
    const b = await colyseus.connectTo(room, { token: await token("b") });
    a.send("approveJoin", { userId: "b" });
    await wait();
    a.send("startGame", {});
    for (let i = 0; i < 40 && room.state.phase !== "playing"; i += 1) await wait();
    const seen: Rolled[] = [];
    b.onMessage("diceRolled", (message: Rolled) => seen.push(message));
    const shakes: { userId: string; on: boolean }[] = [];
    b.onMessage("diceShakes", (message: { userId: string; on: boolean }) => shakes.push(message));
    a.onMessage("*", () => {});
    b.onMessage("*", () => {});
    /** The next throws; the last one goes on. */
    const force = (seconds: number, ...values: (number | null)[]) =>
      Object.assign(room, {
        throwDie: (): PackedThrow => ({
          value: values.length > 1 ? values.shift()! : values[0],
          why: "flat", seconds, knocks: [], poses: "",
        }),
      });
    return { room, a, b, seen, shakes, force };
  }

  it("any strength gives a real throw", () => {
    for (const power of [undefined, null, "1", {}, NaN, Infinity, -5, 1e9]) {
      const { value, seconds, poses } = rollDice(power, 4, -135);
      assert.ok(value === null || (value >= 1 && value <= 6));
      assert.ok(seconds > 0 && seconds <= PHYSICS.longest && poses.length > 100);
    }
  });

  it("only who has the turn throws, once, and never chooses the number", async () => {
    const { a, b, seen } = await table();
    b.send("rollDice", { power: 1 });
    await wait();
    assert.strictEqual(seen.length, 0);
    a.send("rollDice", { power: 1, value: 6 });
    a.send("rollDice", { power: 1 });
    b.send("rollDice", { power: 1 });
    await wait(150);
    assert.strictEqual(seen.length, 1);
    const [{ userId, value, throw: thrown }] = seen;
    assert.strictEqual(userId, "a");
    assert.strictEqual(unpackThrow(thrown).value, value);
  });

  it("nobody throws while a die still rolls, even when the turn has passed", async () => {
    const { room, a, b, seen, force } = await table();
    force(0.5, 1);
    a.send("rollDice", {});
    await wait();
    assert.strictEqual(room.state.currentTurn, "b");
    b.send("rollDice", {});
    await wait(100);
    assert.strictEqual(seen.length, 1);
    await wait(500);
    b.send("rollDice", {});
    await wait();
    assert.strictEqual(seen.length, 2);
  });

  it("a leaning die is thrown again, and the fifth in a row passes the turn", async () => {
    const { room, a, seen, force } = await table();
    force(0, null);
    for (let i = 1; i <= 5; i += 1) {
      assert.strictEqual(room.state.currentTurn, "a");
      a.send("rollDice", {});
      await wait();
      assert.strictEqual(room.state.diceValue, 0);
      assert.deepStrictEqual([seen.length, seen[i - 1].value, seen[i - 1].passes], [i, null, i === 5]);
    }
    assert.strictEqual(room.state.currentTurn, "b");
  });

  it("a throw that counts starts the count again", async () => {
    const { room, a, seen, force } = await table();
    room.state.players.get("a")!.pieces[0].position = 57;
    force(0, null, null, null, null, 6, null);
    for (let i = 0; i < 4; i += 1) {
      a.send("rollDice", {});
      await wait();
    }
    a.send("rollDice", {});
    await wait();
    a.send("movePiece", { pieceIndex: 1 });
    await wait();
    a.send("rollDice", {});
    await wait();
    assert.deepStrictEqual([seen.length, seen[5]?.passes, room.state.currentTurn], [6, false, "a"]);
  });

  it("the others see the die shake, only for who has the turn", async () => {
    const { a, b, shakes, force } = await table();
    b.send("diceShakes", { on: true });
    await wait();
    a.send("diceShakes", { on: true });
    a.send("diceShakes", { on: true });
    a.send("diceShakes", { on: false });
    await wait();
    assert.deepStrictEqual(shakes, [{ userId: "a", on: true }, { userId: "a", on: false }]);
    force(5, 1);
    a.send("rollDice", {});
    await wait();
    b.send("diceShakes", { on: true });
    await wait();
    assert.strictEqual(shakes.length, 2);
  });
});
