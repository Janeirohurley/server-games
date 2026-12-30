import assert from "node:assert/strict";

import { getGameDefinition } from "../src/games/registry.js";
import {
  grantsExtraTurn,
  hasWon,
  legalMoves,
  resolveCaptures,
} from "../src/games/ludo/ludo-rules.js";
import { createTrack, LUDO_PALETTE, MAX_PLAYER_COUNT } from "../src/games/ludo/ludo-state.js";

/*
 * The eight-armed board, for seven and eight players. The same numbers are in
 * the platform's `src/games/ludo/data/track-octo.test.ts`.
 */
describe("Ludo — seven and eight players", () => {
  it("the registry offers every size of the palette", () => {
    const ludo = getGameDefinition("ludo");
    assert.equal(ludo?.maxPlayers, MAX_PLAYER_COUNT);
    assert.deepEqual(ludo?.allowedPlayerCounts, [2, 3, 4, 5, 6, 7, 8]);
  });

  for (const size of [7, 8]) {
    const track = createTrack(size);

    it(`${size}: ring of 104, lane at 103, finish at 109`, () => {
      assert.equal(track.ringLength, 104);
      assert.equal(track.homeColumnStart, 103);
      assert.equal(track.finishedPosition, 109);
      assert.deepEqual([...track.colors], LUDO_PALETTE.slice(0, size));
      assert.deepEqual([...track.offsets.values()], [0, 13, 26, 39, 52, 65, 78, 91].slice(0, size));
      // The empty arm of a seven-player table keeps its start and its star.
      assert.deepEqual(
        [...track.safeCells].sort((a, b) => a - b),
        [0, 8, 13, 21, 26, 34, 39, 47, 52, 60, 65, 73, 78, 86, 91, 99],
      );
    });

    it(`${size}: a whole game ends, and only exact rolls enter the centre`, () => {
      let seed = size;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const players = track.colors.map((color) => ({
        color,
        pieces: [0, 1, 2, 3].map((index) => ({ index, position: -1 })),
      }));
      let turn = 0;
      let rolls = 0;
      while (!hasWon(players[turn].pieces, track.finishedPosition)) {
        assert.ok(++rolls < 60_000, "the game never ends");
        const me = players[turn];
        const dice = 1 + Math.floor(random() * 6);
        const moves = legalMoves(track, me.color, me.pieces, dice);
        const move = moves[Math.floor(random() * moves.length)];
        if (move) {
          const others = players.filter((other) => other !== me);
          const captures: number[] = [];
          for (const other of others) {
            for (const index of resolveCaptures(track, me.color, move.toPosition, [other])) {
              other.pieces[index].position = -1;
              captures.push(index);
            }
          }
          me.pieces[move.pieceIndex].position = move.toPosition;
          assert.ok(move.toPosition <= 109);
          if (hasWon(me.pieces, track.finishedPosition)) break;
          if (grantsExtraTurn(dice, { ...move, captures })) continue;
        } else if (dice === 6) continue;
        turn = (turn + 1) % size;
      }
    });
  }
});
