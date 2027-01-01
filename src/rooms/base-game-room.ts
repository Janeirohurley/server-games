import { isRemoved } from "../auth/removed.js";
import {
  Room,
  Client,
  CloseCode,
  ServerError,
  type Delayed,
  type Messages,
} from "colyseus";
import { randomUUID } from "node:crypto";

import {
  LIFECYCLE,
  JoinRequestResultSchema,
  PendingRequestSchema,
  SpectatorSchema,
  type LobbyStateLike,
  type LobbyPlayerLike,
  type LobbyPendingRequestLike,
  type LobbyJoinRequestResultLike,
  type LobbySpectatorLike,
} from "./schema/lobby-state.js";
import type { RealtimeIdentity } from "../auth/verify-token.js";
import type { GameDefinition } from "../games/registry.js";
import { RoomChat, type RoomChatRequest, type TypingParticipant } from "./room-chat.js";
import { isClosed, onRules, TALK, talkList, type Talk } from "../site-rules.js";
import { roomSnapshotStore, SNAPSHOT_TTL_MS } from "./room-snapshot-store.js";
import { termsOf } from "../stakes/stake.js";
import { PaidTable, readPaidEntry, type VoidReason } from "../paid/paid-table.js";
import {
  reportMatchFinished,
  type ParticipantReport,
  type StakePayout,
} from "../profile/profile-reporting.js";
import {
  claimBots,
  releaseBots,
  resolveBrain,
  type BrainConfig,
  type ClaimedBot,
} from "../bots/bot-client.js";

/**
 * How long a dropped player's seat is held before it is released.
 * The Colyseus SDK retries automatically in that window, so a network
 * blip does not eject someone from the match.
 */
const RECONNECTION_GRACE_SECONDS = 30;
/**
 * Refused before the table exists. This code travels as an HTTP status, which
 * stops at 599: 4014 or 4020 would become a bare error 500, without a reason.
 */
const REFUSED = { closed: 414, paid: 420 };
/** Full-screen "Prêts ?" pause before every match: nobody starts cold. */
const START_COUNTDOWN_SECONDS = 3;
const JOIN_REQUEST_TTL_MS = 10 * 60 * 1_000;
const JOIN_REQUEST_SWEEP_MS = 30 * 1_000;
const CLOSED_ROOM_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * How long an un-started lobby is kept in memory after its LAST client
 * drops (tab closed, laptop asleep, network cut). Colyseus' own
 * auto-dispose tears the room down ~1 s after the reconnection window,
 * which kills every invite link minted before the drop. We take over that
 * decision: the lobby survives its clients, and is only reclaimed once
 * this window elapses with nobody back.
 */
export const WAITING_LOBBY_KEEPALIVE_MS = 30 * 60 * 1_000;

/**
 * A dropped (browser gone, network cut) participant's record is kept
 * through the reconnection grace, then REAPED: without this, a seat
 * abandoned in the lobby stayed occupied forever — a ghost player the
 * room could never start with, and a ghost spectator that inflated the
 * counter. During a LIVE match the seat is deliberately kept: the
 * match outcome depends on it (forfeit rules), not on lobby readiness.
 */

/** How many onlookers a room accepts on top of its players. */
const MAX_SPECTATORS = 20;

/**
 * What a client asks to be when it joins.
 *   - "play":  request a seat — takes effect only once an admin approves
 *   - "watch": become a spectator immediately, no approval needed
 */
export type JoinMode = "play" | "watch";

/** How a connection ends — decides what happens to the seat. */
export type DepartureKind =
  | "consented"   // deliberate leave (UI action, double-confirmed)
  | "dropped"     // unexpected: seat held for RECONNECTION_GRACE_SECONDS
  | "evicted";    // server-side removal (kick/room close)

/**
 * Host-editable lobby settings. The room applies whatever it knows
 * (`targetPlayers` here); games plug their own knobs (Ludo's turn
 * budget) through `onLobbySettingsApplied`. Fields are optional so a
 * client can tweak a single value in one round-trip.
 */
export interface LobbySettingsInput {
  targetPlayers?: number;
  turnDurationMs?: number;
  /** The rules the game is played with, for the games that have several. */
  variant?: string;
  /** Ludo: « oui » or « non », the help on the screens. */
  hints?: string;
}

/**
 * Generic base room for every game on the platform.
 *
 * Owns the parts that have nothing to do with any specific game:
 *   - authenticated joins (JWT issued by the Next.js platform)
 *   - roles: players / pending join requests / spectators, kept disjoint
 *   - admin approval for every player seat
 *   - the WAITING → READY → PLAYING → FINISHED → CLOSED lifecycle
 *   - capacity from the game definition; spectators stay outside it
 *   - reconnection handling (onDrop/onReconnect) keyed by stable userId
 *   - voluntary leave vs unexpected drop, with distinct consequences
 *   - admin transfer to the most senior remaining player
 *   - the room's ephemeral chat (see room-chat.ts)
 *
 * Game rules are intentionally absent here. Subclasses (see
 * games/ludo/ludo-room.ts) add their own state and messages and call
 * `startMatch()` when the platform lifecycle allows it.
 */
export abstract class BaseGameRoom<
  TState extends LobbyStateLike = LobbyStateLike,
> extends Room<{ state: TState }> {
  /** The game this room runs — provided by each game's room subclass. */
  abstract readonly game: GameDefinition;

  /**
   * Voice/video rides on LiveKit (media transport, server `livekit`),
   * NOT on Colyseus: this room carries only the LOGICAL voice state
   * (`voiceMuted` / `adminMuted` through `voice:mute` and
   * `voice:admin-mute`) that rosters display, and it authorizes media
   * joins via `/api/room-membership/:roomId`. No SDP/ICE ever crosses
   * this room — there is deliberately no WebRTC signaling plugin here.
   */

  /** Identity attached per session by onAuth. */
  private identities = new Map<string, RealtimeIdentity>();
  /**
   * Sessions with a live transport. A session absent from here is stale
   * (dropped socket, grace pending or already finalised) — a fresh join
   * by the same user may replace it instead of being refused.
   */
  private liveSessions = new Set<string>();
  /**
   * Bot seats leased from the platform pool, keyed by bot userId. A bot
   * has no session and is never "dropped", so it is tracked separately
   * from `players` bookkeeping: this set is what gets released back to
   * the pool when the room closes or disposes.
   */
  private readonly botUserIds = new Set<string>();
  /**
   * Seats handed to a brain at runtime — ANY account, not just a pool
   * bot. A brain is a controller, not an identity: this set records
   * which seats it drives, independently of who the account is.
   */
  private readonly brainSeats = new Set<string>();
  /**
   * Bots the creator asked for, and how many are still being seated. The
   * pool claim is asynchronous, so the creator can already be on the
   * board while bots are still arriving — these counters drive the
   * `seatState` events that tell clients the table is being prepared.
   */
  private botsRequested = 0;
  private botsPending = 0;
  /** Strategy knobs per brain-driven seat, keyed by user id. */
  private readonly brainConfigs = new Map<string, BrainConfig>();
  /** Per-room grace (constructor default; onCreate may narrow it). */
  protected reconnectionGraceSeconds = RECONNECTION_GRACE_SECONDS;
  /**
   * Length of the countdown before the match. Public and editable only for
   * the tests, which need not wait three seconds.
   */
  public startCountdownMs = START_COUNTDOWN_SECONDS * 1_000;
  /** Set between the host's start request and the actual flip to PLAYING. */
  private countdownTimer?: Delayed;
  private started = false;
  /** Between the end of the countdown and the start: the site is asked. */
  private funding = false;
  /** Set when every seat pays its entry on sitting down (see src/paid). */
  private paid?: PaidTable;
  /** Entries still in the pot of a paid match, after the start. */
  private paidRunning = false;
  /** The room is being shut down: whatever ends now is not a result. */
  private interrupted = false;
  /** The session a paid player last lost, whose grace alone counts. */
  private readonly lostSessions = new Map<string, string>();
  /** Someone quit on purpose: the match counts even if the others vanish. */
  private someoneQuit = false;
  /** A lost connection is ending the match right now. */
  private endedByLoss = false;
  /** Won because the others were lost, while the winner is offline too. */
  private awaitedWinner?: { userId: string; settle: () => void };
  /** Closed by an administrator for this table alone. */
  private adminOff: Talk[] = [];
  private stopRules?: () => void;
  private disposed = false;
  private closed = false;
  /** When the table really opened: Colyseus counts again after a restart. */
  private openedAt = Date.now();
  /** Country of each seated player with a public one, never sent to the room. */
  private countries: Record<string, string> = {};
  /** Until when a lost seat is kept; 0 once its player left with a result. */
  private readonly away: Record<string, number> = {};
  private closing = false;
  private closedRetentionExpired = false;
  /**
   * A lobby revived from a durable snapshot is kept alive with
   * `autoDispose` off so its invite link survives the restart; the first
   * live join hands the normal dispose-on-empty lifecycle back.
   */
  private revivedFromSnapshot = false;
  /**
   * A waiting lobby whose last client dropped is kept alive past the
   * reconnection window so pre-shared invite links keep working. The
   * reaper reclaims the room (and its snapshot) if nobody comes back.
   */
  private keptAliveWithoutClients = false;
  private keepAliveReaper?: Delayed;
  private joinRequestSweep?: Delayed;
  /** Serializes retries while the first durable registration is in flight. */
  private joinRequestRegistrations = new Map<string, Promise<boolean>>();
  /** Prevents concurrent host decisions from passing capacity checks together. */
  private joinRequestMutationQueue: Promise<unknown> = Promise.resolve();

  /**
   * This room's chat. Every game inherits it — nothing below is
   * game-specific, and no game implements its own.
   */
  protected readonly chat = new RoomChat();

  public onCreate(
    options: {
      targetPlayers?: number;
      /** How many platform bots the host asked to seat (0 = none). */
      bots?: number;
      reconnectionGrace?: number;
      restoreState?: unknown;
      /** `{ amount, split, unit }`: each player pays when they sit down. */
      entry?: unknown;
    } = {},
  ) {
    const def = this.game;

    // Anyone may create a table with any options: only a snapshot this process
    // is restoring itself is believed, never one that came from a player.
    const restored = roomSnapshotStore.restoring(options.restoreState);
    if (!restored && isClosed(`game:${def.id}`)) {
      throw new ServerError(REFUSED.closed, "Game is not available");
    }

    /*
     * Validate the requested table size against the game's own list of
     * allowed player counts — a client cannot smuggle in a size the
     * game does not support. Default: the game's largest table.
     */
    const requested = Math.trunc(Number(options.targetPlayers) || 0);
    const allowed = def.allowedPlayerCounts;
    const fallback =
      allowed && allowed.length > 0
        ? allowed[allowed.length - 1]
        : def.maxPlayers;
    const valid =
      requested > 0 &&
      requested <= def.maxPlayers &&
      (!allowed || allowed.includes(requested));
    this.state.targetPlayers = valid ? requested : fallback;
    this.state.gameId = def.id;
    this.state.gameName = def.name;
    this.state.maxPlayers = def.maxPlayers;
    this.state.minPlayers = def.minPlayers;
    this.state.phase = LIFECYCLE.WAITING;

    if (options.entry !== undefined) {
      this.preparePaidTable(options.entry, Number(options.bots) || 0);
    }

    if (restored) {
      this.restoreLobbyState(restored.state);
      const { openedAt, countries, creatorUserId } = restored.options;
      this.openedAt = Math.min(readNumber(openedAt, this.openedAt), this.openedAt);
      this.countries = { ...countries };
      if (creatorUserId) this.state.hostUserId = creatorUserId;
    }
    this.adminOff = talkList(restored?.options.adminOff);
    this.stopRules = onRules(() => this.applyTalk());
    this.applyTalk();
    this.closed = this.state.phase === LIFECYCLE.CLOSED;
    if (this.closed || this.closing) {
      this.autoDispose = false;
    } else if (restored) {
      // A lobby revived from a durable snapshot has no live client yet, so
      // Colyseus' seat-reservation timer would auto-dispose it ~15 s after
      // boot — killing every invite link minted before the restart even
      // though the snapshot is still valid. Keep it alive; `onJoin` hands the
      // normal dispose-on-empty lifecycle back as soon as a client arrives.
      // The TTL callback only reaps a lobby that stayed empty the whole
      // snapshot window (a room with no live client never triggers onLeave).
      this.revivedFromSnapshot = true;
      this.autoDispose = false;
      this.clock.setTimeout(() => {
        if (this.clients.length === 0) {
          void roomSnapshotStore
            .remove(this.roomId)
            .then(() => this.disconnect());
        }
      }, SNAPSHOT_TTL_MS);
    }

    this.refreshMetadata();

    /*
     * Room capacity = players + spectators. Spectators never occupy a
     * player seat; player seats are enforced by approval, not by the
     * client budget. The board stays joinable for onlookers even once
     * every seat is taken.
     */
    this.maxClients = def.maxPlayers + MAX_SPECTATORS;

    /*
     * Seat the bots the host asked for. A restored room already carries
     * its bot seats in the restored player map, so only a fresh room
     * claims from the platform pool. One seat is always left for the
     * human creator: a bot-only table has no one to start it.
     */
    if (!restored) {
      const requestedBots = Math.trunc(Number(options.bots) || 0);
      const maxBots = Math.max(
        0,
        Math.min(this.state.targetPlayers, def.maxPlayers) - 1,
      );
      const botCount = Math.min(requestedBots, maxBots);
      if (botCount > 0) {
        this.botsRequested = botCount;
        this.botsPending = botCount;
        void this.seatRequestedBots(botCount);
      }
    }

    /*
     * Reconnection grace, overridable per room (2–120 s). Legitimate
     * uses: integration tests (a real 30 s wait per case is not one),
     * kiosk setups. A client-suggested value only ever applies to a
     * room its creator asked for — and the SDK's own auto-retry still
     * governs how fast a real reconnection happens.
     */
    const grace = Math.trunc(Number(options.reconnectionGrace) || 0);
    // In a paid match the time to come back is the site's, never a player's.
    if (grace >= 2 && grace <= 120 && !this.paid) {
      this.reconnectionGraceSeconds = grace;
    }

    this.joinRequestSweep = this.clock.setInterval(
      () => this.expirePendingJoinRequests(),
      JOIN_REQUEST_SWEEP_MS,
    );
    if (this.closed) this.scheduleClosedRoomCleanup();
  }

  /** Verify the platform JWT and remember the caller's identity. */
  public async onAuth(client: Client, options: JoinOptions = {}) {
    const identity = await this.verifyIdentity(options.token);
    if (isRemoved(identity.userId)) throw new ServerError(4_003, "Not authenticated");

    // One simultaneous connection per user, whatever the role: a second
    // tab would fight over the same seat/spectator record. A session
    // whose transport is gone (drop mid-grace) does not count — the
    // user may rejoin right away through a new page load.
    const existingSession = this.sessionIdOfUser(identity.userId);
    if (existingSession) {
      if (this.liveSessions.has(existingSession)) {
        throw new ServerError(4_009, "Already connected to this room");
      }
      this.identities.delete(existingSession);
    }

    this.identities.set(client.sessionId, identity);
    return identity;
  }

  /**
   * Overridable hook so tests (or a future integration) can substitute a
   * different identity source. Default: verify the platform JWT — user
   * tokens and guest tokens both accepted; guests may only ever watch.
   */
  protected async verifyIdentity(token?: string): Promise<RealtimeIdentity> {
    const { verifyAnyRealtimeToken } = await import("../auth/verify-token.js");
    return verifyAnyRealtimeToken(token ?? "");
  }

  /**
   * Route every fresh connection by role.
   *
   * A returning player (seat held through the reconnection grace or a
   * still-registered player record) reclaims their seat without any
   * approval — reconnection must never go through the request queue
   * again. Everything else lands as spectator or pending request.
   */
  public async onJoin(client: Client, options: JoinOptions = {}) {
    const identity = this.identities.get(client.sessionId);
    if (!identity) {
      throw new ServerError(4_003, "Not authenticated");
    }
    this.liveSessions.add(client.sessionId);

    // A lobby revived from a durable snapshot is kept alive with
    // `autoDispose` off so its invite link survives the restart. Now that a
    // live client is here, the normal dispose-on-empty lifecycle resumes.
    if (this.revivedFromSnapshot) {
      this.revivedFromSnapshot = false;
      this.autoDispose = true;
    }
    // A live client is here: an empty-lobby keepalive is no longer needed.
    this.releaseWaitingLobbyKeepAlive();

    // Tell the arriving client whether the table is still being prepared
    // (platform bots being seated) so it can render the "préparation"
    // state instead of an apparently empty board.
    this.sendSeatState(client);

    if (this.closed) {
      const canRecoverClosedRoom =
        identity.userId === this.state.hostUserId ||
        Boolean(this.state.players.get(identity.userId)) ||
        Boolean(this.state.spectators.get(identity.userId)) ||
        [...this.state.joinRequestResults.values()].some(
          (result) => result.userId === identity.userId,
        );
      if (!canRecoverClosedRoom) {
        this.liveSessions.delete(client.sessionId);
        throw new ServerError(4_012, "Room is closed");
      }
      if (
        !this.state.players.get(identity.userId) &&
        !this.state.spectators.get(identity.userId)
      ) {
        this.addSpectator(identity, client.sessionId);
      }
      this.sendChatSnapshot(client);
      if (this.closed) client.send("roomClosed", {});
      return;
    }

    const mode: JoinMode = options.mode === "watch" ? "watch" : "play";

    // 1) Returning accepted player: seat reclaim, no approval.
    const returning = this.state.players.get(identity.userId);
    if (returning) {
      this.reclaimPlayerSeat(returning, client.sessionId);
      this.sendChatSnapshot(client);
      this.broadcast("playerReconnected", { userId: identity.userId });
      void this.maybeAttachBrain(identity.userId);
      return;
    }

    // 2) Spectator mode: immediate, never capacity-bound.
    if (mode === "watch") {
      this.addSpectator(identity, client.sessionId);
      this.sendChatSnapshot(client);
      this.broadcast("spectatorJoined", {
        userId: identity.userId,
        spectators: this.state.spectators.size,
      });
      return;
    }

    // 3) Play mode. Guests NEVER seat — watching is the only thing an
    //    anonymous viewer can do. Redirect them to spectatorship.
    if (identity.guest) {
      this.addSpectator(identity, client.sessionId);
      this.sendChatSnapshot(client);
      this.broadcast("spectatorJoined", {
        userId: identity.userId,
        spectators: this.state.spectators.size,
      });
      return;
    }

    // 4) Play mode: the creator's own first join is auto-approved —
    //    onCreate already registered them as admin, so their arrival is
    //    recognised by userId, not by connection order. Every other seat
    //    needs admin approval (section 5 of the spec).
    // 4) Play mode: the creator's own first join is auto-approved —
    //    onCreate already registered them as admin, so their arrival is
    //    recognised by userId, not by connection order. Every other seat
    //    needs admin approval (section 5 of the spec). Bots seated up
    //    front do not count: they never take the host role, so the first
    //    HUMAN arrival is still the auto-approved creator.
    const humansSeated = [...this.state.players.values()].filter(
      (player) => !player.isBot,
    ).length;
    const isCreatorArrival =
      humansSeated === 0 &&
      (!this.state.hostUserId || identity.userId === this.state.hostUserId);
    if (isCreatorArrival) {
      if (this.paid) await this.openPaidTable(this.paid, identity.userId, client);
      this.seatPlayer(identity, client.sessionId);
      this.sendChatSnapshot(client);
      void this.maybeAttachBrain(identity.userId);
      return;
    }

    const acceptedRequest = this.latestJoinRequestResult(identity.userId, "accepted");
    if (acceptedRequest && this.seatsOpen()) {
      const refused = await this.payForSeat(identity.userId, client.sessionId);
      if (refused) {
        this.clearJoinRequestResults(identity.userId, "accepted");
        this.addSpectator(identity, client.sessionId);
        this.sendChatSnapshot(client);
        client.send("joinRequestRejected", {
          userId: identity.userId,
          requestId: acceptedRequest.requestId,
          reason: refused,
        });
        return;
      }
      this.seatPlayer(identity, client.sessionId);
      client.send("joinRequestApproved", acceptedRequest);
      this.sendChatSnapshot(client);
      void this.maybeAttachBrain(identity.userId);
      return;
    }

    // A request is room state, not a socket event. Rejoining a room with an
    // existing pending entry must restore it instead of creating a new one.
    const pendingRequest = this.state.pendingPlayerRequests.get(identity.userId);
    if (pendingRequest) {
      client.send("joinRequestRegistered", {
        requestId: pendingRequest.requestId,
        status: "pending",
        requestedAt: pendingRequest.requestedAt,
      });
      this.sendChatSnapshot(client);
      return;
    }

    const previousOutcome = this.latestJoinRequestResult(identity.userId);
    if (
      previousOutcome &&
      previousOutcome.status !== "accepted" &&
      Date.now() - previousOutcome.updatedAt < JOIN_REQUEST_TTL_MS
    ) {
      // A reconnect must restore the prior terminal result, not silently
      // turn a rejected/expired request into a brand-new pending request.
      // The player can explicitly submit a new request from the UI.
      this.sendChatSnapshot(client);
      return;
    }

    if (this.hasLeft(identity.userId)) {
      throw new ServerError(4_013, "You left this match — join as spectator");
    }
    if (!this.seatsOpen()) {
      // Most matches in progress do not accept new players; watching
      // remains available (section 13).
      throw new ServerError(4_010, "Match already started — join as spectator");
    }
    if (this.state.players.size + this.acceptedSeatReservations() >= this.state.targetPlayers) {
      throw new ServerError(4_011, "Room is full — join as spectator");
    }

    if (this.state.stake.amount > 0) {
      // Nobody asks for a seat without having read the stake: they look on
      // first, then say yes to it (`requestJoinAsPlayer`).
      this.addSpectator(identity, client.sessionId);
      this.sendChatSnapshot(client);
      return;
    }

    await this.enqueueJoinRequest(identity);
    this.sendChatSnapshot(client);
    // The requester keeps their connection open and watches read-only
    // until an admin approves or rejects (client renders the pending
    // banner over the read-only board).
  }

  /** Unexpected disconnection: hold roles open for a reconnection window. */
  public onDrop(client: Client) {
    const identity = this.identities.get(client.sessionId);
    if (!identity) return;
    this.markSessionDown(client.sessionId, identity.userId, "dropped");
    if (this.state.players.get(identity.userId)?.sessionId === "") {
      this.away[identity.userId] = Date.now() + this.reconnectionGraceSeconds * 1_000;
      this.refreshMetadata(false);
    }
    // `allowReconnection` returns a promise whose REJECTION is the normal
    // outcome: it rejects with "expired" when the grace window elapses, and
    // immediately with "not joined" when the socket died before the join
    // handshake completed (a tab closed mid-load, a refresh during connect).
    // Left unhandled, each of those printed a full Colyseus stack trace into
    // the production logs on every departure, burying anything real. The
    // departure itself is handled by onLeave, which fires either way — so
    // there is nothing to do here but acknowledge the rejection.
    this.allowReconnection(client, this.reconnectionGraceSeconds).catch(
      () => undefined,
    );
    // If this was the last client of an un-started lobby, Colyseus would
    // dispose the room right after the grace and break every invite link.
    // Keep it reachable; the reaper reclaims it if nobody returns.
    this.keepWaitingLobbyAlive();
  }

  /** A dropped player made it back inside the grace window. */
  public onReconnect(client: Client) {
    const identity = this.identities.get(client.sessionId);
    if (!identity) {
      // Taken out by an administrator while their connection was lost.
      client.send("accountClosed");
      client.leave(CloseCode.CONSENTED);
      return;
    }
    this.releaseWaitingLobbyKeepAlive();

    const player = this.state.players.get(identity.userId);
    if (player) {
      this.reclaimPlayerSeat(player, client.sessionId);
      this.sendChatSnapshot(client);
      this.broadcast("playerReconnected", { userId: identity.userId });
      return;
    }

    const spectator = this.state.spectators.get(identity.userId);
    if (spectator) {
      spectator.sessionId = client.sessionId;
      this.sendChatSnapshot(client);
    }
  }

  /**
   * Final leave. Fired directly for a deliberate close (consented), or
   * after the reconnection window expired following onDrop. The two
   * outcomes differ: a drop already went through its grace period, a
   * consented leave is an explicit, confirmed departure.
   */
  public onLeave(client: Client, code?: number) {
    const identity = this.identities.get(client.sessionId);
    if (!identity) return;

    const kind: DepartureKind =
      code === CloseCode.CONSENTED ? "consented" : "dropped";
    this.handleDeparture(identity.userId, client.sessionId, kind);

    // No ghost "…" in the indicator: the session is over for good.
    this.sendTyping(this.chat.stopTyping(identity.userId));
  }

  // ------------------------------------------------------------------
  // Protected API for game subclasses
  // ------------------------------------------------------------------

  /**
   * Concrete player record factory. Game rooms compose their own player
   * schema (lobby fields + game fields) so the base room only relies on
   * the structural LobbyPlayerLike contract.
   */
  protected abstract createPlayerInstance(): LobbyPlayerLike;

  /**
   * Register a game's message handlers.
   *
   * Games call this instead of assigning `this.messages` directly, so
   * the generic handlers every room needs — chat, join requests, room
   * administration — are merged in and cannot be forgotten.
   */
  protected registerMessages(handlers: Messages<this>) {
    // MERGE, never replace: `this.messages` may already carry handlers
    // registered at construction time (framework behaviour), and a
    // plain replacement would silently drop them. Games only add their
    // own handlers; the room's generic ones (chat, join requests,
    // admin actions) are merged in below.
    this.messages = { ...this.messages, ...this.roomMessages(), ...handlers };
  }

  /** Handlers every room gets, whatever game it runs. */
  private roomMessages(): Messages<this> {
    return {
      chatMessage: (client: Client, message: RoomChatRequest) =>
        this.handleChatMessage(client, message),
      chatSync: (client: Client) => this.sendChatSnapshot(client),
      chatTyping: (client: Client, message: { isTyping?: boolean }) =>
        this.handleChatTyping(client, message),

      // Join requests (section 5).
      requestJoinAsPlayer: (
        client: Client,
        message: { requestId?: string; agreed?: string },
      ) => this.handleJoinRequest(client, message),
      cancelJoinRequest: (client: Client) => this.handleCancelRequest(client),

      // Admin actions (sections 5, 6, 12) — host-only, validated here.
      approveJoin: (client: Client, message: { userId?: string; requestId?: string }) =>
        this.handleApproveJoin(client, message),
      rejectJoin: (client: Client, message: { userId?: string; requestId?: string }) =>
        this.handleRejectJoin(client, message),
      closeRoom: (client: Client) => this.handleCloseRoom(client),
      updateLobbySettings: (client: Client, message: unknown) =>
        this.handleLobbySettings(client, message),

      // Deliberate leave via UI (section 10) — after double confirmation
      // client-side, so the server treats it as final.
      leaveRoom: (client: Client) => this.handleLeaveMessage(client),

      // Bot-seating progress on demand: a freshly-created table may have
      // missed the async `seatState` broadcasts, so it can ask directly.
      querySeatState: (client: Client) => this.sendSeatState(client),

      // Voice: the LOGICAL mute state, for the roster UI. Only seated
      // players may ever set it; the server is the source of truth.
      "voice:mute": (client: Client, message: { muted?: boolean }) =>
        this.handleVoiceMute(client, message),

      // Admin power over the call (user request): the room creator may
      // remotely mute ANOTHER seated player. The target cannot unmute
      // themselves until the admin lifts it — the server enforces both.
      "voice:admin-mute": (
        client: Client,
        message: { userId?: string; muted?: boolean },
      ) => this.handleAdminMute(client, message),

      // The host opens and closes the chat, the sound and the picture of
      // their own table, before and during the match.
      setTalk: (client: Client, message: { name?: unknown; open?: unknown }) => {
        if (!this.isAdmin(client.sessionId)) return;
        // One at a time: two quick orders never undo each other.
        const others = this.state.hostOff.split(",").filter((name) => name !== message?.name);
        this.state.hostOff = talkList(message?.open === true ? others : [...others, message?.name]).join();
        this.applyTalk();
        this.refreshMetadata();
      },
    };
  }

  /** Called by the site, for an administrator (see app.config.ts). */
  public setAdminOff(off: unknown) {
    this.adminOff = talkList(off);
    this.applyTalk();
    this.refreshMetadata();
  }

  /** Called by the site for an excluded account: like leaving for good. */
  public removePlayer(userId: string) {
    const sessions = [...this.identities].flatMap(([sessionId, identity]) =>
      identity.userId === userId ? [sessionId] : [],
    );
    for (const sessionId of sessions) {
      const client = this.clients.find((item) => item.sessionId === sessionId);
      if (client && this.liveSessions.has(sessionId)) {
        // Said first: otherwise their screen takes it for a lost connection.
        client.send("accountClosed");
        client.leave(CloseCode.CONSENTED);
        continue;
      }
      // Connection already lost: the seat is theirs one last time, to leave it.
      const seat = this.state.players.get(userId) ?? this.state.spectators.get(userId);
      if (seat?.sessionId === "") seat.sessionId = sessionId;
      this.onLeave({ sessionId } as Client, CloseCode.CONSENTED);
    }
  }

  private talkClosed(name: Talk): boolean {
    return `${this.state.siteOff},${this.state.hostOff}`.split(",").includes(name);
  }

  /** The site has the last word: the host cannot open what it closed. */
  private applyTalk() {
    this.state.siteOff = TALK.filter(
      (name) =>
        isClosed(name) ||
        isClosed(`${name}:${this.game.id}`) ||
        this.adminOff.includes(name),
    ).join();
    if (this.talkClosed("chat")) this.sendTyping(this.chat.clearTyping());
    if (this.talkClosed("voice")) {
      for (const player of this.state.players.values()) player.voiceMuted = true;
    }
  }

  /** A seated player toggles their logical microphone state. */
  private handleVoiceMute(client: Client, message: { muted?: boolean }) {
    const player = this.playerBySession(client.sessionId);
    if (!player) return; // spectators and guests have no mic on the roster

    // An admin-imposed mute can only be lifted by the admin.
    if (player.adminMuted && message?.muted === false) return;
    if (this.talkClosed("voice") && message?.muted === false) return;

    player.voiceMuted = message?.muted !== false;
  }

  /**
   * Admin remotely mutes/unmutes another seated player (user request).
   * While `adminMuted` is set, the target's own unmute calls are
   * refused — only the admin (or the target leaving) lifts it.
   */
  private handleAdminMute(
    client: Client,
    message: { userId?: string; muted?: boolean },
  ) {
    if (!this.isAdmin(client.sessionId)) return; // admin-only, period
    const target = this.playerByUserId(String(message?.userId ?? ""));
    if (!target) return; // unknown / not a seated player
    if (target.userId === this.state.hostUserId) return; // admin never mutes self

    target.adminMuted = message?.muted !== false;
    target.voiceMuted = target.adminMuted || this.talkClosed("voice");
    // Tell everyone: the target's client disables their mic button and
    // flips the local track; other rosters refresh the dot.
    this.broadcast("voice:adminMuted", {
      userId: target.userId,
      muted: target.adminMuted,
    });
  }

  /**
   * A participant sends a chat message.
   *
   * The sender's identity comes from this room's own records, so a
   * client cannot claim another user's name or id; anything it puts in
   * the payload beyond `content` is ignored. Rejections go back to that
   * one client, never to the room. Spectators may chat; pending
   * requesters may not.
   */
  private handleChatMessage(client: Client, message: RoomChatRequest) {
    const sender = this.participantBySession(client.sessionId);
    if (!sender) {
      client.send("chatRejected", { reason: "not-in-room" });
      return;
    }
    if (this.talkClosed("chat")) {
      client.send("chatRejected", { reason: "closed" });
      return;
    }

    const result = this.chat.submit(
      { userId: sender.userId, username: sender.name },
      message,
    );

    if (result.status === "rejected") {
      client.send("chatRejected", { reason: result.reason });
      return;
    }

    // Broadcast reaches only the clients of THIS room, sender included,
    // so everyone renders the same authoritative message.
    this.broadcast("chatMessage", result.message);
  }

  /**
   * A participant signals (or clears) its typing state. The room
   * relays the whole set rather than per-user deltas — at most a
   * handful of seats, so simplicity wins. Pruning happens on every
   * touch, so an abrupt disconnect cannot leave a ghost "…" behind.
   */
  private handleChatTyping(client: Client, message: { isTyping?: boolean }) {
    const sender = this.participantBySession(client.sessionId);
    if (!sender || this.talkClosed("chat")) return;

    const users = this.chat.setTyping(
      { userId: sender.userId, username: sender.name },
      message?.isTyping !== false,
    );
    this.sendTyping(users);
  }

  /** Tells each person who else is typing: never themselves, on any of their screens. */
  private sendTyping(users: TypingParticipant[]) {
    for (const client of this.clients) {
      const me = this.identities.get(client.sessionId)?.userId;
      client.send("chatTyping", {
        users: users.filter(({ userId }) => userId !== me),
      });
    }
  }

  /**
   * How many messages this room currently holds. Read-only, for
   * diagnostics and tests — the buffer itself stays private.
   */
  public get chatSize(): number {
    return this.chat.size;
  }

  /**
   * Hand a client the room's bounded buffer.
   *
   * Pushed on join so a client whose handlers are already registered
   * gets it with no round trip. That push can lose the race against a
   * client that registers `onMessage` after the join resolves, so the
   * `chatSync` message lets it ask again once it is ready. The snapshot
   * is the whole buffer, so receiving it twice is harmless.
   */
  private sendChatSnapshot(client: Client) {
    client.send("chatSnapshot", {
      messages: this.chat.snapshot(),
      // Pruned on the way out, so a rejoining client never sees a
      // stale indicator.
      typing: this.chat.pruneTyping(),
    });
  }

  /**
   * Release the room's chat. Games that override onDispose must call
   * `super.onDispose()` so the buffer is dropped with the room.
   */
  public async onDispose() {
    this.disposed = true;
    this.stopRules?.();
    if (this.paid?.opened && !this.closed && (!this.started || this.paidRunning)) {
      this.paidRunning = false;
      await this.paid.giveBack(this.started ? "outage" : "closed");
    }
    await this.releaseBotLeases();
    this.countdownTimer?.clear();
    this.keepAliveReaper?.clear();
    this.keepAliveReaper = undefined;
    this.joinRequestSweep?.clear();
    this.joinRequestSweep = undefined;
    this.chat.dispose();
    if (this.closedRetentionExpired) {
      await roomSnapshotStore.remove(this.roomId);
    }
  }

  /**
   * Delegated lifecycle message: admin asks to start. Everyone gets a
   * countdown first; the match (and its first turn clock) only starts once
   * it elapses, if the table can still start by then.
   */
  protected handleStartGame(client: Client) {
    if (!this.isAdmin(client.sessionId)) return;
    if (!this.canStart()) return;
    // A start is already scheduled, or being paid.
    if (this.countdownTimer || this.funding) return;
    // One player more than there are paid places, always.
    if (this.paid && this.state.players.size <= this.state.stake.split.length) {
      this.broadcast("startRefused", { reason: "split", userId: "", name: "" });
      return;
    }

    this.broadcast("countdown", { seconds: this.startCountdownMs / 1_000 });
    this.countdownTimer = this.clock.setTimeout(() => {
      this.countdownTimer = undefined;
      void this.launch();
    }, this.startCountdownMs);
  }

  private async launch() {
    // Someone may have left, or the host changed the table, meanwhile.
    if (!this.canStart()) {
      this.broadcast("countdownCancelled", {});
      return;
    }
    if (this.paid && !(await this.startPaidMatch(this.paid))) return;
    this.onBeforeStart();
    this.startMatch();
    this.broadcast("gameStarted", {});
  }

  /** Checked by the site when the creator arrives; no computer plays here. */
  private preparePaidTable(value: unknown, bots: number) {
    const entry = readPaidEntry(value);
    if (!entry) throw new ServerError(REFUSED.paid, "price");
    if (bots > 0) throw new ServerError(REFUSED.paid, "bots");
    this.paid = new PaidTable(this.roomId, this.game.id, entry, () =>
      this.closeTable(this.started ? "outage" : "closed"),
    );
    const { stake } = this.state;
    stake.amount = entry.amount;
    stake.split.clear();
    stake.split.push(...entry.split);
    stake.unit = entry.unit;

    // Lost for good is like leaving, in every game.
    const leave = this.onLeave.bind(this);
    this.onLeave = (client: Client, code?: number) => {
      const lost = code !== CloseCode.CONSENTED && this.isLostForGood(client);
      const { phase, winnerUserId } = this.state;
      if (phase === LIFECYCLE.PLAYING && code === CloseCode.CONSENTED) {
        this.someoneQuit ||= Boolean(this.playerBySession(client.sessionId));
      }
      this.endedByLoss = lost && !winnerUserId;
      try {
        return leave(client, lost ? CloseCode.CONSENTED : code);
      } finally {
        this.endedByLoss = false;
      }
    };
  }

  /** Their time to come back is over: the seat is theirs one last time. */
  private isLostForGood(client: Client): boolean {
    const userId = this.identities.get(client.sessionId)?.userId ?? "";
    const player = this.state.players.get(userId);
    if (
      this.interrupted ||
      !player ||
      (this.state.phase === LIFECYCLE.FINISHED && !this.awaitedWinner) ||
      player.connected ||
      this.lostSessions.get(userId) !== client.sessionId
    ) {
      return false;
    }
    if (this.awaitedWinner?.userId === userId) {
      this.awaitedWinner = undefined;
      void this.givePaidBack("abandoned");
      return false;
    }
    player.sessionId = client.sessionId;
    return true;
  }

  private async openPaidTable(paid: PaidTable, userId: string, client: Client) {
    const terms = paid.opened
      ? "started"
      : await paid.open(userId, this.state.targetPlayers);
    if (typeof terms === "string") {
      this.liveSessions.delete(client.sessionId);
      throw new ServerError(4_020, terms);
    }
    if (!this.liveSessions.has(client.sessionId)) {
      // Gone while the site was answering: no table, no entry.
      await this.closeTable("closed");
      throw new ServerError(4_012, "Room is closed");
    }
    const { stake } = this.state;
    stake.rakeBps = terms.rakeBps;
    stake.returnSeconds = terms.returnSeconds;
    stake.pot = stake.amount;
    this.reconnectionGraceSeconds = terms.returnSeconds;
  }

  /** No point moves here: from now on, leaving loses the entry. */
  private async startPaidMatch(paid: PaidTable): Promise<boolean> {
    const { players } = this.state;
    const userIds = [...players.values()].map(({ userId }) => userId);
    this.funding = true;
    try {
      const refused = await paid.start();
      const unchanged =
        !this.disposed &&
        !this.closed &&
        players.size === userIds.length &&
        userIds.every((userId) => players.get(userId));
      if (!refused && unchanged) {
        this.paidRunning = true;
        this.state.stake.pot = this.state.stake.amount * userIds.length;
        return true;
      }
      // Someone left just before the site heard of the start: still waiting.
      if (refused && refused !== "unavailable") {
        this.broadcast("countdownCancelled", {});
      } else if (!this.disposed) {
        // Started for the site and not here, or nobody knows: never play on a
        // doubt, everyone gets their entry back.
        this.closeTable(refused ? "outage" : "closed");
      }
      return false;
    } finally {
      this.funding = false;
    }
  }

  private givePaidBack(reason: VoidReason): Promise<void> {
    this.paidRunning = false;
    this.state.stake.refunded = reason;
    return this.paid!.giveBack(reason);
  }

  /** Before the start, the pot is what the seated players have paid. */
  private refreshPaidPot() {
    if (this.paid && !this.started) {
      this.state.stake.pot = this.state.stake.amount * this.paid.seatIds().length;
    }
  }

  /** A newcomer pays when they sit. Empty when they may, else why not. */
  private async payForSeat(userId: string, sessionId: string): Promise<string> {
    if (!this.paid) return "";
    const refused = await this.paid.enter(userId, this.state.hostUserId);
    if (refused) return refused;
    // Everything may have changed while the site was answering.
    if (this.seatsOpen() && !this.funding && this.liveSessions.has(sessionId)) {
      return "";
    }
    this.paid.leave(userId);
    return "room-unavailable";
  }

  /** Deliberate leave via UI. The client has double-confirmed already. */
  protected handleLeaveMessage(client: Client) {
    client.leave(CloseCode.CONSENTED);
  }

  /**
   * Host-only lobby settings (table size + game knobs through the hook).
   * Only applies while the lobby waits: once the match runs the settings
   * are frozen — gameplay must never shift under the players' feet.
   */
  protected handleLobbySettings(
    client: Client,
    message: LobbySettingsInput | undefined,
  ) {
    if (!this.isAdmin(client.sessionId)) return;
    if (this.started || this.closed || this.closing) return;
    if (
      this.state.phase !== LIFECYCLE.WAITING &&
      this.state.phase !== LIFECYCLE.READY
    ) {
      return;
    }

    // A paid table keeps its size: it says what there is to win.
    if (message?.targetPlayers !== undefined && !this.paid) {
      const requested = Math.trunc(Number(message.targetPlayers));
      const allowed = this.game.allowedPlayerCounts;
      const valid =
        requested > 0 &&
        requested <= this.state.maxPlayers &&
        requested >= this.state.players.size && // never shrink below seated
        (!allowed || allowed.includes(requested));
      if (valid) this.state.targetPlayers = requested;
    }

    // Game-specific knobs (Ludo's turn budget, future rule toggles).
    this.onLobbySettingsApplied(message);

    // Enlarging/shrinking the table may flip WAITING ⇄ READY.
    this.refreshReadiness();
  }

  /**
   * Hook for game subclasses to apply their own host-editable settings.
   * Receives the raw message (undefined-safe), defaults to a no-op.
   */
  protected onLobbySettingsApplied(_message: LobbySettingsInput | undefined) {}

  /** A user asks for a player seat — lands in the approval queue. */
  private async handleJoinRequest(
    client: Client,
    message: { requestId?: string; agreed?: string } = {},
  ) {
    const identity = this.identities.get(client.sessionId);
    if (!identity) return;
    // Guests are spectators by nature — the seat queue is not for them.
    if (identity.guest) {
      client.send("joinRequestRejected", {
        reason: "guests-watch-only",
        requestId: message.requestId,
      });
      return;
    }

    if (this.state.players.get(identity.userId)) return; // already seated
    // Re-acknowledge an existing request even if the room filled after it
    // was created; retries must never turn a known request into a false
    // room-full error.
    if (this.state.pendingPlayerRequests.get(identity.userId)) {
      await this.enqueueJoinRequest(identity, message.requestId);
      return;
    }
    // No pending-swallow here: asking again REFRESHES the request
    // (fresh timestamp + joinRequested) instead of recycling a stale
    // notification — that is exactly what "il refait la demande" must
    // produce. Duplicate requests are harmless: one map entry keyed by
    // userId, always pointing at the newest ask.
    if (!this.seatsOpen() || this.hasLeft(identity.userId)) {
      client.send("joinRequestRejected", {
        reason: this.hasLeft(identity.userId) ? "left-match" : "room-unavailable",
        requestId: message.requestId,
      });
      return;
    }
    if (this.state.players.size + this.acceptedSeatReservations() >= this.state.targetPlayers) {
      client.send("joinRequestRejected", {
        reason: "room-full",
        requestId: message.requestId,
      });
      return;
    }
    const { stake } = this.state;
    if (stake.amount > 0 && message.agreed !== termsOf(stake)) {
      client.send("joinRequestRejected", {
        reason: "stake-changed",
        requestId: message.requestId,
      });
      return;
    }

    await this.enqueueJoinRequest(identity, message.requestId);
  }

  /** A requester withdraws their own pending request. */
  private handleCancelRequest(client: Client) {
    return this.serializeJoinRequestMutation(() => this.applyCancelRequest(client));
  }

  private async applyCancelRequest(client: Client) {
    const identity = this.identities.get(client.sessionId);
    if (!identity) return;
    const request = this.state.pendingPlayerRequests.get(identity.userId);
    if (!request) return;

    if (!(await this.persistJoinRequestTransition(request, "cancelled", "requester-cancelled"))) {
      this.sendJoinRequestDecisionFailure(client);
      return;
    }

    this.state.pendingPlayerRequests.delete(identity.userId);
    this.recordJoinRequestResult(request, "cancelled", "requester-cancelled");
    this.broadcast("joinRequestCancelled", {
      userId: identity.userId,
      requestId: request.requestId,
    });
    this.refreshMetadata();
  }

  /** Admin accepts a pending requester — all four checks of section 6. */
  private handleApproveJoin(
    client: Client,
    message: { userId?: string; requestId?: string },
  ) {
    return this.serializeJoinRequestMutation(() => this.applyApproveJoin(client, message));
  }

  private async applyApproveJoin(
    client: Client,
    message: { userId?: string; requestId?: string },
  ) {
    const admin = this.adminBySession(client.sessionId);
    if (!admin) return; // permission: admin only
    // A guest token must never be able to run the room, belt and braces.
    if (admin.guest) return;

    const userId = String(message?.userId ?? "");
    const request = this.state.pendingPlayerRequests.get(userId);
    if (!request) return; // unknown or already handled
    if (message?.requestId && message.requestId !== request.requestId) return;

    // Section 6 — validate before seating.
    if (!this.seatsOpen()) {
      client.send("joinRequestRejected", { reason: "room-unavailable" });
      return;
    }
    if (this.state.players.get(userId)) return; // already present
    if (this.state.players.size + this.acceptedSeatReservations() >= this.state.targetPlayers) {
      client.send("joinRequestRejected", { reason: "room-full" });
      return;
    }

    const identity: RealtimeIdentity = {
      userId: request.userId,
      name: request.name,
    };
    const requesterSession = this.sessionIdOfUser(userId);
    const refused = requesterSession
      ? await this.payForSeat(userId, requesterSession)
      : "";
    if (refused) {
      if (!this.state.pendingPlayerRequests.get(userId)) return;
      this.state.pendingPlayerRequests.delete(userId);
      this.recordJoinRequestResult(request, "rejected", refused);
      this.broadcast("joinRequestRejected", {
        userId,
        requestId: request.requestId,
        name: request.name,
        reason: refused,
      });
      this.refreshMetadata();
      return;
    }
    // They changed their mind while the site was taking their entry.
    if (this.paid && !this.state.pendingPlayerRequests.get(userId)) {
      this.paid.leave(userId);
      return;
    }
    if (!(await this.persistJoinRequestTransition(request, "accepted", "approved"))) {
      this.sendJoinRequestDecisionFailure(client);
      return;
    }
    this.state.pendingPlayerRequests.delete(userId);
    this.recordJoinRequestResult(request, "accepted", "approved");

    if (requesterSession) {
      // Still connected: promote in place, keep their session.
      this.seatPlayer(identity, requesterSession);
    } else {
      // The requester's connection dropped while queued. Keep the
      // authoritative approval in room state; a later reconnect will
      // reclaim the reserved request and receive the seat.
      this.broadcast("joinRequestApproved", {
        userId,
        requestId: request.requestId,
        name: request.name,
        players: this.state.players.size,
      });
      this.refreshMetadata();
      return;
    }

    this.broadcast("joinRequestApproved", {
      userId,
      requestId: request.requestId,
      name: request.name,
      players: this.state.players.size,
    });
    this.refreshReadiness();
  }

  /** Admin declines a pending requester. */
  private handleRejectJoin(
    client: Client,
    message: { userId?: string; requestId?: string },
  ) {
    return this.serializeJoinRequestMutation(() => this.applyRejectJoin(client, message));
  }

  private async applyRejectJoin(
    client: Client,
    message: { userId?: string; requestId?: string },
  ) {
    if (!this.isAdmin(client.sessionId)) return;

    const userId = String(message?.userId ?? "");
    const request = this.state.pendingPlayerRequests.get(userId);
    if (!request) return;
    if (message?.requestId && message.requestId !== request.requestId) return;

    if (!(await this.persistJoinRequestTransition(request, "rejected", "declined"))) {
      this.sendJoinRequestDecisionFailure(client);
      return;
    }

    this.state.pendingPlayerRequests.delete(userId);
    this.recordJoinRequestResult(request, "rejected", "declined");
    this.broadcast("joinRequestRejected", {
      userId,
      requestId: request.requestId,
      name: request.name,
      reason: "declined",
    });
    this.refreshMetadata();
  }

  /** Admin closes the room — terminal, section 12. */
  private handleCloseRoom(client: Client) {
    return this.serializeJoinRequestMutation(() => this.applyCloseRoom(client));
  }

  private async applyCloseRoom(client: Client) {
    if (!this.isAdmin(client.sessionId)) return;
    // Nobody stops a paid match under the others: closing it is leaving it.
    if (this.paid && (this.started || this.funding)) {
      if (this.state.phase === LIFECYCLE.PLAYING) client.leave(CloseCode.CONSENTED);
      return;
    }
    await this.closeTable("closed", client);
  }

  /** By its host, or by the site when the entries of a paid table are gone. */
  private async closeTable(reason: VoidReason, client?: Client) {
    if (this.closed || this.closing) return;

    this.closing = true;
    const requests = [...this.state.pendingPlayerRequests.values()];
    const current = (this.state as unknown as {
      toJSON(): Record<string, unknown>;
    }).toJSON();
    const pending = Object.fromEntries(snapshotEntries(current.pendingPlayerRequests));
    const results = Object.fromEntries(snapshotEntries(current.joinRequestResults));
    const outcomes = requests.map((request) => ({
      request,
      updatedAt: Date.now(),
    }));
    for (const { request, updatedAt } of outcomes) {
      delete pending[request.userId];
      results[request.requestId] = {
        requestId: request.requestId,
        userId: request.userId,
        status: "expired",
        updatedAt,
        reason: "room-closed",
      };
    }
    if (!(await this.persistLobbySnapshot({
      ...current,
      phase: LIFECYCLE.CLOSED,
      pendingPlayerRequests: pending,
      joinRequestResults: results,
    }))) {
      if (client) this.sendJoinRequestDecisionFailure(client);
      this.closing = false;
      return;
    }

    this.closed = true;
    this.closing = false;
    this.autoDispose = false;
    if (this.paid) void this.givePaidBack(reason);
    else this.settleMatchOnClose();
    this.state.phase = LIFECYCLE.CLOSED;
    // A closed room must not hold bot leases for its whole retention
    // window; free the pool now (best-effort — the platform's stale
    // sweep is the backstop).
    void this.releaseBotLeases();
    for (const { request, updatedAt } of outcomes) {
      this.state.pendingPlayerRequests.delete(request.userId);
      this.recordJoinRequestResult(request, "expired", "room-closed", updatedAt);
    }
    this.refreshMetadata(false);
    this.broadcast("roomClosed", {});
    this.scheduleClosedRoomCleanup();
  }

  /**
   * Closing the table mid-match is the host giving up, like leaving: a loss
   * for them. An only opponent wins; several are left even, since nobody
   * beat the others. With no opponent present there is nobody to give up to.
   */
  private settleMatchOnClose() {
    if (this.state.phase !== LIFECYCLE.PLAYING) return;
    const host = this.state.players.get(this.state.hostUserId);
    const others = [...this.state.players.values()].filter((p) => p !== host);
    const { winnerUserId } = this.state;
    if (!host) return;
    if (!winnerUserId && !others.some((player) => player.connected)) return;

    if (!this.placeOf(host)) {
      this.leavers.push(this.participantReport(host, "loss", true));
    }
    if (!winnerUserId && others.length === 1) {
      this.state.winnerUserId = others[0].userId;
    }
    void this.reportMatchOutcome();
  }

  /** Participant record by session id (players or spectators). */
  private participantBySession(
    sessionId: string,
  ): { userId: string; name: string } | undefined {
    const player = this.playerBySession(sessionId);
    if (player) return { userId: player.userId, name: player.name };
    const spectator = this.spectatorBySession(sessionId);
    if (spectator) return { userId: spectator.userId, name: spectator.name };
    return undefined;
  }

  /** Player record by session id (undefined when the session is unknown). */
  protected playerBySession(sessionId: string): LobbyPlayerLike | undefined {
    for (const player of this.state.players.values()) {
      if (player.sessionId === sessionId) return player;
    }
    return undefined;
  }

  /**
   * The seated player a final leave takes out of a running match: they left
   * on purpose, or never came back within the grace. Undefined for anyone
   * else, including a player who came back through a page reload. Call it
   * BEFORE `super.onLeave`, which forgets the session. They count as absent
   * from then on: a result settled right now must not rank them.
   */
  protected departingPlayer(
    client: Client,
    code?: number,
  ): LobbyPlayerLike | undefined {
    if (this.state.phase !== LIFECYCLE.PLAYING) return undefined;
    if (code === CloseCode.CONSENTED) {
      const player = this.playerBySession(client.sessionId);
      if (player) player.connected = false;
      return player;
    }
    const identity = this.identities.get(client.sessionId);
    const player = identity && this.state.players.get(identity.userId);
    return player && !player.connected ? player : undefined;
  }

  /** Player record by platform user id. */
  protected playerByUserId(userId: string): LobbyPlayerLike | undefined {
    return this.state.players.get(userId);
  }

  /** Spectator record by session id. */
  private spectatorBySession(
    sessionId: string,
  ): LobbySpectatorLike | undefined {
    for (const spectator of this.state.spectators.values()) {
      if (spectator.sessionId === sessionId) return spectator;
    }
    return undefined;
  }

  /** Is this session the room admin (or the admin's live session)? */
  protected isAdmin(sessionId: string): boolean {
    const identity = this.identities.get(sessionId);
    if (!identity) return false;
    // The admin acts through any of their live sessions; approval state
    // is keyed by stable userId, not by the transport.
    return this.state.hostUserId === identity.userId;
  }

  /** Admin record, if that session belongs to the current admin. */
  private adminBySession(
    sessionId: string,
  ): (RealtimeIdentity & { guest?: boolean }) | undefined {
    if (!this.isAdmin(sessionId)) return undefined;
    return this.identities.get(sessionId);
  }

  /** Session id currently attached to a user id, if any. */
  private sessionIdOfUser(userId: string): string | undefined {
    for (const [sessionId, identity] of this.identities) {
      if (identity.userId === userId) return sessionId;
    }
    return undefined;
  }

  /**
   * The lifecycle allows a start when the table has at least the game's
   * minimum AND everyone the creator asked for has arrived. Starting is
   * always an explicit admin action — never automatic on capacity.
   */
  protected canStart(): boolean {
    if (this.started || this.closed || this.closing) return false;
    if (
      this.state.phase !== LIFECYCLE.WAITING &&
      this.state.phase !== LIFECYCLE.READY
    ) {
      return false;
    }
    return (
      this.state.players.size >= this.state.minPlayers &&
      this.state.players.size >= this.requiredPlayersToStart()
    );
  }
/**
 * Seated players needed before the admin may start. Defalts to the 
 * full table (Ludo, Checkers); a game may lower it to start part-full
 */
  protected requiredPlayersToStart(): number {
    return this.state.targetPlayers;
  }
  /** Move WAITING → READY (or back to WAITING when a seat frees up). */
  protected refreshReadiness() {
    if (this.started || this.closed) return;
    this.state.phase = this.canStart() ? LIFECYCLE.READY : LIFECYCLE.WAITING;
    this.refreshMetadata();
  }

  /**
   * Transition READY → PLAYING. Subclasses call this from their own
   * start message once they have initialised their game state.
   * Returns false when the start conditions are not met.
   *
   * The room is NOT locked: seats are guarded by approval and the
   * player checks, so a running match stays watchable (spec sections
   * 7 and 13) — spectators must be able to join mid-game.
   */
  protected startMatch(): boolean {
    if (!this.canStart()) return false;
    this.releaseWaitingLobbyKeepAlive();
    this.started = true;
    this.state.phase = LIFECYCLE.PLAYING;
    this.matchStartedAt = Date.now();
    // Expose to clients: their elapsed-time dial stays exact even for
    // spectators who join mid-match (server clock, not receiver clock).
    this.state.startedAt = Date.now();
    this.refreshMetadata();
    return true;
  }

  /**
   * Timestamp (ms) captured when the match flips to PLAYING — the
   * server-side measure of how long the match actually ran.
   */
  private matchStartedAt = 0;

  /** Players who left the running match: a loss, reported with the others. */
  private readonly leavers: ParticipantReport[] = [];

  private participantReport(
    player: LobbyPlayerLike,
    outcome: ParticipantReport["outcome"],
    leftEarly: boolean,
  ): ParticipantReport {
    return {
      userId: player.userId,
      outcome,
      seat: player.seat,
      durationSeconds: this.matchStartedAt
        ? Math.max(0, Math.round((Date.now() - this.matchStartedAt) / 1_000))
        : 0,
      leftEarly,
    };
  }

  /**
   * Transition to FINISHED once a game subclass completed its match.
   *
   * This is also where the platform's gamer profile gets fed: every
   * seated player's outcome is derived from `state.winnerUserId` (empty
   * = draw) — the one funnel every game room goes through — and
   * reported once to the platform, signed, fire-and-forget. Games never
   * report anything themselves; profile code never touches game rules.
   */
  protected finishMatch() {
    // A turn clock may still run out after the host closed the table.
    if (this.closed) return;
    // Shutting down is nobody's defeat: the entries go back.
    if (this.paid && this.interrupted) return;
    this.state.phase = LIFECYCLE.FINISHED;
    this.refreshMetadata();
    void this.reportMatchOutcome();
  }

  /**
   * The rank a player already holds, 0 while they are still competing. Games
   * that rank more than a winner override it.
   */
  protected placeOf(player: LobbyPlayerLike): number {
    return player.userId === this.state.winnerUserId ? 1 : 0;
  }

  /**
   * Derive win/loss/draw for every seated player and hand the result
   * to the platform, along with those who left on the way. Guests (no account) are skipped: they have no
   * profile. Bots are reported like any account — each holds a real
   * gamer profile and earns the same stats, rating and XP a human seat
   * does. Reporting failures never propagate.
   *
   * Those still competing at the end are even,
   * right after the last one ranked; the absent ones get no place.
   */
  private async reportMatchOutcome(): Promise<void> {
    const winnerUserId = this.state.winnerUserId;
    const participants = [...this.leavers];
    const nextPlace =
      1 +
      [...this.state.players.values()].filter((player) => this.placeOf(player))
        .length;
    if (this.paid) return this.reportPaidOutcome(this.paid);

    for (const player of this.state.players.values()) {
      // Guests can never hold a seat, but a defensive skip keeps a
      // future schema change from creating ghost profiles.
      if (player.userId.startsWith("guest-")) continue;
      // The host who closed the table still has a seat, and already a loss.
      if (this.leavers.some(({ userId }) => userId === player.userId)) continue;

      const outcome =
        !winnerUserId
          ? "draw"
          : player.userId === winnerUserId
            ? "win"
            : "loss";

      const place =
        this.placeOf(player) || (player.connected ? nextPlace : undefined);
      // Absent at the end, with no result of their own.
      const leftEarly = place === undefined;
      participants.push({ ...this.participantReport(player, outcome, leftEarly), place });
    }

    if (participants.length === 0) return;

    await reportMatchFinished({
      gameId: this.game.id,
      roomId: this.roomId,
      participants,
    }).catch((error) => {
      // reportMatchFinished already swallows errors; belt and braces —
      // a reporting bug must never take the room down.
      console.error("[profile] match report crashed:", error);
    });
  }

  /**
   * The result of a paid match. Whoever has not left is still in it, even if
   * their connection is down at that moment: the time to come back is theirs.
   */
  private async reportPaidOutcome(paid: PaidTable): Promise<void> {
    if (!this.paidRunning) return;
    const { winnerUserId, players, stake } = this.state;
    const winner = players.get(winnerUserId);
    if (this.endedByLoss && !this.someoneQuit && winner && !winner.connected) {
      // Everybody is offline: only someone who comes back can have won.
      this.awaitedWinner ??= {
        userId: winnerUserId,
        settle: () => void this.reportPaidOutcome(paid),
      };
      return;
    }
    this.paidRunning = false;

    const ranked = [...players.values()].filter((player) => this.placeOf(player));
    // Some games end BEFORE the seat is freed: the one leaving right now still
    // has their session, but no connection.
    const leaving = ({ connected, sessionId }: LobbyPlayerLike) =>
      !connected && sessionId !== "";
    await paid.settle(
      {
        gameId: this.game.id,
        roomId: this.roomId,
        participants: [
          ...this.leavers,
          ...[...players.values()].map((player) => ({
            ...this.participantReport(
              player,
              !winnerUserId ? "draw" : player.userId === winnerUserId ? "win" : "loss",
              leaving(player),
            ),
            place:
              this.placeOf(player) ||
              (leaving(player) ? undefined : ranked.length + 1),
          })),
        ],
      },
      (payouts) => {
        if (this.disposed) return;
        for (const { userId, amountMinor } of payouts) {
          stake.payouts.set(userId, amountMinor);
        }
        if (!winnerUserId) stake.refunded = "draw";
      },
    );
  }

  /** The room goes away under a running match: that is an outage. */
  public override disconnect(closeCode?: number) {
    this.interrupted = true;
    return super.disconnect(closeCode);
  }

  /**
   * Can a newcomer take over the seat of a player who left mid-match? Off by
   * default: a game says yes only when it can hand over a position.
   */
  protected readonly takesReplacements: boolean = false;

  /** Hook: a newcomer sits down mid-match, hand them the leaver's position. */
  protected onSeatTakenOver(_player: LobbyPlayerLike) {}

  /** May someone still ask for a seat? The head count is checked apart. */
  private seatsOpen(): boolean {
    if (this.closed || this.closing) return false;
    return (
      !this.started ||
      (this.takesReplacements && !this.paid && this.state.phase === LIFECYCLE.PLAYING)
    );
  }

  /** Leaving a match is final: it already counts as a loss. */
  private hasLeft(userId: string): boolean {
    return this.leavers.some((leaver) => leaver.userId === userId);
  }

  /** Subclass hook called right before the phase flips to PLAYING. */
  protected onBeforeStart() {}

  /** Utility for subclasses that want a delayed callback. */
  protected delay(ms: number, callback: () => void): Delayed {
    return this.clock.setTimeout(callback, ms);
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  /** Queue a user as a pending player request and tell the room. */
  private async enqueueJoinRequest(
    identity: RealtimeIdentity,
    requestedId?: string,
  ) {
    const existing = this.state.pendingPlayerRequests.get(identity.userId);
    if (existing) {
      const durable = await this.persistLobbySnapshot();
      if (durable) {
        this.sendJoinRequestAck(identity.userId, existing);
      } else {
        this.sendJoinRequestFailure(identity.userId);
      }
      return;
    }

    const inFlight = this.joinRequestRegistrations.get(identity.userId);
    if (inFlight) {
      const durable = await inFlight;
      const registered = this.state.pendingPlayerRequests.get(identity.userId);
      if (durable && registered) this.sendJoinRequestAck(identity.userId, registered);
      return;
    }

    const requestId =
      typeof requestedId === "string" && /^[a-zA-Z0-9._:-]{8,128}$/.test(requestedId)
        ? requestedId
        : randomUUID();
    const request: LobbyPendingRequestLike = PendingRequestFactory(
      requestId,
      identity.userId,
      identity.name,
      Date.now(),
    );
    const registration = this.persistAndPublishJoinRequest(request);
    this.joinRequestRegistrations.set(identity.userId, registration);
    try {
      await registration;
    } finally {
      if (this.joinRequestRegistrations.get(identity.userId) === registration) {
        this.joinRequestRegistrations.delete(identity.userId);
      }
    }
  }

  private async persistAndPublishJoinRequest(
    request: LobbyPendingRequestLike,
  ): Promise<boolean> {
    if (!(await this.persistLobbySnapshot(this.snapshotWithPendingRequest(request)))) {
      this.sendJoinRequestFailure(request.userId);
      return false;
    }
    this.state.pendingPlayerRequests.set(request.userId, request);
    this.refreshMetadata(false);
    this.sendJoinRequestAck(request.userId, request);
    this.logJoinRequest("registered", request.requestId, request.userId);
    this.broadcast("joinRequested", {
      requestId: request.requestId,
      userId: request.userId,
      name: request.name,
      requestedAt: request.requestedAt,
    });
    return true;
  }

  private sendJoinRequestAck(userId: string, request: LobbyPendingRequestLike) {
    const sessionId = this.sessionIdOfUser(userId);
    const client = sessionId ? this.clients.find((item) => item.sessionId === sessionId) : undefined;
    client?.send("joinRequestRegistered", {
      requestId: request.requestId,
      status: "pending",
      requestedAt: request.requestedAt,
    });
  }

  private sendJoinRequestFailure(userId: string) {
    const sessionId = this.sessionIdOfUser(userId);
    const client = sessionId
      ? this.clients.find((item) => item.sessionId === sessionId)
      : undefined;
    client?.send("joinRequestRegistrationFailed", {
      reason: "persistence-unavailable",
    });
  }

  private sendJoinRequestDecisionFailure(client: Client) {
    client.send("joinRequestDecisionFailed", {
      reason: "persistence-unavailable",
    });
  }

  private serializeJoinRequestMutation<T>(operation: () => Promise<T> | T): Promise<T> {
    const next = this.joinRequestMutationQueue.then(operation, operation);
    this.joinRequestMutationQueue = next.then(
      (): void => undefined,
      (): void => undefined,
    );
    return next;
  }

  private persistJoinRequestTransition(
    request: Pick<LobbyPendingRequestLike, "requestId" | "userId">,
    status: "accepted" | "rejected" | "cancelled" | "expired",
    reason: string,
  ) {
    const state = (this.state as unknown as {
      toJSON(): Record<string, unknown>;
    }).toJSON();
    const pending = Object.fromEntries(snapshotEntries(state.pendingPlayerRequests));
    delete pending[request.userId];
    const results = Object.fromEntries(snapshotEntries(state.joinRequestResults));
    results[request.requestId] = {
      requestId: request.requestId,
      userId: request.userId,
      status,
      updatedAt: Date.now(),
      reason,
    };
    return this.persistLobbySnapshot({
      ...state,
      pendingPlayerRequests: pending,
      joinRequestResults: results,
    });
  }

  private recordJoinRequestResult(
    request: LobbyPendingRequestLike,
    status: "accepted" | "rejected" | "cancelled" | "expired",
    reason: string,
    updatedAt = Date.now(),
  ) {
    const result = new JoinRequestResultSchema();
    result.requestId = request.requestId;
    result.userId = request.userId;
    result.status = status;
    result.updatedAt = updatedAt;
    result.reason = reason;
    this.state.joinRequestResults.set(request.requestId, result);
    this.logJoinRequest(status, request.requestId, request.userId, reason);
    return result;
  }

  /** Accepted requests reserve seats until the requester reclaims them. */
  private acceptedSeatReservations() {
    const seated = new Set(
      [...this.state.players.values()].map((player) => player.userId),
    );
    return [...this.state.joinRequestResults.values()].filter(
      (result) => result.status === "accepted" && !seated.has(result.userId),
    ).length;
  }

  private expirePendingJoinRequests() {
    return this.serializeJoinRequestMutation(() => this.applyJoinRequestExpirations());
  }

  private async applyJoinRequestExpirations() {
    if (!this.seatsOpen()) return;
    const now = Date.now();
    let changed = false;
    for (const request of [...this.state.pendingPlayerRequests.values()]) {
      if (now - request.requestedAt < JOIN_REQUEST_TTL_MS) continue;
      if (!(await this.persistJoinRequestTransition(request, "expired", "request-timeout"))) {
        continue;
      }
      this.state.pendingPlayerRequests.delete(request.userId);
      this.recordJoinRequestResult(request, "expired", "request-timeout");
      changed = true;
      this.broadcast("joinRequestExpired", {
        userId: request.userId,
        requestId: request.requestId,
        reason: "request-timeout",
      });
    }

    // An offline approval must not reserve a seat forever. Once it expires,
    // the requester can submit a fresh request and the seat becomes usable.
    for (const result of [...this.state.joinRequestResults.values()]) {
      if (
        result.status !== "accepted" ||
        [...this.state.players.values()].some(
          (player) => player.userId === result.userId,
        ) ||
        now - result.updatedAt < JOIN_REQUEST_TTL_MS
      ) {
        continue;
      }
      if (!(await this.persistJoinRequestTransition(
        { requestId: result.requestId, userId: result.userId },
        "expired",
        "approval-timeout",
      ))) {
        continue;
      }
      result.status = "expired";
      result.reason = "approval-timeout";
      result.updatedAt = now;
      changed = true;
      this.logJoinRequest("expired", result.requestId, result.userId, result.reason);
      this.broadcast("joinRequestExpired", {
        userId: result.userId,
        requestId: result.requestId,
        reason: result.reason,
      });
    }
    if (changed) this.refreshMetadata();
  }

  private logJoinRequest(
    event: string,
    requestId: string,
    userId: string,
    reason?: string,
  ) {
    if (process.env.REALTIME_JOIN_REQUEST_LOGS !== "1") return;
    console.info(JSON.stringify({
      event: `join_request.${event}`,
      roomId: this.roomId,
      requestId,
      userId,
      ...(reason ? { reason } : {}),
    }));
  }

  private latestJoinRequestResult(
    userId: string,
    status?: "accepted" | "rejected" | "cancelled" | "expired",
  ): LobbyJoinRequestResultLike | undefined {
    return [...this.state.joinRequestResults.values()]
      .filter((result) => result.userId === userId && (!status || result.status === status))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  }

  private clearJoinRequestResults(
    userId: string,
    status?: "accepted" | "rejected" | "cancelled" | "expired",
  ) {
    for (const result of [...this.state.joinRequestResults.values()]) {
      if (result.userId === userId && (!status || result.status === status)) {
        this.state.joinRequestResults.delete(result.requestId);
      }
    }
  }

  /** Seat an approved user: build their player record and register it. */
  private seatPlayer(identity: RealtimeIdentity, sessionId: string) {
    // A seated player is no longer an onlooker — a requester may have
    // been watching while waiting for approval.
    if (this.state.spectators.get(identity.userId)) {
      this.state.spectators.delete(identity.userId);
      this.broadcast("spectatorLeft", {
        userId: identity.userId,
        spectators: this.state.spectators.size,
      });
    }

    const seat = this.nextFreeSeat();
    const player = this.createPlayerInstance();
    player.userId = identity.userId;
    // Gaming identity: the roster shows the gamerTag (with a graceful
    // fallback to the platform name) — but the KEY stays the stable
    // userId. The profile is never stored in the room state.
    player.name = identity.gamerTag ?? identity.name;
    player.avatarUrl = identity.avatarUrl ?? null;
    if (identity.country) this.countries[identity.userId] = identity.country;
    else delete this.countries[identity.userId];
    delete this.away[identity.userId];
    player.sessionId = sessionId;
    player.seat = seat;
    player.connected = true;
    if (this.started) this.onSeatTakenOver(player);
    this.state.players.set(identity.userId, player);
    this.refreshPaidPot();

    // The admin keeps admin rights regardless of seat order; hostUserId
    // is only defaulted here for the very first seat (creator).
    if (!this.state.hostUserId) {
      this.state.hostUserId = identity.userId;
    }
    this.refreshReadiness();
    if (this.started) this.refreshMetadata();
  }

  /** Reattach a live session to a held player record (reconnection). */
  private reclaimPlayerSeat(player: LobbyPlayerLike, sessionId: string) {
    player.sessionId = sessionId;
    player.connected = true;
    if (player.userId in this.away) {
      delete this.away[player.userId];
      this.refreshMetadata(false);
    }
    if (this.awaitedWinner?.userId === player.userId) {
      const { settle } = this.awaitedWinner;
      this.awaitedWinner = undefined;
      settle();
    }
  }

  /** Register a spectator. */
  private addSpectator(identity: RealtimeIdentity, sessionId: string) {
    const spectator: LobbySpectatorLike = SpectatorFactory(
      identity.userId,
      identity.name,
      sessionId,
    );
    this.state.spectators.set(identity.userId, spectator);
    this.refreshMetadata();
  }

  /**
   * Seat a reserved bot. Bots bypass the join-request queue — the host
   * approved them when the room was created. A bot holds a normal seat
   * and counts toward readiness, but carries no session (nothing to
   * reconnect) and never becomes host or leaves on its own.
   */
  private seatBot(bot: ClaimedBot): boolean {
    if (this.state.players.get(bot.userId)) return false; // already seated
    if (this.state.players.size >= this.state.maxPlayers) return false;

    const seat = this.nextFreeSeat();
    const player = this.createPlayerInstance();
    player.userId = bot.userId;
    player.name = bot.gamerTag || bot.displayName;
    player.avatarUrl = "";
    player.sessionId = "";
    player.seat = seat;
    player.connected = true; // a bot is always "present"
    player.isBot = true;
    player.botDifficulty = bot.difficulty;
    this.brainConfigs.set(bot.userId, bot.config);
    this.state.players.set(bot.userId, player);
    this.botUserIds.add(bot.userId);
    this.refreshReadiness();
    return true;
  }

  /**
   * Whether a brain drives this seat — a pool bot OR any account a brain
   * was attached to. Account identity is irrelevant to the brain.
   */
  protected hasBrain(userId: string): boolean {
    return this.botUserIds.has(userId) || this.brainSeats.has(userId);
  }

  /**
   * Attach a brain to an already-seated account. From then on the seat is
   * played like a bot seat, whatever the account is. A no-op when no such
   * seat exists (the brain has nothing to drive). The optional difficulty
   * is stamped on the seat so the driver reasons at the right level.
   */
  protected registerBrain(
    userId: string,
    difficulty?: string,
    config?: BrainConfig,
  ): void {
    const seat = this.state.players.get(userId);
    if (!seat) return;
    if (difficulty) seat.botDifficulty = difficulty;
    if (config) this.brainConfigs.set(userId, config);
    this.brainSeats.add(userId);
  }

  /**
   * Strategy knobs stored for a brain-driven seat, if any. Games read it
   * when building the driver's view of a seat; absent means "balanced".
   */
  protected brainConfigFor(userId: string): BrainConfig | undefined {
    return this.brainConfigs.get(userId);
  }

  /**
   * Resolve whether an attached brain drives this account and, if so,
   * start driving its seat. Fire-and-forget from onJoin: the platform may
   * be slow or down and a join must never block on it — a missing answer
   * simply means the human plays. Only `attached` brains resolve; pool
   * bots are seated up front through `claimBots`.
   */
  protected async maybeAttachBrain(userId: string): Promise<void> {
    // Nobody plays for anybody in a paid match.
    if (this.paid || this.hasBrain(userId)) return;
    const brain = await resolveBrain({
      gameId: this.state.gameId,
      userId,
    });
    if (!brain) return;
    // The room may have closed, or the seat vanished, while we waited.
    if (this.closed || this.closing) return;
    if (!this.state.players.get(userId)) return;
    this.registerBrain(userId, brain.difficulty, brain.config);
    this.onBrainAttached(userId);
  }

  /**
   * Hook for a game room to react once a brain takes over a seat (e.g.
   * nudge its driver). Default: nothing — games without a brain ignore it.
   */
  protected onBrainAttached(_userId: string): void {}

  /**
   * Claim and seat the host-requested bots. Called fire-and-forget from
   * onCreate: the platform may be slow or down, and a room must never
   * block on it. Whatever is granted is seated; the rest is simply not
   * seated (the host can recreate the room).
   */
  /** Snapshot of the bot-seating progress, for `seatState` events. */
  private seatStatePayload() {
    return {
      requested: this.botsRequested,
      pending: this.botsPending,
      seated: this.botUserIds.size,
    };
  }

  /** Push the current seating progress to one client. */
  private sendSeatState(client: Client) {
    client.send("seatState", this.seatStatePayload());
  }

  /** Push the current seating progress to everyone in the room. */
  private broadcastSeatState() {
    this.broadcast("seatState", this.seatStatePayload());
  }

  private async seatRequestedBots(count: number): Promise<void> {
    this.botsRequested = count;
    this.botsPending = count;
    this.broadcastSeatState();

    const claimed = await claimBots({
      gameId: this.state.gameId,
      count,
      roomId: this.roomId,
    });

    // The room may have closed while the claim was in flight; a lease
    // with no seat to hold it must go straight back to the pool.
    if (this.closed || this.closing) {
      if (claimed.length > 0) await this.releaseBotLeases();
      this.botsPending = 0;
      return;
    }

    for (const bot of claimed) {
      if (this.seatBot(bot)) {
        this.botsPending = Math.max(0, this.botsPending - 1);
        this.broadcastSeatState();
      }
    }
    console.info(
      `[bots] seated ${claimed.length}/${count} for room ${this.roomId}`,
    );
    // Whatever the outcome, seating is over: pending must reach 0 so the
    // client stops "preparing" — a shortfall simply lowers the target.
    this.botsPending = 0;
    this.broadcastSeatState();

    // Guardrail: the host asked for a full table, but the pool may have
    // been exhausted (or the platform briefly unreachable). Leaving
    // `targetPlayers` untouched would strand the room forever — starting
    // requires every seat filled. Shrink the target by the shortfall so
    // the humans already present can still start, never below the game
    // minimum nor below the seats honestly filled.
    const shortfall = count - claimed.length;
    if (shortfall > 0) {
      const floor = Math.max(this.state.minPlayers, this.state.players.size);
      this.state.targetPlayers = Math.max(
        floor,
        this.state.targetPlayers - shortfall,
      );
      this.refreshReadiness();
      this.refreshMetadata();
      console.warn(
        `[bots] room ${this.roomId} short ${shortfall} bot(s); target lowered to ${this.state.targetPlayers}`,
      );
    }
  }

  /** Return every bot seat this room holds to the platform pool. */
  private async releaseBotLeases(): Promise<void> {
    if (this.botUserIds.size === 0) return;
    this.botUserIds.clear();
    const released = await releaseBots({ roomId: this.roomId });
    console.info(`[bots] released ${released} lease(s) for room ${this.roomId}`);
  }

  /**
   * Shared departure handling.
   *
   * Players keep their seat through a drop (reconnection grace, then the
   * record stays for a later reclaim) — an accepted player is never
   * demoted by network trouble. A consented leave is final: seat freed,
   * room notified. Spectators simply leave.
   */
  private handleDeparture(
    userId: string,
    sessionId: string,
    kind: DepartureKind,
  ) {
    this.identities.delete(sessionId);
    this.liveSessions.delete(sessionId);

    const player = this.state.players.get(userId);
    if (player && player.sessionId === sessionId) {
      if (kind === "consented" || kind === "evicted") {
        const name = player.name;
        const playing = this.state.phase === LIFECYCLE.PLAYING;
        if (playing && this.placeOf(player)) {
          // Their result is known: they may go without losing it, and nobody
          // takes over a seat with nothing left to play.
          player.connected = false;
          player.sessionId = "";
          this.away[userId] = 0;
        } else {
          if (playing) this.leavers.push(this.participantReport(player, "loss", true));
          this.state.players.delete(userId);
          this.clearJoinRequestResults(userId, "accepted");
          if (this.state.phase !== LIFECYCLE.FINISHED) this.paid?.leave(userId);
          this.refreshPaidPot();
        }
        this.broadcast("playerLeft", { userId, name });

        // Admin left without closing: transfer to the most senior
        // remaining player so approval/keep-alive keeps working.
        if (this.state.hostUserId === userId) {
          // A bot is never host: hand the room to the most senior HUMAN
          // left (a bot cannot approve joins or start the match).
          const nextAdmin = [...this.state.players.values()]
            .filter(
              (candidate) => !candidate.isBot && candidate.userId !== userId,
            )
            .sort((a, b) => a.seat - b.seat)[0];
          this.state.hostUserId = nextAdmin?.userId ?? "";
          if (nextAdmin) {
            this.broadcast("hostTransferred", { userId: nextAdmin.userId });
          }
        }

        if (this.paid?.opened && !this.started && this.state.players.size === 0) {
          // Nobody could pay their way back in as its host.
          void this.closeTable("closed");
          return;
        }

        this.refreshReadiness();
        // Readiness is settled once the match runs; the list still needs the
        // new head count and host.
        if (this.started) this.refreshMetadata();
        return;
      }

      // Dropped: keep the seat, mark offline, notify.
      player.connected = false;
      player.sessionId = "";
      if (this.state.phase === LIFECYCLE.PLAYING) {
        this.broadcast("playerDisconnected", { userId, name: player.name });
      }
      return;
    }

    const spectator = this.state.spectators.get(userId);
    if (spectator && spectator.sessionId === sessionId) {
      this.state.spectators.delete(userId);
      this.broadcast("spectatorLeft", {
        userId,
        spectators: this.state.spectators.size,
      });
      this.refreshMetadata();
      return;
    }

    // A deliberate leave is an explicit cancellation. An unexpected
    // disconnect keeps the request in authoritative room state so a
    // reconnecting requester or host can recover it.
    if (kind === "consented") {
      const request = this.state.pendingPlayerRequests.get(userId);
      if (!request) return;
      this.state.pendingPlayerRequests.delete(userId);
      this.recordJoinRequestResult(request, "cancelled", "requester-left");
      this.broadcast("joinRequestCancelled", {
        userId,
        requestId: request.requestId,
      });
    }
  }

  /**
   * One path for every connection loss, so drop, consented leave and
   * eviction all stay consistent with handleDeparture().
   */
  private markSessionDown(
    sessionId: string,
    userId: string,
    kind: DepartureKind,
  ) {
    // The transport is gone: a fresh join by this user must be allowed
    // through onAuth from this instant, even mid-grace.
    this.liveSessions.delete(sessionId);

    if (kind === "dropped") {
      const player = this.state.players.get(userId);
      if (player && player.sessionId === sessionId) {
        player.connected = false;
        player.sessionId = "";
        this.lostSessions.set(userId, sessionId);
        if (this.state.phase === LIFECYCLE.PLAYING) {
          // A live match keeps the seat: the outcome (forfeit, resume)
          // depends on it. Only the match's own rules may end it.
          this.broadcast("playerDisconnected", { userId, name: player.name });
        } else {
          // Lobby: release the seat when the grace expires — unless the
          // player made it back in the meantime (reaped record check). A
          // paid seat is given up by the final leave, which knows its time.
          if (!this.paid) this.schedulePhantomReap(userId);
        }
        return;
      }
      const spectator = this.state.spectators.get(userId);
      if (spectator && spectator.sessionId === sessionId) {
        spectator.sessionId = "";
        // Held for the same grace, then reaped (see schedulePhantomReap).
        this.schedulePhantomReap(userId);
      }

      // Pending requests are deliberately retained. Room state is the
      // delivery queue; the requester can reconnect and the host can
      // still approve or reject without relying on a transient message.
    }
  }

  /**
   * Remove a dropped participant's record once the reconnection grace
   * has passed — the fix for ghost sessions. Every check re-reads the
   * CURRENT record: anyone who reclaimed their seat (SDK reconnect or
   * a fresh join) now has a live sessionId and is left untouched; a
   * consented leave already deleted the record, making this a no-op.
   */
  private schedulePhantomReap(userId: string): void {
    this.delay(this.reconnectionGraceSeconds * 1000 + 500, () => {
      const player = this.state.players.get(userId);
      if (player && !player.connected && player.sessionId === "") {
        const name = player.name;
        this.state.players.delete(userId);
        this.broadcast("playerLeft", { userId, name });

        // Mirror the consented-leave path: a departed admin hands the
        // room to the most senior remaining player.
        if (this.state.hostUserId === userId) {
          // A bot is never host: hand the room to the most senior HUMAN
          // left (a bot cannot approve joins or start the match).
          const nextAdmin = [...this.state.players.values()]
            .filter((candidate) => !candidate.isBot)
            .sort((a, b) => a.seat - b.seat)[0];
          this.state.hostUserId = nextAdmin?.userId ?? "";
          if (nextAdmin) {
            this.broadcast("hostTransferred", { userId: nextAdmin.userId });
          }
        }
        this.refreshReadiness();
        return;
      }

      const spectator = this.state.spectators.get(userId);
      if (spectator && spectator.sessionId === "") {
        this.state.spectators.delete(userId);
        this.broadcast("spectatorLeft", {
          userId,
          spectators: this.state.spectators.size,
        });
        this.refreshMetadata();
      }
    });
  }

  private nextFreeSeat(): number {
    const taken = new Set(
      [...this.state.players.values()].map((player) => player.seat),
    );
    for (let seat = 0; seat < this.state.maxPlayers; seat++) {
      if (!taken.has(seat)) return seat;
    }
    return this.state.players.size;
  }

  /**
   * Push the numbers the match list shows into room metadata — plus
   * the participant ids, which the platform resolves into presence
   * ("● En ligne", "🎮 En train de jouer"). The host's display name is the
   * only name published: it is how people recognise a table in the list.
   */
  private refreshMetadata(persist = true) {
    this.setMetadata({
      gameId: this.state.gameId,
      gameName: this.state.gameName,
      hostName: this.state.players.get(this.state.hostUserId)?.name ?? "",
      hostAvatar: this.state.players.get(this.state.hostUserId)?.avatarUrl ?? "",
      hostCountry: this.countries[this.state.hostUserId] ?? "",
      openedAt: this.openedAt,
      startedAt: this.state.startedAt,
      away: { ...this.away },
      targetPlayers: this.state.targetPlayers,
      variant: (this.state as { variant?: string }).variant ?? "",
      players: this.state.players.size,
      maxPlayers: this.state.maxPlayers,
      spectators: this.state.spectators.size,
      phase: this.state.phase,
      stake: this.state.stake.amount,
      split: [...this.state.stake.split],
      unit: this.state.stake.unit,
      rakeBps: this.state.stake.rakeBps,
      opening: Boolean(this.paid && !this.paid.opened),
      siteOff: this.state.siteOff,
      hostOff: this.state.hostOff,
      adminOff: this.adminOff,
      // Bots are excluded from presence: a bot is not a person to show
      // "En ligne", and the platform has no profile surface for it.
      playerIds: [...this.state.players.values()]
        .filter((player) => !player.isBot)
        .map((player) => player.userId),
      spectatorIds: [...this.state.spectators.values()].map((s) => s.userId),
    });

    if (persist) void this.persistLobbySnapshot();
  }

  private persistLobbySnapshot(
    stateOverride?: Record<string, unknown>,
  ): Promise<boolean> {
    // A paid table never outlives this process: its entries go back instead.
    if (this.paid) return Promise.resolve(true);
    // A table with no seated human cannot be started, and with no pending
    // request there is nothing left to recover either. Persisting it would
    // restore an unstartable ghost on the next boot, and since that room
    // never gets a live client it never auto-disposes. A lobby that still
    // holds a join request is different: the requester's invite link must
    // keep working, and the first human to arrive becomes the host.
    const hasHumanPlayer = [...this.state.players.values()].some(
      (player) => !player.isBot,
    );
    const hasPendingRequest = this.state.pendingPlayerRequests.size > 0;
    if (!hasHumanPlayer && !hasPendingRequest) {
      return roomSnapshotStore.remove(this.roomId).then(() => true);
    }
    if (
      this.state.phase === LIFECYCLE.WAITING ||
      this.state.phase === LIFECYCLE.READY ||
      this.state.phase === LIFECYCLE.CLOSED
    ) {
      return roomSnapshotStore.save({
        roomId: this.roomId,
        roomName: this.roomName,
        options: {
          targetPlayers: this.state.targetPlayers,
          creatorUserId: this.state.hostUserId,
          reconnectionGrace: this.reconnectionGraceSeconds,
          openedAt: this.openedAt,
          countries: this.countries,
          adminOff: this.adminOff,
        },
        state:
          stateOverride ??
          (this.state as unknown as { toJSON(): Record<string, unknown> }).toJSON(),
        savedAt: Date.now(),
      });
    }
    return roomSnapshotStore.remove(this.roomId).then(() => true);
  }

  /**
   * Suspend Colyseus' dispose-on-empty for an un-started lobby whose last
   * client just dropped. The host may have closed the tab, the laptop may
   * have slept, the network may have blipped — an invite link already in
   * someone's clipboard must still resolve. A live match is deliberately
   * excluded: it keeps its own lifecycle (forfeit/resume is the match's
   * business), and a deliberate leave/close never reaches this path.
   */
  private keepWaitingLobbyAlive() {
    if (this.closed || this.closing || this.keptAliveWithoutClients) return;
    // Colyseus removes the dropped client from `clients` before calling
    // onDrop: a non-empty list means someone is still there, so the room
    // keeps its normal lifecycle.
    if (this.clients.length > 0) return;
    if (
      this.state.phase !== LIFECYCLE.WAITING &&
      this.state.phase !== LIFECYCLE.READY
    ) {
      return;
    }
    this.keptAliveWithoutClients = true;
    this.autoDispose = false;
    this.keepAliveReaper = this.clock.setTimeout(() => {
      this.keepAliveReaper = undefined;
      if (this.closed || this.closing) return;
      if (this.clients.length > 0) {
        // A client came back through a path that missed the release hook:
        // hand the room back to Colyseus' normal lifecycle.
        this.keptAliveWithoutClients = false;
        this.autoDispose = true;
        return;
      }
      // Abandoned: drop the durable snapshot too, otherwise the next boot
      // would revive a lobby nobody is waiting for.
      this.keptAliveWithoutClients = false;
      this.autoDispose = true;
      void roomSnapshotStore.remove(this.roomId).then(() => this.disconnect());
    }, WAITING_LOBBY_KEEPALIVE_MS);
  }

  /** A live client is present again: normal dispose-on-empty resumes. */
  private releaseWaitingLobbyKeepAlive() {
    if (!this.keptAliveWithoutClients) return;
    this.keptAliveWithoutClients = false;
    this.keepAliveReaper?.clear();
    this.keepAliveReaper = undefined;
    if (!this.closed && !this.closing) this.autoDispose = true;
  }

  private scheduleClosedRoomCleanup() {
    this.keptAliveWithoutClients = false;
    this.keepAliveReaper?.clear();
    this.keepAliveReaper = undefined;
    this.delay(CLOSED_ROOM_RETENTION_MS, () => {
      this.closedRetentionExpired = true;
      this.autoDispose = true;
      void this.disconnect();
    });
  }

  private snapshotWithPendingRequest(
    request: LobbyPendingRequestLike,
  ): Record<string, unknown> {
    const state = (this.state as unknown as {
      toJSON(): Record<string, unknown>;
    }).toJSON();
    const pending = Object.fromEntries(
      snapshotEntries(state.pendingPlayerRequests),
    );
    pending[request.userId] = {
      requestId: request.requestId,
      userId: request.userId,
      name: request.name,
      requestedAt: request.requestedAt,
    };
    return { ...state, pendingPlayerRequests: pending };
  }

  /**
   * Rehydrate only the durable lobby contract. Colyseus Schema instances do
   * not expose a generic `restore()` method, so assigning the JSON snapshot
   * wholesale would silently leave the new room empty. Game-specific fields
   * are intentionally reset to their constructor defaults because snapshots
   * are only retained while a lobby is WAITING or READY.
   */
  private restoreLobbyState(value: unknown) {
    const source = asRecord(value);
    if (!source) return;

    const state = this.state as TState & {
      turnDurationMs?: number;
      variant?: string;
      hints?: string;
    };
    state.targetPlayers = boundedUint8(source.targetPlayers, state.targetPlayers);
    state.phase = readString(source.phase, LIFECYCLE.WAITING);
    state.startedAt = readNumber(source.startedAt, 0);
    state.hostUserId = readString(source.hostUserId, "");
    state.hostOff = talkList(readString(source.hostOff, "").split(",")).join();
    if (state.variant !== undefined) {
      state.variant = readString(source.variant, state.variant);
    }
    if (state.hints !== undefined) state.hints = readString(source.hints, state.hints);
    if (typeof source.turnDurationMs === "number") {
      state.turnDurationMs = Math.max(0, Math.trunc(source.turnDurationMs));
    }

    for (const player of [...state.players.values()]) {
      state.players.delete(player.userId);
    }
    for (const [key, entry] of snapshotEntries(source.players)) {
      const player = this.createPlayerInstance();
      player.userId = readString(entry.userId, key);
      player.name = readString(entry.name, player.userId);
      player.avatarUrl = readString(entry.avatarUrl, "");
      player.sessionId = "";
      player.seat = boundedUint8(entry.seat, 0);
      player.voiceMuted = readBoolean(entry.voiceMuted, true);
      player.adminMuted = readBoolean(entry.adminMuted, false);
      player.isBot = readBoolean(entry.isBot, false);
      player.botDifficulty = readString(entry.botDifficulty, "");
      // A human's seat is held until they reconnect; a bot has no
      // transport to reconnect, so it stays present across a restore —
      // and its lease (keyed by the preserved roomId) is still valid.
      player.connected = player.isBot;
      state.players.set(player.userId, player);
      if (player.isBot) this.botUserIds.add(player.userId);
    }

    for (const request of [...state.pendingPlayerRequests.values()]) {
      state.pendingPlayerRequests.delete(request.userId);
    }
    for (const [key, entry] of snapshotEntries(source.pendingPlayerRequests)) {
      const request = new PendingRequestSchema();
      request.requestId = readString(entry.requestId, key);
      request.userId = readString(entry.userId, key);
      request.name = readString(entry.name, request.userId);
      request.requestedAt = readNumber(entry.requestedAt, 0);
      state.pendingPlayerRequests.set(request.userId, request);
    }

    for (const result of [...state.joinRequestResults.values()]) {
      state.joinRequestResults.delete(result.requestId);
    }
    for (const [key, entry] of snapshotEntries(source.joinRequestResults)) {
      const result = new JoinRequestResultSchema();
      result.requestId = readString(entry.requestId, key);
      result.userId = readString(entry.userId, "");
      result.status = readString(entry.status, "");
      result.updatedAt = readNumber(entry.updatedAt, 0);
      result.reason = readString(entry.reason, "");
      state.joinRequestResults.set(result.requestId, result);
    }

    // Spectators are transport-only and cannot be meaningfully reattached
    // after a process restart. They can join again as spectators normally.
    for (const spectator of [...state.spectators.values()]) {
      state.spectators.delete(spectator.userId);
    }
  }

  /** Exposed for tests. */
  public get isStarted(): boolean {
    return this.started;
  }

  /** Exposed for tests. */
  public get isClosed(): boolean {
    return this.closed;
  }
}

/** Join payload accepted by onAuth/onJoin. */
export interface JoinOptions {
  token?: string;
  mode?: JoinMode;
  creatorUserId?: string;
}

// ---------------------------------------------------------------------------
// Schema record factories
// ---------------------------------------------------------------------------

function PendingRequestFactory(
  requestId: string,
  userId: string,
  name: string,
  requestedAt: number,
): LobbyPendingRequestLike {
  const record = new PendingRequestSchema();
  record.requestId = requestId;
  record.userId = userId;
  record.name = name;
  record.requestedAt = requestedAt;
  return record;
}

function SpectatorFactory(
  userId: string,
  name: string,
  sessionId: string,
): LobbySpectatorLike {
  const record = new SpectatorSchema();
  record.userId = userId;
  record.name = name;
  record.sessionId = sessionId;
  return record;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function snapshotEntries(value: unknown): Array<[string, Record<string, unknown>]> {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => {
      const record = asRecord(entry);
      return record ? [[String(index), record] as [string, Record<string, unknown>]] : [];
    });
  }
  const record = asRecord(value);
  return record
    ? Object.entries(record).flatMap(([key, entry]) => {
        const child = asRecord(entry);
        return child ? [[key, child] as [string, Record<string, unknown>]] : [];
      })
    : [];
}

function readString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function boundedUint8(value: unknown, fallback: number): number {
  return Math.max(0, Math.min(255, Math.trunc(readNumber(value, fallback))));
}

function boundedUint32(value: unknown, fallback: number): number {
  return Math.max(0, Math.min(4_294_967_295, Math.trunc(readNumber(value, fallback))));
}
