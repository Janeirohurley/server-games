import { schema, t, type SchemaType } from "@colyseus/schema";

import {
  JoinRequestResultSchema,
  PendingRequestSchema,
  SpectatorSchema,
  type LobbyPlayerLike,
  type LobbyStateLike,
} from "../../rooms/schema/lobby-state.js";
import { StakeSchema } from "../../stakes/stake.js";
import { USUAL_RULES } from "./engine.js";

export type IkibuguzoStage =
  /** Both arrange their pebbles, each one hidden from the other. */
  | "prep"
  /** Something is being shown: the lids that open, or a whole turn. */
  | "show"
  /** The time of the one who plays is running. */
  | "turn"
  /** Between two rounds. */
  | "roundEnd"
  | "over";

/** `rounds`, `faster` and `even` are the engine's. */
export type IkibuguzoEndReason = "rounds" | "faster" | "even" | "forfeit";

export const IkibuguzoPlayerSchema = schema({
  // --- generic lobby fields (see the base room's contract) ---
  userId: t.string(),
  name: t.string(),
  sessionId: t.string().default(""),
  seat: t.uint8().default(0),
  connected: t.boolean().default(true),
  avatarUrl: t.string().default(""),
  voiceMuted: t.boolean().default(true),
  adminMuted: t.boolean().default(false),
  isBot: t.boolean().default(false),
  botDifficulty: t.string().default(""),

  // --- ikibuguzo ---
  /** 0 or 1: whose pits are whose in `board`. Given at the start. */
  side: t.uint8().default(0),
  /** Their preparation is done, or they are waiting for the next round. */
  ready: t.boolean().default(false),
});

export type IkibuguzoPlayer = SchemaType<typeof IkibuguzoPlayerSchema>;

/**
 * Everyone in the room receives this whole state, spectators included: a
 * preparation is NEVER in it. `board` stays empty until both are ready.
 */
export const IkibuguzoStateSchema = schema({
  // --- generic lobby fields (see the base room's contract) ---
  gameId: t.string(),
  gameName: t.string(),
  maxPlayers: t.uint8(),
  minPlayers: t.uint8(),
  targetPlayers: t.uint8(),
  phase: t.string().default("waiting"),
  startedAt: t.number().default(0),
  hostUserId: t.string().default(""),
  players: t.map(IkibuguzoPlayerSchema),
  pendingPlayerRequests: t.map(PendingRequestSchema),
  joinRequestResults: t.map(JoinRequestResultSchema),
  spectators: t.map(SpectatorSchema),
  stake: t.ref(StakeSchema),
  /** Closed by the site, then by the host: "chat,voice,video" (see site-rules.ts). */
  siteOff: t.string().default(""),
  hostOff: t.string().default(""),

  // --- ikibuguzo ---
  /** The rules of the table, as JSON. This very text is what is accepted. */
  rules: t.string().default(JSON.stringify(USUAL_RULES)),
  /** Who said yes to `rules`, by userId. */
  accepted: t.array("string"),
  stage: t.string().default(""),
  /** `[side 0, side 1]` as JSON, 16 numbers each. Empty while preparing. */
  board: t.string().default(""),
  /** The side that plays. */
  turnSide: t.uint8().default(0),
  /** Who starts this round. */
  starter: t.uint8().default(0),
  currentTurn: t.string().default(""),
  /** The time left in this stage, 0 when nobody is waited for. */
  turnSecondsLeft: t.uint8().default(0),
  /** Turns of this round, and since the last capture. */
  turns: t.uint16().default(0),
  withoutCapture: t.uint8().default(0),
  /** Counts what there is to show, so that nobody shows it twice. */
  shown: t.uint16().default(0),
  /** What led to `board`: `{ side, pit }` as JSON, empty at the start. */
  lastMove: t.string().default(""),
  /** The rounds already over, as JSON. */
  ends: t.string().default("[]"),
  /** "playing" | "win" | "draw". */
  outcome: t.string().default("playing"),
  outcomeReason: t.string().default(""),
  winnerUserId: t.string().default(""),
});

export type IkibuguzoState = SchemaType<typeof IkibuguzoStateSchema>;

// Structural conformance with the base room's contract.
const _player: LobbyPlayerLike = null as unknown as IkibuguzoPlayer;
const _state: LobbyStateLike = null as unknown as IkibuguzoState;
void _player;
void _state;
