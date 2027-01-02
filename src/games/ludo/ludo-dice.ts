/**
 * The die of the online tables. The server throws it by itself, with numbers nobody can guess,
 * and sends the same throw to everyone; a player only sends a strength.
 */
import { randomFillSync } from "node:crypto";

import RAPIER from "@dimforge/rapier3d-deterministic-compat";

import { packThrow, throwDice, type PackedThrow } from "./dice-physics.js";

// Once, when the server starts.
await RAPIER.init();

const numbers = new Uint32Array(256);
let used = numbers.length;
/** From 0 to 1, from the same source as `randomInt`. */
function secret(): number {
  if (used === numbers.length) {
    randomFillSync(numbers);
    used = 0;
  }
  return numbers[used++] / 2 ** 32;
}

/**
 * `power` comes from a player: anything can be in it. `arms`: 4, 6 or 8. `base`: where the base
 * of the player is, in degrees, as in `BASES` of `layout.ts` on the site (0 to the right, 90 down). `pawns`: the
 * obstacles, in cells.
 */
export function rollDice(
  power: unknown,
  arms: number,
  base: number,
  pawns: readonly { x: number; z: number }[] = [],
): PackedThrow {
  const force = typeof power === "number" && Number.isFinite(power) ? power : 0.2;
  const angle = (base * Math.PI) / 180;
  return packThrow(
    throwDice(RAPIER, {
      power: force,
      sides: arms,
      corner: { x: Math.cos(angle), z: Math.sin(angle) },
      pawns,
      random: secret,
    }),
  );
}
