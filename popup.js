const email = document.querySelector("#email");
const password = document.querySelector("#password");
const templates = document.querySelector("#templates");
const enabled = document.querySelector("#enabled");
const pill = document.querySelector("#pill");
const status = document.querySelector("#status");
const log = document.querySelector("#log");

function when(iso) {
  if (!iso) return "ещё не запускалось";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("ru-RU", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
}

function paint(state) {
  email.value = state.email || "";
  password.value = state.password || "";
  templates.value = state.templates || "";
  enabled.checked = Boolean(state.enabled);
  pill.textContent = state.enabled ? "вкл" : "выкл";
  pill.className = state.enabled ? "on" : "";
  const names = (state.profileNames || []).slice(0, 6).join(", ");
  status.textContent = [
    state.lastError ? `Ошибка: ${state.lastError}` : `Последний проход: ${when(state.lastRun)}`,
    `анкет ${state.profiles || 0}`,
    `в списке было ${state.lastFound || 0}`,
    `отписано всего ${state.sentCount || 0}`,
    names ? `профили: ${names}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  log.replaceChildren(
    ...(state.log || []).slice(0, 8).map((row) => {
      const item = document.createElement("li");
      item.textContent = `${when(row.at)} ${row.text}`;
      return item;
    }),
  );
}

async function load() {
  const state = await chrome.runtime.sendMessage({ type: "status" });
  paint(state);
}

document.querySelector("#save").addEventListener("click", async () => {
  status.textContent = "Сохраняю…";
  const result = await chrome.runtime.sendMessage({
    type: "save",
    email: email.value,
    password: password.value,
    templates: templates.value,
    enabled: enabled.checked,
  });
  if (!result?.ok && result?.error) status.textContent = result.error;
  await load();
});

document.querySelector("#once").addEventListener("click", async () => {
  status.textContent = "Проверяю лимиты…";
  const result = await chrome.runtime.sendMessage({ type: "run" });
  if (!result?.ok && result?.error) status.textContent = result.error;
  await load();
});

load();
