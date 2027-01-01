// Integration tests for the game server: a real server on a random free port, real
// WebSocket clients, and a throwaway in-memory database.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import * as Game from "../src/shared/game.js";
import type { Mark } from "../src/shared/game.js";
import type { LeaderboardRow, ServerMessage } from "../src/shared/protocol.js";

// Must be set before the server module loads, so it is imported dynamically below
process.env.DB_PATH = ":memory:";
const { server, wss, checkConnections, limits } = await import("../src/server/app.js");

let baseUrl = "";

before(() => new Promise<void>((resolve) => {
    server.listen(0, () => {
        baseUrl = `localhost:${(server.address() as AddressInfo).port}`;
        resolve();
    });
}));

after(() => new Promise<void>((resolve) => {
    wss.clients.forEach((client) => client.terminate());
    wss.close();
    server.close(() => resolve());
}));

type MessageType = ServerMessage["type"];
type MessageOf<T extends MessageType> = Extract<ServerMessage, { type: T }>;

// A test player: a real WebSocket client that records everything the server sends it
interface TestPlayer extends WebSocket {
    messages: ServerMessage[];
    waiters: { type: MessageType; resolve: (message: ServerMessage) => void }[];
    symbol: Mark | null;
}

function connect(options?: WebSocket.ClientOptions): Promise<TestPlayer> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${baseUrl}`, options) as TestPlayer;
        ws.messages = [];
        ws.waiters = [];
        ws.symbol = null;
        ws.on("message", (raw) => {
            const message = JSON.parse(String(raw)) as ServerMessage;
            if (message.type === "assign") ws.symbol = message.symbol;
            ws.messages.push(message);
            ws.waiters = ws.waiters.filter((waiter) => {
                if (waiter.type !== message.type) return true;
                waiter.resolve(message);
                return false;
            });
        });
        ws.on("open", () => resolve(ws));
        ws.on("error", reject);
    });
}

// Resolve with the next message of `type` (call BEFORE triggering it)
function next<T extends MessageType>(ws: TestPlayer, type: T): Promise<MessageOf<T>> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for "${type}"`)), 2000);
        ws.waiters.push({
            type,
            resolve: (message) => {
                clearTimeout(timer);
                resolve(message as MessageOf<T>);
            },
        });
    });
}

// Send anything, including deliberately broken messages
const send = (ws: WebSocket, payload: unknown) =>
    ws.send(typeof payload === "string" ? payload : JSON.stringify(payload));
const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

// Assert that `action` produces no message of `type` for `ws`
async function expectNo(ws: TestPlayer, type: MessageType, action: () => unknown): Promise<void> {
    const before = ws.messages.length;
    await action();
    await pause();
    assert.ok(!ws.messages.slice(before).some((m) => m.type === type), `unexpected "${type}"`);
}

// A fresh browser ID, like the one each real browser keeps
const newPlayerId = () => crypto.randomBytes(16).toString("hex");

// A player who has created a private room. Resolves with [player, code].
async function createRoom(playerId: string = newPlayerId()): Promise<[TestPlayer, string]> {
    const player = await connect();
    const room = next(player, "room");
    const waiting = next(player, "waiting");
    send(player, { type: "create", player: playerId });
    const { code } = await room;
    await waiting;
    return [player, code];
}

// Two players in a fresh private room, game started. Returns [x, o, code, startMessage].
async function startGame(
    firstId: string = newPlayerId(), secondId: string = newPlayerId(),
): Promise<[TestPlayer, TestPlayer, string, MessageOf<"start">]> {
    const [first, code] = await createRoom(firstId);
    const second = await connect();
    const started = Promise.all([next(first, "start"), next(second, "start")]);
    send(second, { type: "join", code, player: secondId });
    const [start] = await started;
    return first.symbol === "X" ? [first, second, code, start] : [second, first, code, start];
}

// Play X to a win along the top row
async function xWins(x: TestPlayer, o: TestPlayer) {
    await move(x, o, 0); await move(o, x, 3);
    await move(x, o, 1); await move(o, x, 4);
    const over = next(o, "game_over");
    send(x, { type: "move", index: 2 });
    return over;
}

const leaderboard = async () =>
    (await (await fetch(`http://${baseUrl}/leaderboard`)).json()) as LeaderboardRow[];

// Make a move and wait for the opponent to see the resulting board
async function move(player: TestPlayer, opponent: TestPlayer, index: number) {
    const update = next(opponent, "update");
    send(player, { type: "move", index });
    return update;
}

test("creating a room gives a shareable code, and joining with it starts the game", async () => {
    const [host, code] = await createRoom();
    assert.match(code, /^[A-HJKMNP-Z2-9]{5}$/); // no look-alike characters

    const guest = await connect();
    const told = next(guest, "room");
    const started = Promise.all([next(host, "start"), next(guest, "start")]);
    send(guest, { type: "join", code: ` ${code.toLowerCase()} ` }); // typed loosely
    assert.equal((await told).code, code);
    await started;
    assert.deepEqual([host.symbol, guest.symbol], ["X", "O"]);
    host.close(); guest.close();
});

test("joining a code that doesn't exist is refused", async () => {
    const player = await connect();
    for (const code of ["ZZZZZ", "", 42, null]) {
        const refused = next(player, "not_found");
        send(player, { type: "join", code });
        await refused;
    }
    player.close();
});

test("quick match pairs two waiting players, and never joins a private room", async () => {
    const [host] = await createRoom();                      // private: must be skipped

    const first = await connect();
    const waiting = next(first, "waiting");
    send(first, { type: "quick" });
    await waiting;

    const second = await connect();
    const started = Promise.all([next(first, "start"), next(second, "start")]);
    await expectNo(host, "start", async () => {
        send(second, { type: "quick" });
        await started;
    });
    assert.deepEqual([first.symbol, second.symbol], ["X", "O"]);

    const update = await move(first, second, 4);            // they really share a board
    assert.equal(update.board[4], "X");
    host.close(); first.close(); second.close();
});

test("one connection can only be in one room", async () => {
    const [x, o] = await startGame();
    await expectNo(x, "room", async () => {
        send(x, { type: "create" });
        send(x, { type: "quick" });
    });
    const update = await move(x, o, 0);                     // still playing the same game
    assert.equal(update.board[0], "X");
    x.close(); o.close();
});

test("two players get different symbols and both are told the game started", async () => {
    const [x, o] = await startGame();
    assert.equal(x.symbol, "X");
    assert.equal(o.symbol, "O");
    x.close(); o.close();
});

test("a legal move is applied and broadcast to both players", async () => {
    const [x, o] = await startGame();
    const update = await move(x, o, 4);
    assert.equal(update.board[4], "X");
    assert.equal(update.turn, "O");
    x.close(); o.close();
});

test("illegal and tampered moves are rejected", async () => {
    const [x, o] = await startGame();
    await expectNo(x, "update", async () => {
        send(o, { type: "move", index: 0 });                // out of turn
        send(o, { type: "move", index: 0, symbol: "X" });   // claiming the other symbol
        send(x, { type: "move", index: 9 });                // off the board
        send(x, { type: "move", index: -1 });
        send(x, { type: "move", index: "4" });              // not a number
        send(x, { type: "move", index: 1.5 });
    });
    await move(x, o, 4);
    await expectNo(o, "update", async () => {
        send(o, { type: "move", index: 4 });                // cell already taken
    });
    x.close(); o.close();
});

test("malformed messages don't crash the server", async () => {
    const [x, o] = await startGame();
    send(x, "this is not JSON");
    send(x, "null");
    send(x, "[1, 2, 3]");
    const update = await move(x, o, 0);                     // still works afterwards
    assert.equal(update.board[0], "X");
    x.close(); o.close();
});

test("the game ends with a win, and later moves are ignored", async () => {
    const [x, o] = await startGame();
    await move(x, o, 0); await move(o, x, 3);
    await move(x, o, 1); await move(o, x, 4);
    const over = next(o, "game_over");
    send(x, { type: "move", index: 2 });                    // X completes the top row
    const result = await over;
    assert.equal(result.winner, "X");
    assert.deepEqual(result.winning_combination, [0, 1, 2]);
    await expectNo(x, "update", async () => send(o, { type: "move", index: 8 }));
    x.close(); o.close();
});

test("a third player is refused while the room is in use", async () => {
    const [x, o, code] = await startGame();
    const third = await connect();
    const full = next(third, "full");
    send(third, { type: "join", code });
    await full;
    x.close(); o.close(); third.close();
});

test("when a player leaves mid-game, the other gets a fresh board and the newcomer the free symbol", async () => {
    const [x, o, code] = await startGame();
    await move(x, o, 4);

    const left = next(o, "opponent_left");
    x.close();
    await left;
    assert.equal(o.symbol, "X", "the remaining player becomes X");

    const newcomer = await connect();
    const started = next(newcomer, "start");
    send(newcomer, { type: "join", code });
    await started;
    assert.equal(newcomer.symbol, "O", "no duplicate symbol");

    const update = await move(o, newcomer, 0);              // fresh board: only this move
    assert.deepEqual(update.board.filter(Boolean), ["X"]);
    o.close(); newcomer.close();
});

test("a rematch starts once both players ask, with symbols swapped", async () => {
    const [x, o] = await startGame();
    await move(x, o, 0); await move(o, x, 3);
    await move(x, o, 1); await move(o, x, 4);
    const over = next(o, "game_over");
    send(x, { type: "move", index: 2 });
    await over;

    const asked = next(o, "rematch_requested");
    send(x, { type: "rematch" });
    await asked;

    const restarted = Promise.all([next(x, "start"), next(o, "start")]);
    send(o, { type: "rematch" });
    await restarted;
    assert.equal(x.symbol, "O", "last game's X now plays O");
    assert.equal(o.symbol, "X", "last game's O now starts as X");

    await expectNo(o, "update", async () => send(x, { type: "move", index: 4 })); // new O can't start
    const update = await move(o, x, 4);
    assert.deepEqual(update.board.filter(Boolean), ["X"]);  // fresh board
    x.close(); o.close();
});

test("both players are told each other's generated names when the game starts", async () => {
    const xId = newPlayerId(), oId = newPlayerId();
    const [x, o, , start] = await startGame(xId, oId);
    assert.deepEqual(start.players, { X: Game.playerName(xId), O: Game.playerName(oId) });
    x.close(); o.close();
});

test("the leaderboard ranks players by name and record, and never reveals their IDs", async () => {
    const winnerId = newPlayerId(), loserId = newPlayerId();
    const [x, o] = await startGame(winnerId, loserId);
    assert.equal((await xWins(x, o)).winner, "X");

    const rows = await leaderboard();
    const winner = rows.find((row) => row.name === Game.playerName(winnerId));
    const loser = rows.find((row) => row.name === Game.playerName(loserId));
    assert.deepEqual(winner, { name: Game.playerName(winnerId), wins: 1, losses: 0, draws: 0 });
    assert.deepEqual(loser, { name: Game.playerName(loserId), wins: 0, losses: 1, draws: 0 });
    assert.ok(!JSON.stringify(rows).includes(winnerId), "IDs stay private");
    x.close(); o.close();
});

test("a record follows the player across symbols, and the leaderboard sorts by wins", async () => {
    const aId = newPlayerId(), bId = newPlayerId();
    let [x, o] = await startGame(aId, bId);               // a is X
    await xWins(x, o);
    const restarted = Promise.all([next(x, "start"), next(o, "start")]);
    send(x, { type: "rematch" }); send(o, { type: "rematch" });
    await restarted;
    [x, o] = [o, x];                                      // symbols swapped: b is X now
    await xWins(x, o);                                    // so b wins this one

    const rows = await leaderboard();
    const a = rows.find((row) => row.name === Game.playerName(aId));
    const b = rows.find((row) => row.name === Game.playerName(bId));
    assert.ok(a && b, "both players are on the leaderboard");
    assert.deepEqual([a.wins, a.losses, b.wins, b.losses], [1, 1, 1, 1]);
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].wins >= rows[i].wins);
    x.close(); o.close();
});

test("guests and two tabs of the same browser are not ranked", async () => {
    const sameId = newPlayerId();
    const [x, o] = await startGame(sameId, sameId);        // one browser playing itself
    await xWins(x, o);
    assert.ok(!(await leaderboard()).some((row) => row.name === Game.playerName(sameId)));
    x.close(); o.close();

    const [gx, go, , start] = await startGame("not-a-valid-id", newPlayerId());
    assert.equal(start.players.X, "Guest");
    await xWins(gx, go);
    assert.ok(!(await leaderboard()).some((row) => row.name === "Guest"));
    gx.close(); go.close();
});

test("the server hosts the game page, and nothing else from the project folder", async () => {
    const page = await fetch(`http://${baseUrl}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Tic-Tac-Toe<\/title>/);

    // The page, its stylesheet and the compiled browser code
    for (const file of ["index.html", "styles.css", "client/main.js", "shared/game.js"]) {
        assert.equal((await fetch(`http://${baseUrl}/${file}`)).status, 200, file);
    }
    // Never the server code, its sources, tests, the database or project files
    const privateFiles = [
        "server/app.js", "src/server/app.ts", "dist/src/server/app.js", "test/server.test.ts",
        "package.json", "tsconfig.json", "tic_tac_toe.db", ".gitignore", "../package.json",
    ];
    for (const file of privateFiles) {
        assert.equal((await fetch(`http://${baseUrl}/${file}`)).status, 404, file);
    }
});

test("a player who vanishes without closing (no ping replies) loses their seat", async () => {
    const [host, code] = await createRoom();
    const ghost = await connect({ autoPong: false });       // like a dropped network: goes silent
    const started = next(host, "start");
    send(ghost, { type: "join", code });
    await started;

    // Run the heartbeat by hand (it normally runs every 30 seconds): ping everyone, give
    // live players time to answer, then check again. Only the silent one is dropped.
    const left = next(host, "opponent_left");
    checkConnections();
    await pause(300);
    checkConnections();
    await left;
    assert.equal(host.symbol, "X");
    host.close();
});

test("an oversized message closes only that connection, not the server", async () => {
    const player = await connect();
    const closed = new Promise((resolve) => player.on("close", resolve));
    send(player, { type: "join", code: "A".repeat(2000) });
    await closed;

    const [x, o] = await startGame();                       // the server carries on
    const update = await move(x, o, 4);
    assert.equal(update.board[4], "X");
    x.close(); o.close();
});

test("a connection that floods the server with messages is dropped", async () => {
    const [x, o] = await startGame();
    const spammer = await connect();
    const closed = new Promise((resolve) => spammer.on("close", resolve));
    for (let i = 0; i <= limits.maxMessagesPerSecond; i++) send(spammer, { type: "rematch" });
    await closed;

    const update = await move(x, o, 4);                     // everyone else carries on
    assert.equal(update.board[4], "X");
    x.close(); o.close();
});

test("connections over the limit are told the server is busy, then closed", async () => {
    const [host] = await createRoom();
    await pause(100);                                       // let earlier tests' sockets finish closing
    const normal = limits.maxConnections;
    limits.maxConnections = wss.clients.size;               // full: no room for anyone new
    try {
        const extra = await connect();
        await new Promise((resolve) => extra.on("close", resolve));
        assert.ok(extra.messages.some((m) => m.type === "busy"));
    } finally {
        limits.maxConnections = normal;
    }
    host.close();
});

test("an oversized message from a refused connection doesn't crash the server", async () => {
    const [host] = await createRoom();
    await pause(100);
    const normal = limits.maxConnections;
    limits.maxConnections = wss.clients.size;
    try {
        // By hand, so the message arrives together with the request to connect. A real
        // client would already have seen the server hang up.
        const socket = net.connect((server.address() as AddressInfo).port, "localhost");
        const handshake = ["GET / HTTP/1.1", `Host: ${baseUrl}`, "Connection: Upgrade", "Upgrade: websocket",
            "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}`];
        const header = Buffer.from([0x81, 0xfe, 0x13, 0x88, 0, 0, 0, 0]);   // a masked text of 5000 bytes
        socket.write(Buffer.concat([Buffer.from(handshake.join("\r\n") + "\r\n\r\n"), header, Buffer.alloc(5000, "x")]));
        socket.resume();
        await new Promise((resolve) => socket.on("close", resolve).on("error", resolve));
    } finally {
        limits.maxConnections = normal;
    }
    await pause();
    assert.equal((await fetch(`http://${baseUrl}/leaderboard`)).status, 200);
    host.close();
});

test("every response carries the security headers", async () => {
    const response = await fetch(`http://${baseUrl}/`);
    const policy = response.headers.get("content-security-policy") ?? "";
    assert.match(policy, /script-src 'self'(;|$)/);         // no inline or third-party scripts
    assert.match(policy, /frame-ancestors 'none'/);
    assert.ok(policy.includes(`ws://${baseUrl}`), "the page may open its own WebSocket");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-powered-by"), null);
});
