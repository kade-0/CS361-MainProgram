const Database = require("better-sqlite3");
const path = require("path");
const crypto = require("crypto");

const db = new Database(path.join(__dirname, "data.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS games (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      description TEXT,
      max_players INTEGER NOT NULL,
      api_key TEXT NOT NULL UNIQUE,
      key_copied INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (user_id, name)
    )
  `);
  // users are local profiles linked to accounts in the account service
  db.exec(usersTableSql("users"));
  migrateLegacyUsers();
  addColumnIfMissing("games", "tested_at", "TEXT");
}

function usersTableSql(name) {
  return `
    CREATE TABLE IF NOT EXISTS ${name} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT UNIQUE,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `;
}

// rebuilds a users table from before the account service, keeping ids so games keep their owners.
// old rows get linked to an account by email on their first login.

function migrateLegacyUsers() {
  const columns = db.prepare("PRAGMA table_info(users)").all();
  if (!columns.some(c => c.name === "password_hash")) return;
  db.pragma("foreign_keys = OFF");
  db.transaction(() => {
    db.exec(usersTableSql("users_new"));
    db.exec("INSERT INTO users_new (id, display_name, email, created_at) SELECT id, username, email, created_at FROM users");
    db.exec("DROP TABLE users");
    db.exec("ALTER TABLE users_new RENAME TO users");
  })();
  db.pragma("foreign_keys = ON");
}

// adds a column to an existing table so older databases keep working

function addColumnIfMissing(table, column, type) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

// user query functions

function findUserById(id) {
  return db.prepare("SELECT id, account_id, display_name, email, created_at FROM users WHERE id = ?").get(id);
}

// finds or creates the local user for an account and returns its id

const linkAccount = db.transaction(({ id, email, displayName }) => {
  const user = db.prepare("SELECT id FROM users WHERE account_id = ?").get(id) || db.prepare("SELECT id FROM users WHERE account_id IS NULL AND email = ?").get(email);
  if (user) {
    db.prepare("UPDATE users SET account_id = ?, email = ?, display_name = ? WHERE id = ?").run(id, email, displayName, user.id);
    return user.id;
  }
  return db.prepare("INSERT INTO users (account_id, email, display_name) VALUES (?, ?, ?)").run(id, email, displayName).lastInsertRowid;
});

function newApiKey() {
  return "mps_" + crypto.randomBytes(24).toString("hex");
}

function newPublicId() {
  return "g_" + crypto.randomBytes(4).toString("hex");
}

function listGames(userId) {
  return db.prepare("SELECT * FROM games WHERE user_id = ? ORDER BY created_at, id").all(userId);
}

function countGames(userId) {
  return db.prepare("SELECT COUNT(*) AS n FROM games WHERE user_id = ?").get(userId).n;
}

function findGame(userId, id) {
  return db.prepare("SELECT * FROM games WHERE user_id = ? AND id = ?").get(userId, id);
}

function findGameByName(userId, name) {
  return db.prepare("SELECT * FROM games WHERE user_id = ? AND name = ?").get(userId, name);
}

function createGame(userId, { name, description, maxPlayers }) {
  const info = db.prepare("INSERT INTO games (public_id, user_id, name, description, max_players, api_key) VALUES (?, ?, ?, ?, ?, ?)").run(newPublicId(), userId, name, description || null, maxPlayers, newApiKey());
  return info.lastInsertRowid;
}

function regenerateApiKey(userId, id) {
  const key = newApiKey();
  db.prepare("UPDATE games SET api_key = ?, key_copied = 0 WHERE user_id = ? AND id = ?").run(key, userId, id);
  return key;
}

function markKeyCopied(userId, id) {
  db.prepare("UPDATE games SET key_copied = 1 WHERE user_id = ? AND id = ?").run(userId, id);
}

// real-time server query functions

function findGameByPublicId(publicId) {
  return db.prepare("SELECT * FROM games WHERE public_id = ?").get(publicId);
}

function markTested(id) {
  db.prepare("UPDATE games SET tested_at = datetime('now') WHERE id = ?").run(id);
}

initSchema();

module.exports = { db, findUserById, linkAccount, listGames, countGames, findGame, findGameByName, createGame, regenerateApiKey, markKeyCopied, findGameByPublicId, markTested };
