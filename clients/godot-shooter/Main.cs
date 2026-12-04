using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Threading.Tasks;
using Godot;
using MultiplayerService.Client;

namespace GodotShooter;

public partial class Main : Node3D
{
    const string SettingsPath = "user://settings.cfg";
    const double StateInterval = 1.0 / 15;
    static readonly Color OtherBall = new(1f, 0.45f, 0.1f);

    [Export] public PackedScene? RemotePlayerScene;
    [Export] public PackedScene? BallScene;

    readonly ConcurrentQueue<Action> mainThread = new();
    readonly Dictionary<string, RemotePlayer> remotes = new();
    Player player = null!;
    MultiplayerClient? client;
    Control menu = null!;
    Label status = null!;
    Label hud = null!;
    Label feed = null!;
    LineEdit emailField = null!, passwordField = null!, nameField = null!;
    int score;
    double stateTimer;
    double feedTimer;
    bool online;

    public override void _Ready()
    {
        // the editor drops these if it saves the scene before a build, so fall back to the files
        RemotePlayerScene ??= GD.Load<PackedScene>("res://RemotePlayer.tscn");
        BallScene ??= GD.Load<PackedScene>("res://Ball.tscn");
        player = GetNode<Player>("Player");
        menu = GetNode<Control>("%Menu");
        status = GetNode<Label>("%Status");
        hud = GetNode<Label>("%Hud");
        feed = GetNode<Label>("%Feed");
        emailField = GetNode<LineEdit>("%Email");
        passwordField = GetNode<LineEdit>("%Password");
        nameField = GetNode<LineEdit>("%DisplayName");
        player.Shot += OnShot;
        player.Died += OnDied;
        LoadSettings();
    }

    public override void _Process(double delta)
    {
        while (mainThread.TryDequeue(out var action)) action();
        feedTimer -= delta;
        if (feedTimer <= 0) feed.Text = "";
        hud.Text = $"Health {player.Health}   Score {score}\n{(online ? status.Text : "Offline")}";
        stateTimer -= delta;
        if (stateTimer > 0 || client?.Lobby == null || client.State != ConnectionState.Connected) return;
        stateTimer = StateInterval;
        var p = player.GlobalPosition;
        Send(c => c.SendStateAsync(new { x = p.X, y = p.Y, z = p.Z, yaw = player.Yaw, health = player.Health }));
    }

    public override void _ExitTree()
    {
        var leaving = client;
        if (leaving != null) Task.Run(() => leaving.DisposeAsync().AsTask()).Wait(1000);
    }

    // settings, all but the password, so testing doesn't mean retyping

    void LoadSettings()
    {
        var config = new ConfigFile();
        if (config.Load(SettingsPath) != Error.Ok) return;
        emailField.Text = (string)config.GetValue("net", "email", "");
        nameField.Text = (string)config.GetValue("net", "name", "");
    }

    void SaveSettings()
    {
        var config = new ConfigFile();
        config.SetValue("net", "email", emailField.Text.Trim());
        config.SetValue("net", "name", nameField.Text.Trim());
        config.Save(SettingsPath);
    }

    // menu buttons, connected in Main.tscn

    public void OnLoginPressed() => _ = Connect();

    public void OnRegisterPressed() => _ = Register();

    public void OnOfflinePressed()
    {
        online = false;
        StartPlaying();
    }

    void StartPlaying()
    {
        menu.Visible = false;
        player.InputEnabled = true;
        player.Respawn();
        Input.MouseMode = Input.MouseModeEnum.Captured;
    }

    void ShowMenu(string message)
    {
        status.Text = message;
        menu.Visible = true;
        player.InputEnabled = false;
        Input.MouseMode = Input.MouseModeEnum.Visible;
    }

    async Task Register()
    {
        SaveSettings();
        status.Text = "Registering...";
        try
        {
            using var auth = MultiplayerAuth.FromEndpoint(GameConfig.Endpoint);
            status.Text = await auth.RegisterAsync(emailField.Text.Trim(), passwordField.Text, nameField.Text.Trim());
        }
        catch (MultiplayerAuthException ex)
        {
            status.Text = string.Join("\n", new[] { ex.Message }.Concat(ex.Fields.Values));
        }
        catch (Exception ex) when (ex is HttpRequestException or UriFormatException or TaskCanceledException)
        {
            status.Text = $"Could not reach the server: {ex.Message}";
        }
    }

    async Task Connect()
    {
        SaveSettings();
        status.Text = "Logging in...";
        try
        {
            using var auth = MultiplayerAuth.FromEndpoint(GameConfig.Endpoint);
            var session = await auth.LoginAsync(emailField.Text.Trim(), passwordField.Text);
            status.Text = "Connecting...";
            if (client != null) await client.DisposeAsync();
            client = new MultiplayerClient(GameConfig.Endpoint, GameConfig.ApiKey, session.AccessToken);
            Hook(client);
            await client.ConnectAsync();
            player.MemberId = client.MemberId!;
            online = true;
            StartPlaying();
            await JoinQueue();
        }
        catch (MultiplayerAuthException ex)
        {
            status.Text = ex.Message;
        }
        catch (MultiplayerException ex)
        {
            status.Text = $"{ex.Message} ({ex.Code})";
        }
        catch (Exception ex) when (ex is HttpRequestException or UriFormatException or TaskCanceledException)
        {
            status.Text = $"Could not reach the server: {ex.Message}";
        }
    }

    async Task JoinQueue()
    {
        if (client == null) return;
        try
        {
            await client.JoinQueueAsync();
            status.Text = "Waiting for other players...";
        }
        catch (MultiplayerException ex)
        {
            status.Text = $"Could not join the queue: {ex.Message}";
        }
    }

    void Requeue() => _ = JoinQueue();

    // fire and forget sends; a failed send only loses that one update
    void Send(Func<MultiplayerClient, Task> send)
    {
        var current = client;
        if (current == null) return;
        send(current).ContinueWith(t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
    }

    void Post(Action action) => mainThread.Enqueue(action);

    void Notify(string text)
    {
        feed.Text = text;
        feedTimer = 4;
    }

    // sdk events

    void Hook(MultiplayerClient c)
    {
        c.Matched += lobby => Post(() => OnMatched(lobby));
        c.MemberLeft += e => Post(() => RemoveRemote(e.MemberId, "left"));
        c.MemberConnectionLost += e => Post(() => { if (remotes.TryGetValue(e.MemberId, out var r)) r.SetConnected(false); });
        c.MemberReconnected += e => Post(() => { if (remotes.TryGetValue(e.MemberId, out var r)) r.SetConnected(true); });
        c.LobbyClosed += (_, reason) => Post(() => { ClearRemotes(); Notify($"Lobby closed ({reason})"); Requeue(); });
        c.QueueTimedOut += _ => Post(Requeue);
        c.QueueRemoved += (_, _) => Post(Requeue);
        c.StateReceived += (from, _, data) => Post(() => OnState(from, data));
        c.On<ShotMessage>("shoot", (from, m) => Post(() => SpawnBall(from, new Vector3(m.Ox, m.Oy, m.Oz), new Vector3(m.Dx, m.Dy, m.Dz), OtherBall)));
        c.On<DiedMessage>("died", (from, m) => Post(() => OnOtherDied(from, m.By)));
        c.Reconnecting += e => Post(() => status.Text = $"Reconnecting (attempt {e.Attempt})...");
        c.Connected += e => Post(() => { if (e.Resumed) status.Text = c.Lobby != null ? "Back in the lobby" : "Reconnected"; });
        c.Disconnected += e => Post(() =>
        {
            if (e.WillReconnect) return;
            ClearRemotes();
            online = false;
            ShowMenu($"Disconnected: {e.Reason} ({e.CloseCode})");
        });
    }

    void OnMatched(LobbyInfo lobby)
    {
        ClearRemotes();
        foreach (var member in lobby.Members)
        {
            if (member.MemberId == player.MemberId) continue;
            var remote = RemotePlayerScene!.Instantiate<RemotePlayer>();
            remote.Setup(member.MemberId, member.DisplayName);
            remotes[member.MemberId] = remote;
            AddChild(remote);
        }
        player.Respawn();
        status.Text = $"In a lobby with {remotes.Count} other player{(remotes.Count == 1 ? "" : "s")}";
        Notify("Match found!");
    }

    void OnState(string from, JsonElement data)
    {
        if (!remotes.TryGetValue(from, out var remote)) return;
        var position = new Vector3(data.GetProperty("x").GetSingle(), data.GetProperty("y").GetSingle(), data.GetProperty("z").GetSingle());
        remote.SetState(position, data.GetProperty("yaw").GetSingle(), data.GetProperty("health").GetInt32());
    }

    void RemoveRemote(string memberId, string why)
    {
        if (!remotes.Remove(memberId, out var remote)) return;
        remote.QueueFree();
        Notify($"A player {why}");
    }

    void ClearRemotes()
    {
        foreach (var remote in remotes.Values) remote.QueueFree();
        remotes.Clear();
    }

    // game events

    void OnShot(Vector3 origin, Vector3 direction)
    {
        SpawnBall(player.MemberId, origin, direction, null).AddCollisionExceptionWith(player);
        if (client?.Lobby == null) return;
        Send(c => c.SendAsync(new ShotMessage("shoot", origin.X, origin.Y, origin.Z, direction.X, direction.Y, direction.Z)));
    }

    Ball SpawnBall(string ownerId, Vector3 origin, Vector3 direction, Color? color)
    {
        var ball = BallScene!.Instantiate<Ball>();
        ball.Launch(ownerId, origin, direction, color);
        AddChild(ball);
        return ball;
    }

    void OnDied(string by)
    {
        Notify($"You were knocked out by {NameOf(by)}");
        if (client?.Lobby != null) Send(c => c.SendAsync(new DiedMessage("died", by)));
    }

    void OnOtherDied(string who, string by)
    {
        if (by == player.MemberId)
        {
            score++;
            Notify($"You knocked out {NameOf(who)}!");
        }
        else Notify($"{NameOf(who)} was knocked out by {NameOf(by)}");
    }

    string NameOf(string memberId)
    {
        if (memberId == player.MemberId) return "yourself";
        foreach (var member in client?.Lobby?.Members ?? (IReadOnlyList<LobbyMember>)Array.Empty<LobbyMember>())
        {
            if (member.MemberId == memberId) return member.DisplayName;
        }
        return "someone";
    }
}

record ShotMessage(string Type, float Ox, float Oy, float Oz, float Dx, float Dy, float Dz);
record DiedMessage(string Type, string By);
