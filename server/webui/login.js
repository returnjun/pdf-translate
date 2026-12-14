const form = document.getElementById("login-form");
const submit = form.querySelector("button[type=submit]");
const guest = document.getElementById("guest");
const error = document.getElementById("error");

async function enterLibrary(asGuest) {
  if (submit.disabled) return;
  submit.disabled = guest.disabled = true;
  error.hidden = true;
  try {
    const response = await fetch(asGuest ? "/api/guest" : form.action, {
      method: "POST",
      headers: {"Content-Type": "application/json", Accept: "application/json"},
      body: JSON.stringify(asGuest ? {} : {username: form.elements.username.value, password: form.elements.password.value}),
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!response.ok) {
      const result = await response.json();
      error.textContent = result.error || "登录失败，请重试。";
      error.hidden = false;
      if (!asGuest) form.elements.password.select();
      return;
    }
    form.elements.password.value = "";
    try { localStorage.setItem("pdf-translate.login", String(Date.now())); } catch { /* Storage is optional. */ }
    // A fragment stays on this origin and preserves a link into a document.
    location.replace("/" + location.hash);
  } catch {
    error.textContent = "暂时无法连接文库，请稍后重试。";
    error.hidden = false;
  } finally {
    submit.disabled = guest.disabled = false;
  }
}

form.addEventListener("submit", event => {
  event.preventDefault();
  enterLibrary(false);
});
guest.addEventListener("click", () => enterLibrary(true));
