const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const registration = require("./registration");

const TEST_SESSION_MS = 60 * 1000;
const HEARTBEAT_MS = 15 * 1000;
const RESUME_WINDOW_MS = 30 * 1000;
const MAX_BUFFERED = 100;
const MAX_MESSAGE_BYTES = 16 * 1024;
const FEED_POLL_MS = 2000;

// close codes the client can read to know why it was disconnected

const CLOSE = {
  BAD_KEY: 4001,
  PLAYER_AUTH: 4002,
  ROOM_FULL: 4003,
  NOT_FOUND: 4004,
  KEY_REVOKED: 4005,
  PLAYER_SUSPENDED: 4006,
  GAME_DISABLED: 4007,
  TEST_EXPIRED: 4008,
  PLAYER_REMOVED: 4009,
  UNAVAILABLE: 4010
};

// rooms map a game's public id to its sessions, keyed by client id

const rooms = new Map();
const sessionsByToken = new Map();

// request parsing function

function parseRequest(req) {
  const url = new URL(req.url, "http://localhost");
  const match = url.pathname.match(/^\/play\/(g_[0-9a-f]+)$/);
  if (!match) return null;
  return {
    publicId: match[1],
    key: url.searchParams.get("key") || req.headers["x-api-key"] || "",
    token: (req.headers.authorization || "").replace(/^Bearer /, "") || url.searchParams.get("token") || "",
    ticket: url.searchParams.get("ticket") || "",
    resume: url.searchParams.get("resume") || "",
    isTest: url.searchParams.get("test") === "1"
  };
}

// admission; the game registration service checks the key, the game and the player.
// returns { game, player, test } or { code, message } to reject with

async function admit(info) {
  const result = await registration.connect({ gameId: info.publicId, key: info.key, playerToken: info.token, ticket: info.isTest ? info.ticket : undefined });
  if (result.ok) return result.data;
  const code = result.data && CLOSE[result.data.code];
  if (!code) return { code: CLOSE.UNAVAILABLE, message: "The game service is unavailable. Try again shortly." };
  return { code, message: result.data.error };
}

// message sending functions

function send(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function reject(ws, code, message) {
  send(ws, { type: "error", message });
  ws.close(code, message);
}

// sends to a session, or buffers the message while it is disconnected

function deliver(session, message) {
  if (session.ws && session.ws.readyState === session.ws.OPEN) return send(session.ws, message);
  if (session.buffer.length < MAX_BUFFERED) session.buffer.push(message);
}

function broadcast(room, message, exceptId) {
  room.forEach(session => {
    if (session.clientId !== exceptId) deliver(session, message);
  });
}

// session lifecycle functions

function getRoom(publicId) {
  if (!rooms.has(publicId)) rooms.set(publicId, new Map());
  return rooms.get(publicId);
}

function createSession(room, game, ws, player) {
  const session = {
    clientId: crypto.randomBytes(4).toString("hex"),
    accountId: player.accountId,
    displayName: player.displayName,
    token: crypto.randomBytes(24).toString("hex"),
    publicId: game.gameId,
    ws,
    buffer: [],
    timer: null,
    ended: false
  };
  room.set(session.clientId, session);
  sessionsByToken.set(session.token, session);
  return session;
}

function removeSession(session, notify) {
  clearTimeout(session.timer);
  sessionsByToken.delete(session.token);
  const room = rooms.get(session.publicId);
  if (!room || !room.delete(session.clientId)) return;
  if (notify) broadcast(room, { type: "leave", clientId: session.clientId, players: room.size });
  if (room.size === 0) rooms.delete(session.publicId);
}

function holdSession(session) {
  session.ws = null;
  const room = rooms.get(session.publicId);
  broadcast(room, { type: "disconnected", clientId: session.clientId, players: room.size }, session.clientId);
  session.timer = setTimeout(() => removeSession(session, true), RESUME_WINDOW_MS);
}

// a clean close (code 1000) or a server kick ends the session

function handleClose(session, ws, code) {
  if (session.ws !== ws) return;
  if (code === 1000 || session.ended) return removeSession(session, true);
  holdSession(session);
}

// join functions

function joinNewSession(ws, game, player) {
  const room = getRoom(game.gameId);
  if (room.size >= game.maxPlayers) {
    reject(ws, CLOSE.ROOM_FULL, "Session is full.");
    return null;
  }
  const session = createSession(room, game, ws, player);
  send(ws, { type: "welcome", clientId: session.clientId, displayName: session.displayName, resumeToken: session.token, resumed: false, players: room.size, maxPlayers: game.maxPlayers });
  broadcast(room, { type: "join", clientId: session.clientId, displayName: session.displayName, players: room.size }, session.clientId);
  return session;
}

function resumeSession(ws, game, token, player) {
  const session = sessionsByToken.get(token);
  if (!session || session.publicId !== game.gameId || session.accountId !== player.accountId) return null;
  const room = rooms.get(session.publicId);
  const old = session.ws;
  clearTimeout(session.timer);
  session.timer = null;
  session.ws = ws;
  if (old) old.terminate();
  const missed = session.buffer.splice(0);
  send(ws, { type: "welcome", clientId: session.clientId, displayName: session.displayName, resumeToken: session.token, resumed: true, players: room.size, maxPlayers: game.maxPlayers, missed });
  if (!old) broadcast(room, { type: "reconnected", clientId: session.clientId, players: room.size }, session.clientId);
  return session;
}

// incoming message handler function

function handleMessage(session, raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return send(session.ws, { type: "error", message: "Messages must be JSON." });
  }
  const room = rooms.get(session.publicId);
  if (message.type === "ping") return send(session.ws, { type: "pong", t: message.t, players: room.size });
  broadcast(room, { type: "message", from: session.clientId, data: message }, session.clientId);
}

// connection handler function

async function handleConnection(ws, req) {
  ws.isAlive = true;
  ws.on("pong", () => ws.isAlive = true);
  const info = parseRequest(req);
  const admitted = await admit(info);
  if (ws.readyState !== ws.OPEN) return;
  if (!admitted.player) return reject(ws, admitted.code, admitted.message);
  const { game, player } = admitted;
  const session = (info.resume && resumeSession(ws, game, info.resume, player)) || joinNewSession(ws, game, player);
  if (!session) return;
  if (admitted.test) {
    const timer = setTimeout(() => {
      session.ended = true;
      ws.close(CLOSE.TEST_EXPIRED, "Test session ended.");
    }, TEST_SESSION_MS);
    ws.on("close", () => clearTimeout(timer));
  }
  ws.on("message", raw => handleMessage(session, raw));
  ws.on("close", code => handleClose(session, ws, code));
}

// drop clients that stop responding

function startHeartbeat(wss) {
  const timer = setInterval(() => {
    wss.clients.forEach(ws => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, HEARTBEAT_MS);
  wss.on("close", () => clearInterval(timer));
}

// ends sessions for good, with a close code the client treats as final

function endSessions(sessions, reason, message, notify) {
  sessions.forEach(session => {
    session.ended = true;
    if (session.ws) reject(session.ws, CLOSE[reason], message);
    removeSession(session, notify);
  });
}

// disconnects every client of a game, used when its key is rotated or the game is disabled or deleted

function disconnectGame(publicId, reason, message) {
  const room = rooms.get(publicId);
  if (room) endSessions([...room.values()], reason, message, false);
}

// disconnects one player from a game, used when they are suspended or deleted

function kickPlayer(publicId, accountId, reason, message) {
  const room = rooms.get(publicId);
  if (room) endSessions([...room.values()].filter(s => s.accountId === accountId), reason, message, true);
}

// change feed functions; key rotations, suspensions and disabled games reach live sessions within a poll or two

const FEED_ACTIONS = {
  "game.key_rotated": c => disconnectGame(c.gameId, "KEY_REVOKED", "API key was regenerated."),
  "game.config": c => { if (!c.data.enabled) disconnectGame(c.gameId, "GAME_DISABLED", c.data.deleted ? "This game has been deleted." : "This game has been disabled."); },
  "player.status": c => { if (c.data.status === "suspended") kickPlayer(c.gameId, c.data.accountId, "PLAYER_SUSPENDED", "You have been suspended from this game."); },
  "player.deleted": c => kickPlayer(c.gameId, c.data.accountId, "PLAYER_REMOVED", "Your data for this game has been deleted.")
};

async function pollFeed(state) {
  if (state.version === null) {
    const latest = await registration.latestChange();
    if (latest.ok) state.version = latest.data.latest;
    return;
  }
  const result = await registration.changes(state.version);
  if (!result.ok) return;
  result.data.changes.forEach(c => {
    if (FEED_ACTIONS[c.type]) FEED_ACTIONS[c.type](c);
  });
  state.version = result.data.latest;
}

function startFeed() {
  const state = { version: null };
  const tick = () => pollFeed(state).catch(err => console.error(err)).finally(() => setTimeout(tick, FEED_POLL_MS).unref());
  tick();
}

// attaches the websocket server to the existing http server

function attachRealtime(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  server.on("upgrade", (req, socket, head) => {
    if (!parseRequest(req)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => handleConnection(ws, req).catch(err => {
      console.error(err);
      reject(ws, 1011, "Server error.");
    }));
  });
  startHeartbeat(wss);
  startFeed();
  return wss;
}

module.exports = { attachRealtime };
