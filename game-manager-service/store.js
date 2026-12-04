// sqlite copy of the session registry, request pools and lobbies, so they survive a restart.
// player access tokens are never written here; session tokens are stored as sha-256 hashes

const Database = require("better-sqlite3");
const path = require("path");

const db = new Database(process.env.DB_PATH || path.join(__dirname, "manager.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    game_id TEXT NOT NULL,
    account_id TEXT,
    display_name TEXT NOT NULL,
    member_id TEXT NOT NULL,
    test INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  )
`);
// one session per player per game
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS sessions_player ON sessions (game_id, account_id) WHERE account_id IS NOT NULL");
db.exec(`
  CREATE TABLE IF NOT EXISTS pool_requests (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
    game_id TEXT NOT NULL,
    region TEXT,
    skill REAL,
    joined_at INTEGER NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS lobbies (
    id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    states TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  )
`);
// a session can only be in one lobby
db.exec(`
  CREATE TABLE IF NOT EXISTS lobby_members (
    lobby_id TEXT NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
    PRIMARY KEY (lobby_id, session_id)
  )
`);
db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

function saveSession(s) {
  db.prepare("INSERT INTO sessions (id, token_hash, game_id, account_id, display_name, member_id, test, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(s.id, s.tokenHash, s.gameId, s.accountId, s.displayName, s.memberId, s.test ? 1 : 0, s.createdAt);
}

function deleteSession(id) {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
}

function saveRequest(r) {
  db.prepare("INSERT INTO pool_requests (id, session_id, game_id, region, skill, joined_at) VALUES (?, ?, ?, ?, ?, ?)").run(r.id, r.sessionId, r.gameId, r.region, r.skill, r.joinedAt);
}

function deleteRequest(id) {
  db.prepare("DELETE FROM pool_requests WHERE id = ?").run(id);
}

// a plain update; INSERT OR REPLACE would delete the row first and cascade away its members

function saveLobby(l) {
  db.prepare("UPDATE lobbies SET host_id = ?, state = ?, states = ? WHERE id = ?").run(l.hostId, l.state, JSON.stringify(l.states), l.id);
}

// creates a lobby and removes its members' pool requests in one step, so nobody is matched twice

const createLobby = db.transaction((lobby, requestIds) => {
  requestIds.forEach(deleteRequest);
  db.prepare("INSERT INTO lobbies (id, game_id, host_id, state, states, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(lobby.id, lobby.gameId, lobby.hostId, lobby.state, "{}", lobby.createdAt);
  const add = db.prepare("INSERT INTO lobby_members (lobby_id, session_id) VALUES (?, ?)");
  lobby.memberIds.forEach(id => add.run(lobby.id, id));
});

function removeMember(lobbyId, sessionId) {
  db.prepare("DELETE FROM lobby_members WHERE lobby_id = ? AND session_id = ?").run(lobbyId, sessionId);
}

function deleteLobby(id) {
  db.prepare("DELETE FROM lobbies WHERE id = ?").run(id);
}

function loadAll() {
  return {
    sessions: db.prepare("SELECT * FROM sessions").all(),
    requests: db.prepare("SELECT * FROM pool_requests ORDER BY joined_at, id").all(),
    lobbies: db.prepare("SELECT * FROM lobbies").all(),
    members: db.prepare("SELECT * FROM lobby_members").all()
  };
}

function getMeta(key) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, String(value));
}

module.exports = { saveSession, deleteSession, saveRequest, deleteRequest, saveLobby, createLobby, removeMember, deleteLobby, loadAll, getMeta, setMeta };
