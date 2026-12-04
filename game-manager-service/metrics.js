// per game counters, read from /internal/v1/metrics

const WAIT_SAMPLES = 200;
const games = new Map();

function game(gameId) {
  if (!games.has(gameId)) games.set(gameId, { authFailures: 0, connects: 0, reconnects: 0, heartbeatTimeouts: 0, matches: 0, queueTimeouts: 0, messages: 0, rateLimited: 0, waits: [] });
  return games.get(gameId);
}

function recordWait(gameId, ms) {
  const waits = game(gameId).waits;
  waits.push(ms);
  if (waits.length > WAIT_SAMPLES) waits.shift();
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

// live gauges (connections, queued, lobbies) come from the manager
function snapshot(gauges) {
  const ids = new Set([...games.keys(), ...Object.keys(gauges)]);
  const out = {};
  ids.forEach(id => {
    const { waits, ...counters } = game(id);
    out[id] = { ...counters, ...(gauges[id] || { connections: 0, sessions: 0, queued: 0, lobbies: 0 }), medianMatchWaitMs: median(waits) };
  });
  return out;
}

module.exports = { game, recordWait, snapshot };
