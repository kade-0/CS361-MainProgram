const express = require("express");
const fs = require("fs");
const https = require("https");
const crypto = require("crypto");
const store = require("./db");
const accounts = require("./accounts");
const { createClient } = require("./client");

const PORT = process.env.PORT || 5000;
const CONNECT_URL = (process.env.CONNECT_URL || "http://localhost:3000/api/play").replace(/\/$/, "");
const SERVICE_TOKEN = process.env.SERVICE_TOKEN || "dev-only-service-token";
const gameManager = createClient({ name: "game manager", baseUrl: (process.env.GAME_MANAGER_URL || "http://localhost:6100").replace(/\/$/, "") });
const GAME_LIMIT = 5;
const PLAYER_PAGE_SIZE = 20;
const PLAYER_STATUSES = ["active", "suspended"];
const TICKET_MS = 60 * 1000;

const testTickets = new Map();

// passes rejected promises from async handlers to the error handler

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function bearer(req) {
  return (req.get("Authorization") || "").replace(/^Bearer /, "");
}

function pick(body, fields) {
  const out = {};
  fields.forEach(f => { if (body && body[f] !== undefined) out[f] = body[f]; });
  return out;
}

// developer authentication; the token is an account service access token

async function requireAccount(req, res, next) {
  const result = await accounts.me(bearer(req));
  if (!result.ok) return res.status(result.status === 403 ? 403 : result.status === 401 ? 401 : 503).json(result.data);
  req.account = result.data;
  next();
}

// service authentication, for the realtime server and the game manager service

function requireService(req, res, next) {
  const given = Buffer.from(bearer(req));
  const expected = Buffer.from(SERVICE_TOKEN);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.status(401).json({ error: "Invalid service token." });
  next();
}

// audit function; who, what and when for every change a developer makes

function audit(req, action, game, target, details) {
  store.addAudit({ accountId: req.account.id, actorName: req.account.displayName, action, gameId: game.id, target, details });
  console.log(JSON.stringify({ time: new Date().toISOString(), audit: action, account: req.account.id, game: game.public_id, target: target || undefined }));
}

// response shape functions

function gameSummary(game) {
  return { id: game.id, name: game.name, displayName: game.display_name, minPlayers: game.min_players, maxPlayers: game.max_players, matchTimeoutSeconds: game.match_timeout_seconds, enabled: !!game.enabled, createdAt: game.created_at };
}

function gameDetail(game) {
  return { ...gameSummary(game), gameId: game.public_id, description: game.description, keyHint: store.keyHint(game.id), endpoint: `${CONNECT_URL}/${game.public_id}`, keyCopied: !!game.key_copied, tested: !!game.tested_at, updatedAt: game.updated_at };
}

function playerView(player) {
  return { id: player.id, accountId: player.account_id, displayName: player.display_name, email: player.email, status: player.status, joinedAt: player.joined_at, lastSeenAt: player.last_seen_at };
}

// validation functions

function validateSettings({ displayName, description, minPlayers, maxPlayers, matchTimeoutSeconds, enabled }) {
  if (typeof displayName !== "string" || !displayName.trim() || displayName.trim().length > 40) return "Display name must be 1 to 40 characters.";
  if (description !== undefined && description !== null && (typeof description !== "string" || description.length > 200)) return "Description must be 200 characters or less.";
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 16) return "Max players must be between 2 and 16.";
  if (!Number.isInteger(minPlayers) || minPlayers < 2 || minPlayers > maxPlayers) return "Min players must be between 2 and max players.";
  if (!Number.isInteger(matchTimeoutSeconds) || matchTimeoutSeconds < 10 || matchTimeoutSeconds > 600) return "Match wait timeout must be between 10 and 600 seconds.";
  if (typeof enabled !== "boolean") return "Enabled must be true or false.";
  return null;
}

function createDefaults(body) {
  return { minPlayers: body.minPlayers === undefined ? 2 : body.minPlayers, maxPlayers: body.maxPlayers, matchTimeoutSeconds: body.matchTimeoutSeconds === undefined ? 60 : body.matchTimeoutSeconds };
}

function validateGame(ownerId, body) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 3 || name.length > 40) return "Game name must be 3 to 40 characters.";
  const error = validateSettings({ ...createDefaults(body), displayName: body.displayName || name, description: body.description, enabled: true });
  if (error) return error;
  if (store.countGames(ownerId) >= GAME_LIMIT) return `You have reached the limit of ${GAME_LIMIT} games.`;
  if (store.findGameByName(ownerId, name)) return "You already have a game with this name.";
  return null;
}

// ownership check, used on every game endpoint

function loadGame(req, res, next) {
  const game = store.findGameById(Number(req.params.id));
  if (!game) return res.status(404).json({ error: "Game not found." });
  if (game.owner_id !== req.account.id) return res.status(403).json({ error: "You don't have access to this game." });
  req.game = game;
  next();
}

function loadPlayer(req, res, next) {
  const player = store.findPlayer(req.game.id, Number(req.params.playerId));
  if (!player) return res.status(404).json({ error: "Player not found." });
  req.player = player;
  next();
}

// game handler functions

function handleListGames(req, res) {
  res.json({ games: store.listGames(req.account.id).map(gameSummary), limit: GAME_LIMIT });
}

// the api key is in this response only; it is stored hashed and can't be shown again

function handleCreateGame(req, res) {
  const error = validateGame(req.account.id, req.body || {});
  if (error) return res.status(400).json({ error });
  const name = req.body.name.trim();
  const { id, apiKey } = store.createGame(req.account.id, { ...createDefaults(req.body), name, displayName: (req.body.displayName || name).trim(), description: (req.body.description || "").trim() });
  const game = store.findGameById(id);
  audit(req, "game.created", game, null, { name, maxPlayers: game.max_players });
  res.status(201).json({ ...gameDetail(game), apiKey });
}

function handleGetGame(req, res) {
  res.json(gameDetail(req.game));
}

function handleUpdateGame(req, res) {
  const before = req.game;
  const settings = { displayName: before.display_name, description: before.description, minPlayers: before.min_players, maxPlayers: before.max_players, matchTimeoutSeconds: before.match_timeout_seconds, enabled: !!before.enabled, ...pick(req.body, ["displayName", "description", "minPlayers", "maxPlayers", "matchTimeoutSeconds", "enabled"]) };
  const error = validateSettings(settings);
  if (error) return res.status(400).json({ error });
  settings.displayName = settings.displayName.trim();
  settings.description = (settings.description || "").trim();
  const game = store.updateGame(before.id, settings);
  const changed = {};
  [["display_name", "displayName"], ["description", "description"], ["min_players", "minPlayers"], ["max_players", "maxPlayers"], ["match_timeout_seconds", "matchTimeoutSeconds"], ["enabled", "enabled"]].forEach(([col, key]) => {
    if (before[col] !== game[col]) changed[key] = { from: before[col], to: game[col] };
  });
  audit(req, "game.updated", game, null, changed);
  res.json(gameDetail(game));
}

// a deleted game is disabled and loses its keys, but stays in the change feed

function handleDeleteGame(req, res) {
  const confirm = req.body && req.body.confirm;
  if (typeof confirm !== "string" || confirm.trim().toLowerCase() !== req.game.name.toLowerCase()) {
    return res.status(400).json({ error: "Type the game's name to confirm." });
  }
  store.deleteGame(req.game.id);
  audit(req, "game.deleted", req.game);
  res.status(204).end();
}

function handleRotateKey(req, res) {
  const apiKey = store.rotateApiKey(req.game);
  audit(req, "game.key_rotated", req.game, null, { hint: apiKey.slice(-4) });
  res.json({ apiKey, keyHint: apiKey.slice(-4) });
}

function handleKeyCopied(req, res) {
  store.markKeyCopied(req.game.id);
  res.status(204).end();
}

// a single use ticket lets the dashboard's test connection join without a player account

function handleTestTicket(req, res) {
  const ticket = crypto.randomBytes(24).toString("hex");
  testTickets.set(ticket, { gameId: req.game.id, expires: Date.now() + TICKET_MS });
  setTimeout(() => testTickets.delete(ticket), TICKET_MS).unref();
  res.json({ ticket });
}

function handleAudit(req, res) {
  const entries = store.listAudit(req.game.id, 50).map(e => ({ id: e.id, action: e.action, actor: e.actor_name || e.account_id, target: e.target, details: e.details ? JSON.parse(e.details) : null, createdAt: e.created_at }));
  res.json({ entries });
}

// player moderation handler functions

function handleListPlayers(req, res) {
  const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const status = PLAYER_STATUSES.includes(req.query.status) ? req.query.status : "";
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const { players, total } = store.listPlayers(req.game.id, { q, status, page, pageSize: PLAYER_PAGE_SIZE });
  res.json({ players: players.map(playerView), total, page, pageSize: PLAYER_PAGE_SIZE, pages: Math.max(1, Math.ceil(total / PLAYER_PAGE_SIZE)) });
}

function setPlayerStatus(status) {
  return (req, res) => {
    if (req.player.status !== status) {
      store.setPlayerStatus(req.game, req.player, status);
      audit(req, status === "suspended" ? "player.suspended" : "player.unsuspended", req.game, `player:${req.player.account_id}`);
    }
    res.json(playerView({ ...req.player, status }));
  };
}

// only the account id goes in the audit log, so no personal data outlives the delete

function handleDeletePlayer(req, res) {
  store.deletePlayer(req.game, req.player);
  audit(req, "player.deleted", req.game, `player:${req.player.account_id}`);
  res.status(204).end();
}

// introduction; checks the key, the game and the player, then introduces the client to the game manager.
// answers with the game manager's address and a single use ticket, or an error with a specific code

function deny(res, status, code, error) {
  res.status(status).json({ code, error });
}

function useTestTicket(ticket, game) {
  const entry = testTickets.get(ticket);
  testTickets.delete(ticket);
  return !!entry && entry.gameId === game.id && entry.expires > Date.now();
}

async function handleIntroduce(req, res) {
  const { gameId, key, playerToken, ticket } = req.body || {};
  if (!store.findGameByPublicId(gameId)) return deny(res, 404, "NOT_FOUND", "Game not found.");
  const game = store.findGameByKey(gameId, key);
  if (!game) return deny(res, 401, "BAD_KEY", "Invalid API key.");
  if (!game.enabled) return deny(res, 403, "GAME_DISABLED", "This game is disabled.");
  const config = store.gameConfig(game);
  if (ticket) {
    if (!useTestTicket(ticket, game)) return deny(res, 401, "PLAYER_AUTH", "Test ticket is invalid or expired.");
    store.markTested(game.id);
    return introduce(res, { game: config, player: { accountId: null, displayName: "Test client" }, test: true });
  }
  const result = await accounts.me(playerToken);
  if (result.status === 401 || result.status === 403) return deny(res, 401, "PLAYER_AUTH", "Log in as a player to join.");
  if (!result.ok) return deny(res, 503, "UNAVAILABLE", "Player login is unavailable. Try again shortly.");
  const player = store.upsertPlayer(game.id, result.data);
  if (player.status === "suspended") return deny(res, 403, "PLAYER_SUSPENDED", "You have been suspended from this game.");
  introduce(res, { game: config, player: { accountId: player.account_id, displayName: player.display_name }, accessToken: playerToken, test: false });
}

async function introduce(res, body) {
  const result = await gameManager.request("POST", "/internal/v1/sessions", { body, token: SERVICE_TOKEN });
  if (!result.ok) return deny(res, 503, "UNAVAILABLE", "The game manager is unavailable. Try again shortly.");
  res.json(result.data);
}

// change feed handler functions

function handleChanges(req, res) {
  if (req.query.latest !== undefined) return res.json({ changes: [], latest: store.latestChange() });
  const after = Math.max(0, Number.parseInt(req.query.after, 10) || 0);
  const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
  const changes = store.listChanges(after, limit);
  res.json({ changes, latest: changes.length ? changes[changes.length - 1].version : after });
}

function handleGameConfig(req, res) {
  const game = store.findGameByPublicId(req.params.gameId);
  if (!game) return res.status(404).json({ error: "Game not found." });
  res.json(store.gameConfig(game));
}

function setupRoutes(app) {
  const game = [wrap(requireAccount), loadGame];
  const player = [...game, loadPlayer];
  app.use(express.json({ limit: "10kb" }));
  app.get("/v1/games", wrap(requireAccount), handleListGames);
  app.post("/v1/games", wrap(requireAccount), handleCreateGame);
  app.get("/v1/games/:id(\\d+)", game, handleGetGame);
  app.patch("/v1/games/:id(\\d+)", game, handleUpdateGame);
  app.delete("/v1/games/:id(\\d+)", game, handleDeleteGame);
  app.post("/v1/games/:id(\\d+)/rotate-key", game, handleRotateKey);
  app.post("/v1/games/:id(\\d+)/key-copied", game, handleKeyCopied);
  app.post("/v1/games/:id(\\d+)/test-ticket", game, handleTestTicket);
  app.get("/v1/games/:id(\\d+)/audit", game, handleAudit);
  app.get("/v1/games/:id(\\d+)/players", game, handleListPlayers);
  app.post("/v1/games/:id(\\d+)/players/:playerId(\\d+)/suspend", player, setPlayerStatus("suspended"));
  app.post("/v1/games/:id(\\d+)/players/:playerId(\\d+)/unsuspend", player, setPlayerStatus("active"));
  app.delete("/v1/games/:id(\\d+)/players/:playerId(\\d+)", player, handleDeletePlayer);
  app.post("/internal/v1/introduce", requireService, wrap(handleIntroduce));
  app.get("/internal/v1/changes", requireService, handleChanges);
  app.get("/internal/v1/games/:gameId", requireService, handleGameConfig);
  app.use((req, res) => res.status(404).json({ error: "Not found." }));
  app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Request body must be valid JSON." });
    console.error(err);
    res.status(500).json({ error: "Something went wrong. Try again." });
  });
}

function listen(app) {
  const { TLS_KEY_PATH, TLS_CERT_PATH } = process.env;
  const done = scheme => console.log(`Game registration service running at ${scheme}://localhost:${PORT}, using account service at ${accounts.ACCOUNT_SERVICE_URL}`);
  if (!TLS_KEY_PATH || !TLS_CERT_PATH) return app.listen(PORT, () => done("http"));
  const options = { key: fs.readFileSync(TLS_KEY_PATH), cert: fs.readFileSync(TLS_CERT_PATH), minVersion: "TLSv1.2" };
  return https.createServer(options, app).listen(PORT, () => done("https"));
}

function startServer() {
  if (!process.env.SERVICE_TOKEN) console.warn("SERVICE_TOKEN is not set, using the development token. Set it outside development.");
  const app = express();
  setupRoutes(app);
  listen(app);
}

startServer();
