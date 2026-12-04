using System.Text.Json;

namespace MultiplayerService.Client;

// settings for connecting and reconnecting
public sealed class MultiplayerClientOptions
{
    public bool AutoReconnect { get; set; } = true;
    public int MaxReconnectAttempts { get; set; } = 5;
    public TimeSpan MaxReconnectDelay { get; set; } = TimeSpan.FromSeconds(8);

    // websocket level keep alive; the sdk also sends heartbeats at the rate the server asks for
    public TimeSpan KeepAliveInterval { get; set; } = TimeSpan.FromSeconds(10);

    // how long a request (join, cancel, account calls) waits for its reply
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(10);
}

// close codes the game manager sends when it ends a connection on purpose
public static class CloseCodes
{
    public const int Normal = 1000;
    public const int AuthFailed = 4002;
    public const int ApiKeyRotated = 4005;
    public const int PlayerSuspended = 4006;
    public const int GameDisabled = 4007;
    public const int TestSessionEnded = 4008;
    public const int PlayerRemoved = 4009;
    // a service is briefly unavailable; safe to retry
    public const int ServiceUnavailable = 4010;
    // the same player connected from somewhere else
    public const int SessionReplaced = 4011;
    // no heartbeat reached the server in time; the session can be resumed
    public const int HeartbeatTimeout = 4012;
    public const int UnsupportedVersion = 4013;
    // the session is gone; the sdk starts a new one
    public const int SessionExpired = 4014;

    public static bool IsFatal(int? code)
    {
        return code is AuthFailed or ApiKeyRotated or PlayerSuspended or GameDisabled or TestSessionEnded or PlayerRemoved or SessionReplaced or UnsupportedVersion;
    }
}

public enum ConnectionState
{
    Disconnected,
    Connecting,
    Connected,
    Reconnecting
}

// the game's matching rules, from the game manager
public sealed record GameRules(string GameId, string? DisplayName, int MinPlayers, int MaxPlayers, int MatchTimeoutSeconds);

public sealed record LobbyMember(string MemberId, string DisplayName, bool Connected);

// a lobby as last seen by this client; States holds each member's latest state by member id
public sealed record LobbyInfo(string LobbyId, string State, string? Host, IReadOnlyList<LobbyMember> Members, JsonElement States)
{
    internal static LobbyInfo From(JsonElement e)
    {
        var members = e.GetProperty("members").EnumerateArray()
            .Select(m => new LobbyMember(m.GetProperty("memberId").GetString()!, m.GetProperty("displayName").GetString()!, m.GetProperty("connected").GetBoolean()))
            .ToList();
        return new LobbyInfo(e.GetProperty("lobbyId").GetString()!, e.GetProperty("state").GetString()!, e.GetProperty("host").GetString(), members, e.GetProperty("states").Clone());
    }
}

// sent with Connected, both for a new session and a resumed one
public sealed record ConnectedEventArgs(string SessionId, string MemberId, string DisplayName, bool Resumed, int MissedMessages, LobbyInfo? Lobby);

// sent when another lobby member leaves, drops or comes back; Host is the host after the change
public sealed record MemberEventArgs(string MemberId, string? Reason, string? Host);

// sent before each reconnect attempt
public sealed record ReconnectingEventArgs(int Attempt, int MaxAttempts, TimeSpan Delay);

// sent once when the client stops for good
public sealed record DisconnectedEventArgs(int? CloseCode, string? Reason, bool WillReconnect);

// an account service answer, forwarded by the game manager
public sealed record AccountResult(int Status, JsonElement Data);

// Code is the server's error code, like BAD_KEY, PLAYER_SUSPENDED or ALREADY_QUEUED
public sealed class MultiplayerException : Exception
{
    public int? CloseCode { get; }
    public string? Code { get; }

    public MultiplayerException(string message, int? closeCode = null, string? code = null, Exception? inner = null) : base(message, inner)
    {
        CloseCode = closeCode;
        Code = code;
    }
}

// returned by MultiplayerAuth.LoginAsync
public sealed record PlayerSession(string AccessToken, DateTimeOffset ExpiresAt, string PlayerId, string DisplayName);

// thrown by MultiplayerAuth when the server rejects a request.
// Code is set for known cases, like "email_not_verified"; Fields holds per field messages
public sealed class MultiplayerAuthException : Exception
{
    public int Status { get; }
    public string? Code { get; }
    public IReadOnlyDictionary<string, string> Fields { get; }

    public MultiplayerAuthException(string message, int status, string? code, IReadOnlyDictionary<string, string>? fields) : base(message)
    {
        Status = status;
        Code = code;
        Fields = fields ?? new Dictionary<string, string>();
    }
}
