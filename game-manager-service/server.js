const express = require("express");
const fs = require("fs");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const manager = require("./manager");
const metrics = require("./metrics");
const accounts = require("./accounts");
const registration = require("./registration");
const store = require("./store");
const { bucket } = require("./ratelimit");
const { VERSIONS, CURRENT, ERRORS, send, closeWith, log } = require("./protocol");

const PORT = process.env.PORT || 6100;
const { TLS_KEY_PATH, TLS_CERT_PATH } = process.env;
const USE_TLS = !!(TLS_KEY_PATH && TLS_CERT_PATH);
const PUBLIC_URL = (process.env.PUBLIC_URL || `${USE_TLS ? "wss" : "ws"}://localhost:${PORT}`).replace(/\/$/, "");
const SERVICE_TOKEN = registration.SERVICE_TOKEN;
const HEARTBEAT_MS = 10 * 1000;
const HEARTBEAT_TIMEOUT_MS = 30 * 1000;
const AUTH_TIMEOUT_MS = 10 * 1000;
const MAX_MESSAGE_BYTES = 16 * 1024;
const MATCH_TICK_MS = 250;
const FEED_POLL_MS = 2000;

// internal http api, for the registration service

function requireService(req, res, next) {
  const given = Buffer.from((req.get("Authorization") || "").replace(/^Bearer /, ""));
  const expected = Buffer.from(SERVICE_TOKEN);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.status(401).json({ error: "Invalid service token." });
  next();
}

function handleIntroduce(req, res) {
  const { game, player, accessToken, test } = req.body || {};
  if (!game || typeof game.gameId !== "string" || !player || typeof player.displayName !== "string") return res.status(400).json({ error: "game and player are required." });
  const ticket = manager.createIntroduction({ game, player, accessToken, test });
  res.status(201).json({ url: `${PUBLIC_URL}/v1/connect`, ticket, expiresInSeconds: 60, protocolVersions: VERSIONS });
}

function handleMetrics(req, res) {
  res.json({ games: metrics.snapshot(manager.gauges()) });
}

function setupRoutes(app) {
  app.use(express.json({ limit: "10kb" }));
  app.post("/internal/v1/sessions", requireService, handleIntroduce);
  app.get("/internal/v1/metrics", requireService, handleMetrics);
  app.get("/healthz", (req, res) => res.json({ ok: true }));
  app.use((req, res) => res.status(404).json({ error: "Not found." }));
}

// reply functions; every reply carries the client's request id (re) and our correlation id (cid)

function reply(ws, msg, cid, type, body = {}) {
  send(ws, { type, re: msg && msg.id, cid, ...body });
}

function fail(ws, msg, cid, code, message) {
  send(ws, { type: "error", re: msg && msg.id, cid, code, message: message || ERRORS[code] });
}

function answer(ws, msg, cid, type, result, body) {
  if (result.error) return fail(ws, msg, cid, result.error);
  reply(ws, msg, cid, type, body);
}

// account requests, forwarded with the player's own token

async function account(ws, msg, cid, session, call) {
  if (!session.accessToken) return fail(ws, msg, cid, "REAUTH_REQUIRED");
  const result = await call(session.accessToken);
  if (result.status === 503) log("account.unavailable", { cid, game: session.gameId });
  reply(ws, msg, cid, "account.result", { status: result.status, data: result.data });
}

async function profileEmail(token) {
  const profile = await accounts.me(token);
  return profile.ok ? profile.data.email : null;
}

function emailRequest(path) {
  return (ws, msg, cid, session) => account(ws, msg, cid, session, async token => {
    const email = await profileEmail(token);
    if (!email) return { status: 401, data: { error: "Your login has expired. Log in again." } };
    return accounts.post(path, { email }, ws.ip);
  });
}

// handlers by message type; public ones work before authentication

const HANDLERS = {
  ping: { public: true, run: (ws, msg, cid) => reply(ws, msg, cid, "pong", { t: msg.t }) },
  auth: { public: true, run: handleAuth },
  resume: { public: true, run: handleResume },
  bye: { run: (ws, msg, cid, session) => {
    reply(ws, msg, cid, "bye");
    manager.endSession(session, { close: "NORMAL", message: "Goodbye.", leaveReason: "left" });
  } },
  "account.profile": { run: (ws, msg, cid, session) => account(ws, msg, cid, session, token => accounts.me(token)) },
  "account.password_reset": { run: emailRequest("/v1/auth/password-reset/request") },
  "account.verify_resend": { run: emailRequest("/v1/accounts/verify-email/resend") },
  "queue.join": { run: (ws, msg, cid, session) => {
    const result = manager.joinPool(session, { region: msg.region, skill: msg.skill });
    answer(ws, msg, cid, "queue.joined", result, result.request && { ticketId: result.request.id, position: result.position });
  } },
  "queue.cancel": { run: (ws, msg, cid, session) => {
    const result = manager.cancelPool(session);
    answer(ws, msg, cid, "queue.cancelled", result, result.request && { ticketId: result.request.id });
  } },
  "queue.status": { run: (ws, msg, cid, session) => reply(ws, msg, cid, "queue.status", manager.poolStatus(session)) },
  "lobby.leave": { run: (ws, msg, cid, session) => {
    const lobbyId = session.lobbyId;
    answer(ws, msg, cid, "lobby.left", lobbyId ? manager.leaveLobby(session, "left") : { error: "NOT_IN_LOBBY" }, { lobbyId });
  } },
  "lobby.start": { run: (ws, msg, cid, session) => answer(ws, msg, cid, "ack", manager.startLobby(session), { lobbyId: session.lobbyId }) },
  "lobby.close": { run: (ws, msg, cid, session) => {
    const lobbyId = session.lobbyId;
    answer(ws, msg, cid, "ack", manager.closeByHost(session), { lobbyId });
  } },
  "lobby.send": { run: (ws, msg, cid, session) => {
    if (msg.data === undefined) return fail(ws, msg, cid, "BAD_REQUEST", "data is required.");
    const to = msg.to === null ? undefined : msg.to;
    if (to !== undefined && (!Array.isArray(to) || !to.every(t => typeof t === "string"))) return fail(ws, msg, cid, "BAD_REQUEST", "to must be a list of member ids.");
    const result = manager.relay(session, msg.data, to);
    if (result.error || msg.id !== undefined) answer(ws, msg, cid, "ack", result, { seq: result.seq, delivered: result.delivered });
  } },
  "lobby.state": { run: (ws, msg, cid, session) => {
    if (msg.data === undefined) return fail(ws, msg, cid, "BAD_REQUEST", "data is required.");
    const result = manager.syncState(session, msg.data);
    if (result.error || msg.id !== undefined) answer(ws, msg, cid, "ack", result, { seq: result.seq });
  } }
};

function authed(ws, msg, cid, session, extra) {
  clearTimeout(ws.authTimer);
  const game = manager.rules(session.gameId);
  reply(ws, msg, cid, "authed", {
    sessionId: session.id,
    player: { memberId: session.memberId, displayName: session.displayName },
    game: { gameId: game.gameId, displayName: game.displayName, minPlayers: game.minPlayers, maxPlayers: game.maxPlayers, matchTimeoutSeconds: game.matchTimeoutSeconds },
    test: session.test,
    resumeGraceMs: Number(process.env.RESUME_GRACE_MS) || 30 * 1000,
    ...extra
  });
}

function handleAuth(ws, msg, cid) {
  if (ws.session) return fail(ws, msg, cid, "ALREADY_AUTHENTICATED");
  const result = manager.authenticate(ws, msg.ticket);
  if (result.code) {
    log("auth.failed", { cid, conn: ws.connId, code: result.code });
    fail(ws, msg, cid, result.code, result.message);
    return closeWith(ws, result.code, result.message);
  }
  authed(ws, msg, cid, result.session, { sessionToken: result.token, resumed: false, lobby: null, queue: { state: "idle" } });
}

function handleResume(ws, msg, cid) {
  if (ws.session) return fail(ws, msg, cid, "ALREADY_AUTHENTICATED");
  const result = manager.resume(ws, msg.sessionToken);
  if (result.code) {
    log("resume.failed", { cid, conn: ws.connId, code: result.code });
    fail(ws, msg, cid, result.code, result.message);
    return closeWith(ws, result.code, result.message);
  }
  const { session, missed, notices } = result;
  const lobby = session.lobbyId && manager.lobbies.get(session.lobbyId);
  authed(ws, msg, cid, session, { resumed: true, lobby: lobby ? manager.snapshot(lobby) : null, queue: manager.poolStatus(session), missed: [...notices, ...missed] });
}

// connection functions

function resetHeartbeat(ws) {
  clearTimeout(ws.heartbeat);
  ws.heartbeat = setTimeout(() => {
    const session = ws.session;
    if (session) {
      metrics.game(session.gameId).heartbeatTimeouts++;
      manager.detach(session, ws);
      ws.session = null;
    }
    closeWith(ws, "HEARTBEAT_TIMEOUT", "No heartbeat received.");
  }, HEARTBEAT_TIMEOUT_MS);
}

function parse(raw) {
  try {
    const msg = JSON.parse(raw);
    return msg && typeof msg === "object" && !Array.isArray(msg) && typeof msg.type === "string" ? msg : null;
  } catch {
    return null;
  }
}

async function onMessage(ws, raw) {
  resetHeartbeat(ws);
  const cid = `${ws.connId}-${++ws.count}`;
  const msg = parse(raw);
  if (!msg) return fail(ws, null, cid, "BAD_REQUEST", "Messages must be JSON objects with a type.");
  const version = msg.v === undefined ? CURRENT : msg.v;
  if (!VERSIONS.includes(version)) {
    fail(ws, msg, cid, "UNSUPPORTED_VERSION", `Protocol version ${version} is not supported. Supported: ${VERSIONS.join(", ")}.`);
    return closeWith(ws, "UNSUPPORTED_VERSION", "Unsupported protocol version.");
  }
  const session = ws.session;
  if (!ws.limiter.take() || (session && !manager.budget(session.gameId).messages.take())) {
    if (session) metrics.game(session.gameId).rateLimited++;
    return fail(ws, msg, cid, "RATE_LIMITED");
  }
  const handler = HANDLERS[msg.type];
  if (!handler) return fail(ws, msg, cid, "UNKNOWN_TYPE", `Unknown message type "${msg.type}".`);
  if (!handler.public && !session) return fail(ws, msg, cid, "NOT_AUTHENTICATED");
  if (session) metrics.game(session.gameId).messages++;
  await handler.run(ws, msg, cid, session);
}

// a clean close (1000) ends the session; anything else keeps it for the grace period

function onClose(ws, code) {
  clearTimeout(ws.heartbeat);
  clearTimeout(ws.authTimer);
  const session = ws.session;
  if (!session) return;
  ws.session = null;
  if (code === 1000) manager.endSession(session, { leaveReason: "left" });
  else manager.detach(session, ws);
}

function onConnection(ws, req) {
  ws.connId = crypto.randomBytes(4).toString("hex");
  ws.count = 0;
  ws.ip = req.socket.remoteAddress;
  ws.limiter = bucket(30, 60);
  send(ws, { type: "hello", versions: VERSIONS, heartbeatMs: HEARTBEAT_MS, timeoutMs: HEARTBEAT_TIMEOUT_MS, maxMessageBytes: MAX_MESSAGE_BYTES });
  ws.authTimer = setTimeout(() => {
    if (!ws.session) closeWith(ws, "AUTH_FAILED", "Authenticate within 10 seconds.");
  }, AUTH_TIMEOUT_MS);
  resetHeartbeat(ws);
  ws.on("message", raw => onMessage(ws, raw).catch(err => {
    console.error(err);
    fail(ws, null, null, "BAD_REQUEST", "Something went wrong handling that message.");
  }));
  ws.on("close", code => onClose(ws, code));
  ws.on("error", () => {});
}

// change feed functions; the version is saved so changes made while we were down are still applied

async function pollFeed(state) {
  if (state.version === null) {
    const latest = await registration.latestChange();
    if (!latest.ok) return;
    state.version = latest.data.latest;
    store.setMeta("feed_version", state.version);
    return;
  }
  const result = await registration.changes(state.version);
  if (!result.ok) return;
  result.data.changes.forEach(manager.applyChange);
  state.version = result.data.latest;
  store.setMeta("feed_version", state.version);
}

function startFeed() {
  const saved = store.getMeta("feed_version");
  const state = { version: saved === null ? null : Number(saved) };
  const tick = () => pollFeed(state).catch(err => console.error(err)).finally(() => setTimeout(tick, FEED_POLL_MS).unref());
  tick();
}

// restored sessions need their games' rules before they can be matched

async function loadGameConfigs() {
  for (const gameId of manager.knownGames()) {
    const result = await registration.gameConfig(gameId);
    if (result.ok) manager.setGameConfig(result.data);
  }
}

function listen(app) {
  const server = USE_TLS ? https.createServer({ key: fs.readFileSync(TLS_KEY_PATH), cert: fs.readFileSync(TLS_CERT_PATH), minVersion: "TLSv1.2" }, app) : http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  server.on("upgrade", (req, socket, head) => {
    if (new URL(req.url, "http://localhost").pathname !== "/v1/connect") return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => onConnection(ws, req));
  });
  server.listen(PORT, () => console.log(`Game manager running at ${USE_TLS ? "https" : "http"}://localhost:${PORT}, clients connect to ${PUBLIC_URL}/v1/connect`));
}

function startServer() {
  if (!process.env.SERVICE_TOKEN) console.warn("SERVICE_TOKEN is not set, using the development token. Set it outside development.");
  manager.restore();
  loadGameConfigs().catch(err => console.error(err));
  setInterval(manager.matchAll, MATCH_TICK_MS).unref();
  startFeed();
  const app = express();
  setupRoutes(app);
  listen(app);
}

startServer();
