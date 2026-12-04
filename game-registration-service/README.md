# Game Registration Service

Registers games and manages their settings, API keys and players. Developer login is delegated to the account service.

Run with `npm start` (port 5000).

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `5000` | Port |
| `ACCOUNT_SERVICE_URL` | `http://localhost:4000` | Account service, used to check developer and player tokens |
| `CONNECT_URL` | `http://localhost:3000/api/play` | Website address game clients post to, shown as each game's endpoint |
| `GAME_MANAGER_URL` | `http://localhost:6100` | Game manager, which clients are introduced to |
| `SERVICE_TOKEN` | development token | Token for the `/internal` endpoints |
| `TLS_KEY_PATH`, `TLS_CERT_PATH` | none | Serve over HTTPS |
| `DB_PATH` | `registration.db` | SQLite file |

## Developer endpoints

Send `Authorization: Bearer <accessToken>` from the account service. Every game endpoint checks that the caller owns the game (403 if not). Every change is written to the audit log with who, what and when.

| Endpoint | Body | Notes |
| --- | --- | --- |
| `GET /v1/games` | | Your games |
| `POST /v1/games` | `name`, `description`, `maxPlayers`, optional `displayName`, `minPlayers` (2), `matchTimeoutSeconds` (60) | Returns `apiKey` once. Only a SHA-256 hash is stored |
| `GET /v1/games/:id` | | |
| `PATCH /v1/games/:id` | any of `displayName`, `description`, `minPlayers`, `maxPlayers`, `matchTimeoutSeconds`, `enabled` | |
| `DELETE /v1/games/:id` | `confirm` (the game's name) | Revokes keys and disables the game |
| `POST /v1/games/:id/rotate-key` | | Returns the new `apiKey` once. The old key stops working right away |
| `POST /v1/games/:id/key-copied` | | |
| `POST /v1/games/:id/test-ticket` | | Single use ticket for a 60 second test connection |
| `GET /v1/games/:id/audit` | | Last 50 entries |
| `GET /v1/games/:id/players?q=&status=&page=` | | Search by display name or email, filter by `active` or `suspended`, 20 per page |
| `POST /v1/games/:id/players/:playerId/suspend` | | |
| `POST /v1/games/:id/players/:playerId/unsuspend` | | |
| `DELETE /v1/games/:id/players/:playerId` | | Removes everything this service holds about the player for that game |

## Internal endpoints

Send `Authorization: Bearer <SERVICE_TOKEN>`.

- `POST /internal/v1/introduce` with `gameId`, `key`, and `playerToken` or a dashboard test `ticket`. Used by the website when a game client connects. Checks the key, game and player, introduces the client to the game manager and returns its `url` and a single use `ticket`. Errors have a `code`: `NOT_FOUND`, `BAD_KEY`, `GAME_DISABLED`, `PLAYER_AUTH`, `PLAYER_SUSPENDED`, `UNAVAILABLE`.
- `GET /internal/v1/changes?after=<version>&limit=100` lists changes in order: `game.config` (display name, min and max players, match timeout, enabled, deleted), `game.key_rotated`, `player.status`, `player.deleted`. The game manager reads this. Poll with the `latest` value from the last response. `?latest=1` returns only the current version.
- `GET /internal/v1/games/:gameId` returns a game's current config.
