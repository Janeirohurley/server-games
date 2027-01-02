/**
 * The computer's play: it tries the legal moves a few turns ahead and keeps
 * the best one. Pure like the rules, so the browser and the server share it.
 */

import {
  BOARD_SIZE,
  colOf,
  forwardStep,
  opponentOf,
  promotionRow,
  rowOf,
} from "./board.js";
import { advance, DRAW_IDLE_PLIES, legalMoves } from "./rules.js";
import type { Color, GameState, Move } from "./types.js";

export type CheckersLevel = "easy" | "normal" | "hard";

/**
 * `depth`: moves read ahead. `positions`: the most it may look at, which
 * bounds the time of one answer. `random`: share of moves played without
 * thinking.
 */
const LEVELS: Record<
  CheckersLevel,
  { depth: number; positions: number; random: number }
> = {
  easy: { depth: 1, positions: 500, random: 0.25 },
  normal: { depth: 3, positions: 1_500, random: 0 },
  hard: { depth: 10, positions: 4_000, random: 0 },
};

/** An unknown level plays as « normal ». */
export const levelOf = (value: unknown): CheckersLevel =>
  value === "easy" || value === "hard" ? value : "normal";

const WIN = 100_000;
const MAN = 100;
const KING = 170;

/** How good the board is for `side`. */
function evaluate({ board }: GameState, side: Color): number {
  let score = 0;
  let mine = 0;
  let theirs = 0;
  const pieces: { square: number; own: boolean; king: boolean }[] = [];

  for (let square = 0; square < board.length; square++) {
    const piece = board[square];
    if (!piece) continue;
    const own = piece.color === side;
    const king = piece.kind === "king";
    const row = rowOf(square);
    const col = colOf(square);
    let value = king ? KING : MAN;
    if (king) {
      // A king in a corner does nothing.
      value += 6 - Math.abs(row - 3.5) - Math.abs(col - 3.5);
    } else {
      const walked =
        BOARD_SIZE - 1 - Math.abs(promotionRow(piece.color) - row);
      value += walked * 3;
      // The last row keeps the other side from making a king.
      if (row === promotionRow(opponentOf(piece.color))) value += 12;
      if (col > 1 && col < 6) value += 3;
    }
    score += own ? value : -value;
    if (own) mine += king ? KING : MAN;
    else theirs += king ? KING : MAN;
    pieces.push({ square, own, king });
  }

  if (mine !== theirs) {
    // Ahead: trade pieces, and walk the kings up to what is left.
    const ahead = mine > theirs;
    let pull = 400 / pieces.length;
    for (const hunter of pieces) {
      if (!hunter.king || hunter.own !== ahead) continue;
      let nearest = BOARD_SIZE;
      for (const prey of pieces) {
        if (prey.own === ahead) continue;
        nearest = Math.min(
          nearest,
          Math.max(
            Math.abs(rowOf(hunter.square) - rowOf(prey.square)),
            Math.abs(colOf(hunter.square) - colOf(prey.square)),
          ),
        );
      }
      pull += (BOARD_SIZE - nearest) * 3;
    }
    score += ahead ? pull : -pull;
  }
  return score;
}

/** Thrown out of the search when the positions allowed are used up. */
const SPENT = Symbol("spent");

/**
 * The move the computer plays, or null when the game is over. `random` can
 * be replaced in tests.
 */
export function chooseMove(
  state: GameState,
  level: CheckersLevel,
  random: () => number = Math.random,
): Move | null {
  const moves = legalMoves(state);
  if (moves.length < 2) return moves[0] ?? null;

  const { depth: deepest, positions, random: careless } = LEVELS[level];
  // Shuffled: between equal moves it does not always play the same one.
  for (let i = moves.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [moves[i], moves[j]] = [moves[j], moves[i]];
  }
  if (random() < careless) return moves[0];

  let seen = 0;

  const search = (
    position: GameState,
    depth: number,
    ply: number,
    alpha: number,
    beta: number,
  ): number => {
    if (++seen > positions) throw SPENT;

    const replies = legalMoves(position);
    // Nothing to play is a loss. A quick win beats a slow one.
    if (replies.length === 0) return ply - WIN;
    if (position.idlePlies >= DRAW_IDLE_PLIES) return 0;
    // Never judge a board in the middle of an exchange.
    if (depth <= 0 && replies[0].captures.length === 0) {
      return evaluate(position, position.turn);
    }
    replies.sort(
      (a, b) =>
        Number(b.promotes) - Number(a.promotes) ||
        (b.to - a.to) * forwardStep(position.turn),
    );
    let best = -Infinity;
    for (const reply of replies) {
      const score = -search(
        advance(position, reply),
        depth - 1,
        ply + 1,
        -beta,
        -Math.max(alpha, best),
      );
      if (score > best) best = score;
      if (best >= beta) break;
    }
    return best;
  };

  let choice = moves[0];
  try {
    for (let depth = 1; depth <= deepest; depth++) {
      let best = -Infinity;
      let found = choice;
      for (const move of moves) {
        const score = -search(
          advance(state, move),
          depth - 1,
          1,
          -Infinity,
          -best,
        );
        if (score > best) {
          best = score;
          found = move;
        }
      }
      choice = found;
      // The best move first: the next, deeper look is faster.
      moves.splice(moves.indexOf(found), 1);
      moves.unshift(found);
      if (Math.abs(best) > WIN / 2) break;
    }
  } catch (error) {
    // Unfinished look: the last finished one decides.
    if (error !== SPENT) throw error;
  }
  return choice;
}
