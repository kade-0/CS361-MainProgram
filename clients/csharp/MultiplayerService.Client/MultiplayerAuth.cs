using System.Net.Http.Json;
using System.Text.Json;

namespace MultiplayerService.Client;

// player sign up and login, through the multiplayer service's website
public sealed class MultiplayerAuth : IDisposable
{
    static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    readonly HttpClient http;

    // baseUrl is the website address, like http://localhost:3000
    public MultiplayerAuth(string baseUrl)
    {
        http = new HttpClient { BaseAddress = new Uri(baseUrl.TrimEnd('/') + "/"), Timeout = TimeSpan.FromSeconds(15) };
    }

    // finds the website address from a game's connect endpoint, like http://localhost:3000/api/play/g_8f3a21
    public static MultiplayerAuth FromEndpoint(string endpoint)
    {
        var uri = new Uri(endpoint);
        var scheme = uri.Scheme is "https" or "wss" ? "https" : "http";
        return new MultiplayerAuth($"{scheme}://{uri.Authority}");
    }

    // creates an account; the player must open the emailed link before they can log in
    // returns the server's message to show the player
    public async Task<string> RegisterAsync(string email, string password, string displayName, CancellationToken token = default)
    {
        var body = await PostAsync("api/players/register", new { email, password, displayName }, token);
        return body.GetProperty("message").GetString() ?? "";
    }

    // sends a new verification email
    public async Task<string> ResendVerificationAsync(string email, CancellationToken token = default)
    {
        var body = await PostAsync("api/verify-email/resend", new { email }, token);
        return body.GetProperty("message").GetString() ?? "";
    }

    // logs in and returns the token to pass to MultiplayerClient
    public async Task<PlayerSession> LoginAsync(string email, string password, CancellationToken token = default)
    {
        var body = await PostAsync("api/players/login", new { email, password }, token);
        var player = body.GetProperty("player");
        return new PlayerSession(
            body.GetProperty("accessToken").GetString()!,
            body.GetProperty("expiresAt").GetDateTimeOffset(),
            player.GetProperty("id").GetString()!,
            player.GetProperty("displayName").GetString()!);
    }

    public async Task LogoutAsync(string accessToken, CancellationToken token = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "api/players/logout");
        request.Headers.Authorization = new("Bearer", accessToken);
        using var response = await http.SendAsync(request, token);
        if (!response.IsSuccessStatusCode) throw await ErrorAsync(response, token);
    }

    async Task<JsonElement> PostAsync(string path, object payload, CancellationToken token)
    {
        using var response = await http.PostAsJsonAsync(path, payload, JsonOptions, token);
        if (!response.IsSuccessStatusCode) throw await ErrorAsync(response, token);
        return await response.Content.ReadFromJsonAsync<JsonElement>(JsonOptions, token);
    }

    static async Task<MultiplayerAuthException> ErrorAsync(HttpResponseMessage response, CancellationToken token)
    {
        var status = (int)response.StatusCode;
        try
        {
            var body = await response.Content.ReadFromJsonAsync<JsonElement>(JsonOptions, token);
            var message = body.TryGetProperty("error", out var e) ? e.GetString() : null;
            var code = body.TryGetProperty("code", out var c) ? c.GetString() : null;
            var fields = new Dictionary<string, string>();
            if (body.TryGetProperty("fields", out var f) && f.ValueKind == JsonValueKind.Object)
            {
                foreach (var field in f.EnumerateObject()) fields[field.Name] = field.Value.GetString() ?? "";
            }
            return new MultiplayerAuthException(message ?? $"Request failed ({status}).", status, code, fields);
        }
        catch (JsonException)
        {
            return new MultiplayerAuthException($"Request failed ({status}).", status, null, null);
        }
    }

    public void Dispose() => http.Dispose();
}
