const express = require("express");
const path = require("path");
const session = require("express-session");
const SqliteStore = require("better-sqlite3-session-store")(session);
const store = require("./db");
const accounts = require("./accounts");
const realtime = require("./realtime");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const SESSION_SECRET = process.env.SESSION_SECRET || "dev-only-secret-change-me";
const GAME_LIMIT = 5;
const WS_BASE_URL = process.env.WS_BASE_URL || `ws://localhost:${PORT}/play`;

function sendPage(name) {
  return (req, res) => res.sendFile(path.join(PUBLIC_DIR, name));
}

// redirection functions

function redirectHome(req, res) {
  res.redirect(req.session.userId ? "/games" : "/login");
}

function rejectAuth(req, res) {
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Your session has expired. Log in again to continue." });
  res.redirect("/login?expired=1");
}

// checks the session's access token with the account service on every request,
// so a logout or password reset anywhere ends this session too

async function requireAuth(req, res, next) {
  if (!req.session.userId) return rejectAuth(req, res);
  const result = await accounts.me(req.session.accessToken);
  if (result.status === 401 || result.status === 403) return req.session.destroy(() => rejectAuth(req, res));
  if (!result.ok) {
    if (req.path.startsWith("/api/")) return res.status(503).json(accounts.UNAVAILABLE);
    return res.status(503).send(accounts.UNAVAILABLE.error);
  }
  req.account = result.data;
  next();
}

// copies only the named fields from the request body

function pick(body, fields) {
  const out = {};
  fields.forEach(f => { if (body && body[f] !== undefined) out[f] = body[f]; });
  return out;
}

// passes a request straight through to the account service and sends back its answer

function forward(path, fields) {
  return async (req, res) => {
    const result = await accounts.post(path, pick(req.body, fields), req.ip);
    res.status(result.status).json(result.data);
  };
}

// session start function

function startSession(req, res, userId, accessToken) {
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Something went wrong. Try again." });
    req.session.userId = userId;
    req.session.accessToken = accessToken;
    res.json({ redirect: "/games" });
  });
}

// login handler function

async function handleLogin(req, res) {
  const result = await accounts.post("/v1/auth/login", pick(req.body, ["email", "password"]), req.ip);
  if (!result.ok) return res.status(result.status).json(result.data);
  let userId;
  try {
    userId = store.linkAccount(result.data.account);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Something went wrong. Try again." });
  }
  startSession(req, res, userId, result.data.accessToken);
}

// logout handler function

async function handleLogout(req, res) {
  if (req.session.accessToken) await accounts.logout(req.session.accessToken);
  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.redirect("/login");
  });
}

// current user handler function

function handleMe(req, res) {
  res.json({ id: req.session.userId, username: req.account.displayName, email: req.account.email });
}

// game response shape functions

function gameSummary(game) {
  return { id: game.id, name: game.name, maxPlayers: game.max_players, createdAt: game.created_at };
}

function gameDetail(game) {
  return { ...gameSummary(game), description: game.description, apiKey: game.api_key, endpoint: `${WS_BASE_URL}/${game.public_id}`, keyCopied: !!game.key_copied, tested: !!game.tested_at };
}

// game validation function

function validateGame(userId, { name, description, maxPlayers }) {
  const trimmed = (name || "").trim();
  if (trimmed.length < 3 || trimmed.length > 40) return "Game name must be 3 to 40 characters.";
  if (description && description.length > 200) return "Description must be 200 characters or less.";
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 16) return "Max players must be between 2 and 16.";
  if (store.countGames(userId) >= GAME_LIMIT) return `You have reached the limit of ${GAME_LIMIT} games.`;
  if (store.findGameByName(userId, trimmed)) return "You already have a game with this name.";
  return null;
}

// game lookup function

function loadGame(req, res, next) {
  const game = store.findGame(req.session.userId, Number(req.params.id));
  if (!game) return res.status(404).json({ error: "Game not found." });
  req.game = game;
  next();
}

// game handler functions

function handleListGames(req, res) {
  res.json({ games: store.listGames(req.session.userId).map(gameSummary), limit: GAME_LIMIT });
}

function handleCreateGame(req, res) {
  const error = validateGame(req.session.userId, req.body);
  if (error) return res.status(400).json({ error });
  const id = store.createGame(req.session.userId, { name: req.body.name.trim(), description: (req.body.description || "").trim(), maxPlayers: req.body.maxPlayers });
  res.status(201).json({ redirect: `/games/${id}?registered=1` });
}

function handleGetGame(req, res) {
  res.json(gameDetail(req.game));
}

function handleRegenerateKey(req, res) {
  const apiKey = store.regenerateApiKey(req.session.userId, req.game.id);
  realtime.disconnectGame(req.game.public_id);
  res.json({ apiKey });
}

function handleKeyCopied(req, res) {
  store.markKeyCopied(req.session.userId, req.game.id);
  res.status(204).end();
}

// SQLite session store setup function

function setupSQLiteSession(app) {
  app.use(express.json());
  app.use(session({
    store: new SqliteStore({ client: store.db, expired: { clear: true, intervalMs: 15 * 60 * 1000 } }),
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
  }));
  app.use(express.static(PUBLIC_DIR, { index: false }));
}

function setupRoutes(app) {
  app.get("/", redirectHome);
  app.get("/login", sendPage("login.html"));
  app.get("/signup", sendPage("signup.html"));
  app.get("/verify-email", sendPage("verify-email.html"));
  app.get("/forgot-password", sendPage("forgot-password.html"));
  app.get("/reset-password", sendPage("reset-password.html"));
  app.get("/games", requireAuth, sendPage("games.html"));
  app.get("/games/new", requireAuth, sendPage("register.html"));
  app.get("/games/:id(\\d+)", requireAuth, sendPage("game.html"));
  app.get("/api/games", requireAuth, handleListGames);
  app.post("/api/games", requireAuth, handleCreateGame);
  app.get("/api/games/:id(\\d+)", requireAuth, loadGame, handleGetGame);
  app.post("/api/games/:id(\\d+)/regenerate-key", requireAuth, loadGame, handleRegenerateKey);
  app.post("/api/games/:id(\\d+)/key-copied", requireAuth, loadGame, handleKeyCopied);
  app.post("/api/signup", forward("/v1/accounts", ["email", "password", "displayName"]));
  app.post("/api/login", handleLogin);
  app.post("/api/verify-email", forward("/v1/accounts/verify-email", ["token"]));
  app.post("/api/verify-email/resend", forward("/v1/accounts/verify-email/resend", ["email"]));
  app.post("/api/password-reset/request", forward("/v1/auth/password-reset/request", ["email"]));
  app.post("/api/password-reset/check", forward("/v1/auth/password-reset/check", ["token"]));
  app.post("/api/password-reset/confirm", forward("/v1/auth/password-reset/confirm", ["token", "newPassword"]));
  app.get("/api/me", requireAuth, handleMe);
  app.get("/logout", handleLogout);
}

function startServer() {
  const app = express();
  setupSQLiteSession(app);
  setupRoutes(app);
  const server = app.listen(PORT, () => console.log(`Running at http://localhost:${PORT}, using account service at ${accounts.ACCOUNT_SERVICE_URL}`));
  realtime.attachRealtime(server);
}

startServer();
