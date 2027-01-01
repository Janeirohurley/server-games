import assert from "assert";
import { JWT } from "@colyseus/auth";

import { getTestServer, type TestServer } from "./test-server.js";
import type { CheckersRoom } from "../src/games/checkers/checkers-room.js";
import { checkPaidTables } from "../src/paid/check.js";
import { forgetLiveRooms } from "../src/rooms/public-list.js";
import { setClosedRules } from "../src/site-rules.js";

const SECRET = "test-secret-for-the-realtime-suite-0123456789";
process.env.REALTIME_TOKEN_SECRET = SECRET;

const mint = (id: string) => {
  JWT.settings.secret = SECRET;
  return JWT.sign({ sub: id, name: id, iss: "game-platform" }, { expiresIn: "1h" });
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 70));

describe("what the site and the host close", () => {
  let colyseus: TestServer;
  before(async () => (colyseus = await getTestServer()));
  beforeEach(async () => {
    setClosedRules([]);
    await colyseus.cleanup();
  });
  after(() => setClosedRules([]));

  async function table() {
    const room = (await colyseus.createRoom("checkers", { targetPlayers: 2 })) as unknown as CheckersRoom;
    const host = await colyseus.connectTo(room as never, { token: await mint("host") });
    const guest = await colyseus.connectTo(room as never, { token: await mint("guest") });
    host.send("approveJoin", { userId: "guest" });
    await tick();
    const refused: string[] = [];
    const read: string[] = [];
    guest.onMessage("chatRejected", ({ reason }) => refused.push(reason));
    guest.onMessage("chatMessage", ({ content }) => read.push(content));
    return { room, host, guest, refused, read };
  }
  const post = (path: string, body: object, secret = SECRET) =>
    colyseus.http.post(path, { body, headers: { "x-realtime-token-secret": secret } });

  it("hides a closed game and refuses its new tables, not the one under way", async () => {
    const { room, host } = await table();
    setClosedRules(["game:checkers"]);
    forgetLiveRooms();
    const { data } = await colyseus.http.get("/api/rooms");
    assert.deepStrictEqual([data.rooms, data.closedGames], [[], ["checkers"]]);
    await assert.rejects(colyseus.createRoom("checkers", {}));
    // What a browser reads: the reason, not a bare error 500.
    const refusal = (game: string, options: object) =>
      colyseus.sdk.create(game, options).then((): unknown[] => [], ({ code, message }) => [code, message]);
    assert.deepStrictEqual(await refusal("checkers", {}), [414, "Game is not available"]);
    assert.deepStrictEqual(await refusal("chess", { entry: { amount: -1 } }), [420, "price"]);
    await colyseus.createRoom("chess", {});
    host.send("startGame");
    room.startCountdownMs = 0;
    await tick();
    assert.ok(room.state.players.size === 2 && !room.isClosed);
  });

  it("lets the host close the chat and the sound of their own table, and nobody else", async () => {
    const { room, host, guest, refused, read } = await table();
    guest.send("voice:mute", { muted: false });
    guest.send("setTalk", { name: "chat", open: false });
    guest.send("chatMessage", { content: "un" });
    await tick();
    assert.deepStrictEqual([room.state.hostOff, read, refused], ["", ["un"], []]);
    assert.strictEqual(room.state.players.get("guest")!.voiceMuted, false);

    for (const name of ["voice", "chat", "other"]) host.send("setTalk", { name, open: false });
    await tick();
    guest.send("chatMessage", { content: "deux" });
    guest.send("voice:mute", { muted: false });
    await tick();
    assert.strictEqual(room.state.hostOff, "chat,voice");
    assert.deepStrictEqual([read, refused], [["un"], ["closed"]]);
    assert.strictEqual(room.state.players.get("guest")!.voiceMuted, true);

    for (const name of ["voice", "chat"]) host.send("setTalk", { name, open: true });
    await tick();
    guest.send("chatMessage", { content: "trois" });
    await tick();
    assert.deepStrictEqual(read, ["un", "trois"]);
  });

  it("keeps what the site closed, everywhere or in one game, whatever the host says", async () => {
    const { room, host } = await table();
    setClosedRules(["video", "chat:checkers", "voice:ludo"]);
    for (const name of ["chat", "video"]) host.send("setTalk", { name, open: true });
    await tick();
    assert.strictEqual(room.state.siteOff, "chat,video");
    setClosedRules([]);
    assert.strictEqual(room.state.siteOff, "");
  });

  it("closes one table for an administrator, with the secret only", async () => {
    const { room } = await table();
    const other = await table();
    await assert.rejects(post("/api/admin/room-talk", { roomId: room.roomId, off: ["chat"] }, "no"));
    assert.strictEqual(room.state.siteOff, "");
    const { data } = await post("/api/admin/room-talk", { roomId: room.roomId, off: ["chat"] });
    assert.deepStrictEqual(data, { ok: true });
    assert.deepStrictEqual([room.state.siteOff, other.room.state.siteOff], ["chat", ""]);
    assert.deepStrictEqual((await post("/api/admin/room-talk", { roomId: "gone", off: [] })).data, { ok: false });
  });

  it("reads the list the site sends with its check, and keeps it when the site is silent", async () => {
    const { room } = await table();
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => Response.json({ close: [], open: false, closed: ["voice"] })) as typeof fetch;
      await checkPaidTables();
      assert.strictEqual(room.state.siteOff, "voice");
      globalThis.fetch = (async () => {
        throw new Error("down");
      }) as typeof fetch;
      await checkPaidTables();
      assert.strictEqual(room.state.siteOff, "voice");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
