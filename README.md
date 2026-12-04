# CS361-MainProgram

A Multiplayer Microservice with accounts and registration for games.

## Getting the account service

Accounts are handled by the account service in the `account-service` submodule. Clone with `git clone --recurse-submodules`, or run `git submodule update --init` in an existing clone.

## Services

- **Website** (this folder, port 3000): developer pages, player sign up and login for the SDK, and the connect endpoint game clients start from.
- **Account service** (`account-service` submodule, port 4000): accounts, login, email verification and password reset.
- **Game registration service** (`game-registration-service`, port 5000): games, API keys, settings, player moderation, the audit log and the change feed. See its README.
- **Game manager service** (`game-manager-service`, port 6100): the persistent connection for game clients, matchmaking pools, lobbies and message relay. See its README for the protocol.

## Installing dependencies

To install the dependencies run `npm install`. This also installs every service's dependencies.

## To run the Website/Server

Run each in its own terminal:

```
npm run start:accounts
npm run start:registration
npm run start:manager
npm start
```

To wipe all local data (accounts, games, players, sessions and emails), run `reset-state.bat`. It stops the services first.

Verification and password reset emails are written to `account-service/mail/` unless SMTP is set up (see `account-service/README.md`).

### Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Website port |
| `ACCOUNT_SERVICE_URL` | `http://localhost:4000` | Where the account service runs |
| `REGISTRATION_SERVICE_URL` | `http://localhost:5000` | Where the game registration service runs |
| `SERVICE_TOKEN` | development token | Shared with the game registration service. Set the same value on both |
| `ACCOUNT_SERVICE_TIMEOUT_MS`, `REGISTRATION_SERVICE_TIMEOUT_MS` | `5000` | Timeout for each call. GETs are retried twice |
| `TLS_KEY_PATH`, `TLS_CERT_PATH` | none | Serve over HTTPS and WSS |
| `DB_PATH` | `data.db` | SQLite file for login sessions |

## Players

Players sign up and log in through the SDK. The website passes these requests to the account service:

- `POST /api/players/register` with `email`, `password`, `displayName`. The player then opens the link in the verification email.
- `POST /api/players/login` with `email`, `password`. Returns `accessToken`.
- `POST /api/players/logout` with `Authorization: Bearer <accessToken>`.

Game clients connect by posting to the game's connect endpoint (`POST /api/play/<gameId>` with `X-Api-Key` and the player's token). The website passes this to the game registration service, which checks the key, game and player and introduces the client to the game manager. The client then holds one WebSocket to the game manager. See `game-manager-service/README.md`.

## To run the test client

`dotnet run -- <connect endpoint> <api_key> <email> <password>` from `clients/csharp/TestClient`, or use an IDE with those arguments. The connect endpoint is shown on the game's page. The client logs in, joins the matchmaking pool and lets you chat once matched. Type `/drop` to test resuming.

To create the player account first, add `--register "Display Name"`, then open the link in the email.

## Godot shooter

`clients/godot-shooter` is a small multiplayer 3D shooter built on the SDK. See its README.
