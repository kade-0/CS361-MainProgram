# Game Manager Service

Holds one persistent, authenticated WebSocket per game client. Through it clients reach their account, matchmaking pools, lobbies and the other players.

Run with `npm start` (port 6100).

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `6100` | Port |
| `PUBLIC_URL` | `ws://localhost:PORT` | Address clients are sent to (`wss://` with TLS) |
| `REGISTRATION_SERVICE_URL` | `http://localhost:5000` | Game registration service, for game rules and the change feed |
| `ACCOUNT_SERVICE_URL` | `http://localhost:4000` | Account service, for account requests |
| `SERVICE_TOKEN` | development token | Shared with the game registration service |
| `RESUME_GRACE_MS` | `30000` | How long a dropped session waits to be resumed |
| `TLS_KEY_PATH`, `TLS_CERT_PATH` | none | Serve over HTTPS and WSS |
| `DB_PATH` | `manager.db` | SQLite file |

## How a client gets here

1. The SDK posts to the game's connect endpoint on the website (`POST /api/play/<gameId>`) with `X-Api-Key` and `Authorization: Bearer <player token>`.
2. The website forwards it to the game registration service. It checks the key, the game and the player (with the account service), then introduces the player to this service with `POST /internal/v1/sessions`.
3. The client gets back `url` and a single use `ticket` (good for 60 seconds), opens a WebSocket to `url`, and authenticates with the ticket.

Rejections at step 2 come back as HTTP errors with a `code`: `NOT_FOUND`, `BAD_KEY`, `GAME_DISABLED`, `PLAYER_AUTH`, `PLAYER_SUSPENDED`, `UNAVAILABLE`.

## Protocol (version 1)

Every message is a JSON object with `type` and `v` (the protocol version). The server answers with the same `v`. Add an `id` to any request and the reply carries it back as `re`. Every reply also has a `cid` correlation id, which matches the server's logs.

Messages can be up to 16 KB.

### Handshake

The server sends `hello` with `versions`, `heartbeatMs` and `timeoutMs`. Within 10 seconds the client sends one of:

- `{ "type": "auth", "ticket": "..." }` for a new session
- `{ "type": "resume", "sessionToken": "..." }` to resume one

The server answers `authed` with `sessionId`, `player` (`memberId`, `displayName`), `game` (matching rules), `resumed`, `lobby`, `queue`, and for new sessions `sessionToken`. A resumed session also gets `missed`: what was sent to it while it was away.

### Heartbeats and reconnects

Send any message, usually `{ "type": "ping", "t": <time> }`, every `heartbeatMs`. With nothing for `timeoutMs` (30 s) the server closes with 4012 and marks the session disconnected.

A dropped session keeps its lobby place for 30 seconds. Resume with the session token to get it back. Its pool request is dropped at once and reported in `missed` as `queue.removed`. Closing with code 1000, or sending `bye`, ends the session for good.

### Client messages

| Type | Fields | Reply |
| --- | --- | --- |
| `ping` | `t` | `pong` |
| `account.profile` | | `account.result` (`status`, `data`) |
| `account.password_reset` | | `account.result` |
| `account.verify_resend` | | `account.result` |
| `queue.join` | optional `region`, `skill` | `queue.joined` (`ticketId`, `position`) |
| `queue.cancel` | | `queue.cancelled` |
| `queue.status` | | `queue.status` (`state`: `idle`, `queued` or `in_lobby`) |
| `lobby.send` | `data`, optional `to` (member ids) | `ack` if `id` was given |
| `lobby.state` | `data` | `ack` if `id` was given |
| `lobby.leave` | | `lobby.left` |
| `lobby.start` | | `ack` (host only) |
| `lobby.close` | | `ack` (host only) |
| `bye` | | `bye`, then the connection closes |

### Server messages

`lobby.matched` (`ticketId`, `lobby`), `queue.timeout`, `queue.removed`, `lobby.message` (`from`, `seq`, `data`), `lobby.state` (`from`, `seq`, `data`), `lobby.member_left` (`memberId`, `reason`, `host`), `lobby.member_disconnected`, `lobby.member_reconnected`, `lobby.started`, `lobby.closed` (`reason`), `closing` (sent before the server closes, with `code` and `message`), and `error` (`code`, `message`).

`seq` counts up per sender, so receivers can check order.

Error codes: `BAD_REQUEST`, `UNKNOWN_TYPE`, `NOT_AUTHENTICATED`, `ALREADY_AUTHENTICATED`, `RATE_LIMITED`, `ALREADY_QUEUED`, `ALREADY_IN_LOBBY`, `NOT_QUEUED`, `NOT_IN_LOBBY`, `NOT_HOST`, `ALREADY_STARTED`, `REAUTH_REQUIRED`, `UNSUPPORTED_VERSION`.

### Close codes

| Code | Meaning | Retry? |
| --- | --- | --- |
| 1000 | Normal close | No |
| 4002 | Ticket invalid or expired, or no auth within 10 s | Introduce again |
| 4005 | The game's API key was rotated | No |
| 4006 | Player suspended | No |
| 4007 | Game disabled or deleted | No |
| 4008 | Dashboard test session ended | No |
| 4009 | Player's data for the game was deleted | No |
| 4010 | A service is unavailable | Yes |
| 4011 | The same player connected somewhere else | No |
| 4012 | No heartbeat in time | Resume |
| 4013 | Unsupported protocol version | No |
| 4014 | Session expired | Introduce again |

## Matching

Each game has its own pool, first in first out. The oldest waiting request takes the next compatible requests, up to the game's max players. A lobby is made once at least min players match. Requests are compatible when their regions match (if both set) and their skills are within 100, a window that grows by 50 every 5 seconds of waiting. A request older than the game's match timeout is removed and the client gets `queue.timeout`.

A player has one session per game. Connecting again replaces the old session (4011), so nobody can be in two pools or lobbies for the same game. The database enforces this as well.

A lobby closes when fewer than 2 members remain. If the host leaves, the next member becomes host.

## Limits

- Each connection: 30 messages a second, bursts of 60.
- Each game: 2000 messages a second and 100 pool joins a second. The matcher makes at most 20 lobbies per game per 250 ms tick. One busy game can't slow the others down.

Going over a limit returns `RATE_LIMITED` and the message is dropped.

## Restarts

Sessions, pools and lobbies are stored in SQLite and rebuilt on start. Clients have 60 seconds to resume.

Player access tokens are kept in memory only. After a restart, account requests return `REAUTH_REQUIRED` until the client connects through the game endpoint again. Metrics counters also reset on restart.

The change feed version is saved too, so suspensions, key rotations and disabled games that happened while the service was down still take effect.

## Internal endpoints

Send `Authorization: Bearer <SERVICE_TOKEN>`.

- `POST /internal/v1/sessions` with `game`, `player`, `accessToken`, `test`. Used by the game registration service. Returns `url` and `ticket`.
- `GET /internal/v1/metrics`. Per game: `connections`, `sessions`, `queued`, `lobbies`, `connects`, `reconnects`, `authFailures`, `heartbeatTimeouts`, `matches`, `queueTimeouts`, `messages`, `rateLimited`, `medianMatchWaitMs`.

Logs are one JSON line per event, with session and correlation ids. Tokens and keys are never logged or sent to other clients.
