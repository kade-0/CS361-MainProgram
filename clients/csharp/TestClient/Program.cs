using MultiplayerService.Client;

// usage: <connect endpoint> <api key> <email> <password> [--register <display name>]
if (args.Length < 4)
{
    Console.WriteLine("Usage: <connect endpoint> <api key> <email> <password> [--register <display name>]");
    Console.WriteLine("Example: http://localhost:3000/api/play/g_8f3a21 mps_abc123 player@example.com my-long-password");
    Console.WriteLine("Add --register \"Display Name\" to create the player account first.");
    return 1;
}

using var auth = MultiplayerAuth.FromEndpoint(args[0]);
PlayerSession player;
try
{
    if (args.Length >= 6 && args[4] == "--register")
    {
        Log(await auth.RegisterAsync(args[2], args[3], args[5]));
        Log("Open the link in the email, then run this again without --register.");
        return 0;
    }
    player = await auth.LoginAsync(args[2], args[3]);
    Log($"Logged in as {player.DisplayName}");
}
catch (MultiplayerAuthException ex)
{
    Log($"Login failed: {ex.Message}");
    foreach (var field in ex.Fields) Log($"  {field.Key}: {field.Value}");
    return 1;
}
catch (HttpRequestException ex)
{
    Log($"Could not reach the server: {ex.Message}");
    return 1;
}

await using var client = new MultiplayerClient(args[0], args[1], player.AccessToken);
var stopped = new TaskCompletionSource();

// lifecycle events
client.Connected += e =>
{
    if (e.Resumed) Log($"Session resumed, {e.MissedMessages} missed messages{(e.Lobby != null ? $", still in lobby {e.Lobby.LobbyId}" : "")}");
    else Log($"Authenticated as member {e.MemberId}. Lobbies need {client.Game!.MinPlayers} to {client.Game.MaxPlayers} players");
    _ = client.PingAsync();
};
client.Reconnecting += e => Log($"Reconnecting in {e.Delay.TotalSeconds:F0}s (attempt {e.Attempt} of {e.MaxAttempts})");
client.Disconnected += e =>
{
    Log($"Disconnected ({e.CloseCode} {e.Reason})");
    if (!e.WillReconnect) stopped.TrySetResult();
};
client.LatencyMeasured += t => Log($"Round trip {t.TotalMilliseconds:F0} ms");
client.ServerError += (code, message) => Log($"Server error {code}: {message}");

// matchmaking and lobby events
client.Matched += lobby => Log($"Matched into lobby {lobby.LobbyId} with {string.Join(", ", lobby.Members.Select(m => m.DisplayName))}");
client.QueueTimedOut += ticket => Log($"No match found in time (ticket {ticket}). Type /queue to try again");
client.QueueRemoved += (ticket, reason) => Log($"Queue request {ticket} was removed ({reason})");
client.LobbyStarted += id => Log($"Lobby {id} started");
client.LobbyClosed += (id, reason) => Log($"Lobby {id} closed ({reason}). Type /queue to find another");
client.MemberLeft += e => Log($"{Name(e.MemberId)} left ({e.Reason})");
client.MemberConnectionLost += e => Log($"{Name(e.MemberId)} lost connection, holding their place");
client.MemberReconnected += e => Log($"{Name(e.MemberId)} reconnected");
client.StateReceived += (from, seq, data) => Log($"State from {Name(from)} #{seq}: {data}");

// typed callback for our own message type
client.On<ChatMessage>("chat", (from, chat) => Log($"{Name(from)}: {chat.Text}"));

Console.CancelKeyPress += (_, e) => { e.Cancel = true; stopped.TrySetResult(); };

Log($"Connecting through {args[0]}");
try
{
    await client.ConnectAsync();
    var ticket = await client.JoinQueueAsync();
    Log($"Waiting for a match (ticket {ticket})");
}
catch (MultiplayerException ex)
{
    Log($"Could not connect: {ex.Message} ({ex.Code ?? ex.CloseCode?.ToString()})");
    return 1;
}

Log("Type to chat in the lobby. Commands: /queue /cancel /status /leave /start /state <text> /profile /drop. Ctrl+C to exit.");
while (!stopped.Task.IsCompleted)
{
    var readTask = Task.Run(Console.ReadLine);
    if (await Task.WhenAny(readTask, stopped.Task) == stopped.Task) break;
    var line = readTask.Result;
    if (string.IsNullOrEmpty(line)) break;
    try
    {
        if (line == "/queue") Log($"Waiting for a match (ticket {await client.JoinQueueAsync()})");
        else if (line == "/cancel") { await client.CancelQueueAsync(); Log("Left the queue"); }
        else if (line == "/status") Log((await client.GetQueueStatusAsync()).ToString());
        else if (line == "/leave") { await client.LeaveLobbyAsync(); Log("Left the lobby"); }
        else if (line == "/start") await client.StartLobbyAsync();
        else if (line.StartsWith("/state ")) await client.SendStateAsync(new { text = line[7..] });
        else if (line == "/profile") Log((await client.GetProfileAsync()).Data.ToString());
        else if (line == "/drop") { Log("Dropping connection"); client.DropConnection(); }
        else await client.SendAsync(new ChatMessage("chat", line));
    }
    catch (MultiplayerException ex) { Log($"Failed: {ex.Message}"); }
}

await client.DisconnectAsync();
return 0;

string Name(string memberId)
{
    return client.Lobby?.Members.FirstOrDefault(m => m.MemberId == memberId)?.DisplayName ?? memberId;
}

static void Log(string text)
{
    Console.WriteLine($"{DateTime.Now:HH:mm:ss} {text}");
}

record ChatMessage(string Type, string Text);
