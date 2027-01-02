/**
 * The throw of the die, by a real physics engine (Rapier): gravity, mass, inertia, bounces,
 * friction, the table, the wooden border and the pawns. Nothing here knows the number in advance and
 * nothing corrects the die: it is read once it has really stopped.
 *
 * No screen and no clock in this file: the same one runs on the server and in the browser.
 * Only + - * / and `Math.sqrt` prepare a throw, so it gives the same one everywhere.
 *
 * Units: half an edge of the die, and seconds. The middle of the board is the origin, y goes up.
 */
import type Rapier from "@dimforge/rapier3d-deterministic-compat";

type Engine = typeof Rapier;
type Vector = { x: number; y: number; z: number };
type Turn = { w: number; x: number; y: number; z: number };

/**
 * From the middle of the board to its wood, in half edges of the die. The same for every board:
 * with more players the cells are smaller, and the die still has to be read.
 */
export const INSIDE = 13.64;
/** The corners of the die are round. */
export const ROUND = 0.29;

export const PHYSICS = {
  gravity: 300,
  steps: 240,
  /** Of the die on wood, standing still then sliding. */
  still: 0.5,
  sliding: 0.34,
  slipsAt: 0.8,
  bounce: 0.44,
  /** The wood around the board, in half edges. */
  border: { high: 1, wide: 1.05, bounce: 0.5 },
  /** A pawn, for a picture of width 1: a cone and a round head, so that nothing stands on it. */
  pawn: { foot: 0.285, high: 0.78, head: 0.185, bounce: 0.4 },
  /** From the weakest throw to the strongest. */
  speed: [15, 45],
  lift: [6, 9],
  roll: [9, 30],
  twist: [4, 15],
  /** Sideways, as a part of the speed. */
  spread: 0.24,
  from: { high: 6.5 },
  /** Stopped: slower than this, for this long. */
  rest: { speed: 0.25, turn: 0.25, seconds: 0.2 },
  /** Leaning and still: it may yet fall. It gets this long. */
  doubt: 0.7,
  longest: 6,
  /** A face counts when it is this flat: the cosine of 8 degrees. */
  flat: 0.9903,
  /** Its middle when it lies on the board; higher, a pawn carries it. */
  lies: 1.08,
} as const;

/** The same length, in cells of the board, by its arms: the cells are smaller with more players. */
export const EDGES: Record<number, number> = { 4: 7.5, 6: 9.36, 8: 10.7 };

/** The width of the picture of a pawn, in cells: `WOOD` in `layout.ts` of the site. */
const PAWNS: Record<number, number> = { 4: 1.62, 6: 1.86, 8: 1.86 };

/** 60 poses a second. */
export const POSES = 60;

/** The numbers of the six faces, two opposite ones make seven. */
export const NUMBERS = { up: 1, down: 6, front: 2, back: 5, right: 3, left: 4 } as const;

export interface Knock {
  /** In seconds. */
  at: number;
  /** Up to 1. */
  force: number;
  border: boolean;
}

export interface ThrowResult {
  /** `null`: on an edge, on a corner, or out of the board. Nothing counts. */
  value: number | null;
  why: "flat" | "leaning" | "outside" | "endless";
  seconds: number;
  /** Seven numbers for each pose: x, y, z, then the rotation w, x, y, z. */
  poses: Float32Array;
  knocks: Knock[];
}

const mix = (from: number, to: number, k: number) => from + (to - from) * k;

/** Any way of holding the die in the hand, all as likely: no side is helped. */
function anyTurn(random: () => number): Turn {
  for (;;) {
    const [w, x, y, z] = [0, 0, 0, 0].map(() => random() * 2 - 1);
    const size = w * w + x * x + y * y + z * z;
    if (size < 0.01 || size > 1) continue;
    const k = 1 / Math.sqrt(size);
    return { w: w * k, x: x * k, y: y * k, z: z * k };
  }
}

/** The number on top and how flat it is: 1 is perfectly flat. */
export function faceUp({ w, x, y, z }: Turn): { value: number; flat: number } {
  // How high the x, y and z axes of the die point.
  const right = 2 * (x * y + w * z);
  const up = 1 - 2 * (x * x + z * z);
  const front = 2 * (y * z - w * x);
  const sides: [number, number][] = [
    [NUMBERS.up, up],
    [NUMBERS.down, -up],
    [NUMBERS.front, front],
    [NUMBERS.back, -front],
    [NUMBERS.right, right],
    [NUMBERS.left, -right],
  ];
  const [value, flat] = sides.reduce((a, b) => (b[1] > a[1] ? b : a));
  return { value, flat };
}

/**
 * `power`: from 0 to 1. `sides`: 4, 6 or 8, as the arms of the board. `corner`: from the middle to
 * the corner of who throws, of length 1. `pawns`: where they stand, in cells. `random`: on the server, never a guessable one.
 */
export function throwDice(
  rapier: Engine,
  {
    power,
    sides = 4,
    corner,
    pawns = [],
    random,
    rules = PHYSICS,
  }: {
    power: number;
    sides?: number;
    corner: { x: number; z: number };
    pawns?: readonly { x: number; z: number }[];
    random: () => number;
    rules?: typeof PHYSICS;
  },
): ThrowResult {
  const force = Math.max(0, Math.min(1, power));
  const world = new rapier.World({ x: 0, y: -rules.gravity, z: 0 });
  world.timestep = 1 / rules.steps;
  const inside = INSIDE;

  const thick = 2;
  const { high, wide } = rules.border;
  const ground = (shape: Rapier.ColliderDesc, bounce: number) =>
    world.createCollider(
      shape
        .setFriction(rules.still)
        .setFrictionCombineRule(rapier.CoefficientCombineRule.Min)
        .setRestitution(bounce)
        .setRestitutionCombineRule(rapier.CoefficientCombineRule.Min),
    );
  // As many sides as the board has arms. Rounded: the same numbers on every machine.
  const exact = (value: number) => Math.round(value * 1e6) / 1e6;
  const sideOf = (radius: number) => radius * exact(Math.tan(Math.PI / sides));
  const around = Array.from({ length: sides }, (_, index) => {
    const angle = (2 * Math.PI * index) / sides;
    return {
      x: exact(Math.sin(angle)),
      z: exact(Math.cos(angle)),
      turn: { w: exact(Math.cos(angle / 2)), x: 0, y: exact(Math.sin(angle / 2)), z: 0 },
    };
  });
  const limit = inside + wide;
  // The board and the table around it: one floor.
  ground(rapier.ColliderDesc.cuboid(200, thick, 200).setTranslation(0, -thick, 0), rules.bounce);
  const borders = new Set<number>();
  for (const { x, z, turn } of around) {
    const wood = ground(
      rapier.ColliderDesc.cuboid(sideOf(limit), high / 2, wide / 2)
        .setTranslation(x * (inside + wide / 2), high / 2, z * (inside + wide / 2))
        .setRotation(turn),
      rules.border.bounce,
    );
    // Over the wood, a smooth wall that is not seen: the die never leaves the board.
    const wall = world.createCollider(
      rapier.ColliderDesc.cuboid(sideOf(limit) + 1, 30, 1)
        .setTranslation(x * (limit + 1), 30, z * (limit + 1))
        .setRotation(turn)
        .setFriction(0)
        .setFrictionCombineRule(rapier.CoefficientCombineRule.Min)
        .setRestitution(rules.border.bounce)
        .setRestitutionCombineRule(rapier.CoefficientCombineRule.Min),
    );
    borders.add(wood.handle).add(wall.handle);
  }
  const cell = inside / EDGES[sides];
  const size = PAWNS[sides] * cell;
  const [foot, tall, head] = [rules.pawn.foot * size, rules.pawn.high * size, rules.pawn.head * size];
  // Several on one cell are one obstacle, and always in the same order.
  const standing = new Map(pawns.map(({ x, z }) => [`${x.toFixed(2)} ${z.toFixed(2)}`, { x, z }]));
  for (const key of [...standing.keys()].sort()) {
    const { x, z } = standing.get(key)!;
    ground(rapier.ColliderDesc.cone(tall / 2, foot).setTranslation(x * cell, tall / 2, z * cell), rules.pawn.bounce);
    ground(rapier.ColliderDesc.ball(head).setTranslation(x * cell, tall - head, z * cell), rules.pawn.bounce);
  }
  const isOut = ({ x, z }: Vector) => around.some((side) => x * side.x + z * side.z > limit);

  /* The hand ---------------------------------------------------------------------------- */

  const some = () => random() * 2 - 1;
  const speed = mix(rules.speed[0], rules.speed[1], force) * (1 + 0.1 * some());
  const aside = rules.spread * some();
  const scale = 1 / Math.sqrt(1 + aside * aside);
  // Towards the middle, a little to one side.
  const way = { x: (-corner.x - corner.z * aside) * scale, z: (-corner.z + corner.x * aside) * scale };
  const roll = mix(rules.roll[0], rules.roll[1], force) * (1 + 0.25 * some());
  const twist = mix(rules.twist[0], rules.twist[1], force);

  // Over the corner of who throws, whatever the shape of the board.
  const far = Math.min(inside * 1.14, inside / exact(Math.cos(Math.PI / sides)) - 3.5);
  const body = world.createRigidBody(
    rapier.RigidBodyDesc.dynamic()
      .setTranslation(
        corner.x * far + some() * 0.6,
        rules.from.high + some() * 0.5,
        corner.z * far + some() * 0.6,
      )
      .setRotation(anyTurn(random))
      .setCanSleep(false)
      .setCcdEnabled(true),
  );
  const die = world.createCollider(
    rapier.ColliderDesc.roundCuboid(1 - ROUND, 1 - ROUND, 1 - ROUND, ROUND)
      .setMass(1)
      .setFriction(rules.still)
      .setFrictionCombineRule(rapier.CoefficientCombineRule.Min)
      .setRestitution(1)
      .setRestitutionCombineRule(rapier.CoefficientCombineRule.Min),
    body,
  );
  // One push for the way, one for the turn: what a hand gives.
  body.applyImpulse(
    { x: way.x * speed, y: mix(rules.lift[0], rules.lift[1], force), z: way.z * speed },
    true,
  );
  const inertia = body.principalInertia().x;
  body.applyTorqueImpulse(
    {
      x: (way.z * roll + some() * twist) * inertia,
      y: some() * twist * inertia,
      z: (-way.x * roll + some() * twist) * inertia,
    },
    true,
  );

  /* The throw --------------------------------------------------------------------------- */

  const poses: number[] = [];
  const knocks: Knock[] = [];
  const every = rules.steps / POSES;
  let calm = 0;
  let why: ThrowResult["why"] = "endless";
  let value: number | null = null;
  let step = 0;
  let before: Vector = { ...body.linvel() };
  const keep = () => {
    const { x, y, z } = body.translation();
    const turn = body.rotation();
    poses.push(x, y, z, turn.w, turn.x, turn.y, turn.z);
  };
  keep();

  for (step = 1; step <= rules.longest * rules.steps; step += 1) {
    world.step();
    if (step % every === 0) keep();
    const speedNow = body.linvel();
    const spin = body.angvel();
    const at = body.translation();

    // What a knock changes, beyond gravity.
    const change = Math.sqrt(
      (speedNow.x - before.x) ** 2 +
        (speedNow.y - before.y + rules.gravity / rules.steps) ** 2 +
        (speedNow.z - before.z) ** 2,
    );
    before = { x: speedNow.x, y: speedNow.y, z: speedNow.z };
    const last = knocks.at(-1);
    if (change > 3.5 && (!last || step / rules.steps - last.at > 0.035)) {
      let border = false;
      world.contactPairsWith(die, (other) => (border ||= borders.has(other.handle)));
      knocks.push({ at: step / rules.steps, force: Math.min(1, change / 55), border });
    }

    // It holds better when it does not slide: two frictions, Rapier only has one.
    const under = { x: speedNow.x + spin.z, z: speedNow.z - spin.x };
    const slides = under.x * under.x + under.z * under.z > rules.slipsAt ** 2;
    die.setFriction(slides ? rules.sliding : rules.still);

    /* Has it really stopped? */
    const slow =
      speedNow.x ** 2 + speedNow.y ** 2 + speedNow.z ** 2 < rules.rest.speed ** 2 &&
      spin.x ** 2 + spin.y ** 2 + spin.z ** 2 < rules.rest.turn ** 2;
    calm = slow ? calm + 1 : 0;
    if (calm < rules.rest.seconds * rules.steps) continue;
    const up = faceUp(body.rotation());
    if (isOut(at)) {
      why = "outside";
      break;
    }
    if (up.flat >= rules.flat && at.y < rules.lies) {
      why = "flat";
      value = up.value;
      break;
    }
    // Leaning: a die that hesitates is not a die that has stopped.
    if (calm >= (rules.rest.seconds + rules.doubt) * rules.steps) {
      why = "leaning";
      break;
    }
  }
  keep();
  world.free();
  return { value, why, seconds: Math.min(step, rules.longest * rules.steps) / rules.steps, poses: Float32Array.from(poses), knocks };
}

/* --- From the server to the screens --------------------------------------------------------- */

/** A throw in a little more than a kilobyte, to send to everyone at the table. */
export interface PackedThrow {
  value: number | null;
  why: ThrowResult["why"];
  seconds: number;
  /** In milliseconds, then up to 100, then 1 for the border. */
  knocks: [at: number, force: number, border: 0 | 1][];
  /** The poses, 16 bits for each number, in base64. */
  poses: string;
}

const PLACE = 500;
const TURN = 32_000;

export function packThrow({ value, why, seconds, poses, knocks }: ThrowResult): PackedThrow {
  const view = new DataView(new ArrayBuffer(poses.length * 2));
  poses.forEach((number, index) =>
    view.setInt16(index * 2, Math.round(number * (index % 7 < 3 ? PLACE : TURN)), true),
  );
  let letters = "";
  for (const byte of new Uint8Array(view.buffer)) letters += String.fromCharCode(byte);
  return {
    value,
    why,
    seconds,
    knocks: knocks.map(({ at, force, border }) => [Math.round(at * 1_000), Math.round(force * 100), border ? 1 : 0]),
    poses: btoa(letters),
  };
}

export function unpackThrow({ value, why, seconds, knocks, poses }: PackedThrow): ThrowResult {
  const bytes = Uint8Array.from(atob(poses), (letter) => letter.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return {
    value,
    why,
    seconds,
    knocks: knocks.map(([at, force, border]) => ({ at: at / 1_000, force: force / 100, border: border === 1 })),
    poses: Float32Array.from({ length: bytes.length / 2 }, (_, index) =>
      view.getInt16(index * 2, true) / (index % 7 < 3 ? PLACE : TURN),
    ),
  };
}
