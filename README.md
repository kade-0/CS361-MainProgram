# CS361-MainProgram

A Multiplayer Microservice with accounts and registration for games.

## Getting the account service

Accounts are handled by the account service in the `account-service` submodule. Clone with `git clone --recurse-submodules`, or run `git submodule update --init` in an existing clone.

## Services

- **Website** (this folder, port 3000): developer pages, the realtime game server, and player sign up and login for the SDK.
- **Account service** (`account-service` submodule, port 4000): accounts, login, email verification and password reset.
- **Game registration service** (`game-registration-service`, port 5000): games, API keys, settings, player moderation, the audit log and the change feed. See its README.

## Installing dependencies

To install the dependencies run `npm install`. This also installs both services' dependencies.

## To run the Website/Server

Run each in its own terminal:

```
npm run start:accounts
npm run start:registration
npm start
```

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

Game clients connect to the game endpoint with the API key (`?key=` or `X-Api-Key`) and the player's token (`Authorization: Bearer`). The realtime server asks the game registration service whether to let them in, and reads its change feed every 2 seconds to disconnect players when a key is rotated, a game is disabled or deleted, or a player is suspended or deleted.

Close codes: 4001 bad API key, 4002 not logged in, 4003 lobby full, 4004 game not found, 4005 key rotated, 4006 suspended, 4007 game disabled, 4008 test ended, 4009 player deleted, 4010 a service is unavailable (retry).

## To run the test client

`dotnet run -- <endpoint> <api_key> <email> <password>` from `clients/csharp/TestClient`, or use an IDE with those arguments.

To create the player account first, add `--register "Display Name"`, then open the link in the email.
