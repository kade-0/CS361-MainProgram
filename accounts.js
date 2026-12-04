// client for the account service (account-service submodule)

const ACCOUNT_SERVICE_URL = (process.env.ACCOUNT_SERVICE_URL || "http://localhost:4000").replace(/\/$/, "");
const UNAVAILABLE = { error: "The account service is unavailable. Try again later." };

// sends a request and always resolves to { status, ok, data }, never throws

async function request(method, path, { body, token, ip } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (ip) headers["X-Forwarded-For"] = ip;
  try {
    const res = await fetch(ACCOUNT_SERVICE_URL + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = res.status === 204 ? null : await res.json().catch(() => ({ error: "Unexpected response from the account service." }));
    return { status: res.status, ok: res.ok, data };
  } catch (err) {
    console.error(`Account service request failed: ${err.message}`);
    return { status: 503, ok: false, data: UNAVAILABLE };
  }
}

function post(path, body, ip) {
  return request("POST", path, { body, ip });
}

function me(token) {
  return request("GET", "/v1/accounts/me", { token });
}

function logout(token) {
  return request("POST", "/v1/auth/logout", { token });
}

module.exports = { ACCOUNT_SERVICE_URL, UNAVAILABLE, request, post, me, logout };
