const API = "https://api.helper-app.com/";
const ALARM = "new-limits-tick";
const PERIOD = 1;

let running = false;

function norm(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function stampOf(row) {
  const last = row?.lastMessage || {};
  return String(last.id || last.createdAt || row?.lastAt || "open");
}

function keyOf(row) {
  return `${row.tuId}:${row.ruId}:${stampOf(row)}`;
}

function isBlocked(row) {
  return Boolean(row?.flags?.blocked || row?.blocked);
}

function templatesOf(raw) {
  return String(raw || "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function errorOf(json) {
  return (
    json?.error?.message ||
    json?.errors?.[0]?.message ||
    json?.results?.find((row) => row?.error)?.error?.message ||
    ""
  );
}

function codeOf(json) {
  return json?.error?.code ?? json?.errors?.[0]?.code ?? json?.results?.find((row) => row?.error)?.error?.code ?? null;
}

function dataOf(json) {
  const results = json?.results ?? [];
  if (results.length <= 1) return results[0]?.data ?? null;
  return results.map((row) => row?.data ?? null);
}

async function readState() {
  return chrome.storage.local.get({
    email: "",
    password: "",
    templates: "",
    enabled: false,
    access: "",
    refresh: "",
    tus: [],
    sentKeys: [],
    cursor: 0,
    log: [],
    sentCount: 0,
    lastRun: "",
    lastError: "",
    lastFound: 0,
  });
}

async function patch(values) {
  await chrome.storage.local.set(values);
}

async function remember(state, line) {
  const log = [{ at: new Date().toISOString(), text: line }, ...(state.log || [])].slice(0, 40);
  state.log = log;
  await patch({ log });
}

async function setCookies(access, refresh) {
  const base = { url: "https://api.helper-app.com/", path: "/", secure: true, sameSite: "no_restriction" };
  await chrome.cookies.set({ ...base, name: "accessToken", value: access });
  await chrome.cookies.set({ ...base, name: "refreshToken", value: refresh });
}

async function api(op, items) {
  const response = await fetch(`${API}${op}`, {
    method: "POST",
    credentials: "include",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Requested-By": "chat-v3",
    },
    body: JSON.stringify({ items }),
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
}

function expired(round) {
  return round.status === 401 || codeOf(round.json) === 1001;
}

async function login(state) {
  const email = norm(state.email);
  const password = String(state.password || "");
  if (!email || !password) throw new Error("Нет почты или пароля");
  const round = await api("v1/auth/login", [{ email, password }]);
  const data = round.json?.results?.[0]?.data;
  if (round.status >= 400 || errorOf(round.json) || !data?.accessToken) {
    throw new Error(errorOf(round.json) || "Неверный email или пароль");
  }
  state.access = data.accessToken;
  state.refresh = data.refreshToken || state.refresh;
  const tus = Array.isArray(data.tus) ? data.tus : [];
  state.tus = tus
    .map((row) => ({ tuId: Number(row.tuId), name: String(row.name || row.alias || "Анкета") }))
    .filter((row) => Number.isFinite(row.tuId));
  await setCookies(state.access, state.refresh);
  await patch({ access: state.access, refresh: state.refresh, tus: state.tus });
}

async function refresh(state) {
  if (!state.refresh) return false;
  await setCookies(state.access, state.refresh);
  const round = await api("v1/auth/refresh", [{}]);
  const data = round.json?.results?.[0]?.data;
  if (round.status >= 400 || !data?.accessToken) return false;
  state.access = data.accessToken;
  state.refresh = data.refreshToken || state.refresh;
  await setCookies(state.access, state.refresh);
  await patch({ access: state.access, refresh: state.refresh });
  return true;
}

async function keepSession(state) {
  await setCookies(state.access, state.refresh);
  let ping = await api("v1/auth/prolong", [{}]);
  if (expired(ping)) {
    const ok = await refresh(state);
    if (!ok) {
      await login(state);
      return;
    }
    ping = await api("v1/auth/prolong", [{}]);
  }
  if (expired(ping)) {
    await login(state);
    return;
  }
  const held = (state.tus || []).map((tu) => tu.tuId);
  const sync = await api("v1/auth/sync-tus", [{ heldTuIds: held }]);
  const data = sync.json?.results?.[0]?.data || {};
  const removed = new Set((data.removed || []).map((id) => Number(id)));
  const added = (data.added || [])
    .map((row) => ({ tuId: Number(row.tuId), name: String(row.name || row.alias || "Анкета") }))
    .filter((row) => Number.isFinite(row.tuId));
  const addedIds = new Set(added.map((tu) => tu.tuId));
  const kept = (state.tus || []).filter((tu) => !removed.has(tu.tuId) && !addedIds.has(tu.tuId));
  state.tus = [...kept, ...added];
  await patch({ tus: state.tus });
  if (state.tus.length) {
    await api(
      "v1/tu/heartbeat",
      state.tus.map((tu) => ({ tuId: tu.tuId })),
    ).catch(() => undefined);
  }
}

async function listNewLimits(state) {
  const tuIds = (state.tus || []).map((tu) => tu.tuId);
  if (!tuIds.length) return [];
  const rows = [];
  let cursor;
  for (let page = 0; page < 40; page += 1) {
    const round = await api("v1/communication/list", [
      { tuIds, filter: "newLimits", channels: ["chat"], ...(cursor ? { cursor } : {}) },
    ]);
    if (expired(round)) throw new Error("Сессия истекла");
    if (round.status >= 400 || errorOf(round.json)) throw new Error(errorOf(round.json) || "Список лимитов не открылся");
    const data = dataOf(round.json) || {};
    const items = data.items || [];
    rows.push(...items);
    if (!data.nextCursor || !items.length) break;
    cursor = data.nextCursor;
  }
  const seen = new Set();
  const unique = [];
  for (const row of rows) {
    if (!row?.tuId || !row?.ruId) continue;
    if (row.channel && row.channel !== "chat") continue;
    if (isBlocked(row) || row.left === 0) continue;
    const key = keyOf(row);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

async function sendOne(row, text) {
  const round = await api("v1/chat/send", [
    { tuId: Number(row.tuId), ruId: Number(row.ruId), kind: "text", text },
  ]);
  const error = errorOf(round.json);
  if (round.status >= 400 || error || round.json?.results?.[0]?.data == null) {
    const fail = new Error(error || `HTTP ${round.status}`);
    fail.limited = /limit/i.test(error);
    fail.banned = /prohibited|moderation|stop word/i.test(error);
    throw fail;
  }
}

async function tick() {
  if (running) return { ok: true, skipped: "already" };
  running = true;
  const state = await readState();
  try {
    if (!state.enabled) return { ok: true, skipped: "off" };
    const texts = templatesOf(state.templates);
    if (!texts.length) throw new Error("Нет текста. Впиши хотя бы одну заготовку.");
    if (!state.access) await login(state);
    try {
      await keepSession(state);
    } catch {
      await login(state);
      await keepSession(state);
    }
    const rows = await listNewLimits(state);
    const sent = new Set(state.sentKeys || []);
    let cursor = Number(state.cursor) || 0;
    let made = 0;
    for (const row of rows) {
      const key = keyOf(row);
      if (sent.has(key)) continue;
      const text = texts[cursor % texts.length];
      cursor += 1;
      try {
        await sendOne(row, text);
      } catch (error) {
        if (error.banned && texts.length > 1) {
          try {
            const next = texts[cursor % texts.length];
            cursor += 1;
            await sendOne(row, next);
          } catch (again) {
            await remember(state, `${row.ruId}: ${again.message}`);
            continue;
          }
        } else {
          await remember(state, `${row.ruId}: ${error.message}`);
          continue;
        }
      }
      sent.add(key);
      made += 1;
      const tu = (state.tus || []).find((item) => item.tuId === Number(row.tuId));
      await remember(state, `${tu?.name || row.tuId} → ${row.ruId}`);
      await patch({
        sentKeys: [...sent].slice(-4000),
        cursor,
        sentCount: Number(state.sentCount || 0) + made,
      });
      await new Promise((resolve) => setTimeout(resolve, 220));
    }
    const sentKeys = [...sent].slice(-4000);
    const sentCount = Number(state.sentCount || 0) + made;
    await patch({
      sentKeys,
      cursor,
      sentCount,
      lastRun: new Date().toISOString(),
      lastError: "",
      lastFound: rows.length,
    });
    return { ok: true, found: rows.length, sent: made, profiles: state.tus.length };
  } catch (error) {
    await patch({ lastRun: new Date().toISOString(), lastError: error.message || "Сбой" });
    return { ok: false, error: error.message };
  } finally {
    running = false;
  }
}

async function ensureAlarm() {
  const { enabled } = await chrome.storage.local.get({ enabled: false });
  if (!enabled) {
    await chrome.alarms.clear(ALARM);
    return;
  }
  const existing = await chrome.alarms.get(ALARM);
  if (!existing) await chrome.alarms.create(ALARM, { periodInMinutes: PERIOD, delayInMinutes: PERIOD });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void tick();
});

chrome.runtime.onInstalled.addListener(() => void ensureAlarm());
chrome.runtime.onStartup.addListener(() => void ensureAlarm());

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "save") {
    chrome.storage.local
      .set({
        email: norm(message.email),
        password: String(message.password || ""),
        templates: String(message.templates || ""),
        enabled: Boolean(message.enabled),
        access: "",
        refresh: "",
      })
      .then(() => ensureAlarm())
      .then(() => (message.enabled ? tick() : { ok: true, skipped: "off" }))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "run") {
    tick()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "status") {
    readState().then((state) =>
      sendResponse({
        email: state.email,
        password: state.password,
        templates: state.templates,
        enabled: state.enabled,
        profiles: (state.tus || []).length,
        profileNames: (state.tus || []).map((tu) => tu.name),
        sentCount: state.sentCount || 0,
        lastRun: state.lastRun || "",
        lastError: state.lastError || "",
        lastFound: state.lastFound || 0,
        log: state.log || [],
      }),
    );
    return true;
  }
  return false;
});

void ensureAlarm();
