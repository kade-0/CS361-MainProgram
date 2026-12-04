using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;

namespace MultiplayerService.Client;

// persistant multiplayer client
public sealed class MultiplayerClient : IAsyncDisposable
{
    public const int ProtocolVersion = 1;
    static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    readonly string endpoint;
    readonly string apiKey;
    readonly string playerToken;
    readonly MultiplayerClientOptions options;
    readonly HttpClient http = new() { Timeout = TimeSpan.FromSeconds(15) };
    readonly Stopwatch clock = Stopwatch.StartNew();
    readonly SemaphoreSlim sendLock = new(1, 1);
    readonly ConcurrentDictionary<string, List<Action<string, JsonElement>>> handlers = new();
    readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> pending = new();
    ClientWebSocket? socket;
    CancellationTokenSource? lifetime;
    Task? runTask;
    Task? heartbeatTask;
    Uri? managerUrl;
    string? ticket;
    string? sessionToken;
    TimeSpan heartbeat = TimeSpan.FromSeconds(10);
    int nextId;
    bool closing;
    (string Code, string Message)? closingReason;

    // connection lifecycle events
    public event Action<ConnectedEventArgs>? Connected;
    public event Action<ReconnectingEventArgs>? Reconnecting;
    public event Action<DisconnectedEventArgs>? Disconnected;
    public event Action<ConnectionState>? StateChanged;

    // matchmaking and lobby events
    public event Action<LobbyInfo>? Matched;
    public event Action<string>? QueueTimedOut;
    public event Action<string, string>? QueueRemoved;
    public event Action<string>? LobbyStarted;
    public event Action<string, string>? LobbyClosed;
    public event Action<MemberEventArgs>? MemberLeft;
    public event Action<MemberEventArgs>? MemberConnectionLost;
    public event Action<MemberEventArgs>? MemberReconnected;

    // every relayed message and state update from another member (member id, sequence, data)
    public event Action<string, long, JsonElement>? MessageReceived;
    public event Action<string, long, JsonElement>? StateReceived;

    public event Action<TimeSpan>? LatencyMeasured;
    public event Action<string, string>? ServerError;

    public ConnectionState State { get; private set; } = ConnectionState.Disconnected;
    public string? SessionId { get; private set; }
    public string? MemberId { get; private set; }
    public string? DisplayName { get; private set; }
    public GameRules? Game { get; private set; }
    public LobbyInfo? Lobby { get; private set; }

    // endpoint is the game's connect endpoint from the dashboard, like http://localhost:3000/api/play/g_8f3a21
    // playerToken is the access token from MultiplayerAuth.LoginAsync
    public MultiplayerClient(string endpoint, string apiKey, string playerToken, MultiplayerClientOptions? options = null)
    {
        this.endpoint = endpoint;
        this.apiKey = apiKey;
        this.playerToken = playerToken;
        this.options = options ?? new MultiplayerClientOptions();
    }

    // registers a callback for lobby messages whose data has a matching "type" field
    // returns an IDisposable that removes the callback
    public IDisposable On<T>(string type, Action<string, T> callback)
    {
        Action<string, JsonElement> wrapper = (from, element) => callback(from, element.Deserialize<T>(JsonOptions)!);
        var list = handlers.GetOrAdd(type, _ => new List<Action<string, JsonElement>>());
        lock (list) list.Add(wrapper);
        return new Subscription(() => { lock (list) list.Remove(wrapper); });
    }

    // introduces the client, connects and authenticates
    public async Task ConnectAsync(CancellationToken token = default)
    {
        if (runTask != null) throw new InvalidOperationException("Already connected.");
        closing = false;
        sessionToken = null;
        lifetime = new CancellationTokenSource();
        SetState(ConnectionState.Connecting);
        try
        {
            await IntroduceAsync(token);
            await OpenAsync(token);
        }
        catch
        {
            SetState(ConnectionState.Disconnected);
            throw;
        }
        runTask = Task.Run(() => RunAsync(lifetime.Token));
        heartbeatTask = Task.Run(() => HeartbeatAsync(lifetime.Token));
    }

    // matchmaking; returns the request's ticket id. Matched fires when a lobby is found
    public async Task<string> JoinQueueAsync(string? region = null, double? skill = null, CancellationToken token = default)
    {
        var reply = await RequestAsync(new { type = "queue.join", region, skill }, token);
        return reply.GetProperty("ticketId").GetString()!;
    }

    public Task CancelQueueAsync(CancellationToken token = default) => RequestAsync(new { type = "queue.cancel" }, token);

    public Task<JsonElement> GetQueueStatusAsync(CancellationToken token = default) => RequestAsync(new { type = "queue.status" }, token);

    public async Task LeaveLobbyAsync(CancellationToken token = default)
    {
        await RequestAsync(new { type = "lobby.leave" }, token);
        Lobby = null;
    }

    // host only
    public Task StartLobbyAsync(CancellationToken token = default) => RequestAsync(new { type = "lobby.start" }, token);

    // host only
    public Task CloseLobbyAsync(CancellationToken token = default) => RequestAsync(new { type = "lobby.close" }, token);

    // sends a message to the other lobby members, or only to the given member ids
    // give it a "type" property so receivers can use On<T>
    public Task SendAsync<T>(T message, IEnumerable<string>? to = null, CancellationToken token = default)
    {
        if (to == null) return SendRawAsync(new { type = "lobby.send", data = message }, token);
        return SendRawAsync(new { type = "lobby.send", data = message, to = to.ToArray() }, token);
    }

    // shares this member's latest state with the lobby; the server keeps it for members who resume
    public Task SendStateAsync<T>(T state, CancellationToken token = default)
    {
        return SendRawAsync(new { type = "lobby.state", data = state }, token);
    }

    // account requests, forwarded to the account service with the player's login
    public Task<AccountResult> GetProfileAsync(CancellationToken token = default) => AccountAsync("account.profile", token);
    public Task<AccountResult> RequestPasswordResetAsync(CancellationToken token = default) => AccountAsync("account.password_reset", token);
    public Task<AccountResult> ResendVerificationAsync(CancellationToken token = default) => AccountAsync("account.verify_resend", token);

    // measures the round trip time, reported through LatencyMeasured
    public Task PingAsync(CancellationToken token = default)
    {
        return SendRawAsync(new { type = "ping", t = clock.Elapsed.TotalMilliseconds }, token);
    }

    // kills the socket without a close handshake, for testing reconnects
    public void DropConnection()
    {
        socket?.Abort();
    }

    // leaves cleanly; the server ends the session and frees the lobby slot right away
    public async Task DisconnectAsync()
    {
        closing = true;
        if (socket?.State == WebSocketState.Open)
        {
            try { await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "Client closing", CancellationToken.None); }
            catch (WebSocketException) { }
        }
        lifetime?.Cancel();
        if (runTask != null) await runTask;
        if (heartbeatTask != null) await heartbeatTask;
        runTask = null;
        heartbeatTask = null;
    }

    public async ValueTask DisposeAsync()
    {
        await DisconnectAsync();
        socket?.Dispose();
        lifetime?.Dispose();
        sendLock.Dispose();
        http.Dispose();
    }

    // asks the website for an introduction to the game manager
    async Task IntroduceAsync(CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, endpoint) { Content = JsonContent.Create(new { }) };
        request.Headers.Add("X-Api-Key", apiKey);
        request.Headers.Authorization = new("Bearer", playerToken);
        HttpResponseMessage response;
        try { response = await http.SendAsync(request, token); }
        catch (HttpRequestException ex) { throw new MultiplayerException($"Could not reach the server: {ex.Message}", null, "UNAVAILABLE", ex); }
        using (response)
        {
            var body = await response.Content.ReadFromJsonAsync<JsonElement>(JsonOptions, token);
            if (!response.IsSuccessStatusCode)
            {
                var code = body.TryGetProperty("code", out var c) ? c.GetString() : null;
                var message = body.TryGetProperty("error", out var e) ? e.GetString() : null;
                throw new MultiplayerException(message ?? $"Connection was rejected ({(int)response.StatusCode}).", null, code ?? "UNAVAILABLE");
            }
            managerUrl = new Uri(body.GetProperty("url").GetString()!);
            ticket = body.GetProperty("ticket").GetString();
        }
    }

    // opens a socket, then authenticates with the ticket or resumes with the session token
    async Task OpenAsync(CancellationToken token)
    {
        socket?.Dispose();
        socket = new ClientWebSocket();
        socket.Options.KeepAliveInterval = options.KeepAliveInterval;
        closingReason = null;
        try
        {
            await socket.ConnectAsync(managerUrl!, token);
        }
        catch (WebSocketException ex)
        {
            throw new MultiplayerException($"Could not reach the game manager: {ex.Message}", null, "UNAVAILABLE", ex);
        }
        var hello = await ReadMessageAsync(token) ?? throw new MultiplayerException("The game manager closed the connection.", (int?)socket.CloseStatus, "UNAVAILABLE");
        if (!hello.GetProperty("versions").EnumerateArray().Any(v => v.GetInt32() == ProtocolVersion))
        {
            throw new MultiplayerException("The game manager does not support this SDK's protocol version.", null, "UNSUPPORTED_VERSION");
        }
        heartbeat = TimeSpan.FromMilliseconds(hello.GetProperty("heartbeatMs").GetInt32());
        if (sessionToken != null) await SendRawAsync(new { type = "resume", sessionToken }, token);
        else await SendRawAsync(new { type = "auth", ticket }, token);
        while (true)
        {
            var msg = await ReadMessageAsync(token);
            if (msg is null)
            {
                var reason = closingReason;
                throw new MultiplayerException(reason?.Message ?? "Connection was rejected.", (int?)socket.CloseStatus, reason?.Code);
            }
            var type = msg.Value.GetProperty("type").GetString();
            if (type == "authed")
            {
                HandleAuthed(msg.Value);
                return;
            }
            if (type == "closing") closingReason = (msg.Value.GetProperty("code").GetString()!, msg.Value.GetProperty("message").GetString()!);
        }
    }

    void HandleAuthed(JsonElement msg)
    {
        var resumed = msg.GetProperty("resumed").GetBoolean();
        if (msg.TryGetProperty("sessionToken", out var t)) sessionToken = t.GetString();
        SessionId = msg.GetProperty("sessionId").GetString();
        var player = msg.GetProperty("player");
        MemberId = player.GetProperty("memberId").GetString();
        DisplayName = player.GetProperty("displayName").GetString();
        Game = msg.GetProperty("game").Deserialize<GameRules>(JsonOptions);
        Lobby = msg.TryGetProperty("lobby", out var lobby) && lobby.ValueKind == JsonValueKind.Object ? LobbyInfo.From(lobby) : null;
        var missed = msg.TryGetProperty("missed", out var m) ? m.EnumerateArray().ToList() : new List<JsonElement>();
        SetState(ConnectionState.Connected);
        Connected?.Invoke(new ConnectedEventArgs(SessionId!, MemberId!, DisplayName!, resumed, missed.Count, Lobby));
        foreach (var item in missed) Dispatch(item);
    }

    // receives until the connection ends, then resumes or stops
    async Task RunAsync(CancellationToken token)
    {
        while (true)
        {
            await ReceiveLoopAsync(token);
            FailPending("Connection lost.");
            var code = (int?)socket?.CloseStatus;
            var reason = closingReason?.Message ?? socket?.CloseStatusDescription;
            if (closing || token.IsCancellationRequested || CloseCodes.IsFatal(code) || !options.AutoReconnect)
            {
                Stop(code, reason ?? (closing ? "Client closing" : "Connection lost"));
                return;
            }
            Disconnected?.Invoke(new DisconnectedEventArgs(code, reason ?? "Connection lost", true));
            var failure = await ReconnectAsync(token);
            if (failure != null)
            {
                Stop(failure.CloseCode, failure.Message);
                return;
            }
        }
    }

    // resumes the session with backoff; if the session is gone, starts a new one
    async Task<MultiplayerException?> ReconnectAsync(CancellationToken token)
    {
        SetState(ConnectionState.Reconnecting);
        MultiplayerException? last = null;
        for (var attempt = 1; attempt <= options.MaxReconnectAttempts; attempt++)
        {
            var delay = TimeSpan.FromSeconds(Math.Min(options.MaxReconnectDelay.TotalSeconds, Math.Pow(2, attempt - 1)));
            Reconnecting?.Invoke(new ReconnectingEventArgs(attempt, options.MaxReconnectAttempts, delay));
            try
            {
                await Task.Delay(delay, token);
                await OpenAsync(token);
                return null;
            }
            catch (OperationCanceledException)
            {
                return new MultiplayerException("Client closing", CloseCodes.Normal);
            }
            catch (MultiplayerException ex)
            {
                last = ex;
                if (ex.CloseCode == CloseCodes.SessionExpired)
                {
                    sessionToken = null;
                    Lobby = null;
                    try { await IntroduceAsync(token); }
                    catch (MultiplayerException intro) when (intro.Code != "UNAVAILABLE") { return intro; }
                    catch (MultiplayerException intro) { last = intro; }
                    continue;
                }
                if (CloseCodes.IsFatal(ex.CloseCode)) return ex;
            }
        }
        return new MultiplayerException($"Gave up after {options.MaxReconnectAttempts} attempts. {last?.Message}", last?.CloseCode, last?.Code);
    }

    async Task HeartbeatAsync(CancellationToken token)
    {
        try
        {
            while (!token.IsCancellationRequested)
            {
                await Task.Delay(heartbeat, token);
                if (State != ConnectionState.Connected) continue;
                try { await PingAsync(token); }
                catch (MultiplayerException) { }
                catch (WebSocketException) { }
            }
        }
        catch (OperationCanceledException) { }
    }

    void Stop(int? code, string? reason)
    {
        SetState(ConnectionState.Disconnected);
        Lobby = null;
        Disconnected?.Invoke(new DisconnectedEventArgs(code, reason, false));
    }

    async Task ReceiveLoopAsync(CancellationToken token)
    {
        try
        {
            while (socket!.State == WebSocketState.Open)
            {
                var msg = await ReadMessageAsync(token);
                if (msg is null) break;
                Dispatch(msg.Value);
            }
        }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
    }

    // reads one full message, returns null when the socket closes
    async Task<JsonElement?> ReadMessageAsync(CancellationToken token)
    {
        var buffer = new byte[16 * 1024];
        using var stream = new MemoryStream();
        WebSocketReceiveResult result;
        do
        {
            result = await socket!.ReceiveAsync(buffer, token);
            if (result.MessageType == WebSocketMessageType.Close) return null;
            stream.Write(buffer, 0, result.Count);
        } while (!result.EndOfMessage);
        using var doc = JsonDocument.Parse(Encoding.UTF8.GetString(stream.ToArray()));
        return doc.RootElement.Clone();
    }

    // sends a message with an id and waits for the reply that carries it back (re)
    async Task<JsonElement> RequestAsync(object message, CancellationToken token)
    {
        var id = Interlocked.Increment(ref nextId).ToString();
        var reply = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        pending[id] = reply;
        try
        {
            var element = JsonSerializer.SerializeToElement(message, JsonOptions);
            var fields = element.EnumerateObject().ToDictionary(p => p.Name, p => (object?)p.Value);
            fields["id"] = id;
            await SendRawAsync(fields, token);
            var result = await reply.Task.WaitAsync(options.RequestTimeout, token);
            if (result.GetProperty("type").GetString() == "error")
            {
                throw new MultiplayerException(result.GetProperty("message").GetString() ?? "Request failed.", null, result.GetProperty("code").GetString());
            }
            return result;
        }
        catch (TimeoutException)
        {
            throw new MultiplayerException("The game manager did not answer in time.", null, "TIMEOUT");
        }
        finally
        {
            pending.TryRemove(id, out _);
        }
    }

    async Task<AccountResult> AccountAsync(string type, CancellationToken token)
    {
        var reply = await RequestAsync(new { type }, token);
        return new AccountResult(reply.GetProperty("status").GetInt32(), reply.GetProperty("data"));
    }

    void FailPending(string message)
    {
        foreach (var id in pending.Keys)
        {
            if (pending.TryRemove(id, out var tcs)) tcs.TrySetException(new MultiplayerException(message, null, "CONNECTION_LOST"));
        }
    }

    // routes a server message to the waiting request, event or callback
    void Dispatch(JsonElement msg)
    {
        var type = msg.GetProperty("type").GetString();
        if (msg.TryGetProperty("re", out var re) && re.GetString() is string id && pending.TryRemove(id, out var waiting))
        {
            waiting.TrySetResult(msg);
            return;
        }
        switch (type)
        {
            case "pong":
                if (msg.TryGetProperty("t", out var t) && t.ValueKind == JsonValueKind.Number)
                {
                    LatencyMeasured?.Invoke(TimeSpan.FromMilliseconds(clock.Elapsed.TotalMilliseconds - t.GetDouble()));
                }
                break;
            case "lobby.matched":
                Lobby = LobbyInfo.From(msg.GetProperty("lobby"));
                Matched?.Invoke(Lobby);
                break;
            case "queue.timeout":
                QueueTimedOut?.Invoke(msg.GetProperty("ticketId").GetString()!);
                break;
            case "queue.removed":
                QueueRemoved?.Invoke(msg.GetProperty("ticketId").GetString()!, msg.GetProperty("reason").GetString()!);
                break;
            case "lobby.started":
                if (Lobby != null) Lobby = Lobby with { State = "started" };
                LobbyStarted?.Invoke(msg.GetProperty("lobbyId").GetString()!);
                break;
            case "lobby.closed":
                Lobby = null;
                LobbyClosed?.Invoke(msg.GetProperty("lobbyId").GetString()!, msg.GetProperty("reason").GetString()!);
                break;
            case "lobby.member_left":
                MemberLeft?.Invoke(MemberArgs(msg));
                UpdateMember(msg, remove: true);
                break;
            case "lobby.member_disconnected":
                UpdateMember(msg, connected: false);
                MemberConnectionLost?.Invoke(MemberArgs(msg));
                break;
            case "lobby.member_reconnected":
                UpdateMember(msg, connected: true);
                MemberReconnected?.Invoke(MemberArgs(msg));
                break;
            case "lobby.message":
                DispatchMessage(msg.GetProperty("from").GetString()!, msg.GetProperty("seq").GetInt64(), msg.GetProperty("data"));
                break;
            case "lobby.state":
                StateReceived?.Invoke(msg.GetProperty("from").GetString()!, msg.GetProperty("seq").GetInt64(), msg.GetProperty("data"));
                break;
            case "closing":
                closingReason = (msg.GetProperty("code").GetString()!, msg.GetProperty("message").GetString()!);
                break;
            case "error":
                ServerError?.Invoke(msg.GetProperty("code").GetString() ?? "ERROR", msg.GetProperty("message").GetString() ?? "Unknown error");
                break;
        }
    }

    void UpdateMember(JsonElement msg, bool remove = false, bool connected = true)
    {
        if (Lobby == null) return;
        var memberId = msg.GetProperty("memberId").GetString();
        var members = remove
            ? Lobby.Members.Where(m => m.MemberId != memberId).ToList()
            : Lobby.Members.Select(m => m.MemberId == memberId ? m with { Connected = connected } : m).ToList();
        var host = msg.TryGetProperty("host", out var h) ? h.GetString() : Lobby.Host;
        Lobby = Lobby with { Members = members, Host = host };
    }

    static MemberEventArgs MemberArgs(JsonElement msg)
    {
        var reason = msg.TryGetProperty("reason", out var r) ? r.GetString() : null;
        var host = msg.TryGetProperty("host", out var h) ? h.GetString() : null;
        return new MemberEventArgs(msg.GetProperty("memberId").GetString()!, reason, host);
    }

    void DispatchMessage(string from, long seq, JsonElement data)
    {
        MessageReceived?.Invoke(from, seq, data);
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("type", out var typeProp) || typeProp.GetString() is not string type) return;
        if (!handlers.TryGetValue(type, out var list)) return;
        Action<string, JsonElement>[] snapshot;
        lock (list) snapshot = list.ToArray();
        foreach (var handler in snapshot) handler(from, data);
    }

    // stamps the protocol version and sends; one at a time so a sender's messages stay in order
    async Task SendRawAsync(object message, CancellationToken token)
    {
        if (socket?.State != WebSocketState.Open) throw new MultiplayerException("Not connected.", null, "NOT_CONNECTED");
        var element = JsonSerializer.SerializeToElement(message, JsonOptions);
        var fields = element.EnumerateObject().ToDictionary(p => p.Name, p => (object?)p.Value);
        fields["v"] = ProtocolVersion;
        var bytes = JsonSerializer.SerializeToUtf8Bytes(fields, JsonOptions);
        await sendLock.WaitAsync(token);
        try { await socket.SendAsync(bytes, WebSocketMessageType.Text, true, token); }
        finally { sendLock.Release(); }
    }

    void SetState(ConnectionState state)
    {
        if (State == state) return;
        State = state;
        StateChanged?.Invoke(state);
    }

    sealed class Subscription(Action dispose) : IDisposable
    {
        public void Dispose() => dispose();
    }
}
