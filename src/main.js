import Anthropic from "@anthropic-ai/sdk";

// ---------- settings ----------
const MODELS = {
  "claude-opus-5-5": { label: "Opus 5.5 (smartest)", inPrice: 4, outPrice: 20, fallback: true },
  "claude-sonnet-5-5": { label: "Sonnet 5.5 (cheaper)", inPrice: 2, outPrice: 10, fallback: true },
  "claude-haiku-5-5": { label: "Haiku 5.5 (cheapest)", inPrice: 0.1, outPrice: 0.5, fallback: false },
};
const store = {
  get(k, d) { try { const v = localStorage.getItem("mh." + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("mh." + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem("mh." + k); } catch {} },
};
const settings = Object.assign(
  { model: "claude-opus-5-5", pauseSec: 3, gapSec: 20, sensitivity: 2 },
  store.get("settings", {})
);

// ---------- state ----------
let apiKey = store.get("key", "");
let notes = store.get("notes", { question: "", work: "" });
let questionShot = null; // dataURL of the last view where the question was visible (kept in memory only)
let stream = null, video = null, tickTimer = null, wakeLock = null;
let prevSmall = null, lastCheckedSmall = null;
let lastChange = 0, lastCheck = 0, dirty = false, busy = false;
let dismissed = new Set(store.get("dismissed", []));
let cooldownUntil = 0;
let pending = null; // current issue offered to the user
let hintLevel = 0;
let spend = store.get("spend", { checks: 0, usd: 0 });

const $ = (id) => document.getElementById(id);

// ---------- UI helpers ----------
function show(id, on) { $(id).hidden = !on; }
function setStatus(text, tone = "") {
  $("status").textContent = text;
  $("status").dataset.tone = tone;
}
function renderNotes() {
  $("memQuestion").textContent = notes.question || "Not seen yet. Show me the question once.";
  $("memWork").textContent = notes.work || "Nothing yet.";
}
function renderSpend() {
  $("spend").textContent = spend.checks + " checks · about $" + spend.usd.toFixed(2);
}
function renderSetup() {
  show("setup", !apiKey);
  show("main", !!apiKey);
  $("model").value = settings.model;
  $("pauseSec").value = settings.pauseSec;
  $("gapSec").value = settings.gapSec;
  $("sound").checked = settings.sound !== false;
}

// ---------- capture ----------
let audioCtx = null;
function chime() {
  try {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    [660, 880].forEach((f, i) => {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = f; o.type = "sine";
      g.gain.setValueAtTime(0.0001, t + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.25, t + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.18 + 0.35);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + i * 0.18); o.stop(t + i * 0.18 + 0.4);
    });
  } catch {}
}
async function start() {
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch {}
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    setStatus("This browser can't share the screen. Use Safari on iPadOS 27 or later.", "bad");
    return;
  }
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
  } catch (e) {
    setStatus("Screen sharing was not allowed (" + (e && e.name ? e.name : "error") + ").", "bad");
    return;
  }
  video = $("preview");
  video.srcObject = stream;
  try { await video.play(); } catch {}
  stream.getVideoTracks()[0].addEventListener("ended", stop);
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  prevSmall = null; lastChange = performance.now(); dirty = true;
  tickTimer = setInterval(tick, 500);
  show("startBtn", false); show("stopBtn", true);
  setStatus("Watching. I'll take a look when you pause writing.", "ok");
}
function stop() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null; clearInterval(tickTimer); tickTimer = null;
  try { wakeLock?.release(); } catch {}
  show("startBtn", true); show("stopBtn", false);
  setStatus("Stopped.", "");
}

// tiny grayscale fingerprint of the screen, for change detection
const small = document.createElement("canvas");
small.width = 96; small.height = 72;
const sctx = small.getContext("2d", { willReadFrequently: true });
function fingerprint() {
  if (!video || !video.videoWidth) return null;
  sctx.drawImage(video, 0, 0, small.width, small.height);
  const d = sctx.getImageData(0, 0, small.width, small.height).data;
  const g = new Uint8Array(small.width * small.height);
  for (let i = 0, j = 0; i < d.length; i += 4, j++) g[j] = (d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10;
  return g;
}
function diff(a, b) {
  if (!a || !b) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

function tick() {
  const f = fingerprint();
  if (!f) return;
  const now = performance.now();
  if (diff(f, prevSmall) > settings.sensitivity * 0.5) { lastChange = now; dirty = true; }
  prevSmall = f;
  const paused = now - lastChange > settings.pauseSec * 1000;
  const gapOk = now - lastCheck > settings.gapSec * 1000;
  if (dirty && paused && gapOk && !busy && now > cooldownUntil && !pending) {
    if (diff(f, lastCheckedSmall) < settings.sensitivity) { dirty = false; return; }
    dirty = false;
    lastCheckedSmall = f;
    check();
  }
}

function grabJpeg(maxSide = 1280) {
  const w = video.videoWidth, h = video.videoHeight;
  const k = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext("2d").drawImage(video, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.8);
}

// ---------- Claude ----------
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["question_visible", "question", "work", "status", "issue_key", "teaser", "hints"],
  properties: {
    question_visible: { type: "boolean" },
    question: { type: "string" },
    work: { type: "string" },
    status: { type: "string", enum: ["ok", "hint", "warning", "need_question", "no_math"] },
    issue_key: { type: "string" },
    teaser: { type: "string" },
    hints: { type: "array", items: { type: "string" } },
  },
};

const SYSTEM = `You are a patient math tutor quietly watching a student's iPad screen while they work a problem by hand in a notes app such as Goodnotes.

The student often zooms in, so one screenshot rarely shows the whole page. You are given NOTES from earlier views (the problem as last seen, and the work so far) and sometimes an EARLIER VIEW image where the problem was visible. Combine them with the CURRENT VIEW to understand where the student is. A narrow panel titled "Math Hint Helper" may appear on one side of the screen: that is this helper, ignore it.

Return JSON only:
- question_visible: true if the problem statement is readable in the CURRENT VIEW.
- question: the full problem as best you know it (from the current view or notes). Empty string if never seen. If the student has clearly started a different problem, replace it.
- work: the student's written steps so far, merged from the notes and the current view, one step per line, at most 15 lines. Use plain-text math (x², √, ½, ≠, ≤).
- status:
  - "warning": a definite mistake in the written work (arithmetic, algebra, sign, units, misread problem).
  - "hint": no mistake, but the student seems stuck or is clearly heading down a path that will not work.
  - "ok": the work so far is correct or it is too early to judge. Prefer "ok" when unsure; the student does not want to be nagged.
  - "need_question": you cannot judge the work because the problem has never been visible.
  - "no_math": the screen is not showing math work.
- issue_key: a short stable label for the issue (e.g. "sign error line 3"), the same wording if you see the same issue again. Empty if status is ok.
- teaser: one short sentence that says WHERE something needs attention without giving anything away, e.g. "Take another look at your third line." Empty if status is ok.
- hints: exactly three strings when status is hint or warning, each under 40 words: 1) a gentle nudge or question, 2) a more specific hint about the method, 3) the exact error and how to fix it, without finishing the whole problem. Empty array otherwise.`;

function client() {
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
}

async function check() {
  busy = true;
  setStatus("Looking at your work…", "busy");
  const current = grabJpeg();
  const content = [];
  if (questionShot && questionShot !== current) {
    content.push({ type: "text", text: "EARLIER VIEW (where the problem was visible):" });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: questionShot.split(",")[1] } });
  }
  content.push({ type: "text", text: "NOTES from earlier views:\nProblem: " + (notes.question || "(not seen yet)") + "\nWork so far:\n" + (notes.work || "(none)") });
  content.push({ type: "text", text: "CURRENT VIEW:" });
  content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: current.split(",")[1] } });

  const m = MODELS[settings.model] || MODELS["claude-opus-5-5"];
  const params = {
    model: settings.model,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    messages: [{ role: "user", content }],
  };
  if (m.fallback) { params.betas = ["server-side-fallback-2026-07-01"]; params.fallbacks = "default"; }

  try {
    const res = await client().beta.messages.create(params);
    const u = res.usage || {};
    spend.checks++;
    spend.usd += ((u.input_tokens || 0) * m.inPrice + (u.output_tokens || 0) * m.outPrice) / 1e6;
    store.set("spend", spend); renderSpend();
    if (res.stop_reason === "refusal") { setStatus("Claude couldn't check this view. I'll try again later.", "bad"); return; }
    const textBlock = (res.content || []).find((b) => b.type === "text");
    if (!textBlock) throw new Error("No answer came back.");
    handle(JSON.parse(textBlock.text), current);
  } catch (e) {
    const status = e && e.status;
    if (status === 401) setStatus("Your API key was not accepted. Open Settings and paste it again.", "bad");
    else if (status === 429) { setStatus("Too many checks at once. Waiting a minute.", "bad"); cooldownUntil = performance.now() + 60000; }
    else if (status === 400 && /credit/i.test(String(e.message))) setStatus("Your Anthropic account is out of credit.", "bad");
    else setStatus("Couldn't reach Claude (" + (e && e.message ? e.message : "error") + "). I'll retry on your next pause.", "bad");
  } finally {
    lastCheck = performance.now();
    busy = false;
  }
}

function handle(r, currentShot) {
  if (r.question) notes.question = r.question;
  if (r.work) notes.work = r.work;
  if (r.question_visible) questionShot = currentShot;
  store.set("notes", notes); renderNotes();

  if ((r.status === "hint" || r.status === "warning") && r.hints && r.hints.length) {
    const key = (r.issue_key || r.teaser || "").toLowerCase().trim();
    if (dismissed.has(key)) { setStatus("Watching.", "ok"); return; }
    pending = { key, kind: r.status, teaser: r.teaser, hints: r.hints.slice(0, 3) };
    offer();
  } else if (r.status === "need_question") {
    setStatus("Zoom out once so I can see the question.", "busy");
  } else if (r.status === "no_math") {
    setStatus("Watching. I don't see math on screen right now.", "ok");
  } else {
    setStatus("Looks good so far. Keep going.", "ok");
  }
}

// ---------- pop-up ----------
function offer() {
  hintLevel = 0;
  $("askTitle").textContent = pending.kind === "warning" ? "I think I spotted a mistake." : "Looks like you might be stuck.";
  $("askTeaser").textContent = pending.teaser || "";
  show("ask", true); show("askButtons", true); show("hintBox", false);
  setStatus("I have a hint ready if you want it.", "busy");
  if (settings.sound !== false) chime();
}
function showHint() {
  $("hintLabel").textContent = ["Hint 1 of 3: a nudge", "Hint 2 of 3: the method", "Hint 3 of 3: the fix"][hintLevel];
  $("hintText").textContent = pending.hints[hintLevel] || "";
  show("askButtons", false); show("hintBox", true);
  $("moreBtn").hidden = hintLevel >= pending.hints.length - 1;
}
function closeOffer(remember) {
  if (pending && remember) { dismissed.add(pending.key); store.set("dismissed", [...dismissed].slice(-50)); }
  pending = null; show("ask", false);
  cooldownUntil = performance.now() + 45000;
  setStatus(stream ? "Watching." : "Stopped.", stream ? "ok" : "");
}

// ---------- wiring ----------
$("saveKey").addEventListener("click", () => {
  const k = $("keyInput").value.trim();
  if (!k.startsWith("sk-ant-")) { $("keyMsg").textContent = "That doesn't look like an Anthropic API key (it starts with sk-ant-)."; return; }
  apiKey = k; store.set("key", k); $("keyInput").value = ""; renderSetup();
});
$("startBtn").addEventListener("click", start);
$("stopBtn").addEventListener("click", stop);
$("yesBtn").addEventListener("click", showHint);
$("noBtn").addEventListener("click", () => closeOffer(false));
$("moreBtn").addEventListener("click", () => { hintLevel++; showHint(); });
$("gotBtn").addEventListener("click", () => closeOffer(true));
$("checkNow").addEventListener("click", () => { if (stream && !busy) { lastCheckedSmall = fingerprint(); check(); } });
$("newProblem").addEventListener("click", () => {
  notes = { question: "", work: "" }; questionShot = null; dismissed.clear();
  store.set("notes", notes); store.set("dismissed", []); renderNotes();
  setStatus("Memory cleared. Show me the new question.", "ok");
});
$("sound").addEventListener("change", (e) => { settings.sound = e.target.checked; store.set("settings", settings); });
$("model").addEventListener("change", (e) => { settings.model = e.target.value; store.set("settings", settings); });
$("pauseSec").addEventListener("change", (e) => { settings.pauseSec = Math.max(1, +e.target.value || 3); store.set("settings", settings); });
$("gapSec").addEventListener("change", (e) => { settings.gapSec = Math.max(5, +e.target.value || 20); store.set("settings", settings); });
$("forgetKey").addEventListener("click", () => { apiKey = ""; store.del("key"); stop(); renderSetup(); });
$("resetSpend").addEventListener("click", () => { spend = { checks: 0, usd: 0 }; store.set("spend", spend); renderSpend(); });

for (const [id, m] of Object.entries(MODELS)) {
  const o = document.createElement("option"); o.value = id; o.textContent = m.label; $("model").appendChild(o);
}
renderSetup(); renderNotes(); renderSpend();
if (!navigator.mediaDevices?.getDisplayMedia) setStatus("This browser can't share the screen. Use Safari on iPadOS 27 or later.", "bad");
