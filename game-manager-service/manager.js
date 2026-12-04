// sessions, request pools, matching and lobbies

const crypto = require("crypto");
const store = require("./store");
const metrics = require("./metrics");
const { bucket } = require("./ratelimit");
const { send, closeWith, log } = require("./protocol");

const GRACE_MS = Number(process.env.RESUME_GRACE_MS) || 30 * 1000;
const RESTART_GRACE_MS = 60 * 1000;
const INTRO_MS = 60 * 1000;
const TEST_MS = 60 * 1000;
const MAX_BUFFERED = 100;
const MAX_MATCHES_PER_GAME_TICK = 20;
const DEFAULT_RULES = { minPlayers: 2, maxPlayers: 8, matchTimeoutSeconds: 60, enabled: true };

const games = new Map();
const introductions = new Map();
const sessions = new Map();
const sessionsByToken = new Map();
const sessionsByPlayer = new Map();
const pools = new Map();
const lobbies = new Map();
const budgets = new Map();
const pendingMatches = new Set();

function randomId(prefix, bytes = 8) {
  return prefix + crypto.randomBytes(bytes).toString("hex");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function playerKey(gameId, accountId) {
  return accountId ? `${gameId}:${accountId}` : null;
}

// game config functions; configs come from introductions and the registration change feed

function setGameConfig(config) {
  games.set(config.gameId, { ...DEFAULT_RULES, ...games.get(config.gameId), ...config });
}

function rules(gameId) {
  return games.get(gameId) || { ...DEFAULT_RULES, gameId };
}

function knownGames() {
  return [...new Set([...sessions.values()].map(s => s.gameId))].filter(id => !games.has(id));
}

// per game budgets, so one busy game can't slow the others

function budget(gameId) {
  if (!budgets.has(gameId)) budgets.set(gameId, { messages: bucket(2000, 4000), joins: bucket(100, 200) });
  return budgets.get(gameId);
}

// introduction functions; the registration service introduces a checked player and gets a single use ticket

function createIntroduction({ game, player, accessToken, test }) {
  setGameConfig(game);
  const ticket = crypto.randomBytes(24).toString("hex");
  introductions.set(ticket, { gameId: game.gameId, player, accessToken: accessToken || null, test: !!test, expires: Date.now() + INTRO_MS });
  setTimeout(() => introductions.delete(ticket), INTRO_MS).unref();
  return ticket;
}

// session registry functions

function newSession(fields) {
  return { ws: null, connected: false, graceTimer: null, testTimer: null, lobbyId: null, requestId: null, sendSeq: 0, buffer: [], notices: [], accessToken: null, createdAt: Date.now(), ...fields };
}

function index(session) {
  sessions.set(session.id, session);
  sessionsByToken.set(session.tokenHash, session);
  const key = playerKey(session.gameId, session.accountId);
  if (key) sessionsByPlayer.set(key, session);
}

function unindex(session) {
  sessions.delete(session.id);
  sessionsByToken.delete(session.tokenHash);
  const key = playerKey(session.gameId, session.accountId);
  if (key && sessionsByPlayer.get(key) === session) sessionsByPlayer.delete(key);
}

function attach(session, ws) {
  session.ws = ws;
  session.connected = true;
  ws.session = session;
}

// sends to a session, or keeps the message for when it resumes

function deliver(session, message) {
  if (session.ws && session.connected) return send(session.ws, message);
  if (session.buffer.length < MAX_BUFFERED) session.buffer.push(message);
}

// redeems an introduction ticket and binds a new session to the connection

function authenticate(ws, ticket) {
  const intro = typeof ticket === "string" ? introductions.get(ticket) : null;
  if (typeof ticket === "string") introductions.delete(ticket);
  if (!intro || intro.expires < Date.now()) {
    metrics.game(intro ? intro.gameId : "unknown").authFailures++;
    return { code: "AUTH_FAILED", message: "Introduction ticket is invalid or expired. Connect through the game endpoint again." };
  }
  if (!rules(intro.gameId).enabled) {
    metrics.game(intro.gameId).authFailures++;
    return { code: "GAME_DISABLED", message: "This game is disabled." };
  }
  const existing = sessionsByPlayer.get(playerKey(intro.gameId, intro.player.accountId));
  if (existing) endSession(existing, { close: "SESSION_REPLACED", message: "You connected from somewhere else.", leaveReason: "left" });
  const token = crypto.randomBytes(32).toString("base64url");
  const session = newSession({ id: randomId("s_"), tokenHash: hashToken(token), gameId: intro.gameId, accountId: intro.player.accountId, displayName: intro.player.displayName, memberId: randomId("m_", 4), test: intro.test, accessToken: intro.accessToken });
  index(session);
  store.saveSession(session);
  attach(session, ws);
  if (session.test) session.testTimer = setTimeout(() => endSession(session, { close: "TEST_EXPIRED", message: "Test session ended.", leaveReason: "left" }), TEST_MS);
  metrics.game(session.gameId).connects++;
  log("session.created", { session: session.id, game: session.gameId, conn: ws.connId, test: session.test });
  return { session, token };
}

// rebinds an existing session to a new connection; lobby membership and buffered messages come back

function resume(ws, token) {
  const session = typeof token === "string" ? sessionsByToken.get(hashToken(token)) : null;
  if (!session) {
    metrics.game("unknown").authFailures++;
    return { code: "SESSION_EXPIRED", message: "Session expired. Connect through the game endpoint again." };
  }
  if (!rules(session.gameId).enabled) {
    endSession(session, { leaveReason: "removed" });
    return { code: "GAME_DISABLED", message: "This game is disabled." };
  }
  if (session.ws) {
    const old = session.ws;
    old.session = null;
    closeWith(old, "SESSION_REPLACED", "Session resumed on another connection.");
  }
  clearTimeout(session.graceTimer);
  session.graceTimer = null;
  const wasDisconnected = !session.connected;
  attach(session, ws);
  metrics.game(session.gameId).reconnects++;
  if (wasDisconnected) notifyLobby(session, { type: "lobby.member_reconnected", memberId: session.memberId });
  log("session.resumed", { session: session.id, game: session.gameId, conn: ws.connId });
  const missed = session.buffer.splice(0);
  const notices = session.notices.splice(0);
  return { session, missed, notices };
}

// a dropped connection keeps its session for the grace period; its pool request is dropped right away

function detach(session, ws) {
  if (session.ws !== ws) return;
  session.ws = null;
  session.connected = false;
  if (session.requestId) {
    const request = removeRequest(session);
    session.notices.push({ type: "queue.removed", ticketId: request.id, reason: "disconnected" });
  }
  notifyLobby(session, { type: "lobby.member_disconnected", memberId: session.memberId });
  session.graceTimer = setTimeout(() => endSession(session, { leaveReason: "timed_out" }), GRACE_MS);
  log("session.disconnected", { session: session.id, game: session.gameId });
}

// ends a session for good: leaves its pool and lobby, and closes its connection

function endSession(session, { close, message, leaveReason } = {}) {
  if (!sessions.has(session.id)) return;
  clearTimeout(session.graceTimer);
  clearTimeout(session.testTimer);
  if (session.requestId) removeRequest(session);
  if (session.lobbyId) leaveLobby(session, leaveReason || "left");
  unindex(session);
  store.deleteSession(session.id);
  const ws = session.ws;
  session.ws = null;
  session.connected = false;
  if (ws) {
    ws.session = null;
    closeWith(ws, close || "NORMAL", message || "Goodbye.");
  }
  log("session.ended", { session: session.id, game: session.gameId, reason: close || leaveReason || "left" });
}

// pool functions; each game has its own first in, first out pool

function pool(gameId) {
  if (!pools.has(gameId)) pools.set(gameId, []);
  return pools.get(gameId);
}

function removeRequest(session) {
  const requests = pools.get(session.gameId) || [];
  const i = requests.findIndex(r => r.id === session.requestId);
  const [request] = i >= 0 ? requests.splice(i, 1) : [{ id: session.requestId }];
  store.deleteRequest(session.requestId);
  session.requestId = null;
  if (!requests.length) pools.delete(session.gameId);
  return request;
}

function joinPool(session, { region, skill }) {
  if (session.lobbyId) return { error: "ALREADY_IN_LOBBY" };
  if (session.requestId) return { error: "ALREADY_QUEUED" };
  if (!budget(session.gameId).joins.take()) {
    metrics.game(session.gameId).rateLimited++;
    return { error: "RATE_LIMITED" };
  }
  const request = {
    id: randomId("t_"),
    sessionId: session.id,
    gameId: session.gameId,
    region: typeof region === "string" && region ? region.slice(0, 32) : null,
    skill: Number.isFinite(skill) ? skill : null,
    joinedAt: Date.now()
  };
  store.saveRequest(request);
  pool(session.gameId).push(request);
  session.requestId = request.id;
  scheduleMatch(session.gameId);
  return { request, position: pool(session.gameId).length };
}

function cancelPool(session) {
  if (!session.requestId) return { error: "NOT_QUEUED" };
  return { request: removeRequest(session) };
}

function poolStatus(session) {
  if (session.lobbyId) return { state: "in_lobby", lobby: snapshot(lobbies.get(session.lobbyId)) };
  if (!session.requestId) return { state: "idle" };
  const requests = pools.get(session.gameId) || [];
  const i = requests.findIndex(r => r.id === session.requestId);
  const request = requests[i];
  return { state: "queued", ticketId: request.id, position: i + 1, waitedMs: Date.now() - request.joinedAt, timeoutMs: rules(session.gameId).matchTimeoutSeconds * 1000 };
}

// matching functions

function live(request) {
  const session = sessions.get(request.sessionId);
  return !!session && session.connected;
}

// region must match when both set; the skill window widens the longer the older request has waited
function compatible(a, b, now) {
  if (a.region && b.region && a.region !== b.region) return false;
  if (a.skill === null || b.skill === null) return true;
  const waited = now - Math.min(a.joinedAt, b.joinedAt);
  return Math.abs(a.skill - b.skill) <= 100 + 50 * Math.floor(waited / 5000);
}

function expireRequests(gameId, now) {
  const timeoutMs = rules(gameId).matchTimeoutSeconds * 1000;
  [...(pools.get(gameId) || [])].forEach(request => {
    if (now - request.joinedAt <= timeoutMs) return;
    const session = sessions.get(request.sessionId);
    if (!session) return;
    removeRequest(session);
    metrics.game(gameId).queueTimeouts++;
    deliver(session, { type: "queue.timeout", ticketId: request.id });
  });
}

// oldest request first; it takes the next compatible requests up to max players

function matchGame(gameId) {
  const now = Date.now();
  expireRequests(gameId, now);
  const requests = pools.get(gameId);
  if (!requests) return;
  const { minPlayers, maxPlayers } = rules(gameId);
  const used = new Set();
  let made = 0;
  for (const anchor of requests) {
    if (made >= MAX_MATCHES_PER_GAME_TICK) break;
    if (used.has(anchor.id) || !live(anchor)) continue;
    const group = [anchor];
    for (const other of requests) {
      if (group.length >= maxPlayers) break;
      if (other === anchor || used.has(other.id) || !live(other)) continue;
      if (group.every(member => compatible(member, other, now))) group.push(other);
    }
    if (group.length < minPlayers) continue;
    group.forEach(r => used.add(r.id));
    createLobby(gameId, group, now);
    made++;
  }
}

function scheduleMatch(gameId) {
  if (pendingMatches.has(gameId)) return;
  pendingMatches.add(gameId);
  setImmediate(() => {
    pendingMatches.delete(gameId);
    matchGame(gameId);
  });
}

function matchAll() {
  [...pools.keys()].forEach(matchGame);
}

// lobby functions

function memberIdOf(sessionId) {
  const session = sessions.get(sessionId);
  return session ? session.memberId : null;
}

function snapshot(lobby) {
  return {
    lobbyId: lobby.id,
    state: lobby.state,
    host: memberIdOf(lobby.hostId),
    members: lobby.memberIds.map(id => sessions.get(id)).filter(Boolean).map(s => ({ memberId: s.memberId, displayName: s.displayName, connected: s.connected })),
    states: lobby.states
  };
}

function broadcast(lobby, message, exceptSessionId) {
  lobby.memberIds.forEach(id => {
    const session = sessions.get(id);
    if (session && id !== exceptSessionId) deliver(session, message);
  });
}

function notifyLobby(session, message) {
  const lobby = session.lobbyId && lobbies.get(session.lobbyId);
  if (lobby) broadcast(lobby, { lobbyId: lobby.id, ...message }, session.id);
}

function createLobby(gameId, requests, now) {
  const members = requests.map(r => sessions.get(r.sessionId));
  const lobby = { id: randomId("l_"), gameId, hostId: members[0].id, state: "open", memberIds: members.map(s => s.id), states: {}, createdAt: now };
  store.createLobby(lobby, requests.map(r => r.id));
  const remaining = pools.get(gameId).filter(r => !requests.includes(r));
  if (remaining.length) pools.set(gameId, remaining);
  else pools.delete(gameId);
  lobbies.set(lobby.id, lobby);
  members.forEach(s => {
    s.requestId = null;
    s.lobbyId = lobby.id;
  });
  requests.forEach(r => metrics.recordWait(gameId, now - r.joinedAt));
  metrics.game(gameId).matches++;
  log("lobby.created", { lobby: lobby.id, game: gameId, members: members.length });
  const info = snapshot(lobby);
  members.forEach((s, i) => deliver(s, { type: "lobby.matched", ticketId: requests[i].id, lobby: info }));
}

function closeLobby(lobby, reason) {
  lobbies.delete(lobby.id);
  store.deleteLobby(lobby.id);
  lobby.memberIds.forEach(id => {
    const session = sessions.get(id);
    if (!session) return;
    session.lobbyId = null;
    deliver(session, { type: "lobby.closed", lobbyId: lobby.id, reason });
  });
  log("lobby.closed", { lobby: lobby.id, game: lobby.gameId, reason });
}

// a lobby needs two members; with fewer it closes

function leaveLobby(session, reason) {
  const lobby = lobbies.get(session.lobbyId);
  session.lobbyId = null;
  if (!lobby) return { error: "NOT_IN_LOBBY" };
  lobby.memberIds = lobby.memberIds.filter(id => id !== session.id);
  delete lobby.states[session.memberId];
  store.removeMember(lobby.id, session.id);
  if (lobby.memberIds.length < 2) {
    closeLobby(lobby, "not_enough_players");
    return { lobby };
  }
  if (lobby.hostId === session.id) lobby.hostId = lobby.memberIds[0];
  store.saveLobby(lobby);
  broadcast(lobby, { type: "lobby.member_left", lobbyId: lobby.id, memberId: session.memberId, reason, host: memberIdOf(lobby.hostId) });
  return { lobby };
}

function hostLobby(session) {
  const lobby = session.lobbyId && lobbies.get(session.lobbyId);
  if (!lobby) return { error: "NOT_IN_LOBBY" };
  if (lobby.hostId !== session.id) return { error: "NOT_HOST" };
  return { lobby };
}

function startLobby(session) {
  const { lobby, error } = hostLobby(session);
  if (error) return { error };
  if (lobby.state === "started") return { error: "ALREADY_STARTED" };
  lobby.state = "started";
  store.saveLobby(lobby);
  broadcast(lobby, { type: "lobby.started", lobbyId: lobby.id });
  return { lobby };
}

function closeByHost(session) {
  const { lobby, error } = hostLobby(session);
  if (error) return { error };
  closeLobby(lobby, "closed_by_host");
  return { lobby };
}

// relay functions; one connection per sender keeps its messages in order, and seq lets clients check

function relay(session, data, to) {
  const lobby = session.lobbyId && lobbies.get(session.lobbyId);
  if (!lobby) return { error: "NOT_IN_LOBBY" };
  const message = { type: "lobby.message", lobbyId: lobby.id, from: session.memberId, seq: ++session.sendSeq, data };
  const targets = lobby.memberIds.filter(id => id !== session.id).map(id => sessions.get(id)).filter(s => s && (!to || to.includes(s.memberId)));
  targets.forEach(s => deliver(s, message));
  return { delivered: targets.length, seq: message.seq };
}

function syncState(session, data) {
  const lobby = session.lobbyId && lobbies.get(session.lobbyId);
  if (!lobby) return { error: "NOT_IN_LOBBY" };
  lobby.states[session.memberId] = data;
  store.saveLobby(lobby);
  const seq = ++session.sendSeq;
  broadcast(lobby, { type: "lobby.state", lobbyId: lobby.id, from: session.memberId, seq, data }, session.id);
  return { seq };
}

// change feed functions; settings, key rotations and moderation from the registration service

function endGame(gameId, close, message) {
  [...sessions.values()].filter(s => s.gameId === gameId).forEach(s => endSession(s, { close, message, leaveReason: "removed" }));
}

function endPlayer(gameId, accountId, close, message) {
  const session = sessionsByPlayer.get(playerKey(gameId, accountId));
  if (session) endSession(session, { close, message, leaveReason: "removed" });
}

function applyChange(change) {
  const { type, gameId, data } = change;
  if (type === "game.config") {
    setGameConfig(data);
    if (!data.enabled) endGame(gameId, "GAME_DISABLED", data.deleted ? "This game has been deleted." : "This game has been disabled.");
  }
  if (type === "game.key_rotated") endGame(gameId, "KEY_REVOKED", "The game's API key was rotated.");
  if (type === "player.status" && data.status === "suspended") endPlayer(gameId, data.accountId, "PLAYER_SUSPENDED", "You have been suspended from this game.");
  if (type === "player.deleted") endPlayer(gameId, data.accountId, "PLAYER_REMOVED", "Your data for this game has been deleted.");
}

// rebuilds everything from the database after a restart; sessions wait for their clients to resume

function restore() {
  const saved = store.loadAll();
  saved.sessions.forEach(row => {
    const session = newSession({ id: row.id, tokenHash: row.token_hash, gameId: row.game_id, accountId: row.account_id, displayName: row.display_name, memberId: row.member_id, test: !!row.test, createdAt: row.created_at });
    index(session);
    session.graceTimer = setTimeout(() => endSession(session, { leaveReason: "timed_out" }), RESTART_GRACE_MS);
  });
  saved.lobbies.forEach(row => {
    const memberIds = saved.members.filter(m => m.lobby_id === row.id).map(m => m.session_id);
    lobbies.set(row.id, { id: row.id, gameId: row.game_id, hostId: row.host_id, state: row.state, memberIds, states: JSON.parse(row.states), createdAt: row.created_at });
    memberIds.forEach(id => sessions.get(id).lobbyId = row.id);
  });
  saved.requests.forEach(row => {
    pool(row.game_id).push({ id: row.id, sessionId: row.session_id, gameId: row.game_id, region: row.region, skill: row.skill, joinedAt: row.joined_at });
    sessions.get(row.session_id).requestId = row.id;
  });
  log("restored", { sessions: saved.sessions.length, lobbies: saved.lobbies.length, requests: saved.requests.length });
}

function gauges() {
  const out = {};
  const get = id => out[id] || (out[id] = { connections: 0, sessions: 0, queued: 0, lobbies: 0 });
  sessions.forEach(s => {
    get(s.gameId).sessions++;
    if (s.connected) get(s.gameId).connections++;
  });
  pools.forEach((requests, id) => get(id).queued = requests.length);
  lobbies.forEach(l => get(l.gameId).lobbies++);
  return out;
}

module.exports = {
  setGameConfig, rules, knownGames, budget, createIntroduction,
  authenticate, resume, detach, endSession,
  joinPool, cancelPool, poolStatus, matchAll,
  snapshot, lobbies, leaveLobby, startLobby, closeByHost, relay, syncState,
  applyChange, restore, gauges
};
