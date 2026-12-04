// client for the game registration service (game-registration-service folder)

const { createClient } = require("./client");

const SERVICE_TOKEN = process.env.SERVICE_TOKEN || "dev-only-service-token";
const client = createClient({
  name: "game registration service",
  baseUrl: (process.env.REGISTRATION_SERVICE_URL || "http://localhost:5000").replace(/\/$/, ""),
  timeoutMs: Number(process.env.REGISTRATION_SERVICE_TIMEOUT_MS) || 5000
});

// developer requests, sent with the developer's account service token

function forDeveloper(method, path, body, token) {
  return client.request(method, path, { body, token });
}

// realtime server requests, sent with the shared service token

function connect(body) {
  return client.request("POST", "/internal/v1/connect", { body, token: SERVICE_TOKEN });
}

function changes(after) {
  return client.request("GET", `/internal/v1/changes?after=${after}&limit=500`, { token: SERVICE_TOKEN });
}

function latestChange() {
  return client.request("GET", "/internal/v1/changes?latest=1", { token: SERVICE_TOKEN });
}

module.exports = { REGISTRATION_SERVICE_URL: client.baseUrl, forDeveloper, connect, changes, latestChange };
