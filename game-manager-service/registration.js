// client for the game registration service's internal endpoints

const { createClient } = require("./client");

const SERVICE_TOKEN = process.env.SERVICE_TOKEN || "dev-only-service-token";
const client = createClient({
  name: "game registration service",
  baseUrl: (process.env.REGISTRATION_SERVICE_URL || "http://localhost:5000").replace(/\/$/, ""),
  timeoutMs: Number(process.env.REGISTRATION_SERVICE_TIMEOUT_MS) || 5000
});

function changes(after) {
  return client.request("GET", `/internal/v1/changes?after=${after}&limit=500`, { token: SERVICE_TOKEN });
}

function latestChange() {
  return client.request("GET", "/internal/v1/changes?latest=1", { token: SERVICE_TOKEN });
}

function gameConfig(gameId) {
  return client.request("GET", `/internal/v1/games/${encodeURIComponent(gameId)}`, { token: SERVICE_TOKEN });
}

module.exports = { SERVICE_TOKEN, changes, latestChange, gameConfig };
