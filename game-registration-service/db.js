const Database = require("better-sqlite3");
const path = require("path");
const crypto = require("crypto");

const db = new Database(process.env.DB_PATH || path.join(__dirname, "registration.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// games are owned by an account in the account service

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT NOT NULL UNIQUE,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL COLLATE NOCASE,
      display_name TEXT NOT NULL,
      description TEXT,
      max_players INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      key_copied INTEGER NOT NULL DEFAULT 0,
      tested_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      deleted_at TEXT
    )
  `);
  addColumnIfMissing("games", "min_players", "INTEGER NOT NULL DEFAULT 2");
  addColumnIfMissing("games", "match_timeout_seconds", "INTEGER NOT NULL DEFAULT 60");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS games_owner_name ON games (owner_id, name) WHERE deleted_at IS NULL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      key_hash TEXT NOT NULL UNIQUE,
      hint TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS game_players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL COLLATE NOCASE,
      status TEXT NOT NULL DEFAULT 'active',
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (game_id, account_id)
    )
  `);
  // audit entries keep no foreign keys so they outlive what they describe
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      actor_name TEXT,
      action TEXT NOT NULL,
      game_id INTEGER,
      target TEXT,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS audit_log_game ON audit_log (game_id, id)");
  // change feed other services read; the id is the version
  db.exec(`
    CREATE TABLE IF NOT EXISTS changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      game_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
}

function addColumnIfMissing(table, column, type) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

// api key functions; only a sha-256 hash of each key is stored

function newApiKey() {
  return "mps_" + crypto.randomBytes(24).toString("hex");
}

function hashKey(key) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

function newPublicId() {
  return "g_" + crypto.randomBytes(4).toString("hex");
}

function issueKey(gameId) {
  const key = newApiKey();
  db.prepare("INSERT INTO api_keys (game_id, key_hash, hint) VALUES (?, ?, ?)").run(gameId, hashKey(key), key.slice(-4));
  return key;
}

function revokeKeys(gameId) {
  db.prepare("UPDATE api_keys SET revoked_at = datetime('now') WHERE game_id = ? AND revoked_at IS NULL").run(gameId);
}

function keyHint(gameId) {
  const row = db.prepare("SELECT hint FROM api_keys WHERE game_id = ? AND revoked_at IS NULL ORDER BY id DESC").get(gameId);
  return row ? row.hint : null;
}

// change feed functions

function gameConfig(game) {
  return { gameId: game.public_id, displayName: game.display_name, minPlayers: game.min_players, maxPlayers: game.max_players, matchTimeoutSeconds: game.match_timeout_seconds, enabled: !!game.enabled && !game.deleted_at, deleted: !!game.deleted_at, updatedAt: game.updated_at };
}

function recordChange(type, publicId, payload) {
  db.prepare("INSERT INTO changes (type, game_id, payload) VALUES (?, ?, ?)").run(type, publicId, JSON.stringify(payload));
}

function listChanges(after, limit) {
  return db.prepare("SELECT * FROM changes WHERE id > ? ORDER BY id LIMIT ?").all(after, limit).map(c => ({ version: c.id, type: c.type, gameId: c.game_id, data: JSON.parse(c.payload), createdAt: c.created_at }));
}

function latestChange() {
  return db.prepare("SELECT COALESCE(MAX(id), 0) AS v FROM changes").get().v;
}

// game query functions; deleted games are hidden from everything but the change feed

function listGames(ownerId) {
  return db.prepare("SELECT * FROM games WHERE owner_id = ? AND deleted_at IS NULL ORDER BY created_at, id").all(ownerId);
}

function countGames(ownerId) {
  return db.prepare("SELECT COUNT(*) AS n FROM games WHERE owner_id = ? AND deleted_at IS NULL").get(ownerId).n;
}

function findGameById(id) {
  return db.prepare("SELECT * FROM games WHERE id = ? AND deleted_at IS NULL").get(id);
}

function findGameByName(ownerId, name) {
  return db.prepare("SELECT * FROM games WHERE owner_id = ? AND name = ? AND deleted_at IS NULL").get(ownerId, name);
}

function findGameByPublicId(publicId) {
  return db.prepare("SELECT * FROM games WHERE public_id = ? AND deleted_at IS NULL").get(publicId);
}

// finds a game by its public id and one of its live keys

function findGameByKey(publicId, key) {
  if (typeof key !== "string" || !key) return null;
  return db.prepare(`
    SELECT games.* FROM games
    JOIN api_keys ON api_keys.game_id = games.id
    WHERE games.public_id = ? AND games.deleted_at IS NULL AND api_keys.key_hash = ? AND api_keys.revoked_at IS NULL
  `).get(publicId, hashKey(key));
}

// creates a game and its first key; the plain key is returned once and never stored

const createGame = db.transaction((ownerId, { name, displayName, description, minPlayers, maxPlayers, matchTimeoutSeconds }) => {
  const publicId = newPublicId();
  const id = db.prepare("INSERT INTO games (public_id, owner_id, name, display_name, description, min_players, max_players, match_timeout_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(publicId, ownerId, name, displayName, description || null, minPlayers, maxPlayers, matchTimeoutSeconds).lastInsertRowid;
  const apiKey = issueKey(id);
  recordChange("game.config", publicId, gameConfig(findGameById(id)));
  return { id, apiKey };
});

const updateGame = db.transaction((id, { displayName, description, minPlayers, maxPlayers, matchTimeoutSeconds, enabled }) => {
  db.prepare("UPDATE games SET display_name = ?, description = ?, min_players = ?, max_players = ?, match_timeout_seconds = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?").run(displayName, description || null, minPlayers, maxPlayers, matchTimeoutSeconds, enabled ? 1 : 0, id);
  const game = findGameById(id);
  recordChange("game.config", game.public_id, gameConfig(game));
  return game;
});

const rotateApiKey = db.transaction(game => {
  revokeKeys(game.id);
  db.prepare("UPDATE games SET key_copied = 0 WHERE id = ?").run(game.id);
  recordChange("game.key_rotated", game.public_id, {});
  return issueKey(game.id);
});

const deleteGame = db.transaction(id => {
  revokeKeys(id);
  db.prepare("UPDATE games SET enabled = 0, deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(id);
  const game = db.prepare("SELECT * FROM games WHERE id = ?").get(id);
  recordChange("game.config", game.public_id, gameConfig(game));
});

function markKeyCopied(id) {
  db.prepare("UPDATE games SET key_copied = 1 WHERE id = ?").run(id);
}

function markTested(id) {
  db.prepare("UPDATE games SET tested_at = datetime('now') WHERE id = ?").run(id);
}

// player functions; players are accounts from the account service, tracked per game

const upsertPlayer = db.transaction((gameId, { id, displayName, email }) => {
  db.prepare(`
    INSERT INTO game_players (game_id, account_id, display_name, email) VALUES (?, ?, ?, ?)
    ON CONFLICT (game_id, account_id) DO UPDATE SET display_name = excluded.display_name, email = excluded.email, last_seen_at = datetime('now')
  `).run(gameId, id, displayName, email);
  return db.prepare("SELECT * FROM game_players WHERE game_id = ? AND account_id = ?").get(gameId, id);
});

function findPlayer(gameId, id) {
  return db.prepare("SELECT * FROM game_players WHERE game_id = ? AND id = ?").get(gameId, id);
}

function listPlayers(gameId, { q, status, page, pageSize }) {
  const where = ["game_id = ?"];
  const params = [gameId];
  if (q) {
    where.push("(display_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')");
    const like = "%" + q.replace(/[\\%_]/g, c => "\\" + c) + "%";
    params.push(like, like);
  }
  if (status) {
    where.push("status = ?");
    params.push(status);
  }
  const clause = where.join(" AND ");
  const total = db.prepare(`SELECT COUNT(*) AS n FROM game_players WHERE ${clause}`).get(...params).n;
  const players = db.prepare(`SELECT * FROM game_players WHERE ${clause} ORDER BY display_name, id LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
  return { players, total };
}

const setPlayerStatus = db.transaction((game, player, status) => {
  db.prepare("UPDATE game_players SET status = ? WHERE id = ?").run(status, player.id);
  recordChange("player.status", game.public_id, { accountId: player.account_id, status });
});

// removes everything this game holds about the player

const deletePlayer = db.transaction((game, player) => {
  db.prepare("DELETE FROM game_players WHERE id = ?").run(player.id);
  recordChange("player.deleted", game.public_id, { accountId: player.account_id });
});

// audit log functions

function addAudit({ accountId, actorName, action, gameId, target, details }) {
  db.prepare("INSERT INTO audit_log (account_id, actor_name, action, game_id, target, details) VALUES (?, ?, ?, ?, ?, ?)").run(accountId, actorName, action, gameId, target || null, details ? JSON.stringify(details) : null);
}

function listAudit(gameId, limit) {
  return db.prepare("SELECT * FROM audit_log WHERE game_id = ? ORDER BY id DESC LIMIT ?").all(gameId, limit);
}

initSchema();

module.exports = {
  db, keyHint, gameConfig, listChanges, latestChange,
  listGames, countGames, findGameById, findGameByName, findGameByPublicId, findGameByKey,
  createGame, updateGame, rotateApiKey, deleteGame, markKeyCopied, markTested,
  upsertPlayer, findPlayer, listPlayers, setPlayerStatus, deletePlayer, addAudit, listAudit
};
