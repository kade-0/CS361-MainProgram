// client for the account service (account-service submodule)

const { createClient } = require("./client");

const client = createClient({
  name: "account service",
  baseUrl: (process.env.ACCOUNT_SERVICE_URL || "http://localhost:4000").replace(/\/$/, ""),
  timeoutMs: Number(process.env.ACCOUNT_SERVICE_TIMEOUT_MS) || 5000
});

function post(path, body, ip) {
  return client.request("POST", path, { body, ip });
}

function me(token) {
  if (!token) return Promise.resolve({ status: 401, ok: false, data: { error: "Missing access token." } });
  return client.request("GET", "/v1/accounts/me", { token });
}

function logout(token) {
  return client.request("POST", "/v1/auth/logout", { token });
}

module.exports = { ACCOUNT_SERVICE_URL: client.baseUrl, UNAVAILABLE: client.unavailable, post, me, logout };
