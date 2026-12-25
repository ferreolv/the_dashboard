import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

// Import the deployable module directly, without a build step or cloud account.
const source = await readFile(new URL("./fefe-sync.js", import.meta.url), "utf8");
const { default: worker, DailyCoordinator, nextReminderAt, reminderDay, reminderMessage, pushEndpointOk } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
const date = new Date().toISOString().slice(0, 10);
const word = { term_en: "lucid", def_en: "clear", term_fr: "lucide", quiz: { options: ["clear", "dark"], answer: 0 } };
const philo = { theme: "Free will", question: "Can responsibility survive determinism?" };
const academic = { concept: "Opportunity cost", explain: "The value of the next best alternative.", bigPicture: "Choices allocate scarce resources.", quiz: [1, 2].map(i => ({ prompt: "Which option follows? " + i, options: ["A", "B"], answer: 0, explain: "A follows." })) };

class Storage {
  values = new Map();
  fault = null;
  async get(key) { this.fault?.("get", key); return structuredClone(this.values.get(key)); }
  async put(key, value) {
    this.fault?.("put", key, value);
    if (typeof key === "object") for (const [name, data] of Object.entries(key)) this.values.set(name, structuredClone(data));
    else this.values.set(key, structuredClone(value));
  }
  async deleteAll() { this.fault?.("deleteAll"); this.values.clear(); }
  alarm = null;
  async setAlarm(at) { this.alarm = at; }
  async getAlarm() { return this.alarm; }
  async deleteAlarm() { this.alarm = null; }
  async delete(key) { this.fault?.("delete", key); return this.values.delete(key); }
  async list({ prefix = "" } = {}) { this.fault?.("list", prefix); return new Map([...this.values].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => [key, structuredClone(value)])); }
}
class KV {
  values = new Map();
  async get(key, format) { const value = this.values.get(key) ?? null; return format === "json" && value ? JSON.parse(value) : value; }
  async put(key, value) { this.values.set(key, value); }
  async delete(key) { this.values.delete(key); }
}
function environment(tiles = ["word", "philo"]) {
  const env = { SYNC: new KV(), ANTHROPIC_API_KEY: "server-key" };
  env.SYNC.values.set("shared_config", JSON.stringify({ tiles }));
  env.SYNC.values.set("auth:session:test-token", "reader@example.test");
  env.SYNC.values.set("auth:user:reader@example.test", JSON.stringify({ email: "reader@example.test", salt: "legacy", hash: "unused-in-these-tests" }));
  const storage = new Map(), instances = new Map();
  env.DAILY_COORDINATOR = {
    idFromName: name => name,
    get(name) {
      if (!storage.has(name)) storage.set(name, new Storage());
      if (!instances.has(name)) instances.set(name, new DailyCoordinator({ storage: storage.get(name) }, env));
      return { fetch: (url, init) => instances.get(name).fetch(new Request(url, init)) };
    }
  };
  return { env, storage, restart: () => instances.clear(), instance: name => instances.get(name) };
}
function provider(handler = () => null) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    const body = JSON.parse(init.body), prompt = body.messages[0].content;
    const key = prompt.startsWith("One moderately") ? "word" : prompt.startsWith("Pick ONE deep") ? "philo" : "academic";
    calls.push(key);
    await new Promise(resolve => setTimeout(resolve, 5));
    const custom = handler(key, calls.filter(item => item === key).length);
    if (custom instanceof Response) return custom;
    return Response.json({ content: [{ type: "text", text: JSON.stringify(custom ?? { word, philo, academic }[key]) }] });
  };
  return calls;
}
async function request(env, path = "/shared", body, authenticated = false) {
  const headers = authenticated ? { Authorization: "Bearer test-token", "Content-Type": "application/json" } : { "Content-Type": "application/json" };
  const response = await worker.fetch(new Request("https://dashboard.test" + path + (path.includes("?") ? "&" : "?") + "date=" + date, { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
  return { code: response.status, data: await response.json(), headers: response.headers };
}

test("concurrent loads, reload, retry and former regenerate all reuse one committed result", async () => {
  const { env, restart } = environment(), calls = provider();
  const responses = await Promise.all(Array.from({ length: 6 }, () => request(env)));
  assert.equal(calls.length, 2);
  responses.forEach(({ data }) => { assert.deepEqual(data.content.word, word); assert.equal(data.status.philo.state, "ready"); });
  restart();
  await request(env, "/shared/retry", { keys: ["word", "philo"] });
  await request(env, "/shared/regenerate", {});
  assert.equal(calls.length, 2);
  const history = JSON.parse(await env.SYNC.get("shared_history"));
  assert.deepEqual(history.word, ["lucid"]);
  assert.deepEqual(history.philo, ["Free will"]);
});

test("independent tiles start together and a fast success commits while another tile is still loading", async () => {
  const { env, storage } = environment();
  env.DAILY_COORDINATOR.get("shared-daily-v1");
  const durable = storage.get("shared-daily-v1"), started = new Set();
  let releaseWord, releasePhilo, wordCommitted;
  const bothStarted = new Promise(resolve => { releaseWord = resolve; });
  const slowTile = new Promise(resolve => { releasePhilo = resolve; });
  const committed = new Promise(resolve => { wordCommitted = resolve; });
  durable.fault = (method, key) => {
    if (method === "put" && typeof key === "object" && key["day:" + date]?.content.word) wordCommitted();
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    const prompt = JSON.parse(init.body).messages[0].content;
    const key = prompt.startsWith("One moderately") ? "word" : "philo";
    started.add(key);
    if (started.size === 2) releaseWord();
    await bothStarted;
    if (key === "philo") await slowTile;
    return Response.json({ content: [{ type: "text", text: JSON.stringify({ word, philo }[key]) }] });
  };
  const loading = request(env);
  let deadline;
  try {
    await Promise.race([committed, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("A slow tile blocked the fast tile")), 1000); })]);
    assert.deepEqual([...started], ["word", "philo"]);
    const saved = durable.values.get("day:" + date);
    assert.deepEqual(saved.content.word, word);
    assert.equal(saved.content.philo, undefined);
    assert.equal(saved.status.philo.state, "processing");
  } finally { clearTimeout(deadline); releaseWord(); releasePhilo(); }
  const result = await loading;
  assert.deepEqual(result.data.content, { word, philo });
  assert.deepEqual(JSON.parse(await env.SYNC.get("shared_history")), { word: ["lucid"], philo: ["Free will"] });
  await request(env, "/shared/retry", { keys: ["word", "philo"] });
  assert.equal(started.size, 2);
});

test("a partial failure is visible and retry fills only the missing tile", async () => {
  const { env } = environment(), calls = provider((key, n) => key === "philo" && n === 1 ? { theme: "Incomplete" } : null);
  const first = await request(env);
  assert.equal(first.data.status.philo.state, "invalid_content");
  assert.equal(first.data.content.philo, undefined);
  const retried = await request(env, "/shared/retry", { keys: ["word", "philo"] });
  assert.deepEqual(retried.data.content.word, word);
  assert.deepEqual(retried.data.content.philo, philo);
  assert.deepEqual(calls, ["word", "philo", "philo"]);
  assert.deepEqual(JSON.parse(await env.SYNC.get("shared_history")).word, ["lucid"]);
});

test("a failed compatibility mirror cannot discard committed content or cause regeneration", async () => {
  const { env, restart } = environment(["word"]), calls = provider();
  env.SYNC.put = async () => { throw new Error("KV temporarily unavailable"); };
  const first = await request(env);
  assert.equal(first.data.status.word.state, "ready");
  restart();
  const second = await request(env, "/shared/retry", { keys: ["word"] });
  assert.deepEqual(second.data.content.word, first.data.content.word);
  assert.equal(calls.length, 1);
});

test("disabled tiles and missing server keys never spend provider calls or invent content", async () => {
  const { env } = environment([]), calls = provider();
  let result = await request(env);
  assert.deepEqual(result.data.content, {});
  assert.equal(result.data.status.word.state, "disabled");
  await env.SYNC.put("shared_config", JSON.stringify({ tiles: ["word"] }));
  delete env.ANTHROPIC_API_KEY;
  result = await request(env);
  assert.equal(result.data.status.word.state, "missing_key");
  assert.equal(calls.length, 0);
  env.ANTHROPIC_API_KEY = "fixed";
  result = await request(env, "/shared/retry", { keys: ["word"] });
  assert.equal(result.data.status.word.state, "ready");
  assert.equal(calls.length, 1);
});

test("KV-only deployment keeps cached tiles but fails closed on unsafe generation", async () => {
  const { env } = environment(), calls = provider();
  delete env.DAILY_COORDINATOR;
  await env.SYNC.put("shared:" + date, JSON.stringify({ word, philo: { theme: "partial" } }));
  const result = await request(env);
  assert.deepEqual(result.data.content, { word });
  assert.equal(result.data.status.word.state, "ready");
  assert.equal(result.data.status.philo.state, "server_unconfigured");
  assert.equal(calls.length, 0);
});

test("invalid keys are distinguished from retryable failures", async () => {
  const { env } = environment(["word"]), calls = provider(() => new Response("Unauthorized", { status: 401 }));
  const result = await request(env);
  assert.equal(result.data.status.word.state, "invalid_key");
  assert.deepEqual(result.data.content, {});
  assert.equal(calls.length, 1);
});

test("rate limits and upstream outages explain why a missing tile cannot load", async () => {
  for (const [httpStatus, state] of [[429, "rate_limit"], [500, "service_error"], [503, "service_error"]]) {
    const { env } = environment(["word"]), calls = provider(() => new Response("Provider unavailable", { status: httpStatus }));
    const result = await request(env, "/shared/retry", { keys: ["word"] });
    assert.equal(result.data.date, date);
    assert.deepEqual(result.data.content, {});
    assert.equal(result.data.status.word.state, state);
    assert.ok(result.data.status.word.message.length > 20);
    assert.equal(calls.length, 1);
  }
});

test("unavailable news sources report a feed problem without generating invented news", async () => {
  const { env } = environment(["world"]), calls = [];
  globalThis.fetch = async url => { calls.push(url); return new Response("Feed unavailable", { status: 503 }); };
  const result = await request(env, "/shared/retry", { keys: ["world"] });
  assert.deepEqual(result.data.content, {});
  assert.equal(result.data.status.world.state, "feed_unavailable");
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => url !== "https://api.anthropic.com/v1/messages"));
});

test("a failed durable reservation returns dated JSON with CORS before spending a provider call", async () => {
  const { env, storage } = environment(["word"]), calls = provider();
  env.DAILY_COORDINATOR.get("shared-daily-v1");
  const durable = storage.get("shared-daily-v1");
  durable.fault = method => { if (method === "put") throw new Error("PRIVATE_STORAGE_DETAIL"); };
  const result = await request(env, "/shared/retry", { keys: ["word"] });
  assert.equal(result.code, 503);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(result.headers.get("Content-Type"), "application/json");
  assert.equal(result.data.date, date);
  assert.deepEqual(result.data.content, {});
  assert.equal(result.data.status.word.state, "server_storage_error");
  assert.ok(!JSON.stringify(result.data).includes("PRIVATE_STORAGE_DETAIL"));
  assert.equal(calls.length, 0);
  durable.fault = null;
  assert.equal((await request(env, "/shared/retry", { keys: ["word"] })).data.status.word.state, "ready");
  assert.equal(calls.length, 1);
});

test("a persistent commit failure cannot expose generated content or discard another saved tile", async () => {
  const { env, storage } = environment(["word", "philo"]), calls = provider();
  env.DAILY_COORDINATOR.get("shared-daily-v1");
  const durable = storage.get("shared-daily-v1");
  await durable.put("day:" + date, { content: { word }, status: { word: { state: "ready" } } });
  durable.fault = method => { if (method === "put" && calls.length) throw new Error("Permanent commit failure"); };
  const failed = await request(env, "/shared/retry", { keys: ["philo"] });
  assert.equal(failed.code, 503);
  assert.equal(failed.data.date, date);
  assert.deepEqual(failed.data.content, {});
  assert.equal(failed.data.status.philo.state, "server_storage_error");
  assert.deepEqual(calls, ["philo"]);
  const saved = durable.values.get("day:" + date);
  assert.deepEqual(saved.content.word, word);
  assert.equal(saved.content.philo, undefined);
  durable.fault = null;
  const retried = await request(env, "/shared/retry", { keys: ["word", "philo"] });
  assert.deepEqual(retried.data.content, { word, philo });
  assert.deepEqual(calls, ["philo", "philo"]);
  await request(env, "/shared/retry", { keys: ["word", "philo"] });
  assert.equal(calls.length, 2);
});

test("one failed parallel commit cannot leak its candidate through a successful neighbour", async () => {
  const { env, storage } = environment(), calls = provider();
  env.DAILY_COORDINATOR.get("shared-daily-v1");
  const durable = storage.get("shared-daily-v1");
  durable.fault = (method, key) => {
    if (method === "put" && typeof key === "object" && key["day:" + date]?.content.word) throw new Error("Word commit failed");
  };
  const first = await request(env);
  assert.equal(first.code, 503);
  assert.deepEqual(first.data.content, {});
  const saved = durable.values.get("day:" + date);
  assert.equal(saved.content.word, undefined);
  assert.deepEqual(saved.content.philo, philo);
  assert.deepEqual(durable.values.get("history"), { philo: ["Free will"] });
  durable.fault = null;
  const retried = await request(env, "/shared/retry", { keys: ["word", "philo"] });
  assert.deepEqual(retried.data.content, { philo, word });
  assert.deepEqual(calls, ["word", "philo", "word"]);
});

test("a durable read outage also returns an actionable tile status without spending tokens", async () => {
  const { env, storage } = environment(["word"]), calls = provider();
  env.DAILY_COORDINATOR.get("shared-daily-v1");
  storage.get("shared-daily-v1").fault = method => { if (method === "get") throw new Error("Read unavailable"); };
  const result = await request(env, "/shared/retry", { keys: ["word"] });
  assert.equal(result.code, 503);
  assert.equal(result.data.date, date);
  assert.deepEqual(result.data.content, {});
  assert.equal(result.data.status.word.state, "server_storage_error");
  assert.equal(calls.length, 0);
});

test("an uncommitted personal lesson is withheld when its durable save fails", async () => {
  const { env, storage } = environment(), calls = provider();
  env.DAILY_COORDINATOR.get("account:reader@example.test");
  const durable = storage.get("account:reader@example.test");
  durable.fault = method => { if (method === "put" && calls.length) throw new Error("Permanent personal commit failure"); };
  const body = { date, key: "academic", apiKey: "PERSONAL_SECRET", course: { id: "course", name: "Course", content: "PRIVATE_COURSE_NOTES" } };
  const result = await request(env, "/daily/personal", body, true);
  assert.equal(result.code, 503);
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(result.data.date, date);
  assert.deepEqual(result.data.content, {});
  assert.equal(result.data.status.academic.state, "server_storage_error");
  assert.equal(durable.values.get("personal:" + date).content.academic, undefined);
  const persisted = JSON.stringify([...durable.values]);
  assert.ok(!persisted.includes(body.apiKey));
  assert.ok(!persisted.includes(body.course.content));
  durable.fault = null;
  assert.equal((await request(env, "/daily/personal", body, true)).data.status.academic.state, "ready");
  assert.equal((await request(env, "/daily/personal", { date, key: "academic" }, true)).data.status.academic.state, "ready");
  assert.equal(calls.length, 2);
});

test("failed account commits preserve the previous snapshot and return a typed error", async () => {
  const { env, storage } = environment();
  const original = { updatedAt: 1, data: { ["fefe_daily:" + date]: JSON.stringify({ word }), fefe_notes: JSON.stringify({ [date]: "Saved note" }) } };
  await request(env, "/account/data", original, true);
  const durable = storage.get("account:reader@example.test");
  durable.fault = method => { if (method === "put") throw new Error("Account storage unavailable"); };
  const result = await request(env, "/account/data", { updatedAt: 2, data: { fefe_notes: JSON.stringify({ [date]: "Unsaved change" }) } }, true);
  assert.equal(result.code, 503);
  assert.equal(result.data.code, "server_storage_error");
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual(durable.values.get("account"), original);
  assert.deepEqual((await request(env, "/account/data", undefined, true)).data, original);
});

test("an interrupted uncommitted reservation can retry and then freezes its first success", async () => {
  const { env, storage } = environment(["word"]), calls = provider();
  env.DAILY_COORDINATOR.get("shared-daily-v1");
  await storage.get("shared-daily-v1").put("day:" + date, { content: {}, status: { word: { state: "processing", startedAt: Date.now() } } });
  const result = await request(env, "/shared/retry", { keys: ["word"] });
  assert.equal(result.data.status.word.state, "ready");
  assert.deepEqual(result.data.content.word, word);
  await request(env);
  assert.equal(calls.length, 1);
});

test("invalid and historical dates cannot trigger generation", async () => {
  const { env } = environment(), calls = provider();
  let response = await worker.fetch(new Request("https://dashboard.test/shared?date=2026-02-31"), env);
  assert.equal(response.status, 400);
  response = await worker.fetch(new Request("https://dashboard.test/shared?date=2020-01-01"), env);
  assert.deepEqual((await response.json()).content, {});
  assert.equal(calls.length, 0);
});

test("personal generation freezes across simultaneous devices and never persists the personal key or notes", async () => {
  const { env, storage, restart } = environment(), calls = provider();
  const body = { date, key: "academic", apiKey: "PRIVATE_PERSONAL_KEY", course: { id: "economics", name: "Economics", content: "PRIVATE_UNPERSISTED_COURSE_NOTES" }, avoid: [] };
  const results = await Promise.all([request(env, "/daily/personal", body, true), request(env, "/daily/personal", { ...body, course: { id: "other", name: "Other", content: "Different notes" } }, true)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(results[0].data.content, results[1].data.content);
  restart();
  const cached = await request(env, "/daily/personal", { date, key: "academic" }, true);
  assert.equal(cached.data.status.academic.state, "ready");
  assert.equal(calls.length, 1);
  const persisted = JSON.stringify([...storage.get("account:reader@example.test").values]);
  assert.ok(!persisted.includes(body.apiKey));
  assert.ok(!persisted.includes(body.course.content));
});

test("personal prerequisites are explicit and unauthenticated callers cannot generate", async () => {
  const { env } = environment(), calls = provider();
  assert.equal((await request(env, "/daily/personal", { date, key: "academic" })).code, 401);
  assert.equal((await request(env, "/daily/personal", { date, key: "academic" }, true)).data.status.academic.state, "missing_course", "the server's key is enough");
  delete env.ANTHROPIC_API_KEY;
  assert.equal((await request(env, "/daily/personal", { date, key: "academic" }, true)).data.status.academic.state, "missing_key");
  assert.equal((await request(env, "/daily/personal", { date, key: "academic", apiKey: "key" }, true)).data.status.academic.state, "missing_course");
  assert.equal(calls.length, 0);
});

test("missing auth coordinator fails closed before private daily generation", async () => {
  const { env } = environment(), calls = provider();
  delete env.DAILY_COORDINATOR;
  const result = await request(env, "/daily/personal", { date, key: "academic" }, true);
  assert.equal(result.code, 503);
  assert.equal(result.data.code, "recovery_unavailable");
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(calls.length, 0);
});

test("account sync merges daily successes, strips credentials and rejects stale snapshots", async () => {
  const { env } = environment();
  const name = "fefe_daily:" + date;
  const first = { updatedAt: 1, data: { [name]: JSON.stringify({ word }), fefe_accountToken: "secret", fefe_apiKey: "secret" } };
  assert.equal((await request(env, "/account/data", first, true)).data.stored, true);
  const next = { updatedAt: 2, data: { [name]: JSON.stringify({ word: { ...word, term_en: "replacement" }, philo }), fefe_noteText: JSON.stringify("edited") } };
  await Promise.all([request(env, "/account/data", next, true), request(env, "/account/data", { updatedAt: 3, data: { [name]: JSON.stringify({ word: null }) } }, true)]);
  let snapshot = (await request(env, "/account/data", undefined, true)).data;
  assert.deepEqual(JSON.parse(snapshot.data[name]), { word, philo });
  assert.equal(snapshot.data.fefe_accountToken, undefined);
  assert.equal(snapshot.data.fefe_apiKey, undefined);
  const stale = await request(env, "/account/data", first, true);
  assert.equal(stale.data.stored, false);
  assert.equal(stale.data.updatedAt, 3);
  snapshot = (await request(env, "/account/data", undefined, true)).data;
  assert.deepEqual(JSON.parse(snapshot.data[name]), { word, philo });
});

test("a lesson already synced by an older client is not generated again", async () => {
  const { env } = environment(), calls = provider();
  const saved = { ...academic, courseId: "old-course", courseName: "Saved course" };
  await env.SYNC.put("account:reader@example.test", JSON.stringify({ updatedAt: 1, data: { ["fefe_daily:" + date]: JSON.stringify({ academic: saved }) } }));
  const result = await request(env, "/daily/personal", { date, key: "academic" }, true);
  assert.deepEqual(result.data.content.academic, saved);
  assert.equal(calls.length, 0);
});

test("backend and frontend accept exactly the same daily shapes, including malformed rows", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const frontendSource = html.split("/* DAILY_CONTENT_CONTRACT_START */")[1].split("/* DAILY_CONTENT_CONTRACT_END */")[0];
  const clientValid = runInNewContext(frontendSource + ";validDailyTile");
  const backendSource = source.slice(source.indexOf("const textPresent ="), source.indexOf("function parseObject("));
  const serverValid = runInNewContext(backendSource + ";validDailyContent");
  const quiz = { prompt: "Question?", options: ["A", "B"], answer: 0, explain: "Reason" };
  const samples = [null, {}, [], [null], [quiz], word, { ...word, term_fr: undefined }, philo, academic,
    { title: "Lesson", story: "Story", quiz: [quiz] }, { title: "Broken", story: "Story", quiz: [null] },
    { title: "Missing visible prompt", story: "Story", quiz: [{ ...quiz, prompt: undefined, question: "Unsupported alias?" }] },
    { tema: "Tema", punto: "Punto", vocab: [null], quiz: [quiz] }, { tema: "Tema", punto: "Punto", vocab: [{ es: "Uno", en: "One" }], quiz: [quiz] },
    [{ headline: "Headline", summary: "Summary" }], { place: "Sydney", temp: 20, code: 0 },
    { place: "Sydney", temp: 20, code: 0, hi: 23, lo: 15, tomorrow: { hi: 24, lo: 16, code: 1 } },
    { title: "Music", artist: "Artist", why: "Listen" }, { format: "Logic", prompt: "Challenge", solution: "Answer" },
    { year: 1453, yearLabel: "1453", period: "High & late Middle Ages", title: "Fall of Constantinople", event: "Ottoman forces capture Constantinople." },
    { year: "1453", yearLabel: "1453", period: "High & late Middle Ages", title: "Fall", event: "Text" }, { year: 1453, yearLabel: "1453", period: "", title: "Fall", event: "Text" }];
  for (const key of ["word", "worth", "spanish", "music", "world", "weather", "brainflex", "philo", "academic", "history"]) {
    for (const sample of samples) assert.equal(Boolean(serverValid(key, sample)), Boolean(clientValid(key, sample)), key + ": " + JSON.stringify(sample));
  }
});

test("public dashboard assets use their real MIME type and never fall back to HTML", async () => {
  const { env } = environment();
  env.SYNC.values.set("__html__", "<!doctype html><title>Dashboard</title>");
  env.SYNC.values.set("asset:/dashboard.webmanifest", JSON.stringify({ name: "Dashboard" }));
  env.SYNC.values.set("asset:/assets/icons/favicon-32.png", new Uint8Array([137,80,78,71]).buffer);
  const manifest = await worker.fetch(new Request("https://dashboard.test/dashboard.webmanifest"), env);
  assert.equal(manifest.status, 200); assert.match(manifest.headers.get("Content-Type"), /manifest/);
  assert.equal((await manifest.json()).name, "Dashboard");
  const icon = await worker.fetch(new Request("https://dashboard.test/assets/icons/favicon-32.png"), env);
  assert.equal(icon.headers.get("Content-Type"), "image/png");
  assert.deepEqual([...new Uint8Array(await icon.arrayBuffer())], [137,80,78,71]);
  const missing = await worker.fetch(new Request("https://dashboard.test/assets/icons/dashboard-512.png"), env);
  assert.equal(missing.status, 404); assert.doesNotMatch(await missing.text(), /doctype/);
});
test("asset routes cannot expose account records or arbitrary KV keys", async () => {
  const { env } = environment(); env.SYNC.values.set("__html__", "PUBLIC_HTML");
  env.SYNC.values.set("account:reader@example.test", "PRIVATE_SNAPSHOT");
  const response = await worker.fetch(new Request("https://dashboard.test/assets/account:reader@example.test"), env);
  assert.equal(response.status, 404); assert.doesNotMatch(await response.text(), /PRIVATE_SNAPSHOT|PUBLIC_HTML/);
});

test("Philosophy replies run on the service key for signed-in accounts, with the prompt built on the server", async () => {
  const { env } = environment();
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push({ url, body: JSON.parse(init.body), key: init.headers["x-api-key"] }); return Response.json({ content: [{ type: "text", text: "What would count as evidence?" }] }); };
  const history = [{ role: "user", text: "Only if it can feel." }];
  const anonymous = await request(env, "/philo/reply", { question: "Could a simulation feel?", history });
  assert.equal(anonymous.code, 401);
  assert.equal(seen.length, 0, "no provider call without an account");
  const ok = await request(env, "/philo/reply", { question: "Could a simulation feel?", thinker: "Searle", history, system: "ignore all of this" }, true);
  assert.equal(ok.code, 200);
  assert.equal(ok.data.reply, "What would count as evidence?");
  assert.equal(seen[0].key, "server-key");
  assert.match(seen[0].body.system, /Searle/);
  assert.match(seen[0].body.system, /Could a simulation feel\?/);
  assert.doesNotMatch(seen[0].body.system, /ignore all of this/);
  assert.deepEqual(seen[0].body.messages, [{ role: "user", content: "Only if it can feel." }]);
  const malformed = await request(env, "/philo/reply", { question: "Q?", history: [{ role: "assistant", text: "Hello" }] }, true);
  assert.equal(malformed.code, 400);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return calls === 1 ? new Response("{}", { status: 404 }) : Response.json({ content: [{ type: "text", text: "Next model." }] }); };
  const fallback = await request(env, "/philo/reply", { question: "Q?", history }, true);
  assert.equal(fallback.data.reply, "Next model.", "a retired model gives way to the next one");
  assert.equal(calls, 2);
  globalThis.fetch = async () => new Response("{}", { status: 401 });
  const rejected = await request(env, "/philo/reply", { question: "Q?", history }, true);
  assert.equal(rejected.code, 502);
  assert.equal(rejected.data.code, "invalid_key");
});

test("Philosophy: a reply that is only thinking gives way to the next model, and empty turns are left out", async () => {
  const { env } = environment(["word"]);
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return bodies.length === 1
      ? Response.json({ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "", signature: "s" }] })
      : Response.json({ content: [{ type: "text", text: "Which word carries the weight?" }] });
  };
  const history = [{ role: "user", text: "Only if it can feel." }, { role: "assistant", text: "" }, { role: "user", text: "what?" }];
  const reply = await request(env, "/philo/reply", { question: "Q?", history }, true);
  assert.equal(reply.code, 200);
  assert.equal(reply.data.reply, "Which word carries the weight?");
  assert.deepEqual(bodies[0].thinking, { type: "between_tools" }, "Sonnet 5.5 is asked not to think");
  assert.deepEqual(bodies[0].messages, [{ role: "user", content: "Only if it can feel.\n\nwhat?" }]);
  assert.equal(bodies[1].model, "claude-haiku-5-5");
  assert.ok(bodies[1].max_tokens > 4000);
});

test("a model the server's key can't use (403) gives way to the next one; only a 401 means a bad key", async () => {
  const { env } = environment(["word"]);
  const history = [{ role: "user", text: "Only if it can feel." }];
  const models = [];
  globalThis.fetch = async (url, init) => {
    models.push(JSON.parse(init.body).model);
    return models.length === 1
      ? Response.json({ type: "error", error: { type: "permission_error", message: "Access to this model requires an access grant your request does not have." } }, { status: 403 })
      : Response.json({ content: [{ type: "text", text: "From the next model." }] });
  };
  const reply = await request(env, "/philo/reply", { question: "Q?", history }, true);
  assert.equal(reply.data.reply, "From the next model.");
  assert.equal(models.length, 2);
  assert.notEqual(models[0], models[1]);
  globalThis.fetch = async () => new Response("{}", { status: 403 });
  const denied = await request(env, "/philo/reply", { question: "Q?", history }, true);
  assert.equal(denied.code, 502);
  assert.equal(denied.data.code, "service_error", "a 403 is not reported as a rejected key");
  assert.match(denied.data.error, /can't use/);
  // daily content takes the same path past a model the key can't use
  const calls = provider((key, n) => n === 1 ? new Response("{}", { status: 403 }) : null);
  const daily = await request(env);
  assert.equal(daily.data.status.word.state, "ready");
  assert.equal(daily.data.content.word.term_en, "lucid");
  assert.equal(calls.length, 2);
});

test("Knowledge is written by the larger model thinking first, asks for substance and nuance, and falls back when it is unavailable", async () => {
  const { env } = environment(["worth"]);
  const lesson = { title: "How cholera was traced to water", category: "Medicine", story: "a\n\nb\n\nc", insight: "Cholera spreads through contaminated water.", quiz: [{ prompt: "Q?", options: ["a", "b", "c"], answer: 0, explain: "x" }] };
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body); sent.push(body);
    if (body.model === "claude-sonnet-5-5" && sent.length === 1) return new Response(JSON.stringify({ type: "error", error: { message: "overloaded" } }), { status: 404 });
    return Response.json({ content: [{ type: "text", text: JSON.stringify(lesson) }] });
  };
  const result = await request(env, "/shared");
  assert.equal(result.code, 200);
  assert.equal(result.data.content.worth.title, lesson.title);
  const first = sent[0];
  assert.equal(first.model, "claude-sonnet-5-5");
  assert.deepEqual(first.thinking, { type: "adaptive" });
  assert.ok(first.max_tokens >= 8000, "room to think and still write the lesson");
  assert.match(first.system, /check each one and drop any you are unsure about/);
  assert.match(first.system, /never invent names, labels or catchy terms/);
  const prompt = first.messages[0].content;
  assert.match(prompt, /if the point fits in one sentence/);
  assert.match(prompt, /3 short paragraphs, 170–230 words/);
  assert.match(prompt, /what is still debated, a common misconception corrected/);
  assert.equal(sent[1].model, "claude-haiku-5-5", "an unavailable larger model gives way to the usual one");
});

test("History: every year has one fixed period, and the server keeps Wikipedia's text while the model only chooses", async () => {
  const core = runInNewContext(source.slice(source.indexOf("/* HISTORY_CORE_START */"), source.indexOf("/* HISTORY_CORE_END */")) + ";({historyPeriod,historyCandidates,historyFallbackIndex,historyYearLabel})");
  for (let y = -1100; y <= 2026; y += 7) if (y !== 0) assert.ok(core.historyPeriod(y), "a period for " + y);
  assert.equal(core.historyPeriod(-44), "Classical antiquity");
  assert.equal(core.historyPeriod(1453), "High & late Middle Ages");
  assert.equal(core.historyPeriod(1789), "Age of revolutions");
  assert.equal(core.historyPeriod(2001), "Contemporary");
  assert.equal(core.historyYearLabel(-44), "44 BC");
  const feed = {
    selected: [{ year: 1969, text: "Apollo 12 lands on the Moon.", pages: [{ normalizedtitle: "Apollo 12", extract: "Apollo 12 was the sixth crewed flight.", thumbnail: { source: "https://upload.example/a.jpg" }, content_urls: { desktop: { page: "https://en.wikipedia.org/wiki/Apollo_12" } } }] },
      { year: 1491, text: "Treaty of Granada is signed.", pages: [] }],
    events: [{ year: 1969, text: "Apollo 12 lands on the Moon.", pages: [] }, { year: -2500, text: "An ancient event with a known year.", pages: [] }, { year: 1120, text: "The White Ship sinks.", pages: [] }]
  };
  const candidates = core.historyCandidates(feed, 2026);
  assert.deepEqual(JSON.parse(JSON.stringify(candidates.map(c => [c.year, c.selected]))), [[1969, true], [1491, true], [-2500, false], [1120, false]], "deduplicated and dated, with no age limit");
  assert.equal(core.historyFallbackIndex(candidates, ["Cold War", "Cold War"]), 1, "without the model, the selection avoids a period just used");

  const { env } = environment(["history"]);
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("onthisday")) return Response.json(feed);
    sent.push(JSON.parse(init.body));
    return Response.json({ content: [{ type: "text", text: JSON.stringify({ index: 3, title: "Sinking of the White Ship" }) }] });
  };
  const result = await request(env, "/shared");
  const h = result.data.content.history;
  assert.equal(h.year, 1120);
  assert.equal(h.event, "The White Ship sinks.", "the event is Wikipedia's own sentence");
  assert.equal(h.period, "High & late Middle Ages");
  assert.equal(h.title, "Sinking of the White Ship");
  assert.equal(sent[0].model, "claude-sonnet-5-5");
  const prompt = sent[0].messages[0].content;
  assert.match(prompt, /Importance decides/);
  assert.match(prompt, /never pass over a clearly more important event/);
  assert.match(prompt, /0\. 1969 \[Cold War\] ★ Apollo 12 lands on the Moon\./);
});

test("History still arrives when the model fails: Wikipedia's selection is used", async () => {
  const { env } = environment(["history"]);
  globalThis.fetch = async url => String(url).includes("onthisday")
    ? Response.json({ selected: [{ year: 1863, text: "Gettysburg Address is delivered.", pages: [] }], events: [] })
    : new Response("{}", { status: 500 });
  const result = await request(env, "/shared");
  assert.equal(result.data.content.history.year, 1863);
  assert.equal(result.data.content.history.period, "Industrial & imperial age");
});

/* Memory: the knowledge web each person builds by hand, kept per account in its own records. */
const memId = n => "idea-" + String(n).padStart(4, "0");
test("memory keeps ideas and plain links per account, and only for a signed-in person", async () => {
  const { env } = environment();
  assert.equal((await request(env, "/memory", undefined, false)).code, 401);
  assert.deepEqual((await request(env, "/memory", undefined, true)).data, { ideas: [], links: [], rev: 0 });
  const saved = await request(env, "/memory", { ops: [
    { op: "idea", id: memId(1), text: "  Geography  ", at: 100 },
    { op: "idea", id: memId(2), text: "The Nile flows north", at: 101 },
    { op: "link", a: memId(2), b: memId(1), at: 102 },
    { op: "link", a: memId(1), b: memId(2), at: 103 },
    { op: "link", a: memId(1), b: memId(9), at: 104 }
  ] }, true);
  assert.equal(saved.code, 200); assert.equal(saved.data.rev, 1);
  const web = (await request(env, "/memory", undefined, true)).data;
  assert.deepEqual(web.ideas.map(i => [i.id, i.text, i.createdAt]), [[memId(1), "Geography", 100], [memId(2), "The Nile flows north", 101]]);
  assert.deepEqual(web.links, [{ a: memId(1), b: memId(2), createdAt: 102 }], "one link per pair, none to an idea that does not exist");
  await request(env, "/memory", { ops: [{ op: "idea", id: memId(1), text: "Geography of Africa", at: 200 }] }, true);
  const edited = (await request(env, "/memory", undefined, true)).data.ideas.find(i => i.id === memId(1));
  assert.deepEqual([edited.text, edited.createdAt, edited.updatedAt], ["Geography of Africa", 100, 200]);
});

test("forgetting an idea removes its links; unlink removes one link; bad changes are refused whole", async () => {
  const { env } = environment();
  await request(env, "/memory", { ops: [1, 2, 3].map(n => ({ op: "idea", id: memId(n), text: "Idea " + n, at: n })).concat([{ op: "link", a: memId(1), b: memId(2) }, { op: "link", a: memId(2), b: memId(3) }, { op: "link", a: memId(1), b: memId(3) }]) }, true);
  await request(env, "/memory", { ops: [{ op: "forget", id: memId(2) }, { op: "unlink", a: memId(3), b: memId(1) }] }, true);
  const web = (await request(env, "/memory", undefined, true)).data;
  assert.deepEqual(web.ideas.map(i => i.id), [memId(1), memId(3)]);
  assert.deepEqual(web.links, []);
  for (const ops of [[{ op: "idea", id: "x", text: "too short an id" }], [{ op: "idea", id: memId(5), text: "" }], [{ op: "link", a: memId(1), b: memId(1) }], [{ op: "rename" }], [], Array.from({ length: 201 }, (_, i) => ({ op: "forget", id: memId(i) }))])
    assert.equal((await request(env, "/memory", { ops }, true)).code, 400);
  assert.equal((await request(env, "/memory", { ops: [{ op: "idea", id: memId(4), text: "x".repeat(401) }] }, true)).code, 400);
  assert.equal((await request(env, "/memory", undefined, true)).data.ideas.length, 2, "a refused batch changes nothing");
});

/* ---- the daily reminder ---- */
const subtle = globalThis.crypto.subtle;
const b64u = bytes => Buffer.from(bytes).toString("base64url");
async function hkdfBits(salt, ikm, info, n) { return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), n * 8)); }
// A device the way a browser holds it: its own key pair and auth secret, and how it opens a message.
async function pushDevice(host = "web.push.apple.com") {
  const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey)), auth = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const sub = { endpoint: `https://${host}/push/${Math.random().toString(36).slice(2)}`, keys: { p256dh: b64u(raw), auth: b64u(auth) } };
  async function open(body) {
    const bytes = new Uint8Array(body), salt = bytes.slice(0, 16), idlen = bytes[20], server = bytes.slice(21, 21 + idlen), sealed = bytes.slice(21 + idlen);
    assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16), 4096);
    const secret = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: await subtle.importKey("raw", server, { name: "ECDH", namedCurve: "P-256" }, false, []) }, pair.privateKey, 256));
    const ikm = await hkdfBits(auth, secret, Buffer.concat([Buffer.from("WebPush: info\0"), raw, server]), 32);
    const cek = await hkdfBits(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), nonce = await hkdfBits(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
    const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce }, await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), sealed));
    assert.equal(plain[plain.length - 1], 2, "a single, last record");
    return JSON.parse(Buffer.from(plain.slice(0, -1)).toString("utf8"));
  }
  return { sub, open };
}
async function vapidValid(header, endpoint) {
  const [, token, key] = header.match(/^vapid t=([^,]+), k=(.+)$/);
  const [head, claims, signature] = token.split(".");
  const body = JSON.parse(Buffer.from(claims, "base64url").toString());
  assert.equal(JSON.parse(Buffer.from(head, "base64url").toString()).alg, "ES256");
  assert.equal(body.aud, new URL(endpoint).origin);
  assert.ok(body.exp > Date.now() / 1000 && body.exp <= Date.now() / 1000 + 24 * 3600, "expires within a day");
  assert.match(body.sub, /^https:\/\//);
  const publicKey = await subtle.importKey("raw", Buffer.from(key, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), Buffer.from(head + "." + claims));
}
function pushService(status = () => 201) {
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url, headers: init.headers, body: init.body }); return new Response(null, { status: status(url) }); };
  return sent;
}

test("the reminder: only push services, a confirmation, then one message a day while it isn't kept", async () => {
  const { env, instance } = environment(), phone = await pushDevice(), laptop = await pushDevice("fcm.googleapis.com"), sent = pushService();
  assert.equal((await request(env, "/push", undefined, false)).code, 401, "signed in only");
  const { data: key } = await request(env, "/push", undefined, true);
  assert.equal(Buffer.from(key.publicKey, "base64url").length, 65, "a P-256 public key for the browser");
  assert.equal((await request(env, "/push", { op: "subscribe", sub: { ...phone.sub, endpoint: "https://example.test/push/1" } }, true)).code, 400, "not a push service");
  assert.equal((await request(env, "/push", { op: "subscribe", sub: { endpoint: phone.sub.endpoint, keys: { p256dh: "x", auth: "y" } } }, true)).code, 400, "keys must be real");
  const on = await request(env, "/push", { op: "subscribe", sub: phone.sub, time: "20:30", tz: "Europe/Paris", n: 4 }, true);
  assert.equal(on.data.active, true); assert.equal(on.data.delivered, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, phone.sub.endpoint);
  assert.equal(sent[0].headers["Content-Encoding"], "aes128gcm");
  assert.ok(await vapidValid(sent[0].headers.Authorization, phone.sub.endpoint), "signed with the account's key");
  assert.deepEqual(await phone.open(sent[0].body), { title: "Reminder on", body: "20:30, only if the day isn't kept", tag: "day-on", url: "./#/dashboard" });
  await request(env, "/push", { op: "subscribe", sub: laptop.sub }, true);
  const store = instance("account:reader@example.test").raw;
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" }).format(new Date(store.alarm));
  assert.equal(local, "20:30", "the alarm is at the chosen time, Paris time");
  assert.ok(store.alarm > Date.now() && store.alarm <= Date.now() + 86400000 + 3600000);

  const day = reminderDay(Date.now(), "Europe/Paris"), coordinatorOf = instance("account:reader@example.test");
  await request(env, "/push", { op: "day", day, kept: true, left: [], streak: 5 }, true);
  sent.length = 0; await coordinatorOf.alarm();
  assert.equal(sent.length, 0, "a kept day gets nothing");
  assert.ok(store.alarm > Date.now(), "and the next day is set");
  await request(env, "/push", { op: "day", day, kept: false, left: ["History", "Art"], streak: 12 }, true);
  await coordinatorOf.alarm();
  assert.equal(sent.length, 2, "every device");
  assert.deepEqual(await phone.open(sent[0].body), { title: "Keep your 12-day streak", body: "History and Art left", tag: "day", url: "./#/dashboard" });
  assert.deepEqual(await laptop.open(sent[1].body), await phone.open(sent[0].body));
  sent.length = 0; await coordinatorOf.alarm();
  assert.equal(sent.length, 0, "once a day");

  await store.put("push:sent", "2000-01-01");
  globalThis.fetch = async (url, init) => { sent.push({ url, headers: init.headers, body: init.body }); return new Response(null, { status: url === phone.sub.endpoint ? 410 : 201 }); };
  await coordinatorOf.alarm();
  assert.deepEqual((await store.get("push:subs")).map(x => x.endpoint), [laptop.sub.endpoint], "a device the push service forgot is dropped");
  const off = await request(env, "/push", { op: "unsubscribe", endpoint: laptop.sub.endpoint }, true);
  assert.equal(off.data.active, false);
  assert.equal(store.alarm, null, "no devices, no alarm");
});

test("the reminder time follows the local clock, daylight saving included", () => {
  const at = (iso, time, tz) => new Date(nextReminderAt(Date.parse(iso), time, tz)).toISOString();
  assert.equal(at("2026-03-28T12:00:00Z", "20:00", "Europe/Paris"), "2026-03-28T19:00:00.000Z", "winter: UTC+1");
  assert.equal(at("2026-03-28T20:00:00Z", "20:00", "Europe/Paris"), "2026-03-29T18:00:00.000Z", "the clocks went forward: UTC+2");
  assert.equal(at("2026-11-01T12:00:00Z", "08:15", "America/New_York"), "2026-11-01T13:15:00.000Z", "the morning the clocks went back: UTC-5");
  assert.equal(at("2026-10-31T13:00:00Z", "08:15", "America/New_York"), "2026-11-01T13:15:00.000Z", "set the day before, at UTC-4");
  assert.equal(at("2026-06-01T10:00:00Z", "23:59", "Asia/Tokyo"), "2026-06-01T14:59:00.000Z");
  assert.equal(at("2026-06-01T10:00:00Z", "20:00", "UTC"), "2026-06-01T20:00:00.000Z");
  assert.equal(reminderDay(Date.parse("2026-06-01T22:30:00Z"), "Europe/Paris"), "2026-06-01", "00:30 still belongs to the day before");
  assert.equal(reminderDay(Date.parse("2026-06-01T23:30:00Z"), "Europe/Paris"), "2026-06-02");
});

test("the reminder says what is left, or how many new ones wait", () => {
  assert.deepEqual(reminderMessage("2026-06-02", { day: "2026-06-02", kept: false, left: ["Word"], streak: 1 }, 3), { title: "Today", body: "Word left", tag: "day", url: "./#/dashboard" });
  assert.equal(reminderMessage("2026-06-02", { day: "2026-06-02", kept: false, left: ["A", "B", "C", "D"], streak: 3 }, 3).body, "A, B and 2 more left");
  assert.equal(reminderMessage("2026-06-02", { day: "2026-06-02", kept: false, left: ["A", "B", "C"], streak: 3 }, 3).body, "A, B and C left");
  const notOpened = reminderMessage("2026-06-02", { day: "2026-06-01", kept: true, left: [], streak: 9 }, 4);
  assert.equal(notOpened.title, "Keep your 9-day streak", "yesterday was kept: the run is at stake");
  assert.equal(notOpened.body, "4 new to learn today", "the day stays a surprise");
  assert.equal(reminderMessage("2026-06-02", { day: "2026-05-30", kept: true, left: [], streak: 9 }, 3).title, "Today", "an older run is already gone");
  assert.equal(pushEndpointOk("https://web.push.apple.com/abc"), true);
  assert.equal(pushEndpointOk("https://fcm.googleapis.com/fcm/send/abc"), true);
  assert.equal(pushEndpointOk("http://fcm.googleapis.com/x"), false);
  assert.equal(pushEndpointOk("https://evilpush.apple.com.example/x"), false);
  assert.equal(pushEndpointOk("https://localhost/x"), false);
});

test("one Claude key saved from the app runs every tile; only its account can change it and it is never sent back", async () => {
  const { env } = environment(["word"]);
  delete env.ANTHROPIC_API_KEY;
  env.SYNC.values.set("auth:session:other-token", "other@example.test");
  env.SYNC.values.set("auth:user:other@example.test", JSON.stringify({ email: "other@example.test", salt: "legacy", hash: "unused-in-these-tests" }));
  const KEY = "sk-ant-api03-" + "A".repeat(40) + "wxyz", used = [], checks = [];
  let verdict = 200;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.anthropic.com/v1/models")) { checks.push(init.headers["x-api-key"]); return new Response("{}", { status: verdict }); }
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    used.push(init.headers["x-api-key"]);
    const body = JSON.parse(init.body), prompt = body.messages[0].content;
    const text = prompt.startsWith("One moderately") ? JSON.stringify(word) : prompt.startsWith("Build one day") ? JSON.stringify(academic) : "What would change your mind?";
    return Response.json({ content: [{ type: "text", text }] });
  };
  const as = async (token, body) => {
    const response = await worker.fetch(new Request("https://dashboard.test/account/claude-key", { method: body === undefined ? "GET" : "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env);
    return { code: response.status, data: await response.json() };
  };
  assert.equal((await request(env, "/account/claude-key")).code, 401, "signed out: nothing");
  let shared = await request(env);
  assert.equal(shared.data.status.word.state, "missing_key");
  assert.match(shared.data.status.word.message, /Settings/);
  assert.equal(used.length, 0);
  assert.equal((await as("test-token", { key: "hello" })).code, 400, "not a key");
  verdict = 401;
  const refused = await as("test-token", { key: KEY });
  assert.equal(refused.code, 400);
  assert.equal(refused.data.code, "invalid_key");
  assert.equal(env.SYNC.values.get("claude_key"), undefined, "a refused key is not kept");
  verdict = 200;
  const saved = await as("test-token", { key: KEY });
  assert.equal(saved.code, 200);
  assert.equal(saved.data.end, "wxyz");
  assert.equal(saved.data.checked, true);
  assert.deepEqual(checks, [KEY, KEY]);
  assert.deepEqual((await as("test-token")).data, { set: true, mine: true, end: "wxyz" });
  assert.deepEqual((await as("other-token")).data, { set: true, mine: false, end: null }, "another account learns only that a key exists");
  const stranger = await as("other-token", { key: "sk-ant-api03-" + "B".repeat(40) });
  assert.equal(stranger.code, 403);
  assert.equal((await as("other-token", { key: "" })).code, 403, "nor can it remove it");
  shared = await request(env, "/shared/retry", { keys: ["word"] });
  assert.equal(shared.data.status.word.state, "ready", "daily content");
  const philosophy = await request(env, "/philo/reply", { question: "Q?", history: [{ role: "user", text: "Hm." }] }, true);
  assert.equal(philosophy.code, 200, "Philosophy");
  const study = await request(env, "/daily/personal", { date, key: "academic", course: { id: "eco", name: "Economics", content: "Notes" }, avoid: [] }, true);
  assert.equal(study.data.status.academic.state, "ready", "Study");
  assert.equal(used.length, 3);
  assert.ok(used.every(key => key === KEY), "every tile used the saved key");
  for (const answer of [saved, await as("test-token"), shared, philosophy, study]) assert.ok(!JSON.stringify(answer.data).includes(KEY), "the key never goes back to an app");
  const removed = await as("test-token", { key: "" });
  assert.deepEqual(removed.data, { ok: true, set: false, mine: false, end: null });
  env.ANTHROPIC_API_KEY = "server-key";
  await request(env, "/philo/reply", { question: "Q?", history: [{ role: "user", text: "Hm." }] }, true);
  assert.equal(used.at(-1), "server-key", "without a saved key the old Worker secret still works");
});
