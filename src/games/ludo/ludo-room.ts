import { Client, CloseCode, type Delayed } from "colyseus";

import {
  BaseGameRoom,
  type LobbySettingsInput,
} from "../../rooms/base-game-room.js";
import { getGameDefinition } from "../registry.js";
import {
  createTrack,
  isLudoVariant,
  LUDO_VARIANTS,
  LudoPieceSchema,
  LudoPlayerSchema,
  LudoStateSchema,
  PIECES_PER_PLAYER,
  TURN_DURATION_OPTIONS,
  type LudoColor,
  type LudoPlayer,
  type LudoState,
  type LudoTrack,
  type LudoVariant,
} from "./ludo-state.js";
import {
  carryLobbyPlayer,
  LIFECYCLE,
  type LobbyPlayerLike,
} from "../../rooms/schema/lobby-state.js";
import { isClosed } from "../../site-rules.js";
import { LudoBotDriver } from "../../bots/brain/ludo-bot-driver.js";
import type { BrainConfig } from "../../bots/brain/types.js";
import {
  grantsExtraTurn,
  hasWon,
  legalMoves,
  resolveCaptures,
  type RulePiece,
  type SeatedPlayer,
} from "./ludo-rules.js";
import { rollDice } from "./ludo-dice.js";
import { pawnSpot } from "./pawn-spots.js";
import type { PackedThrow } from "./dice-physics.js";

/** What the screens show, as in `use-ludo-show.ts` and `use-ludo-effects.ts` of the site. */
const NOTHING_MS = 1_300;
const INVALID_MS = 1_500;
/** The die goes back to its card. */
const BACK_MS = 520;
const STEP_MS = 170;
const FLIGHT_MS = 620;
/** Pause before a forced move plays itself: the die lands, then it is read. */
const AUTO_MOVE_DELAY_MS = 900;
/** Rolls allowed within one extended turn before it is force-passed. */
const MAX_EXTRA_ROLLS = 12;
/** Throws in a row that do not count, before the turn passes. */
const MAX_INVALID = 5;
/** The base of the first seat, in degrees, by the arms of the board: `BASES` of the site. */
const FIRST_BASE: Record<number, number> = { 4: -135, 6: -60, 8: -67.5 };

const isOpen = (variant: string) => !isClosed(`variant:ludo:${variant}`);

const LUDO_DEFINITION = getGameDefinition("ludo");

if (!LUDO_DEFINITION) {
  throw new Error("Ludo definition missing from the games registry");
}

/**
 * Server-authoritative Ludo room.
 *
 * Clients only ever send intents (`rollDice`, `movePiece`, `startGame`).
 * The room validates them against the rules module, mutates the shared
 * state, and every client receives the resulting delta. The dice are
 * rolled on the server — the client never decides game outcomes.
 */
export class LudoRoom extends BaseGameRoom<LudoState> {
  readonly game = LUDO_DEFINITION;

  state = new LudoStateSchema();

  /** The pawns wait off the board for whoever takes over the seat. */
  protected override readonly takesReplacements = true;
  private readonly vacant = new Map<number, LudoPlayer>();

  private turnTimeout?: Delayed;
  /** The only move of a roll, about to play itself. */
  private forcedMove?: Delayed;
  private extraRolls = 0;
  private invalidRolls = 0;
  /** The die still rolls until then: no other throw. */
  private rollingUntil = 0;
  /** The current player holds the button. */
  private shaking = false;
  /** When the screens have shown the last roll or move: the robots wait for it. */
  private shownAt = 0;

  /**
   * Board geometry for THIS table, built once from the size the creator
   * picked. Cached on first use so the board can never re-space itself
   * mid-match: a player who has learned where the orange start sits must
   * not find it moved when the second seat joins.
   */
  private trackCache?: LudoTrack;

  /**
   * Drives seated bots through their turns. The room owns the state and
   * the two actions; the driver owns only the pacing and the decision
   * (see ludo-bot-driver.ts). Every arrow reads live state at call time,
   * so this can be built as a field initializer.
   */
  private readonly botDriver = new LudoBotDriver({
    track: () => this.track,
    isPlaying: () => this.state.phase === LIFECYCLE.PLAYING,
    currentPlayer: () => {
      const player = this.state.players.get(this.state.currentTurn);
      return player
        ? toBotSeat(player, this.hasBrain(player.userId), this.brainConfigFor(player.userId))
        : undefined;
    },
    seatedPlayers: () =>
      [...this.state.players.values()].map((player) =>
        toBotSeat(player, this.hasBrain(player.userId), this.brainConfigFor(player.userId)),
      ),
    diceValue: () => this.state.diceValue,
    legalMovesFor: (seat) => {
      const player = this.state.players.get(seat.userId);
      if (!player) return [];
      return this.movesOf(player);
    },
    roll: (seat) => {
      const player = this.state.players.get(seat.userId);
      if (player) this.rollAsBot(player);
    },
    move: (seat, pieceIndex) => {
      const player = this.state.players.get(seat.userId);
      if (player) this.applyMove(player, pieceIndex);
    },
    showingMs: () => Math.max(0, this.shownAt - this.clock.currentTime),
    schedule: (delayMs, fn) => this.clock.setTimeout(fn, delayMs),
  });

  private get track(): LudoTrack {
    if (!this.trackCache) {
      this.trackCache = createTrack(
        this.state.targetPlayers,
        this.state.variant as LudoVariant,
      );
    }
    return this.trackCache;
  }

  constructor() {
    super();
    // Register lifecycle + game messages. (Instance field initializers
    // cannot reference `super`, so this happens in the constructor.)
    // registerMessages merges in the generic room handlers — chat included.
    this.registerMessages({
      startGame: (client: Client) => this.handleStartGame(client),
      leave: (client: Client) => this.handleLeaveMessage(client),
      rollDice: (client: Client, message: { power?: unknown }) =>
        this.handleRollDice(client, message),
      diceShakes: (client: Client, message: { on?: unknown }) =>
        this.handleDiceShakes(client, message),
      movePiece: (client: Client, message: { pieceIndex?: number }) =>
        this.handleMovePiece(client, message),
    });
  }

  public override onCreate(options?: Parameters<BaseGameRoom<LudoState>["onCreate"]>[0]) {
    // The first rules the administrators left open; a restored table keeps its own.
    this.state.variant = Object.keys(LUDO_VARIANTS).find(isOpen) ?? "classic";
    super.onCreate(options);
  }

  /** Lobby player record factory — the Ludo player carries color + pieces. */
  protected createPlayerInstance(): LobbyPlayerLike {
    return new LudoPlayerSchema();
  }

  protected override onBeforeStart() {
    /*
     * Freeze the board geometry BEFORE handing out colors, so seat 0
     * always gets the first color of a table of exactly `targetPlayers`
     * players — a 3-player table never hands out green.
     */
    const track = this.track;

    // Assign deterministic colors and seats from lobby join order.
    const players = [...this.state.players.values()].sort(
      (a, b) => a.seat - b.seat,
    );

    players.forEach((lobbyPlayer, seatIndex) => {
      const ludoPlayer = new LudoPlayerSchema();
      carryLobbyPlayer(lobbyPlayer, ludoPlayer);
      ludoPlayer.color = track.colorAt(seatIndex);
      for (let pieceIndex = 0; pieceIndex < PIECES_PER_PLAYER; pieceIndex++) {
        const piece = new LudoPieceSchema();
        piece.index = pieceIndex;
        piece.position = -1;
        ludoPlayer.pieces.push(piece);
      }
      this.state.players.set(lobbyPlayer.userId, ludoPlayer);
    });

    // First player in seat order starts.
    this.state.currentTurn = players[0]?.userId ?? "";
    this.state.diceValue = 0;
    this.state.winnerUserId = "";
    this.extraRolls = 0;
    this.invalidRolls = 0;

    this.refreshDeadline();
  }

  /**
   * Only once the phase is PLAYING can a bot on the first seat take its turn
   * (the driver ignores turns outside a live match).
   */
  protected override startMatch(): boolean {
    const started = super.startMatch();
    if (started) this.syncBots();
    return started;
  }

  /** Player throws the die with a strength — the server decides the value. */
  private handleRollDice(client: Client, message: { power?: unknown }) {
    const player = this.currentPlayerBySession(client.sessionId);
    if (!player) return;
    this.rollFor(player, message?.power);
  }

  /** The die shakes in the card of who holds the button, for everybody else. */
  private handleDiceShakes(client: Client, message: { on?: unknown }) {
    const player = this.currentPlayerBySession(client.sessionId);
    const on = message?.on === true;
    if (!player || on === this.shaking) return;
    if (on && !this.canThrow(player)) return;
    this.shaking = on;
    this.broadcast("diceShakes", { userId: player.userId, on }, { except: client });
  }

  private stopShaking(userId: string) {
    if (!this.shaking) return;
    this.shaking = false;
    this.broadcast("diceShakes", { userId, on: false });
  }

  /** Cut off while holding the button: the die does not go on shaking for the others. */
  public override onDrop(client: Client) {
    const player = this.currentPlayerBySession(client.sessionId);
    if (player) this.stopShaking(player.userId);
    super.onDrop(client);
  }

  private canThrow(player: LudoPlayer) {
    return (
      this.state.phase === LIFECYCLE.PLAYING &&
      this.state.currentTurn === player.userId &&
      this.state.diceValue === 0 &&
      this.clock.currentTime >= this.rollingUntil
    );
  }

  /** The throw itself: its number is read on the die once it has stopped. */
  protected throwDie(player: LudoPlayer, power: unknown): PackedThrow {
    const { playerCount, offsets } = this.track;
    const arms = playerCount <= 4 ? 4 : playerCount <= 6 ? 6 : 8;
    const armOf = (color: string) => (offsets.get(color as LudoColor) ?? 0) / 13;
    const pawns = [...this.state.players.values()].flatMap(({ color, pieces }) =>
      [...pieces]
        .filter(({ jailedBy }) => !jailedBy)
        .map(({ index, position }) => pawnSpot(arms, armOf(color), position, index))
        .filter((spot) => spot !== null),
    );
    return rollDice(power, arms, FIRST_BASE[arms] + (360 / arms) * armOf(player.color), pawns);
  }

  /** A robot shakes the die or not, as it likes, and as long as it likes. */
  private rollAsBot(player: LudoPlayer) {
    if (this.shaking || !this.canThrow(player)) return;
    if (Math.random() < 0.5) return this.rollFor(player, 0.2);
    const heldMs = 400 + 1_400 * Math.random();
    this.shaking = true;
    this.broadcast("diceShakes", { userId: player.userId, on: true });
    this.delay(heldMs, () => {
      // The turn was lost meanwhile.
      if (!this.shaking) return;
      // As the button of the site: `powerAfter` in `dice-hold.ts`.
      this.rollFor(player, 0.2 + 0.8 * Math.min(1, (heldMs - 200) / 1_300));
    });
  }

  /**
   * Roll for `player` and resolve what follows — the server decides the
   * value. Shared by the human `rollDice` intent and the bot driver, so a
   * bot goes through exactly the same rules, broadcasts and turn handling
   * as a human.
   */
  private rollFor(player: LudoPlayer, power: unknown) {
    if (!this.canThrow(player)) return;

    const thrown = this.throwDie(player, power);
    const { value } = thrown;
    const rollMs = thrown.seconds * 1_000;
    this.shaking = false;
    this.rollingUntil = this.clock.currentTime + rollMs;
    this.invalidRolls = value === null ? this.invalidRolls + 1 : 0;
    const passes = this.invalidRolls >= MAX_INVALID;
    this.state.diceValue = value ?? 0;
    this.refreshDeadline();

    const moves = value === null ? [] : this.movesOf(player);
    this.shownAt =
      this.rollingUntil +
      (value === null ? INVALID_MS + BACK_MS : moves.length === 0 ? NOTHING_MS + BACK_MS : 0);

    /*
     * Announce the roll as an EVENT, not only as a state field.
     *
     * State is delivered as periodic patches, so successive writes in
     * one tick collapse into the last one. A roll that leads nowhere
     * sets diceValue and clears it again before any patch goes out, so
     * no client ever saw the number — which is why the dice sat frozen
     * for everyone but the roller, whose animation was local.
     */
    this.broadcast("diceRolled", {
      userId: player.userId,
      name: player.name,
      value,
      playable: moves.length,
      passes,
      throw: thrown,
    });

    // Leaning on an edge: no number, the same player throws again.
    if (value === null) {
      if (passes) this.endTurn(player);
      else this.syncBots();
      return;
    }

    if (moves.length === 0) {
      if (value === 6) {
        // Nothing can move, but a 6 still grants another roll.
        this.state.diceValue = 0;
        this.refreshDeadline();
        this.syncBots();
        return;
      }
      this.endTurn(player);
      return;
    }

    /*
     * A single forced move is not a decision, so play it for them.
     *
     * Delayed so the dice animation has time to land before the piece
     * sets off — instant would look like the board moved on its own.
     */
    if (moves.length === 1) {
      const forced = moves[0].pieceIndex;
      this.forcedMove = this.delay(rollMs + AUTO_MOVE_DELAY_MS, () => {
        // Skip if anything moved on in the meantime (the player got
        // there first, the turn timed out, the match ended).
        if (this.state.diceValue !== value) return;
        if (this.state.currentTurn !== player.userId) return;
        this.broadcast("autoMoved", { userId: player.userId });
        this.applyMove(player, forced);
      });
      return;
    }

    // Several options — wait for the player's choice.
    this.syncBots();
  }

  /** Player commits a move; the server validates and applies it. */
  private handleMovePiece(client: Client, message: { pieceIndex?: number }) {
    const player = this.currentPlayerBySession(client.sessionId);
    if (!player) return;

    const dice = this.state.diceValue;
    if (dice < 1 || dice > 6) return; // no roll pending

    const pieceIndex = Math.trunc(Number(message?.pieceIndex));
    if (
      !Number.isInteger(pieceIndex) ||
      pieceIndex < 0 ||
      pieceIndex >= PIECES_PER_PLAYER
    ) {
      return;
    }

    this.applyMove(player, pieceIndex);
  }

  /**
   * Move one of `player`'s pieces by the pending dice value.
   *
   * Shared by the player's own choice and by the auto-play that spares
   * them a forced move, so both paths go through exactly the same
   * validation, captures and turn handling.
   */
  private applyMove(player: LudoPlayer, pieceIndex: number) {
    const dice = this.state.diceValue;
    if (dice < 1 || dice > 6) return; // no roll pending

    const color = player.color as LudoColor;
    const piece = player.pieces[pieceIndex];
    if (!piece) return;

    const legal = this.movesOf(player).find((move) => move.pieceIndex === pieceIndex);
    if (!legal) return; // illegal — ignored
    // Played by hand first: it must not touch the next roll, which may be the same.
    this.forcedMove?.clear();
    const destination = legal.toPosition;

    const allPieces = this.seatedPlayers();
    const captures = resolveCaptures(
      this.track,
      color,
      destination,
      allPieces,
    );

    const steps = legal.fromPosition < 0 ? 1 : dice;
    const flies = captures.length > 0 || piece.jailedBy !== "";
    this.shownAt =
      this.clock.currentTime + (steps + 1) * STEP_MS + (flies ? FLIGHT_MS : BACK_MS);

    // Move the piece.
    piece.position = destination;
    piece.jailedBy = "";
    if (destination === this.track.finishedPosition) {
      player.finished = player.finished + 1;
    }

    // Send captured opponents back to base, or to jail (never from safe cells).
    if (captures.length > 0) {
      const destinationRing = this.track.ringIndexOf(color, destination);
      for (const other of this.state.players.values()) {
        if (other.userId === player.userId) continue;
        const otherColor = other.color as LudoColor;
        for (const opponentPiece of other.pieces) {
          if (
            opponentPiece.position >= 0 &&
            opponentPiece.position < this.track.homeColumnStart &&
            this.track.ringIndexOf(otherColor, opponentPiece.position) === destinationRing
          ) {
            opponentPiece.position = -1;
            if (this.track.rules.jail) opponentPiece.jailedBy = color;
            this.broadcast("pieceCaptured", {
              userId: other.userId,
              pieceIndex: opponentPiece.index,
              byUserId: player.userId,
            });
          }
        }
      }
    }

    this.broadcast("pieceMoved", {
      userId: player.userId,
      pieceIndex,
      // from: fromPosition,
      to: destination,
    });

    // Victory check.
    if (hasWon(snapshotPieces(player), this.track.finishedPosition)) {
      this.arrive(player);
      return;
    }

    // Extra turn (6, capture, finish) or pass.
    const move = {
      captures,
      finishes: destination === this.track.finishedPosition,
    };
    if (grantsExtraTurn(dice, move)) {
      this.extraRolls += 1;
      if (this.extraRolls >= MAX_EXTRA_ROLLS) {
        this.endTurn(player); // safety valve against endless 6-streaks
        return;
      }
      this.state.diceValue = 0; // same player rolls again
      this.refreshDeadline();
      this.syncBots();
      return;
    }

    this.endTurn(player);
  }

  /**
   * A player leaves for good: the last one at the table wins, otherwise the
   * match goes on and their turn passes. Settled BEFORE the base room frees
   * the seat: the turn order and the match report still need the leaver.
   *
   * A player who only lost the connection keeps their seat, as announced;
   * the turn clock (or `endTurn`, without a clock) plays around them.
   */
  public override onLeave(client: Client, code?: number) {
    const leaver = this.departingPlayer(client, code) as
      | LudoPlayer
      | undefined;
    if (leaver && !leaver.place) {
      leaver.connected = false;
      const others = this.stillPlaying().filter((player) => player !== leaver);
      if (code === CloseCode.CONSENTED && others.length === 1) {
        this.rank(others[0]);
        this.endMatch();
      } else if (
        this.state.currentTurn === leaver.userId &&
        (code === CloseCode.CONSENTED || this.state.turnDurationMs === 0)
      ) {
        this.endTurn(leaver);
      }
      if (code === CloseCode.CONSENTED) {
        this.vacant.set(leaver.seat, leaver);
        this.openJail(leaver.color);
      }
    }
    super.onLeave(client, code);
  }

  /** The newcomer plays the leaver's colour, pawns where they were. */
  protected override onSeatTakenOver(lobbyPlayer: LobbyPlayerLike) {
    const player = lobbyPlayer as LudoPlayer;
    const left = this.vacant.get(player.seat);
    if (!left) return;
    this.vacant.delete(player.seat);

    const color = left.color as LudoColor;
    player.color = color;
    player.finished = left.finished;
    for (const { index, position, jailedBy } of left.pieces) {
      const piece = new LudoPieceSchema();
      piece.index = index;
      // An opponent moved onto that cell meanwhile: back to the base, as two
      // colours never share one.
      piece.position = this.isTakenByOther(color, position) ? -1 : position;
      piece.jailedBy = jailedBy;
      player.pieces.push(piece);
    }
  }

  /** Who leaves for good lets their prisoners go back to their base. */
  private openJail(color: string) {
    const pieces = [...this.state.players.values(), ...this.vacant.values()].flatMap(
      (player) => [...player.pieces],
    );
    for (const piece of pieces) {
      if (piece.jailedBy === color) piece.jailedBy = "";
    }
  }

  private isTakenByOther(color: LudoColor, position: number): boolean {
    const { track } = this;
    const onRing = (at: number) => at >= 0 && at < track.homeColumnStart;
    if (!onRing(position)) return false;
    const cell = track.ringIndexOf(color, position);
    if (track.isSafeCell(cell)) return false;
    return this.seatedPlayers().some((other) =>
      other.pieces.some(
        (piece) =>
          onRing(piece.position) &&
          track.ringIndexOf(other.color, piece.position) === cell,
      ),
    );
  }

  protected override placeOf(player: LobbyPlayerLike): number {
    return (player as LudoPlayer).place;
  }

  private stillPlaying(): LudoPlayer[] {
    return [...this.state.players.values()].filter((player) => !player.place);
  }

  /** Gives a player the next place; the first one wins the match. */
  private rank(player: LudoPlayer) {
    player.place = this.state.players.size - this.stillPlaying().length + 1;
    if (player.place === 1) this.state.winnerUserId = player.userId;
  }

  /**
   * Four pawns home. The match goes on while a share of the stakes is still
   * to be won: without a stake, that is only the first place.
   */
  private arrive(player: LudoPlayer) {
    this.rank(player);
    const others = this.stillPlaying();
    if (player.place < this.state.stake.split.length && others.length > 1) {
      this.broadcast("playerArrived", {
        userId: player.userId,
        name: player.name,
        place: player.place,
      });
      this.endTurn(player);
      return;
    }
    if (others.length === 1 && others[0].connected) this.rank(others[0]);
    this.endMatch();
  }

  private endMatch() {
    const { winnerUserId } = this.state;
    this.finishMatch();
    this.turnTimeout?.clear();
    this.syncBots();
    this.broadcast("gameFinished", { winnerUserId });
  }

  public override async onDispose() {
    this.botDriver.dispose();
    this.turnTimeout?.clear();
    await super.onDispose();
  }

  /**
   * Host-editable settings: the rules and the per-turn budget. Only ever
   * picked from LUDO_VARIANTS and TURN_DURATION_OPTIONS (or 0 for unlimited)
   * — a client cannot smuggle in an arbitrary value. The base room already validated host rights,
   * the match-not-running gate and `targetPlayers`.
   */
  protected override onLobbySettingsApplied(
    message: LobbySettingsInput | undefined,
  ) {
    // A paid seat was paid for under the rules announced: they no longer change
    // once somebody else sits or asks to.
    const announced =
      this.state.stake.amount > 0 &&
      this.state.players.size + this.state.pendingPlayerRequests.size > 1;
    if (isLudoVariant(message?.variant) && isOpen(message.variant) && !announced) {
      this.state.variant = message.variant;
    }

    if (message?.hints === "oui" || message?.hints === "non") this.state.hints = message.hints;

    if (message?.turnDurationMs === undefined) return;
    const requested = Math.trunc(Number(message.turnDurationMs));
    if (
      requested === 0 ||
      (TURN_DURATION_OPTIONS as readonly number[]).includes(requested)
    ) {
      this.state.turnDurationMs = requested;
    }
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private currentPlayerBySession(sessionId: string): LudoPlayer | undefined {
    for (const player of this.state.players.values()) {
      if (
        player.sessionId === sessionId &&
        this.state.currentTurn === player.userId
      ) {
        return player;
      }
    }
    return undefined;
  }

  /**
   * Let the bot driver react to a turn/dice change. A no-op when the
   * current turn is a human's; the driver cancels any pending action.
   */
  private syncBots(): void {
    this.botDriver.onTurnChanged();
  }

  /**
   * Attach a brain to an already-seated account and start driving it. The
   * account may be anything — a bot is only the case where it came from
   * the pool. Errors silently when no such seat exists.
   */
  attachBrain(userId: string): void {
    this.registerBrain(userId);
    this.syncBots();
  }

  /**
   * A brain just took over a seat (resolved on join). Nudge the driver so
   * it starts playing immediately if it is already this seat's turn.
   */
  protected override onBrainAttached(_userId: string): void {
    this.syncBots();
  }

  private endTurn(player: LudoPlayer) {
    const roster = [...this.state.players.values()].sort(
      (a, b) => a.seat - b.seat,
    );
    const currentIndex = roster.findIndex((p) => p.userId === player.userId);
    // Next seats first, the player who just played last.
    const order = [
      ...roster.slice(currentIndex + 1),
      ...roster.slice(0, currentIndex + 1),
    ].filter((p) => p.finished < PIECES_PER_PLAYER);
    // Without a turn clock nothing would ever skip an absent player.
    const next =
      order.find((p) => p.connected || this.state.turnDurationMs > 0) ??
      order[0];

    this.extraRolls = 0;
    this.invalidRolls = 0;
    this.stopShaking(player.userId);
    this.state.diceValue = 0;
    this.state.currentTurn = next?.userId ?? "";
    this.refreshDeadline();
    this.syncBots();
  }

  private forceSkipTurn() {
    const current = this.state.players.get(this.state.currentTurn);
    if (current) {
      this.state.diceValue = 0;
      this.endTurn(current);
    }
  }

  /**
   * Expose the current turn's deadline to clients. With an infinite
   * budget (0) there is no deadline — and no ring — at all.
   */
  private refreshDeadline() {
    const budget = this.state.turnDurationMs;
    this.state.turnDeadline = budget > 0 ? this.clock.currentTime + budget : 0;
    // The turn ends when the screens say so: each roll gives the time back.
    this.armTurnTimeout();
  }

  /**
   * (Re)arm the force-skip timer from the current budget. A 0 budget
   * means "no time limit": the turn simply waits — nobody is skipped.
   */
  private armTurnTimeout() {
    this.turnTimeout?.clear();
    const budget = this.state.turnDurationMs;
    if (budget > 0) {
      this.turnTimeout = this.clock.setTimeout(() => this.forceSkipTurn(), budget);
    }
  }

  /** What `player` may do with the die on the table. */
  private movesOf(player: LudoPlayer) {
    return legalMoves(
      this.track,
      player.color as LudoColor,
      snapshotPieces(player),
      this.state.diceValue,
      this.seatedPlayers(),
    );
  }

  /**
   * Every seated player's pieces, for blocks and capture resolution.
   *
   * A list rather than a record keyed by color: the set of colors in
   * play depends on the table size, so a fixed record would have to be
   * pre-seeded with seats nobody occupies.
   */
  private seatedPlayers(): SeatedPlayer[] {
    return [...this.state.players.values()].map((player) => ({
      color: player.color as LudoColor,
      pieces: player.pieces.map((piece) => ({
        index: piece.index,
        position: piece.position,
      })),
    }));
  }
}

function snapshotPieces(player: LudoPlayer): RulePiece[] {
  return player.pieces.map((piece) => ({
    index: piece.index,
    position: piece.position,
    jailedBy: piece.jailedBy,
  }));
}

/** Plain-object view of a seat, for the bot driver (which stays Colyseus-free). */
function toBotSeat(
  player: LudoPlayer,
  brainControlled: boolean,
  brainConfig?: BrainConfig,
) {
  return {
    userId: player.userId,
    brainControlled,
    botDifficulty: player.botDifficulty,
    brainConfig,
    color: player.color,
    pieces: snapshotPieces(player),
  };
}
