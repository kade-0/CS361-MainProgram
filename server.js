const express = require("express");
const fs = require("fs");
const https = require("https");
const path = require("path");
const session = require("express-session");
const SqliteStore = require("better-sqlite3-session-store")(session);
const store = require("./db");
const accounts = require("./accounts");
const registration = require("./registration");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");
const SESSION_SECRET = process.env.SESSION_SECRET || "dev-only-secret-change-me";
const { TLS_KEY_PATH, TLS_CERT_PATH } = process.env;
const USE_TLS = !!(TLS_KEY_PATH && TLS_CERT_PATH);

function sendPage(name) {
  return (req, res) => res.sendFile(path.join(PUBLIC_DIR, name));
}

// passes rejected promises from async handlers to the error handler

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

// redirection functions

function redirectHome(req, res) {
  res.redirect(req.session.accessToken ? "/games" : "/login");
}

function rejectAuth(req, res) {
  if (req.path.startsWith("/api/")) return res.status(401).json({ error: "Your session has expired. Log in again to continue." });
  res.redirect("/login?expired=1");
}

// checks the session's access token with the account service on every request,
// so a logout or password reset anywhere ends this session too

async function requireAuth(req, res, next) {
  if (!req.session.accessToken) return rejectAuth(req, res);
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

// passes a dashboard request for /api/games/... to the game registration service as /v1/games/...

async function forwardGames(req, res) {
  const body = ["GET", "HEAD"].includes(req.method) ? undefined : req.body;
  const result = await registration.forDeveloper(req.method, "/v1" + req.originalUrl.slice(4), body, req.session.accessToken);
  if (result.status === 204) return res.status(204).end();
  res.status(result.status).json(result.data);
}

// game client introduction; the sdk posts here with the api key and player token,
// and gets back the game manager's address and a single use ticket

async function handlePlay(req, res) {
  const result = await registration.introduce({
    gameId: req.params.gameId,
    key: req.get("X-Api-Key") || "",
    playerToken: (req.get("Authorization") || "").replace(/^Bearer /, ""),
    ticket: req.body && typeof req.body.ticket === "string" ? req.body.ticket : undefined
  });
  res.status(result.status).json(result.data);
}

// developer session functions

function startSession(req, res, accessToken) {
  req.session.regenerate(err => {
    if (err) return res.status(500).json({ error: "Something went wrong. Try again." });
    req.session.accessToken = accessToken;
    res.json({ redirect: "/games" });
  });
}

async function handleLogin(req, res) {
  const result = await accounts.post("/v1/auth/login", pick(req.body, ["email", "password"]), req.ip);
  if (!result.ok) return res.status(result.status).json(result.data);
  startSession(req, res, result.data.accessToken);
}

async function handleLogout(req, res) {
  if (req.session.accessToken) await accounts.logout(req.session.accessToken);
  req.session.destroy(() => {
    res.clearCookie("connect.sid");
    res.redirect("/login");
  });
}

function handleMe(req, res) {
  res.json({ id: req.account.id, username: req.account.displayName, email: req.account.email });
}

// player login for game clients (the sdk); answers with a token instead of a cookie

async function handlePlayerLogin(req, res) {
  const result = await accounts.post("/v1/auth/login", pick(req.body, ["email", "password"]), req.ip);
  if (!result.ok) return res.status(result.status).json(result.data);
  const { accessToken, expiresAt, account } = result.data;
  res.json({ accessToken, expiresAt, player: { id: account.id, displayName: account.displayName } });
}

async function handlePlayerLogout(req, res) {
  const result = await accounts.logout((req.get("Authorization") || "").replace(/^Bearer /, ""));
  if (result.status === 204) return res.status(204).end();
  res.status(result.status).json(result.data);
}

// SQLite session store setup function

function setupSQLiteSession(app) {
  app.use(express.json({ limit: "10kb" }));
  app.use(session({
    store: new SqliteStore({ client: store.db, expired: { clear: true, intervalMs: 15 * 60 * 1000 } }),
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: USE_TLS || process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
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
  app.get("/games/:id(\\d+)/players", requireAuth, sendPage("players.html"));
  app.all(["/api/games", "/api/games/*"], requireAuth, wrap(forwardGames));
  app.post("/api/signup", wrap(forward("/v1/accounts", ["email", "password", "displayName"])));
  app.post("/api/login", wrap(handleLogin));
  app.post("/api/verify-email", wrap(forward("/v1/accounts/verify-email", ["token"])));
  app.post("/api/verify-email/resend", wrap(forward("/v1/accounts/verify-email/resend", ["email"])));
  app.post("/api/password-reset/request", wrap(forward("/v1/auth/password-reset/request", ["email"])));
  app.post("/api/password-reset/check", wrap(forward("/v1/auth/password-reset/check", ["token"])));
  app.post("/api/password-reset/confirm", wrap(forward("/v1/auth/password-reset/confirm", ["token", "newPassword"])));
  app.post("/api/play/:gameId", wrap(handlePlay));
  app.post("/api/players/register", wrap(forward("/v1/accounts", ["email", "password", "displayName"])));
  app.post("/api/players/login", wrap(handlePlayerLogin));
  app.post("/api/players/logout", wrap(handlePlayerLogout));
  app.get("/api/me", requireAuth, handleMe);
  app.get("/logout", wrap(handleLogout));
  app.use((err, req, res, next) => {
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Request body must be valid JSON." });
    console.error(err);
    res.status(500).json({ error: "Something went wrong. Try again." });
  });
}

function listen(app) {
  const done = scheme => console.log(`Running at ${scheme}://localhost:${PORT}, using account service at ${accounts.ACCOUNT_SERVICE_URL} and game registration service at ${registration.REGISTRATION_SERVICE_URL}`);
  if (!USE_TLS) return app.listen(PORT, () => done("http"));
  const options = { key: fs.readFileSync(TLS_KEY_PATH), cert: fs.readFileSync(TLS_CERT_PATH), minVersion: "TLSv1.2" };
  return https.createServer(options, app).listen(PORT, () => done("https"));
}

function startServer() {
  const app = express();
  setupSQLiteSession(app);
  setupRoutes(app);
  listen(app);
}

startServer();
