// the website only keeps login sessions; games live in the game registration service

const Database = require("better-sqlite3");
const path = require("path");

const db = new Database(process.env.DB_PATH || path.join(__dirname, "data.db"));
db.pragma("journal_mode = WAL");

module.exports = { db };
