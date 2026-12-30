/**
 * The rules of ikibuguzo (urubugu), without anything on screen and without
 * chance: the same move always gives the same turn.
 *
 * This file is the same in `game-platform/src/games/ikibuguzo` and in
 * `server-games/src/games/ikibuguzo`: change both together.
 *
 * The 16 pits of a player, seen from their seat:
 *
 *   front row (near the other)   15 14 13 12 11 10  9  8
 *   back row (near them)          0  1  2  3  4  5  6  7
 *
 * Pebbles are sown by increasing number: 0, 1, 2 … 15, then 0.
 */

export const PITS = 16;
/** Of one player. */
export const PEBBLES = 32;

/** What the players agree on before the match. The names are the settings'. */
export interface Rules {
  /** Each one hides 32 pebbles as they like, or 4 in each front pit. */
  prep: "libre" | "quatre";
  /** Seconds to prepare. */
  temps: number;
  /** Full pits needed on the other side to capture. */
  prise: "un" | "deux";
  /** A lone pebble: is it played? */
  seul: "joue" | "non";
  /** Rounds. */
  manches: number;
}

export const USUAL_RULES: Rules = {
  prep: "libre",
  temps: 60,
  prise: "un",
  seul: "joue",
  manches: 2,
};

/**
 * The choices of « Prépare ta partie », whoever sends them: what is unknown
 * keeps its value of `now`.
 */
export function readRules(choices: unknown, now: Rules = USUAL_RULES): Rules {
  const from = (choices ?? {}) as Record<string, unknown>;
  const pick = <T>(name: keyof Rules, allowed: readonly T[]) =>
    allowed.includes(from[name] as T) ? (from[name] as T) : (now[name] as T);
  return {
    prep: pick("prep", ["libre", "quatre"] as const),
    temps: pick("temps", [30, 60, 90]),
    prise: pick("prise", ["un", "deux"] as const),
    seul: pick("seul", ["joue", "non"] as const),
    manches: pick("manches", [2, 1]),
  };
}

/** A turn stops here at the latest. A loop is found long before. */
export const MAX_SOWINGS = 500;
/** Then the round stops, and the most pebbles win. */
export const MAX_TURNS_WITHOUT_CAPTURE = 30;

export type Side = 0 | 1;
export type Pits = number[];
export type Board = [Pits, Pits];

export interface Move {
  pit: number;
}

/** What happens in a turn, in order. */
export type Step =
  | { type: "sow"; from: number; hand: number; to: number[] }
  /** The last pebble fell in a full pit: take them all, go on. */
  | { type: "relay"; pit: number; hand: number }
  /** The pits taken from the other. They are sown again from the start. */
  | { type: "capture"; pit: number; taken: [number, number]; hand: number }
  | { type: "stop"; pit: number; reason: "empty" | "loop" };

export interface Turn {
  mine: Pits;
  other: Pits;
  steps: Step[];
  sowings: number;
  captured: number;
}

export interface Round {
  board: Board;
  /** Who plays. */
  side: Side;
  turns: number;
  withoutCapture: number;
}

export interface RoundEnd {
  /** -1: nobody. */
  winner: Side | -1;
  reason: "empty" | "blocked" | "no-capture" | "time";
  turns: number;
}

export interface MatchEnd {
  winner: Side | -1;
  reason: "rounds" | "faster" | "even";
  score: [number, number];
}

export const otherSide = (side: Side): Side => (side === 0 ? 1 : 0);
export const total = (pits: Pits) => pits.reduce((sum, count) => sum + count, 0);
export const isFront = (pit: number) => pit >= PITS / 2;
export const startPits = (): Pits =>
  Array.from({ length: PITS }, (_, pit) => (isFront(pit) ? 4 : 0));

/** The two pits of the other in front of a front pit: [their front, their back]. */
export const facing = (pit: number): [number, number] | null =>
  isFront(pit) ? [23 - pit, pit - 8] : null;

export function canCapture(other: Pits, pit: number, rules: Rules): boolean {
  const pits = facing(pit);
  if (!pits) return false;
  const [front, back] = pits.map((index) => other[index] > 0);
  return rules.prise === "deux" ? front && back : front || back;
}

export const isPlayable = (mine: Pits, pit: number, rules: Rules) =>
  mine[pit] >= (rules.seul === "joue" ? 1 : 2);

/** Where the last pebble of the first sowing falls. */
export const landing = (mine: Pits, pit: number) => (pit + mine[pit]) % PITS;

/** The pits the player may sow, always in the same direction. */
export const movesOf = (mine: Pits, rules: Rules): Move[] =>
  mine.flatMap((_, pit) => (isPlayable(mine, pit, rules) ? [{ pit }] : []));

/** A whole turn, relays and captures included. */
export function playTurn(myPits: Pits, otherPits: Pits, move: Move, rules: Rules): Turn {
  const mine = [...myPits];
  const other = [...otherPits];
  const steps: Step[] = [];
  let hand = mine[move.pit];
  let pit = move.pit;
  let sowings = 0;
  let captured = 0;
  let seen = new Set<string>();
  mine[pit] = 0;

  for (;;) {
    const from = pit;
    const to: number[] = [];
    for (let k = 0; k < hand; k += 1) {
      pit = (pit + 1) % PITS;
      mine[pit] += 1;
      to.push(pit);
    }
    sowings += 1;
    steps.push({ type: "sow", from, hand, to });

    if (mine[pit] === 1) {
      steps.push({ type: "stop", pit, reason: "empty" });
      break;
    }
    const taken = facing(pit);
    if (taken && canCapture(other, pit, rules)) {
      hand = other[taken[0]] + other[taken[1]];
      other[taken[0]] = 0;
      other[taken[1]] = 0;
      captured += hand;
      steps.push({ type: "capture", pit, taken, hand });
      pit = move.pit;
      seen = new Set();
      continue;
    }
    const position = `${mine.join()}/${pit}`;
    if (seen.has(position) || sowings >= MAX_SOWINGS) {
      steps.push({ type: "stop", pit, reason: "loop" });
      break;
    }
    seen.add(position);
    hand = mine[pit];
    mine[pit] = 0;
    steps.push({ type: "relay", pit, hand });
  }
  return { mine, other, steps, sowings, captured };
}

export const newRound = (first: Pits, second: Pits, side: Side): Round => ({
  board: [[...first], [...second]],
  side,
  turns: 0,
  withoutCapture: 0,
});

export function play(round: Round, move: Move, rules: Rules): { turn: Turn; round: Round } {
  const { side } = round;
  const other = otherSide(side);
  const turn = playTurn(round.board[side], round.board[other], move, rules);
  return {
    turn,
    round: {
      board: side === 0 ? [turn.mine, turn.other] : [turn.other, turn.mine],
      side: other,
      turns: round.turns + 1,
      withoutCapture: turn.captured ? 0 : round.withoutCapture + 1,
    },
  };
}

/** The round ends when the one who must play cannot. */
export function roundEnd({ board, side, turns, withoutCapture }: Round, rules: Rules): RoundEnd | null {
  const other = otherSide(side);
  if (movesOf(board[side], rules).length === 0) {
    return { winner: other, reason: total(board[side]) ? "blocked" : "empty", turns };
  }
  if (withoutCapture < MAX_TURNS_WITHOUT_CAPTURE) return null;
  const [first, second] = board.map(total);
  return {
    winner: first === second ? -1 : first > second ? 0 : 1,
    reason: "no-capture",
    turns,
  };
}

export const roundsWon = (ends: readonly RoundEnd[], side: Side) =>
  ends.filter(({ winner }) => winner === side);
/** The turns of the fastest round a player has won. */
export const bestTurns = (ends: readonly RoundEnd[], side: Side) =>
  Math.min(...roundsWon(ends, side).map(({ turns }) => turns));

/**
 * Null while a round is left. At one round each, whoever won theirs in fewer
 * turns wins the match.
 */
export function matchEnd(ends: readonly RoundEnd[], rules: Rules): MatchEnd | null {
  if (ends.length < rules.manches) return null;
  const score: [number, number] = [roundsWon(ends, 0).length, roundsWon(ends, 1).length];
  if (score[0] !== score[1]) {
    return { winner: score[0] > score[1] ? 0 : 1, reason: "rounds", score };
  }
  const [first, second] = [bestTurns(ends, 0), bestTurns(ends, 1)];
  return first === second
    ? { winner: -1, reason: "even", score }
    : { winner: first < second ? 0 : 1, reason: "faster", score };
}

/** 16 pits and 32 pebbles: anything else is refused. */
export const isPrep = (value: unknown): value is Pits =>
  Array.isArray(value) &&
  value.length === PITS &&
  value.every((count) => Number.isInteger(count) && count >= 0) &&
  total(value) === PEBBLES;

export function randomPrep(random: () => number = Math.random): Pits {
  const pits: Pits = Array(PITS).fill(0);
  for (let k = 0; k < PEBBLES; k += 1) pits[Math.floor(random() * PITS)] += 1;
  return pits;
}

/**
 * The time of each gesture, in ms. One speed from the first pebble to the
 * last, for everyone: nothing goes faster. The server waits `duration` before
 * the time of the next player starts.
 */
export const RHYTHM = { start: 300, pebble: 200, relay: 360, capture: 700, stop: 350 };

export function rhythmOf(steps: readonly Step[]): { times: number[]; duration: number } {
  let time = RHYTHM.start;
  const times = steps.map((step) => {
    const begin = time;
    time += step.type === "sow" ? step.to.length * RHYTHM.pebble : RHYTHM[step.type];
    return begin;
  });
  return { times, duration: time };
}
