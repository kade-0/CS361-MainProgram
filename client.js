// small json http client for the other services, with timeouts and retries

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// request always resolves to { status, ok, data } and never throws.
// GETs are retried on network errors and 5xx answers; other methods are not, since they may not be safe to repeat.

function createClient({ name, baseUrl, timeoutMs = 5000, retries = 2 }) {
  const unavailable = { error: `The ${name} is unavailable. Try again later.` };
  async function request(method, path, { body, token, ip } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (ip) headers["X-Forwarded-For"] = ip;
    const tries = method === "GET" ? retries : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
        if (res.status >= 500 && attempt < tries) {
          await wait(200 * 2 ** attempt);
          continue;
        }
        const data = res.status === 204 ? null : await res.json().catch(() => ({ error: `Unexpected response from the ${name}.` }));
        return { status: res.status, ok: res.ok, data };
      } catch (err) {
        if (attempt < tries) {
          await wait(200 * 2 ** attempt);
          continue;
        }
        console.error(`${name} request failed: ${method} ${path}: ${err.message}`);
        return { status: 503, ok: false, data: unavailable };
      }
    }
  }
  return { baseUrl, unavailable, request };
}

module.exports = { createClient };
