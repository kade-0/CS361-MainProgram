// protocol versions, close codes and error codes shared by the whole service

const VERSIONS = [1];
const CURRENT = 1;

// close codes the sdk reads to know why the connection ended
const CLOSE = {
  NORMAL: 1000,
  AUTH_FAILED: 4002,
  KEY_REVOKED: 4005,
  PLAYER_SUSPENDED: 4006,
  GAME_DISABLED: 4007,
  TEST_EXPIRED: 4008,
  PLAYER_REMOVED: 4009,
  UNAVAILABLE: 4010,
  SESSION_REPLACED: 4011,
  HEARTBEAT_TIMEOUT: 4012,
  UNSUPPORTED_VERSION: 4013,
  SESSION_EXPIRED: 4014
};

// default messages for error codes sent in "error" messages
const ERRORS = {
  BAD_REQUEST: "The message is not valid.",
  UNKNOWN_TYPE: "Unknown message type.",
  NOT_AUTHENTICATED: "Authenticate first.",
  ALREADY_AUTHENTICATED: "This connection is already authenticated.",
  RATE_LIMITED: "Too many messages. Slow down.",
  ALREADY_QUEUED: "You are already waiting for a match.",
  ALREADY_IN_LOBBY: "You are already in a lobby.",
  NOT_QUEUED: "You are not waiting for a match.",
  NOT_IN_LOBBY: "You are not in a lobby.",
  NOT_HOST: "Only the lobby host can do that.",
  ALREADY_STARTED: "The lobby has already started.",
  REAUTH_REQUIRED: "Your login is no longer available to this session. Reconnect through the game endpoint.",
  UNAVAILABLE: "The account service is unavailable. Try again later."
};

function send(ws, message) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ v: CURRENT, ...message }));
}

// tells the client why, then closes
function closeWith(ws, reason, message) {
  send(ws, { type: "closing", code: reason, message });
  if (ws.readyState <= ws.OPEN) ws.close(CLOSE[reason], message);
}

// one json line per event; callers never pass tokens or keys
function log(event, fields = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

module.exports = { VERSIONS, CURRENT, CLOSE, ERRORS, send, closeWith, log };
