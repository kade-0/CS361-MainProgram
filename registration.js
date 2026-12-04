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

// game client introductions, sent with the shared service token

function introduce(body) {
  return client.request("POST", "/internal/v1/introduce", { body, token: SERVICE_TOKEN });
}

module.exports = { REGISTRATION_SERVICE_URL: client.baseUrl, forDeveloper, introduce };
