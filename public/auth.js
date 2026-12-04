function setupShowPassword() {
  const show = document.getElementById("show");
  if (!show) return;
  show.addEventListener("change", e => {
    document.querySelectorAll(".password").forEach(input => input.type = e.target.checked ? "text" : "password");
  });
}

// error text plus any per-field messages from the account service

function errorText(data) {
  return [data.error, ...Object.values(data.fields || {})].filter(Boolean).join("\n");
}

function showError(message) {
  const box = document.getElementById("error");
  box.textContent = message;
  box.hidden = !message;
}

function showNotice(message) {
  const box = document.getElementById("notice");
  box.textContent = message;
  box.hidden = !message;
}

async function postJson(endpoint, body) {
  const res = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: "Something went wrong. Try again." }));
  return { ok: res.ok, data };
}

// helper function for html setup; onDone runs on success when the response has no redirect

function setupForm(endpoint, fields, { form = document.querySelector("form"), extra = () => ({}), onDone, onError } = {}) {
  form.addEventListener("submit", async e => {
    e.preventDefault();
    showError("");
    showNotice("");
    const body = extra();
    fields.forEach(f => body[f] = document.getElementById(f).value);
    const { ok, data } = await postJson(endpoint, body);
    if (!ok) {
      showError(errorText(data));
      if (onError) onError(data);
      return;
    }
    if (data.redirect) return window.location.href = data.redirect;
    showNotice(data.message);
    if (onDone) onDone(data);
  });
}

function hashToken() {
  return new URLSearchParams(location.hash.slice(1)).get("token");
}

setupShowPassword();
if (new URLSearchParams(location.search).has("expired")) showError("Your session has expired. Log in again to continue.");
