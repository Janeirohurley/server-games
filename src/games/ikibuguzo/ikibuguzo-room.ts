import { type Client, type Delayed } from "colyseus";

import { BaseGameRoom, type LobbySettingsInput } from "../../rooms/base-game-room.js";
import { roomSnapshotStore } from "../../rooms/room-snapshot-store.js";
import { carryLobbyPlayer, type LobbyPlayerLike } from "../../rooms/schema/lobby-state.js";
import { getGameDefinition } from "../registry.js";
import {
  isPrep,
  matchEnd,
  movesOf,
  newRound,
  otherSide,
  play,
  readRules,
  rhythmOf,
  roundEnd,
  startPits,
  type Pits,
  type Round,
  type RoundEnd,
  type Rules,
  type Side,
} from "./engine.js";
import {
  IkibuguzoPlayerSchema,
  IkibuguzoStateSchema,
  type IkibuguzoEndReason,
  type IkibuguzoPlayer,
  type IkibuguzoStage,
  type IkibuguzoState,
} from "./ikibuguzo-state.js";

const DEFINITION = getGameDefinition("ikibuguzo");

if (!DEFINITION) {
  throw new Error("Ikibuguzo definition missing from the games registry");
}

/** Seconds to play. */
const TURN_SECONDS = 60;
/** The lids open, and the first player is shown. As in the site's `table.ts`. */
const REVEAL_MS = 2_300;
/** To read the end of a round, once its last turn has been shown. */
const ROUND_END_SECONDS = 12;

/**
 * The server decides everything: a player only sends a pit.
 *
 * The preparation is a secret. It stays in `preps`, out of the state, and goes
 * to nobody but its player. The engine is a copy of the site's.
 */
export class IkibuguzoRoom extends BaseGameRoom<IkibuguzoState> {
  readonly game = DEFINITION!;

  state = new IkibuguzoStateSchema();

  private rules: Rules = readRules(null);
  private preps: [Pits, Pits] = [startPits(), startPits()];
  private timer?: Delayed;
  private ticker?: Delayed;

  constructor() {
    super();
    this.registerMessages({
      startGame: (client: Client) => this.handleStartGame(client),
      leave: (client: Client) => this.handleLeaveMessage(client),
      acceptRules: (client: Client, message: { rules?: unknown }) =>
        this.handleAccept(client, message),
      prep: (client: Client, message: { pits?: unknown }) =>
        this.keepPrep(client, message),
      prepReady: (client: Client, message: { pits?: unknown }) =>
        this.handleReady(client, message),
      prepChange: (client: Client) => this.handleChange(client),
      prepSync: (client: Client) => this.sendPrep(client),
      sow: (client: Client, message: { pit?: unknown }) =>
        this.handleSow(client, message),
      shown: (client: Client, message: { shown?: unknown }) =>
        this.handleShown(client, message),
      nextRound: (client: Client) => this.handleNextRound(client),
    });
  }

  public override onCreate(options: Parameters<BaseGameRoom["onCreate"]>[0] = {}) {
    super.onCreate(options);
    const restored = roomSnapshotStore.restoring(options.restoreState);
    if (typeof restored?.state.rules === "string") {
      this.setRules(readRules(JSON.parse(restored.state.rules)));
    }
  }

  protected createPlayerInstance(): LobbyPlayerLike {
    return new IkibuguzoPlayerSchema();
  }

  /* The rules of the table ------------------------------------------------------ */

  private setRules(rules: Rules) {
    const text = JSON.stringify(rules);
    if (text === this.state.rules) return;
    this.rules = rules;
    this.state.rules = text;
    // They said yes to something else.
    this.state.accepted.clear();
  }

  protected override onLobbySettingsApplied(message: LobbySettingsInput | undefined) {
    this.setRules(readRules(message, this.rules));
  }

  /** With the text read by the player: the host may have just changed it. */
  private handleAccept(client: Client, message: { rules?: unknown }) {
    if (this.isStarted || message?.rules !== this.state.rules) return;
    const userId = this.playerBySession(client.sessionId)?.userId;
    if (!userId || this.state.accepted.includes(userId)) return;
    this.state.accepted.push(userId);
    this.refreshReadiness();
  }

  /** The other player has said yes to the rules. */
  protected override canStart(): boolean {
    if (!super.canStart()) return false;
    return [...this.state.players.values()].every(
      ({ userId, isBot }) =>
        isBot || userId === this.state.hostUserId || this.state.accepted.includes(userId),
    );
  }

  /* The preparation ---------------------------------------------------------------- */

  protected override onBeforeStart() {
    [...this.state.players.values()]
      .sort((a, b) => a.seat - b.seat)
      .forEach((seated, side) => {
        const player = new IkibuguzoPlayerSchema();
        carryLobbyPlayer(seated, player);
        player.side = side;
        this.state.players.set(seated.userId, player);
      });
    this.openRound();
  }

  private openRound() {
    const { state } = this;
    this.preps = [startPits(), startPits()];
    for (const player of state.players.values()) player.ready = false;
    state.board = "";
    state.lastMove = "";
    state.turns = 0;
    state.withoutCapture = 0;
    state.currentTurn = "";
    state.starter = this.ends().length ? otherSide(state.starter as Side) : Math.random() < 0.5 ? 0 : 1;
    state.turnSide = state.starter;
    if (this.rules.prep === "quatre") return this.reveal();
    this.enter("prep", this.rules.temps * 1_000, () => this.reveal());
  }

  /** The seated player who sends this, during the preparation. */
  private preparing(client: Client): IkibuguzoPlayer | undefined {
    if (this.state.stage !== "prep") return undefined;
    return this.playerBySession(client.sessionId) as IkibuguzoPlayer | undefined;
  }

  /** Each change is kept: when the time is over, the last one is played. */
  private keepPrep(client: Client, message: { pits?: unknown }) {
    const player = this.preparing(client);
    if (!player || player.ready || !isPrep(message?.pits)) return;
    this.preps[player.side as Side] = [...message.pits];
  }

  private handleReady(client: Client, message: { pits?: unknown }) {
    const player = this.preparing(client);
    if (!player || player.ready) return;
    if (message?.pits !== undefined && !isPrep(message.pits)) return;
    this.keepPrep(client, message);
    player.ready = true;
    if (this.allReady()) this.reveal();
  }

  /** « Changer encore », while the other one is not ready. */
  private handleChange(client: Client) {
    const player = this.preparing(client);
    if (player) player.ready = false;
  }

  /** Asked by a page that opens or comes back: their own pebbles, no others. */
  private sendPrep(client: Client) {
    const player = this.preparing(client);
    if (player) client.send("prepState", { pits: this.preps[player.side as Side] });
  }

  private allReady = () =>
    this.state.players.size > 1 &&
    [...this.state.players.values()].every(({ ready }) => ready);

  /** From here on, both preparations are for everyone to see. */
  private reveal() {
    this.publish(newRound(...this.preps, this.state.turnSide as Side));
    this.show(REVEAL_MS);
  }

  /* The turns ------------------------------------------------------------------------ */

  private round = (): Round => ({
    board: JSON.parse(this.state.board),
    side: this.state.turnSide as Side,
    turns: this.state.turns,
    withoutCapture: this.state.withoutCapture,
  });

  private ends = (): RoundEnd[] => JSON.parse(this.state.ends);

  private publish(round: Round) {
    this.state.board = JSON.stringify(round.board);
    this.state.turnSide = round.side;
    this.state.turns = round.turns;
    this.state.withoutCapture = round.withoutCapture;
    this.state.shown += 1;
  }

  /** Nobody's time runs while something is shown, and never longer than that. */
  private show(duration: number) {
    this.state.currentTurn = this.userOf(this.state.turnSide as Side);
    this.enter("show", duration, () => this.startTurn(), false);
  }

  private startTurn() {
    this.enter("turn", TURN_SECONDS * 1_000, () =>
      this.endRound({
        winner: otherSide(this.state.turnSide as Side),
        reason: "time",
        turns: this.state.turns,
      }),
    );
  }

  private isTheirTurn(client: Client): boolean {
    const { stage, currentTurn } = this.state;
    return (
      (stage === "show" || stage === "turn") &&
      currentTurn !== "" &&
      this.playerBySession(client.sessionId)?.userId === currentTurn
    );
  }

  /** The next player has seen it all: their time starts now. */
  private handleShown(client: Client, message: { shown?: unknown }) {
    if (this.state.stage !== "show" || message?.shown !== this.state.shown) return;
    if (this.isTheirTurn(client)) this.startTurn();
  }

  private handleSow(client: Client, message: { pit?: unknown }) {
    if (!this.isTheirTurn(client)) return;
    const before = this.round();
    const { side } = before;
    const move = movesOf(before.board[side], this.rules).find(
      ({ pit }) => pit === message?.pit,
    );
    if (!move) return client.send("moveRejected", {});

    const { turn, round } = play(before, move, this.rules);
    this.state.lastMove = JSON.stringify({ side, ...move });
    this.publish(round);
    const { duration } = rhythmOf(turn.steps);
    const end = roundEnd(round, this.rules);
    if (end) this.endRound(end, duration);
    else this.show(duration);
  }

  /* The ends -------------------------------------------------------------------------- */

  private endRound(end: RoundEnd, showing = 0) {
    const ends = [...this.ends(), end];
    this.state.ends = JSON.stringify(ends);
    const match = matchEnd(ends, this.rules);
    if (match) {
      return this.endMatch(match.winner < 0 ? "" : this.userOf(match.winner as Side), match.reason);
    }
    this.state.currentTurn = "";
    for (const player of this.state.players.values()) player.ready = false;
    this.enter("roundEnd", showing + ROUND_END_SECONDS * 1_000, () => this.openRound());
  }

  /** « Manche 2 »: at once when both ask, or when the time to read is over. */
  private handleNextRound(client: Client) {
    if (this.state.stage !== "roundEnd") return;
    const player = this.playerBySession(client.sessionId) as IkibuguzoPlayer | undefined;
    if (!player) return;
    player.ready = true;
    if (this.allReady()) this.openRound();
  }

  private endMatch(winnerUserId: string, reason: IkibuguzoEndReason) {
    this.stopClock();
    this.state.stage = "over";
    this.state.currentTurn = "";
    this.state.outcome = winnerUserId ? "win" : "draw";
    this.state.outcomeReason = reason;
    this.state.winnerUserId = winnerUserId;
    this.finishMatch();
  }

  public override onLeave(client: Client, code?: number) {
    const leaving = this.departingPlayer(client, code);
    super.onLeave(client, code);
    // Nobody plays ikibuguzo alone.
    if (leaving && this.state.outcome === "playing") {
      const other = [...this.state.players.values()].find(
        ({ userId }) => userId !== leaving.userId,
      );
      this.endMatch(other?.userId ?? "", "forfeit");
    }
  }

  public override async onDispose() {
    this.stopClock();
    await super.onDispose();
  }

  /* Time --------------------------------------------------------------------------------- */

  private userOf = (side: Side): string =>
    [...this.state.players.values()].find((player) => player.side === side)?.userId ?? "";

  private enter(stage: IkibuguzoStage, ms: number, then: () => void, counted = true) {
    this.stopClock();
    this.state.stage = stage;
    const deadline = this.clock.currentTime + ms;
    const count = () => {
      this.state.turnSecondsLeft = Math.min(
        255,
        Math.max(0, Math.ceil((deadline - this.clock.currentTime) / 1_000)),
      );
    };
    if (counted) {
      count();
      this.ticker = this.clock.setInterval(count, 250);
    }
    this.timer = this.clock.setTimeout(then, ms);
  }

  private stopClock() {
    this.timer?.clear();
    this.ticker?.clear();
    this.state.turnSecondsLeft = 0;
  }
}
