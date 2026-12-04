# CS361-MainProgram

A Multiplayer Microservice with accounts and registration for games.

## Getting the account service

Accounts are handled by the account service in the `account-service` submodule. Clone with `git clone --recurse-submodules`, or run `git submodule update --init` in an existing clone.

## Installing dependencies

To install the dependencies run `npm install`. This also installs the account service's dependencies.

## To run the Website/Server

Start the account service with `npm run start:accounts`, then in another terminal start the website with `npm start`.

The website talks to the account service at `ACCOUNT_SERVICE_URL` (default `http://localhost:4000`). Verification and password reset emails are written to `account-service/mail/` unless SMTP is set up (see `account-service/README.md`).

## To run the test client

Either use `dotnet run <websocket> <api_key>`, or an IDE with the arguments

Or use the pre-packaged executable, and supply the arguments.