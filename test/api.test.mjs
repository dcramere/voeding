// Integration tests: boots the real Worker with `wrangler dev` on a throwaway local D1/KV and drives the API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, openSync } from "node:fs";
import { createServer } from "node:http";
import { createHmac, generateKeyPairSync, createVerify, createPublicKey } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import "./i18n-stub.mjs";
globalThis.window = globalThis.window || {};
await import("../public/core.js");
await import("../public/training.js");
const TRL = globalThis.window.TR;

const PORT = 8799, BASE = `http://127.0.0.1:${PORT}`, SETUP = "test-setup-code-123";
const STRIPE_PORT = 8798, WHSEC = "whsec_test_secret", PUSH_PORT = 8797;
// VAPID key pair for this test run + a fake push service that records deliveries
const vapid = generateKeyPairSync("ec", { namedCurve: "P-256" });
const VAPID_JWK = JSON.stringify(vapid.privateKey.export({ format: "jwk" }));
const VAPID_PUB = Buffer.from(vapid.publicKey.export({ format: "jwk" }).x, "base64url").length &&
  Buffer.concat([Buffer.from([4]), Buffer.from(vapid.publicKey.export({ format: "jwk" }).x, "base64url"), Buffer.from(vapid.publicKey.export({ format: "jwk" }).y, "base64url")]).toString("base64url");
const pushes = [];
// fake Resend: records every email
const MAIL_PORT = 8796, mails = [];
const mailMock = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
  mails.push({ auth: req.headers.authorization, ...JSON.parse(b || "{}") }); res.writeHead(200, { "content-type": "application/json" }); res.end('{"id":"m"}');
}); });
const pushMock = createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
  pushes.push({ path: req.url, auth: req.headers.authorization, ttl: req.headers.ttl, body: b });
  res.writeHead(req.url.includes("gone") ? 410 : 201); res.end();
}); });

// ---- minimal Stripe API mock (only what the worker uses) ----
const sessions = new Map(); let seq = 0; const cancelled = [];
const accounts = new Map(), prices = new Map(), deactivated = [];
const stripeMock = createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const u = new URL(req.url, "http://x"), p = new URLSearchParams(body);
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== "Bearer sk_test_mock") return send(401, { error: { message: "bad key" } });
    if (req.method === "GET" && u.pathname.startsWith("/v1/prices/")) {
      const id = u.pathname.split("/").pop();
      return send(200, prices.get(id) || { id, unit_amount: id === "price_client" ? 7900 : 4900, currency: "usd", recurring: { interval: "month" } });
    }
    // --- Connect ---
    if (req.method === "POST" && u.pathname === "/v1/accounts") {
      const id = "acct_" + String(++seq).padStart(8, "0");
      accounts.set(id, { id, country: p.get("country"), email: p.get("email"), agreement: p.get("tos_acceptance[service_agreement]"),
        card: p.get("capabilities[card_payments][requested]"), details_submitted: false, payouts_enabled: false, capabilities: { transfers: "inactive" } });
      return send(200, accounts.get(id));
    }
    const acct = u.pathname.match(/^\/v1\/accounts\/(acct_\w+)(\/login_links)?$/);
    if (acct && accounts.has(acct[1])) return send(200, acct[2] ? { url: "https://connect.stripe.test/express/" + acct[1] } : accounts.get(acct[1]));
    if (req.method === "POST" && u.pathname === "/v1/account_links") return send(200, { url: "https://connect.stripe.test/setup/" + p.get("account") + "?type=" + p.get("type") });
    if (req.method === "POST" && u.pathname === "/v1/products") return send(200, { id: "prod_" + (++seq), name: p.get("name") });
    if (req.method === "POST" && u.pathname === "/v1/prices") {
      const id = "price_c" + (++seq);
      prices.set(id, { id, product: p.get("product"), unit_amount: Number(p.get("unit_amount")), currency: p.get("currency"), recurring: { interval: p.get("recurring[interval]") } });
      return send(200, prices.get(id));
    }
    if (req.method === "POST" && u.pathname.startsWith("/v1/prices/")) { deactivated.push(u.pathname.split("/").pop()); return send(200, {}); }
    if (req.method === "POST" && u.pathname === "/v1/checkout/sessions") {
      const id = "cs_test_" + String(++seq).padStart(10, "0"), metadata = {};
      for (const [k, v] of p) { const m = k.match(/^metadata\[(.+)\]$/); if (m) metadata[m[1]] = v; }
      sessions.set(id, { id, object: "checkout.session", status: "open", mode: "subscription", metadata,
        customer_email: p.get("customer_email"), customer: p.get("customer"), price: p.get("line_items[0][price]"), success_url: p.get("success_url"),
        destination: p.get("subscription_data[transfer_data][destination]"), fee: p.get("subscription_data[application_fee_percent]") });
      return send(200, { id, url: "https://checkout.stripe.test/" + id });
    }
    if (req.method === "GET" && u.pathname.startsWith("/v1/checkout/sessions/")) {
      const s = sessions.get(u.pathname.split("/").pop());
      if (!s) return send(404, { error: { message: "No such session" } });
      return send(200, { ...s, customer_details: { email: s.customer_email },
        subscription: s.status === "complete" ? { id: "sub_" + s.id, status: "active", current_period_end: 1790000000, customer: "cus_" + s.id } : null });
    }
    if (req.method === "POST" && u.pathname === "/v1/billing_portal/sessions") return send(200, { url: "https://billing.stripe.test/" + p.get("customer") });
    if (req.method === "DELETE" && u.pathname.startsWith("/v1/subscriptions/")) { cancelled.push(u.pathname.split("/").pop()); return send(200, { id: u.pathname.split("/").pop(), status: "canceled" }); }
    send(404, { error: { message: "not mocked: " + req.method + " " + u.pathname } });
  });
});
const onboard = (id) => Object.assign(accounts.get(id), { details_submitted: true, payouts_enabled: true, capabilities: { transfers: "active" } });
const pay = (url) => { const s = sessions.get(url.split("/").pop()); s.status = "complete"; return s.id; };
function signed(event) {
  const payload = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  return { payload, sig: `t=${t},v1=${createHmac("sha256", WHSEC).update(`${t}.${payload}`).digest("hex")}` };
}
const webhook = (event, sig) => { const s = signed(event); return fetch(`${BASE}/api/stripe/webhook`, { method: "POST", headers: { "stripe-signature": sig || s.sig, "content-type": "application/json" }, body: s.payload }); };
const subEvent = (id, type, subId, status) => ({ id, type, data: { object: { id: subId, object: "subscription", status, current_period_end: 1795000000, customer: "cus_x" } } });
const persist = mkdtempSync(join(tmpdir(), "voeding-test-"));
const wrangler = (args, opts = {}) => execFileSync("npx", ["wrangler", ...args], { stdio: "pipe", ...opts }).toString();
let dev;

before(async () => {
  await new Promise((r) => stripeMock.listen(STRIPE_PORT, "127.0.0.1", r));
  await new Promise((r) => pushMock.listen(PUSH_PORT, "127.0.0.1", r));
  await new Promise((r) => mailMock.listen(MAIL_PORT, "127.0.0.1", r));
  wrangler(["d1", "migrations", "apply", "dcramere-voeding", "--local", "--persist-to", persist, "--config", "wrangler.test.jsonc"]);
  dev = spawn("npx", ["wrangler", "dev", "--config", "wrangler.test.jsonc", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persist,
    "--var", `SETUP_CODE:${SETUP}`, "--var", "STRIPE_SECRET_KEY:sk_test_mock", "--var", `STRIPE_API_BASE:http://127.0.0.1:${STRIPE_PORT}`,
    "--var", "STRIPE_PRICE_CLIENT:price_client", "--var", "STRIPE_PRICE_COACH:price_coach", "--var", `STRIPE_WEBHOOK_SECRET:${WHSEC}`,
    "--var", `VAPID_PUBLIC:${VAPID_PUB}`, "--var", `VAPID_PRIVATE_JWK:${VAPID_JWK}`, "--var", `PUSH_TEST_ORIGIN:http://127.0.0.1:${PUSH_PORT}`, "--var", "AUTO_INHAAL_WACHT:0", "--var", "RESEND_API_KEY:re_test", "--var", `RESEND_API_BASE:http://127.0.0.1:${MAIL_PORT}`,
    "--test-scheduled", "--show-interactive-dev-session=false"],
    // output goes to a file (TEST_SERVER_LOG=path) or is discarded: an unread pipe fills up and blocks wrangler
    { stdio: process.env.TEST_SERVER_LOG ? ["ignore", openSync(process.env.TEST_SERVER_LOG, "w"), openSync(process.env.TEST_SERVER_LOG, "a")] : "ignore", detached: true });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/api/coach/status`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  stop();
  throw new Error("wrangler dev did not start within 60 s");
});
// kill the whole process group (npx → wrangler → workerd), not just npx
function stop() { try { process.kill(-dev.pid, "SIGTERM"); } catch {} }
after(() => { stop(); stripeMock.close(); pushMock.close(); mailMock.close(); rmSync(persist, { recursive: true, force: true }); });

// minimal cookie-jar client (one per browser/user)
function client() {
  const jar = new Map();
  return async (path, method = "GET", body, headers = {}) => {
    const raw = body instanceof Uint8Array;
    const res = await fetch(BASE + path, {
      method, headers: { ...(body !== undefined && !raw ? { "content-type": "application/json" } : {}),
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(";"); const [k, v] = kv.split("="); v ? jar.set(k, v) : jar.delete(k); }
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
}
const coach = client(), anna = client(), bram = client(), anon = client();
const PROFIEL = { geslacht: "v", geboorte: "1992-03-10", lengte: 168, maaltijden: 4, activiteit: 1.55, doel: -0.1,
  geenRood: true, excl: ["zalm"], trainingsdagen: [1, 3, 5], trainingsmoment: "avond" };
const tokenOf = (link) => new URL(link).searchParams.get("invite");
let annaId, bramLink;

test("coach setup: wrong code rejected, first setup works, second blocked", async () => {
  assert.equal((await coach("/api/coach/status")).data.setupNodig, true);
  assert.equal((await coach("/api/coach/setup", "POST", { code: "nope", naam: "X", email: "x@t.nl", password: "0123456789" })).status, 403);
  const ok = await coach("/api/coach/setup", "POST", { code: SETUP, naam: "Coach", email: "coach@t.nl", password: "coach-pass-123" });
  assert.equal(ok.status, 200);
  assert.equal((await anon("/api/coach/setup", "POST", { code: SETUP, naam: "Evil", email: "e@t.nl", password: "0123456789" })).status, 403);
  assert.equal((await coach("/api/coach/me")).data.naam, "Coach");
  // automatic check-in replies are covered in their own test; keep the other tests about manual messages
  await coach("/api/coach/instellingen", "PUT", { autoCheckin: false });
});

test("coach creates clients; duplicate e-mail rejected", async () => {
  const a = await coach("/api/coach/clients", "POST", { naam: "Anna Test", email: "anna@t.nl" });
  assert.equal(a.status, 201); annaId = a.data.id;
  assert.equal((await coach("/api/coach/clients", "POST", { naam: "A2", email: "ANNA@t.nl" })).status, 409);
  bramLink = (await coach("/api/coach/clients", "POST", { naam: "Bram", email: "bram@t.nl" })).data.link;
  const inv = await anna(`/api/invite?token=${tokenOf(a.data.link)}`);
  assert.deepEqual(inv.data, { naam: "Anna Test", email: "anna@t.nl" });
  // activation requires privacy consent; the link then works exactly once
  assert.equal((await anna("/api/invite", "POST", { token: tokenOf(a.data.link), password: "anna-pass-1" })).status, 400);
  assert.equal((await anna("/api/invite", "POST", { token: tokenOf(a.data.link), password: "anna-pass-1", privacy: true })).status, 200);
  assert.equal((await anon(`/api/invite?token=${tokenOf(a.data.link)}`)).status, 404);
});

test("client onboarding: intake, profile, weight, check-in", async () => {
  const me = (await anna("/api/me")).data;
  assert.equal(me.intake, null); assert.equal(me.profiel, null); assert.deepEqual(me.checkins, []);
  assert.ok(me.privacyAkkoord > 0, "consent recorded at activation");
  assert.equal((await anna("/api/privacy", "POST", { akkoord: false })).status, 400);
  assert.equal((await anna("/api/privacy", "POST", { akkoord: true })).data.privacyAkkoord, me.privacyAkkoord, "first consent time is kept");
  assert.equal((await anna("/api/intake", "PUT", { doel: "" })).status, 400);
  const intake = await anna("/api/intake", "PUT", { doel: "5 kg vet kwijt", streefgewicht: 66, werk: "zittend", alcohol: "hacker", slaap: 7 });
  assert.equal(intake.status, 200);
  assert.equal(intake.data.alcohol, "", "unknown choice values are dropped");
  const prof = await anna("/api/profiel", "PUT", { naam: "Anna Test", profiel: { ...PROFIEL, excl: ["zalm", "<b>"], trainingsdagen: [1, 1, 3, 9] } });
  assert.equal(prof.status, 200);
  assert.deepEqual(prof.data.profiel.excl, ["zalm"]);
  assert.deepEqual(prof.data.profiel.trainingsdagen, [1, 3]);
  assert.equal((await anna("/api/metingen", "POST", { datum: "2026-09-01", gewicht: 72.4, p1: 5 })).status, 400, "partial skinfolds");
  assert.equal((await anna("/api/metingen", "POST", { datum: "2026-09-01", gewicht: 72.4 })).status, 200);
  const m2 = await anna("/api/metingen", "POST", { datum: "2026-09-28", gewicht: 70.9 });
  assert.equal(m2.data.metingen.length, 2);
  assert.equal((await anna("/api/checkins", "POST", { datum: "2026-09-28", energie: 6, honger: 3, slaap: 3, stress: 3, naleving: 3 })).status, 400);
  const k = { datum: "2026-09-28", energie: 2, honger: 4, slaap: 3, stress: 3, naleving: 5, training: 3, opmerking: "Zware week" };
  assert.equal((await anna("/api/checkins", "POST", k)).status, 200);
  const again = await anna("/api/checkins", "POST", { ...k, energie: 3 });
  assert.equal(again.data.checkins.length, 1, "same date upserts");
  assert.equal(again.data.checkins[0].energie, 3);
  assert.equal((await anna("/api/menu", "PUT", { seed: 2, off: [1], offT: [0, 2], evil: 1 })).data.evil, undefined);
});

test("coach sees intake, check-ins, privacy consent and list summary", async () => {
  const c = (await coach(`/api/coach/clients/${annaId}`)).data;
  assert.equal(c.intake.doel, "5 kg vet kwijt");
  assert.equal(c.checkins[0].opmerking, "Zware week");
  assert.ok(c.privacyAkkoord > 0);
  assert.equal(c.metingen.length, 2);
  const row = (await coach("/api/coach/clients")).data.find((x) => x.id === annaId);
  assert.equal(row.checkin.datum, "2026-09-28");
  assert.equal(row.laatste.gewicht, 70.9);
  assert.equal(row.eerste.gewicht, 72.4);
  assert.equal((await coach(`/api/coach/clients/${annaId}/metingen`, "POST", { datum: "2026-09-20", gewicht: 71.6, p1: 6, p2: 14, p3: 11, p4: 13 })).data.metingen.length, 3);
});

test("isolation: roles and clients cannot reach each other's data", async () => {
  assert.equal((await anna("/api/coach/clients")).status, 401, "client cookie is not a coach session");
  assert.equal((await coach("/api/me")).status, 401, "coach cookie is not a client session");
  await bram("/api/invite", "POST", { token: tokenOf(bramLink), password: "bram-pass-1", privacy: true });
  const annaMeting = (await anna("/api/me")).data.metingen[0].id;
  await bram(`/api/metingen/${annaMeting}`, "DELETE");
  assert.equal((await anna("/api/me")).data.metingen.length, 3, "bram cannot delete anna's measurement");
  assert.equal((await anon("/api/me")).status, 401);
});

test("progress photos: upload, validation, access control, replace, delete", async () => {
  const jpeg = (n = 2000, fill = 7) => { const b = new Uint8Array(n).fill(fill); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };
  const post = async (jar, path, body, type = "image/jpeg") => jar(path, "POST", body, { "content-type": type });
  const r1 = await post(anna, "/api/fotos?datum=2026-09-28&pose=voor", jpeg());
  assert.equal(r1.status, 201);
  assert.equal(r1.data.fotos.length, 1);
  const id1 = r1.data.fotos[0].id;
  assert.equal((await post(anna, "/api/fotos?datum=2026-09-28&pose=boven", jpeg())).status, 400, "unknown pose");
  assert.equal((await post(anna, "/api/fotos?datum=2026-09-28&pose=achter", new TextEncoder().encode("<svg onload=alert(1)>".padEnd(100)), "image/jpeg")).status, 415, "not an image");
  assert.equal((await post(anna, "/api/fotos?datum=2026-09-28&pose=achter", jpeg(5 * 1024 * 1024 + 10))).status, 413, "too large");
  // owner and coach can view; another client cannot; anonymous cannot
  const own = await anna(`/api/fotos/${id1}`);
  assert.equal(own.status, 200); assert.equal(own.headers.get("content-type"), "image/jpeg");
  assert.equal((await bram(`/api/fotos/${id1}`)).status, 404);
  assert.equal((await anon(`/api/fotos/${id1}`)).status, 401);
  assert.equal((await coach(`/api/coach/fotos/${id1}`)).status, 200);
  // coach uploads the side photo; replacing the front photo gives it a new id
  assert.equal((await post(coach, `/api/coach/clients/${annaId}/fotos?datum=2026-09-28&pose=zijkant`, jpeg())).status, 201);
  const r2 = await post(anna, "/api/fotos?datum=2026-09-28&pose=voor", jpeg(3000, 9));
  const voor = r2.data.fotos.filter((f) => f.pose === "voor");
  assert.equal(voor.length, 1); assert.notEqual(voor[0].id, id1);
  assert.equal((await coach(`/api/coach/fotos/${id1}`)).status, 404, "replaced photo is gone");
  assert.equal((await coach("/api/coach/clients")).data.find((c) => c.id === annaId).laatsteFoto, "2026-09-28");
  assert.equal((await coach(`/api/coach/clients/${annaId}`)).data.fotos.length, 2);
  // bram cannot delete anna's photo; anna can
  await bram(`/api/fotos/${voor[0].id}`, "DELETE");
  assert.equal((await anna("/api/me")).data.fotos.length, 2);
  assert.equal((await anna(`/api/fotos/${voor[0].id}`, "DELETE")).data.fotos.length, 1);
});

test("training: assignment, logging, validation, coach view", async () => {
  const wo = { programma: "ppl12", week: 1, dag: "pushA", datum: "2026-09-29", notitie: "Goed", afgerond: false,
    sets: { incline_db_press: [{ kg: 30, reps: 10, ok: true }, { kg: "32,5", reps: 8, ok: true }] } };
  assert.equal((await anna("/api/workouts", "PUT", wo)).status, 400, "no program assigned yet");
  assert.equal((await coach(`/api/coach/clients/${annaId}`, "PUT", { programma: { id: "nope", start: "2026-09-29" } })).status, 400);
  const asg = await coach(`/api/coach/clients/${annaId}`, "PUT", { programma: { id: "ppl12", start: "2026-09-29" } });
  assert.deepEqual(asg.data.programma, { id: "ppl12", start: "2026-09-29" });
  assert.deepEqual((await anna("/api/me")).data.programma, { id: "ppl12", start: "2026-09-29" });
  // "32,5" is not a number for the API (the app converts commas) → rejected
  assert.equal((await anna("/api/workouts", "PUT", wo)).status, 400);
  wo.sets.incline_db_press[1].kg = 32.5;
  const r = await anna("/api/workouts", "PUT", wo);
  assert.equal(r.status, 200);
  assert.equal(r.data.workouts.length, 1);
  assert.equal(r.data.workouts[0].afgerond, null);
  assert.equal((await anna("/api/workouts", "PUT", { ...wo, week: 13 })).status, 400);
  assert.equal((await anna("/api/workouts", "PUT", { ...wo, dag: "armDay" })).status, 400);
  assert.equal((await anna("/api/workouts", "PUT", { ...wo, programma: "other" })).status, 409);
  assert.equal((await anna("/api/workouts", "PUT", { ...wo, sets: { "bad key!": [] } })).status, 400);
  assert.equal((await anna("/api/workouts", "PUT", { ...wo, sets: { x: [{ kg: 5000, reps: 1, ok: true }] } })).status, 400);
  // finishing keeps the first finish time; editing afterwards keeps it finished
  const fin = await anna("/api/workouts", "PUT", { ...wo, afgerond: true });
  const t1 = fin.data.workouts[0].afgerond; assert.ok(t1 > 0);
  const again = await anna("/api/workouts", "PUT", { ...wo, notitie: "aangepast", afgerond: true });
  assert.equal(again.data.workouts[0].afgerond, t1);
  assert.equal(again.data.workouts.length, 1, "same week/day upserts");
  // coach sees it; list shows last finished training
  const c = (await coach(`/api/coach/clients/${annaId}`)).data;
  assert.equal(c.workouts[0].sets.incline_db_press[1].kg, 32.5);
  assert.equal((await coach("/api/coach/clients")).data.find((x) => x.id === annaId).laatsteTraining, "2026-09-29");
  // bram (no program) cannot write anything
  assert.equal((await bram("/api/workouts", "PUT", wo)).status, 400);
  // removing the program hides the logs; re-assigning brings them back
  await coach(`/api/coach/clients/${annaId}`, "PUT", { programma: null });
  assert.deepEqual((await anna("/api/me")).data.workouts, []);
  await coach(`/api/coach/clients/${annaId}`, "PUT", { programma: { id: "ppl12", start: "2026-09-29" } });
  assert.equal((await anna("/api/me")).data.workouts.length, 1);
});

test("own products: validation, CRUD, barcode, label scan without AI", async () => {
  const shake = { naam: "Proteïne shake", merk: "Test", barcode: "8712345678906", kcal: 380, eiwit: 75, koolh: 8, vet: 5, vezels: 1,
    portie_naam: "schep", portie_g: 30, in_menu: true, rol: "eiwit", maaltijden: ["snack", "ontbijt", "diner"] };
  assert.equal((await anna("/api/producten", "POST", { ...shake, naam: "" })).status, 400);
  assert.equal((await anna("/api/producten", "POST", { ...shake, eiwit: 90, koolh: 20 })).status, 400, "macros > 100 g per 100 g");
  assert.equal((await anna("/api/producten", "POST", { ...shake, barcode: "12ab" })).status, 400);
  assert.equal((await anna("/api/producten", "POST", { ...shake, rol: "snoep" })).status, 400);
  const r = await anna("/api/producten", "POST", shake);
  assert.equal(r.status, 201);
  const p = r.data.producten.find((x) => x.id === r.data.id);
  assert.deepEqual(p.maaltijden, ["snack", "ontbijt"], "unknown meal types dropped");
  assert.equal(p.in_menu, true);
  assert.equal((await anna("/api/producten", "POST", shake)).status, 409, "duplicate barcode");
  // own barcode resolves to the product without calling Open Food Facts
  assert.deepEqual((await anna(`/api/barcode/${shake.barcode}`)).data, { bron: "eigen", id: r.data.id });
  assert.equal((await anna("/api/barcode/abc")).status, 404);
  // label scan: test config has no AI binding → clear 503, and still validates input first when AI exists
  assert.equal((await anna("/api/etiket", "POST", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(50).fill(1)]), { "content-type": "image/jpeg" })).status, 503);
  const upd = await anna(`/api/producten/${r.data.id}`, "PUT", { ...shake, kcal: 390, in_menu: false });
  assert.equal(upd.data.producten[0].kcal, 390);
  assert.deepEqual(upd.data.producten[0].maaltijden, []);
  assert.equal((await bram(`/api/producten/${r.data.id}`, "PUT", shake)).status, 404, "other client cannot edit");
  await bram(`/api/producten/${r.data.id}`, "DELETE");
  assert.equal((await anna("/api/me")).data.producten.length, 1, "other client cannot delete");
  assert.equal((await coach(`/api/coach/clients/${annaId}`)).data.producten.length, 1);
});

test("food diary: add, edit, delete, recent, isolation, coach range", async () => {
  const item = { naam: "Magere kwark", bron: "basis", ref: "kwark", gram: 250, kcal: 142.5, eiwit: 25, koolh: 10, vet: 0.5 };
  assert.equal((await anna("/api/dagboek", "POST", { datum: "2026-09-29", maaltijd: "brunch", items: [item] })).status, 400);
  assert.equal((await anna("/api/dagboek", "POST", { datum: "2026-09-29", maaltijd: "ontbijt", items: [{ ...item, gram: -1 }] })).status, 400);
  assert.equal((await anna("/api/dagboek", "POST", { datum: "2026-09-29", maaltijd: "ontbijt", items: [] })).status, 400);
  const a = await anna("/api/dagboek", "POST", { datum: "2026-09-29", maaltijd: "ontbijt", items: [item, { ...item, naam: "Banaan", ref: "banaan", gram: 120 }] });
  assert.equal(a.status, 201); assert.equal(a.data.items.length, 2);
  assert.ok(a.data.recent.some((x) => x.naam === "Magere kwark"));
  await anna("/api/dagboek", "POST", { datum: "2026-09-29", maaltijd: "lunch", items: [{ ...item, bron: "menu", ref: "menu:1:kip", naam: "Kipfilet" }] });
  const day = await anna("/api/dagboek?datum=2026-09-29");
  assert.equal(day.data.items.length, 3);
  assert.ok(!day.data.recent.some((x) => x.bron === "menu"), "menu entries are not 'recent'");
  const id = day.data.items[0].id;
  const put = await anna(`/api/dagboek/${id}`, "PUT", { ...item, gram: 125, kcal: 71.3, eiwit: 12.5, koolh: 5, vet: 0.3, maaltijd: "snack" });
  assert.equal(put.data.items.find((x) => x.id === id).maaltijd, "snack");
  assert.equal((await bram(`/api/dagboek/${id}`, "DELETE")).status, 404, "other client");
  assert.equal((await bram("/api/dagboek?datum=2026-09-29")).data.items.length, 0);
  assert.equal((await anna(`/api/dagboek/${id}`, "DELETE")).data.items.length, 2);
  const cd = await coach(`/api/coach/clients/${annaId}/dagboek?van=2026-09-20&tot=2026-09-30`);
  assert.equal(cd.data.items.length, 2);
  assert.equal((await coach(`/api/coach/clients/${annaId}/dagboek?van=2026-01-01&tot=2026-09-30`)).status, 400, "max 62 days");
});

test("coach targets: validation, merged into profile, clients cannot set them", async () => {
  assert.equal((await coach(`/api/coach/clients/${annaId}`, "PUT", { doelen: { kcal: 500 } })).status, 400);
  assert.equal((await coach(`/api/coach/clients/${annaId}`, "PUT", { doelen: { kcal: 1500, prot: 300, fat: 100 } })).status, 400, "macros exceed kcal");
  const r = await coach(`/api/coach/clients/${annaId}`, "PUT", { doelen: { kcal: 1750, prot: 140 } });
  assert.deepEqual(r.data.doelen, { kcal: 1750, prot: 140, fat: null });
  assert.deepEqual((await anna("/api/me")).data.profiel.override, { kcal: 1750, prot: 140, fat: null });
  // the client saving their own profile keeps the coach's override and cannot inject one
  const me = (await anna("/api/me")).data;
  const own = await anna("/api/profiel", "PUT", { naam: me.naam, profiel: { ...me.profiel, override: { kcal: 5000 } } });
  assert.equal(own.data.profiel.override.kcal, 1750);
  await coach(`/api/coach/clients/${annaId}`, "PUT", { doelen: null });
  assert.equal((await anna("/api/me")).data.profiel.override, undefined);
});

test("adaptive targets: weekly correction from the weight trend, limits, coach controls", async () => {
  const iso = (d) => new Date(Date.now() - d * 864e5).toISOString().slice(0, 10);
  const PROF = { geslacht: "m", geboorte: "2004-09-22", lengte: 170, maaltijden: 3, activiteit: 1.55, doel: -0.2, excl: [], trainingsdagen: [2, 4, 6], trainingsmoment: "avond" };
  const mk = async (naam, mail, weights) => {
    const u = client(), inv = await coach("/api/coach/clients", "POST", { naam, email: mail });
    await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "adapt-pass-12", privacy: true });
    await u("/api/profiel", "PUT", { naam, profiel: PROF });
    for (const [d, kg] of weights) await u("/api/metingen", "POST", { datum: iso(d), gewicht: kg });
    return [u, inv.data.id];
  };
  // stalled: same weight for 3 weeks while the goal is fat loss → −100 kcal
  const [stil, stilId] = await mk("Stan Stil", "stan@t.nl", [[20, 79.8], [14, 79.6], [10, 79.9], [7, 79.7], [3, 79.8], [0, 79.7]]);
  // losing 2%/week → +100 kcal so they don't lose muscle
  const [snel, snelId] = await mk("Sam Snel", "sam@t.nl", [[20, 86], [14, 84.3], [7, 82.6], [0, 80.9]]);
  // only one weigh-in → nothing happens
  const [, weinigId] = await mk("Wim Weinig", "wim@t.nl", [[0, 90]]);
  const before = (await stil("/api/me")).data.profiel;
  assert.equal(before.bijstelling, undefined);
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  const after = (await stil("/api/me")).data.profiel;
  assert.equal(after.bijstelling, -100);
  assert.equal((await snel("/api/me")).data.profiel.bijstelling, 100);
  const cl = (await coach(`/api/coach/clients/${stilId}`)).data;
  assert.equal(cl.adaptief.kcal, -100); assert.equal(cl.adaptief.historie[0].reden, "gewicht daalt te langzaam");
  assert.ok(cl.adaptief.historie[0].van - cl.adaptief.historie[0].naar === 100, JSON.stringify(cl.adaptief.historie[0]));
  assert.equal((await coach(`/api/coach/clients/${weinigId}`)).data.adaptief.kcal, 0);
  assert.ok((await stil("/api/push/pending")).data.notificaties.some((n) => n.titel === "Uw plan is bijgesteld"));
  // at most once a week
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  assert.equal((await stil("/api/me")).data.profiel.bijstelling, -100);
  // the client cannot set it themselves
  const own = await stil("/api/profiel", "PUT", { naam: "Stan Stil", profiel: { ...PROF, bijstelling: -1000 } });
  assert.equal(own.data.profiel.bijstelling, -100);
  // coach: switch off (formula only), back on, reset
  assert.equal((await coach(`/api/coach/clients/${stilId}`, "PUT", { adaptief: { uit: true } })).data.adaptief.uit, true);
  assert.equal((await stil("/api/me")).data.profiel.bijstelling, undefined);
  await coach(`/api/coach/clients/${stilId}`, "PUT", { adaptief: { uit: false } });
  const reset = (await coach(`/api/coach/clients/${stilId}`, "PUT", { adaptief: { reset: true } })).data.adaptief;
  assert.equal(reset.kcal, 0); assert.equal(reset.historie.pop().reden, "teruggezet door coach");
  // manual targets pause the automatic adjustment
  await coach(`/api/coach/clients/${snelId}`, "PUT", { doelen: { kcal: 2100 } });
  assert.equal((await snel("/api/me")).data.profiel.override.kcal, 2100);
  await coach(`/api/coach/clients/${snelId}`, "PUT", { doelen: null });
});

test("automatic check-in replies: in the client's language, red flags, coach switch", async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await coach("/api/coach/instellingen", "PUT", { autoCheckin: true });
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Carla Check", email: "carla@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "carla-pass-12", privacy: true });
  await u("/api/taal", "PUT", { taal: "en" });
  await u("/api/profiel", "PUT", { naam: "Carla Check", profiel: { ...PROFIEL, doel: -0.1 } });
  await u("/api/metingen", "POST", { datum: "2026-09-20", gewicht: 70 });
  const day = new Date().toISOString().slice(0, 10);
  await u("/api/checkins", "POST", { datum: day, energie: 2, honger: 4, slaap: 3, stress: 3, naleving: 4, training: 3, opmerking: "Busy week at work" });
  await wait(800);
  const fb = (await u("/api/me")).data.feedback;
  const reply = fb.find((b) => b.checkin_id);
  assert.ok(reply, "reply posted under the check-in");
  assert.match(reply.tekst, /^Hi Carla, thank you for your check-in!/, "template reply (no AI in tests) in the client's language");
  assert.match(reply.tekst, /energy is low/i); assert.match(reply.tekst, /hungry/i);
  const coachView = (await coach(`/api/coach/clients/${inv.data.id}`)).data.feedback;
  assert.equal(coachView[0].auto, 1, "marked as automatic for the coach");
  // resubmitting the same day does not send a second reply
  await u("/api/checkins", "POST", { datum: day, energie: 3, honger: 3, slaap: 3, stress: 3, naleving: 4, training: 3, opmerking: "" });
  await wait(600);
  assert.equal((await u("/api/me")).data.feedback.filter((b) => b.checkin_id).length, 1);
  // red flag: pain → coach gets an attention notification, the reply says the coach will look personally
  const v = client(), inv2 = await coach("/api/coach/clients", "POST", { naam: "Ruben Rood", email: "ruben-rood@t.nl" });
  await v("/api/invite", "POST", { token: tokenOf(inv2.data.link), password: "ruben-pass-12", privacy: true });
  await v("/api/checkins", "POST", { datum: day, energie: 3, honger: 3, slaap: 3, stress: 3, naleving: 3, training: 2, opmerking: "Ik heb pijn in mijn knie" });
  await wait(800);
  const rr = (await v("/api/me")).data.feedback.find((b) => b.checkin_id);
  assert.match(rr.tekst, /persoonlijk wil bekijken/);
  // coach switch off → no automatic reply
  assert.equal((await coach("/api/coach/instellingen", "PUT", { autoCheckin: false })).data.autoCheckin, false);
  assert.equal((await coach("/api/coach/me")).data.autoCheckin, false);
  const w = client(), inv3 = await coach("/api/coach/clients", "POST", { naam: "Otto Uit", email: "otto@t.nl" });
  await w("/api/invite", "POST", { token: tokenOf(inv3.data.link), password: "otto-pass-123", privacy: true });
  await w("/api/checkins", "POST", { datum: day, energie: 4, honger: 3, slaap: 4, stress: 2, naleving: 4, training: 3, opmerking: "" });
  await wait(600);
  assert.equal((await w("/api/me")).data.feedback.length, 0);
});

test("coach meal plan: validation, delivered to the client, client cannot change it, removal", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Mia Plan", email: "mia@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "mia-pass-1234", privacy: true });
  await u("/api/profiel", "PUT", { naam: "Mia Plan", profiel: PROFIEL });
  const id = inv.data.id, put = (plan) => coach(`/api/coach/clients/${id}`, "PUT", { maaltijdplan: plan });
  assert.equal((await put({ maaltijden: [] })).status, 400);
  assert.equal((await put({ maaltijden: [{ naam: "X", items: [{ key: "nope", g: 100 }] }] })).status, 400, "unknown food");
  assert.equal((await put({ maaltijden: [{ naam: "X", items: [{ key: "kip", g: 5000 }] }] })).status, 400, "grams");
  assert.equal((await put({ maaltijden: [{ naam: "Only training", train: true, items: [{ key: "kip", g: 100 }] }] })).status, 400, "needs an everyday meal");
  const plan = { maaltijden: [{ naam: "Ontbijt", dagboek: "ontbijt", items: [{ key: "brood", g: 70 }, { key: "ei", g: 120 }] },
    { naam: "Pot", dagboek: "lunch", notitie: "Kook de avond ervoor.", items: [{ key: "kip", g: 150 }, { key: "dhal", g: 125 }, { key: "groente", g: 200, vast: true }] }] };
  const ok = await put(plan);
  assert.equal(ok.status, 200); assert.equal(ok.data.maaltijdplan.maaltijden[1].notitie, "Kook de avond ervoor.");
  assert.equal(ok.data.maaltijdplan.maaltijden[0].items[1].vast, false);
  const me = (await u("/api/me")).data;
  assert.equal(me.profiel.maaltijdplan.maaltijden.length, 2);
  const own = await u("/api/profiel", "PUT", { naam: "Mia Plan", profiel: { ...me.profiel, maaltijdplan: { maaltijden: [] } } });
  assert.equal(own.data.profiel.maaltijdplan.maaltijden.length, 2, "client cannot replace the coach's plan");
  // the client's own products can be used
  const prod = await u("/api/producten", "POST", { naam: "Fernandes volkoren", kcal: 245, eiwit: 11, koolh: 40, vet: 3.4, rol: "koolh", in_menu: false });
  assert.equal((await put({ maaltijden: [{ naam: "Brood", dagboek: "ontbijt", items: [{ key: `p${prod.data.id}`, g: 70 }] }] })).status, 200);
  assert.equal((await put(null)).data.maaltijdplan, null);
  assert.equal((await u("/api/me")).data.profiel.maaltijdplan, undefined);
});

test("messages: client ↔ coach, read status, check-in feedback, photos, isolation", async () => {
  assert.equal((await anna("/api/berichten", "POST", { tekst: "" })).status, 400);
  const a = await anna("/api/berichten", "POST", { tekst: "Mag ik rijst vervangen door cassave?" });
  assert.equal(a.status, 201); assert.equal(a.data.berichten.at(-1).van, "client");
  const row = (await coach("/api/coach/clients")).data.find((x) => x.id === annaId);
  assert.equal(row.ongelezen, 1, "coach sees 1 unread");
  const cm = await coach(`/api/coach/clients/${annaId}/berichten`);
  assert.equal(cm.data.berichten[0].gelezen === null, false, "opening the chat marks client messages read");
  assert.equal((await coach("/api/coach/clients")).data.find((x) => x.id === annaId).ongelezen, 0);
  // feedback on a check-in
  const k = (await coach(`/api/coach/clients/${annaId}`)).data.checkins[0];
  assert.equal((await coach(`/api/coach/clients/${annaId}/berichten`, "POST", { tekst: "x", checkin_id: 999999 })).status, 404);
  await coach(`/api/coach/clients/${annaId}/berichten`, "POST", { tekst: "Sterke week! Iets meer eiwit bij het ontbijt.", checkin_id: k.id });
  const me = (await anna("/api/me")).data;
  assert.equal(me.ongelezen, 1); assert.equal(me.feedback.at(-1).checkin_id, k.id);
  assert.equal((await anna("/api/berichten/ongelezen")).data.n, 1);
  await anna("/api/berichten");
  assert.equal((await anna("/api/berichten/ongelezen")).data.n, 0, "client read it");
  // photo message
  const jpeg = new Uint8Array(800).fill(3); jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
  const ph = await anna("/api/berichten/foto?tekst=Mijn%20lunch", "POST", jpeg, { "content-type": "image/jpeg" });
  const pid = ph.data.berichten.at(-1).id;
  assert.equal(ph.data.berichten.at(-1).foto, true);
  assert.equal((await coach(`/api/coach/berichten/foto/${pid}`)).status, 200);
  assert.equal((await bram(`/api/berichten/foto/${pid}`)).status, 404, "other client");
  assert.deepEqual((await bram("/api/berichten")).data.berichten, [], "bram sees none of anna's messages");
});

test("push: subscribe, VAPID-signed delivery, pending text, gone endpoints, reminders", async () => {
  assert.equal((await anon("/api/push/subscribe", "POST", { endpoint: `http://127.0.0.1:${PUSH_PORT}/sub/x` })).status, 401);
  assert.equal((await anna("/api/push/subscribe", "POST", { endpoint: "http://evil.example/x" })).status, 400);
  assert.equal((await anna("/api/push/subscribe", "POST", { endpoint: `http://127.0.0.1:${PUSH_PORT}/sub/anna` })).status, 200);
  assert.equal((await coach("/api/push/subscribe", "POST", { endpoint: `http://127.0.0.1:${PUSH_PORT}/sub/coach-gone`, role: "coach" })).status, 200);
  await anna("/api/push/pending"); // clear anything queued earlier
  pushes.length = 0;
  await coach(`/api/coach/clients/${annaId}/berichten`, "POST", { tekst: "Hoe gaat het met de training?" });
  for (let i = 0; i < 20 && !pushes.some((p) => p.path === "/sub/anna"); i++) await new Promise((r) => setTimeout(r, 100));
  const p = pushes.find((x) => x.path === "/sub/anna");
  assert.ok(p, "push delivered to the client's endpoint");
  assert.equal(p.body, "", "no payload: content stays on our server");
  // verify the VAPID JWT with the public key
  const [, jwt] = p.auth.match(/^vapid t=([^,]+), k=/);
  const [h, c, sig] = jwt.split(".");
  const claims = JSON.parse(Buffer.from(c, "base64url"));
  assert.equal(claims.aud, `http://127.0.0.1:${PUSH_PORT}`);
  assert.ok(claims.exp > Date.now() / 1000);
  const v = createVerify("SHA256"); v.update(`${h}.${c}`);
  assert.ok(v.verify({ key: vapid.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")), "valid ES256 signature");
  // the service worker then fetches the text with the client's cookie, exactly once
  const pend = (await anna("/api/push/pending")).data.notificaties;
  assert.equal(pend.at(-1).titel, "Nieuw bericht van uw coach"); assert.equal(pend.at(-1).url, "/app/?v=coach");
  assert.deepEqual((await anna("/api/push/pending")).data.notificaties, []);
  // client message → coach push; the coach endpoint answers 410 Gone and gets removed
  pushes.length = 0;
  await anna("/api/berichten", "POST", { tekst: "Goed!" });
  for (let i = 0; i < 20 && !pushes.some((x) => x.path === "/sub/coach-gone"); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(pushes.some((x) => x.path === "/sub/coach-gone"));
  await new Promise((r) => setTimeout(r, 200));
  pushes.length = 0;
  await anna("/api/berichten", "POST", { tekst: "Nog een" });
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!pushes.some((x) => x.path === "/sub/coach-gone"), "410 endpoint was deleted");
  // reminders: anna's last check-in is older than a week (2026-09-28 in test data is recent enough?) → run the scheduler
  pushes.length = 0;
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  const rem = (await anna("/api/push/pending")).data.notificaties.map((n) => n.titel);
  assert.ok(rem.every((t) => /check-in|progressiefoto/.test(t)));
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  assert.deepEqual((await anna("/api/push/pending")).data.notificaties, [], "no duplicate reminder the same day");
});

test("security: cross-origin writes, non-JSON bodies, lockout, deactivation", async () => {
  assert.equal((await anna("/api/profiel", "PUT", { naam: "x" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await fetch(`${BASE}/api/login`, { method: "POST", body: "email=a" })).status, 415);
  const x = client();
  const codes = [];
  for (let i = 0; i < 9; i++) codes.push((await x("/api/login", "POST", { email: "nobody@t.nl", password: "wrong" })).status);
  assert.ok(codes.includes(429), `lockout expected, got ${codes}`);
  assert.equal((await coach(`/api/coach/clients/${annaId}`, "PUT", { actief: false })).status, 200);
  assert.equal((await anna("/api/me")).status, 401, "deactivation ends the session");
  await coach(`/api/coach/clients/${annaId}`, "PUT", { actief: true });
});

test("backups: coach export and weekly snapshot", async () => {
  const exp = await coach("/api/coach/export");
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get("content-disposition"), /attachment/);
  const raw = JSON.stringify(exp.data);
  assert.ok(!raw.includes("pw_hash") && !raw.includes("pbkdf2$"), "no password hashes in exports");
  assert.equal(exp.data.clients.find((c) => c.email === "anna@t.nl").checkins.length, 1);
  assert.equal(exp.data.clients.find((c) => c.email === "anna@t.nl").workouts.length, 1);
  assert.equal(exp.data.clients.find((c) => c.email === "anna@t.nl").producten.length, 1);
  assert.equal(exp.data.clients.find((c) => c.email === "anna@t.nl").dagboek.length, 2);
  // opening the client list triggers the weekly snapshot in the background
  await coach("/api/coach/clients");
  await new Promise((r) => setTimeout(r, 1500));
  const out = wrangler(["kv", "key", "list", "--binding", "BACKUPS", "--local", "--persist-to", persist, "--config", "wrangler.test.jsonc"]);
  const keys = JSON.parse(out.slice(out.indexOf("[")));
  assert.ok(keys.some((k) => k.name.startsWith("backup/")), "dashboard visit wrote a snapshot");
  assert.ok(keys.some((k) => k.name === "meta:laatste"));
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200, "cron entry point still works");
});

test("deleting a client removes all their data", async () => {
  assert.equal((await coach(`/api/coach/clients/${annaId}`, "DELETE")).status, 200);
  assert.equal((await coach(`/api/coach/clients/${annaId}`)).status, 404);
  assert.equal((await anna("/api/me")).status, 401);
});

test("custom programs: build, validate, assign, log, protect logged days, isolation", async () => {
  const def = (extra = {}) => ({ naam: "Kracht 3x", data: { weken: 6, deload: true,
    oefeningen: { c_hipthr01: { n: "Hip Thrust", eq: "Barbell", m: ["glutes"], s: ["hams"], rust: 120, cue: "Knijp bovenin." } },
    dagen: [{ naam: "Onderlichaam", type: "lower", ex: [{ id: "hack_squat", reps: [8, 8, 8] }, { id: "c_hipthr01", reps: [10, 10] }] },
            { naam: "Bovenlichaam", type: "upper", ex: [{ id: "flat_db_press", reps: [10, 8] }] }], ...extra } });
  assert.equal((await coach("/api/coach/programmas", "POST", { ...def(), data: { ...def().data, dagen: [{ naam: "X", ex: [{ id: "moonwalk", reps: [5] }] }] } })).status, 400);
  assert.equal((await coach("/api/coach/programmas", "POST", { ...def(), data: { ...def().data, weken: 30 } })).status, 400);
  assert.equal((await coach("/api/coach/programmas", "POST", { ...def(), data: { ...def().data, dagen: [{ naam: "X", ex: [{ id: "hack_squat", reps: [0] }] }] } })).status, 400);
  const p = await coach("/api/coach/programmas", "POST", def());
  // a fresh client for this test (anna was deleted by an earlier test)
  const lia = client();
  const inv = await coach("/api/coach/clients", "POST", { naam: "Lia", email: "lia@t.nl" });
  await lia("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "lia-pass-123", privacy: true });
  const liaId = inv.data.id;
  assert.equal(p.status, 201); assert.match(p.data.id, /^c\d+$/);
  assert.deepEqual(p.data.dagen.map((d) => d.key), ["d1", "d2"]);
  // assign to lia → she receives the definition incl. the custom exercise
  await coach(`/api/coach/clients/${liaId}`, "PUT", { programma: { id: p.data.id, start: "2026-09-29" } });
  const me = (await lia("/api/me")).data;
  assert.equal(me.programmaDef.id, p.data.id); assert.equal(me.programmaDef.oefeningen.c_hipthr01.n, "Hip Thrust");
  const w = await lia("/api/workouts", "PUT", { programma: p.data.id, week: 1, dag: "d1", datum: "2026-09-29", sets: { c_hipthr01: [{ kg: 60, reps: 10, ok: true }] }, notitie: "", afgerond: true });
  assert.equal(w.status, 200);
  assert.equal((await lia("/api/workouts", "PUT", { programma: p.data.id, week: 7, dag: "d1", datum: "2026-09-29", sets: {}, notitie: "" })).status, 400, "week beyond program");
  assert.equal((await lia("/api/workouts", "PUT", { programma: p.data.id, week: 1, dag: "pushA", datum: "2026-09-29", sets: {}, notitie: "" })).status, 400, "day of another program");
  // with logs, days/weeks can grow but not shrink; assigned programs cannot be deleted
  const pid = p.data.id.slice(1);
  assert.equal((await coach(`/api/coach/programmas/${pid}`, "PUT", { ...def(), data: { ...def().data, dagen: def().data.dagen.slice(0, 1) } })).status, 409);
  assert.equal((await coach(`/api/coach/programmas/${pid}`, "PUT", { ...def(), naam: "Kracht 3x v2", data: { ...def().data, weken: 8 } })).status, 200);
  assert.equal((await coach(`/api/coach/programmas/${pid}`, "DELETE")).status, 409);
  assert.equal((await coach("/api/coach/programmas")).data.find((x) => x.id === p.data.id).clienten, 1);
  // another coach can neither see nor assign it
  const other = client();
  await other("/api/coach/signup", "POST", { naam: "Coach Three", email: "three@t.nl", password: "coach-three-pass", akkoord: true }).then((r) => pay(r.data.url) && other(`/api/coach/checkout?session_id=${r.data.url.split("/").pop()}`));
  assert.equal((await other(`/api/coach/programmas/${pid}`)).status, 404);
  const pim = await other("/api/coach/clients", "POST", { naam: "Tom", email: "tom@t.nl" });
  assert.equal((await other(`/api/coach/clients/${pim.data.id}`, "PUT", { programma: { id: p.data.id, start: "2026-09-29" } })).status, 404);
});

test("branding: contrast check, logo upload, clients see their coach's brand", async () => {
  assert.equal((await coach("/api/coach/merk", "PUT", { naam: "Fit Lab", kleur: "#1a1a2e" })).status, 400, "too dark on black");
  assert.equal((await coach("/api/coach/merk", "PUT", { naam: "Fit Lab", kleur: "red" })).status, 400);
  const m = await coach("/api/coach/merk", "PUT", { naam: "Fit Lab", kleur: "#4fd1c5" });
  assert.deepEqual(m.data.merk, { naam: "Fit Lab", kleur: "#4fd1c5", logo: null });
  const png = new Uint8Array(300).fill(1); png.set([0x89, 0x50, 0x4e, 0x47]);
  assert.equal((await coach("/api/coach/merk/logo", "POST", new Uint8Array(300).fill(1), { "content-type": "image/png" })).status, 415);
  const up = await coach("/api/coach/merk/logo", "POST", png, { "content-type": "image/png" });
  assert.match(up.data.merk.logo, /^\/api\/merk\/\d+\/logo\?v=/);
  const logo = await fetch(BASE + up.data.merk.logo);
  assert.equal(logo.status, 200); assert.equal(logo.headers.get("content-type"), "image/png");
  // an invited client of this coach receives the branding
  const kim = client();
  const inv = await coach("/api/coach/clients", "POST", { naam: "Ruben", email: "ruben@t.nl" });
  await kim("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "ruben-pass-1", privacy: true });
  assert.equal((await kim("/api/me")).data.merk.naam, "Fit Lab");
  assert.equal((await coach("/api/coach/me")).data.merk.kleur, "#4fd1c5");
  await coach("/api/coach/merk/logo", "DELETE");
  await coach("/api/coach/merk", "PUT", { naam: "", kleur: "" });
  assert.equal((await kim("/api/me")).data.merk, null, "back to DCRAMERE defaults");
});

test("demo client: full example data, once per coach, cannot log in", async () => {
  const d = await coach("/api/coach/demo", "POST", {});
  assert.equal(d.status, 201);
  assert.equal((await coach("/api/coach/demo", "POST", {})).status, 409);
  const c = (await coach(`/api/coach/clients/${d.data.id}`)).data;
  assert.equal(c.metingen.length, 7); assert.equal(c.checkins.length, 6); assert.equal(c.workouts.length, 5);
  assert.equal(c.programma.id, "ppl12"); assert.ok(c.intake.doel);
  assert.ok((await coach("/api/coach/clients")).data.find((x) => x.id === d.data.id).demo);
  const x = client();
  const login = await x("/api/login", "POST", { email: `voorbeeld-${1}@demo.invalid`, password: "anything-at-all" });
  assert.ok([401, 429].includes(login.status), "demo account has no password (429 = lockout from earlier failed-login tests)");
  assert.ok(!(login.headers.get("set-cookie") || "").includes("vc="), "no session");
  assert.equal((await coach(`/api/coach/clients/${d.data.id}`, "DELETE")).status, 200);
});

test("stripe: prices, client checkout, payment → account, gating, portal, resubscribe", async () => {
  const pr = (await anon("/api/prijzen")).data;
  assert.deepEqual(pr.client, { bedrag: 79, valuta: "USD", interval: "month" });
  assert.equal(pr.coach.bedrag, 49);
  const buyer = client();
  assert.equal((await buyer("/api/checkout/client", "POST", { naam: "Kim", email: "kim@t.nl" })).status, 400, "terms not accepted");
  assert.equal((await buyer("/api/checkout/client", "POST", { naam: "Bram", email: "bram@t.nl", akkoord: true })).status, 409, "email of an invited client");
  const co = await buyer("/api/checkout/client", "POST", { naam: "Kim Klant", email: "kim@t.nl", akkoord: true });
  assert.equal(co.status, 200);
  const sid = co.data.url.split("/").pop();
  assert.equal(sessions.get(sid).price, "price_client");
  assert.match(sessions.get(sid).success_url, /\/app\/\?betaald=\{CHECKOUT_SESSION_ID\}$/);
  assert.deepEqual((await buyer(`/api/checkout/client?session_id=${sid}`)).data, { status: "open" }, "not paid yet → no account");
  pay(co.data.url);
  const done = await buyer(`/api/checkout/client?session_id=${sid}`);
  assert.equal(done.data.status, "complete"); assert.ok(done.data.invite); assert.equal(done.data.naam, "Kim Klant");
  assert.equal((await buyer("/api/invite", "POST", { token: done.data.invite, password: "kim-pass-12", privacy: true })).status, 200);
  const me = (await buyer("/api/me")).data;
  assert.deepEqual(me.abonnement, { status: "active", einde: 1790000000 });
  assert.equal((await buyer(`/api/checkout/client?session_id=${sid}`)).data.login, true, "second visit: log in instead of a new invite");
  // the client landed under the owner coach
  assert.ok((await coach("/api/coach/clients")).data.some((c) => c.email === "kim@t.nl"));
  // subscription cancelled via webhook → access paused (402), billing still reachable
  assert.equal((await webhook(subEvent("evt_1", "customer.subscription.updated", "sub_" + sid, "canceled"))).status, 200);
  const blocked = await buyer("/api/me");
  assert.equal(blocked.status, 402); assert.equal(blocked.data.code, "abonnement");
  assert.match((await buyer("/api/billing/portal", "POST", {})).data.url, /billing\.stripe\.test\/cus_/);
  const again = await buyer("/api/billing/checkout", "POST", {});
  assert.equal(sessions.get(again.data.url.split("/").pop()).customer, "cus_" + sid, "resubscribe reuses the Stripe customer");
  await webhook(subEvent("evt_2", "customer.subscription.updated", "sub_" + sid, "active"));
  assert.equal((await buyer("/api/me")).status, 200, "access restored");
  // invited clients have no Stripe portal
  assert.equal((await bram("/api/billing/portal", "POST", {})).status, 400);
});

test("stripe webhook: signature and idempotency", async () => {
  assert.equal((await webhook(subEvent("evt_3", "customer.subscription.updated", "sub_x", "active"), "t=1,v1=deadbeef")).status, 400);
  const r1 = await (await webhook(subEvent("evt_4", "customer.subscription.updated", "sub_x", "active"))).json();
  const r2 = await (await webhook(subEvent("evt_4", "customer.subscription.updated", "sub_x", "active"))).json();
  assert.equal(r1.ok, true); assert.equal(r2.dubbel, true);
});

test("platform: coach signup → payment → isolated dashboard; owner overview", async () => {
  const k = client();
  assert.equal((await k("/api/coach/signup", "POST", { naam: "Coach Two", email: "two@t.nl", password: "short", akkoord: true })).status, 400);
  const su = await k("/api/coach/signup", "POST", { naam: "Coach Two", email: "two@t.nl", password: "coach-two-pass", akkoord: true });
  assert.equal(su.status, 201);
  assert.equal(sessions.get(su.data.url.split("/").pop()).price, "price_coach");
  const me = (await k("/api/coach/me")).data;
  assert.equal(me.status, "betaling"); assert.equal(me.isOwner, false);
  const locked = await k("/api/coach/clients");
  assert.equal(locked.status, 402); assert.equal(locked.data.code, "abonnement");
  const sid = pay(su.data.url);
  assert.equal((await k(`/api/coach/checkout?session_id=${sid}`)).data.coachStatus, "actief");
  assert.deepEqual((await k("/api/coach/clients")).data, [], "a new coach sees none of the owner's clients");
  const inv = await k("/api/coach/clients", "POST", { naam: "Pim", email: "pim@t.nl" });
  assert.match(inv.data.link, /\/app\/\?invite=/);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`)).status, 404, "owner cannot open another coach's client");
  assert.equal((await k("/api/coach/admin/coaches")).status, 403);
  const all = (await coach("/api/coach/admin/coaches")).data;
  assert.equal(all.find((x) => x.email === "two@t.nl").clienten, 1);
  assert.equal(all.find((x) => x.is_owner).email, "coach@t.nl");
  // platform subscription ends → dashboard locked, billing portal still available
  await webhook(subEvent("evt_5", "customer.subscription.deleted", "sub_" + sid, "canceled"));
  assert.equal((await k("/api/coach/clients")).status, 402);
  assert.match((await k("/api/coach/billing/portal", "POST", {})).data.url, /billing/);
});

test("avatars: client and coach photos, validation, access control", async () => {
  const jpg = new Uint8Array(400).fill(7); jpg.set([0xff, 0xd8, 0xff, 0xe0]);
  const zoe = client(), other = client();
  const inv = await coach("/api/coach/clients", "POST", { naam: "Zoë Avatar", email: "zoe@t.nl" });
  await zoe("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "zoe-pass-123", privacy: true });
  assert.equal((await zoe("/api/avatar", "POST", new Uint8Array(400).fill(1), { "content-type": "image/jpeg" })).status, 415);
  const up = await zoe("/api/avatar", "POST", jpg, { "content-type": "image/jpeg" });
  assert.equal(up.status, 200); assert.match(up.data.avatar, new RegExp(`^/api/avatar/client/${inv.data.id}\\?v=`));
  assert.equal((await zoe("/api/me")).data.avatar, up.data.avatar);
  assert.equal((await zoe(up.data.avatar)).status, 200, "own photo");
  assert.equal((await coach(up.data.avatar)).status, 200, "own coach");
  assert.ok([401, 404].includes((await anon(up.data.avatar)).status), "not public");
  const oinv = await coach("/api/coach/clients", "POST", { naam: "Other", email: "other-av@t.nl" });
  await other("/api/invite", "POST", { token: tokenOf(oinv.data.link), password: "other-pass-1", privacy: true });
  assert.equal((await other(up.data.avatar)).status, 404, "other clients cannot see it");
  assert.equal((await coach("/api/coach/clients")).data.find((c) => c.id === inv.data.id).avatar, up.data.avatar);
  // coach photo is public and shown to the coach's clients
  const cu = await coach("/api/coach/avatar", "POST", jpg, { "content-type": "image/jpeg" });
  assert.equal(cu.status, 200);
  assert.equal((await zoe("/api/me")).data.coachAvatar, cu.data.avatar);
  const pub = await fetch(BASE + cu.data.avatar);
  assert.equal(pub.status, 200); assert.equal(pub.headers.get("content-type"), "image/jpeg");
  assert.equal((await zoe("/api/avatar", "DELETE")).data.avatar, null);
  assert.equal((await coach(up.data.avatar)).status, 404);
});

test("storefront: slug, publishing rules, public page, directory, requests → invite", async () => {
  const base = { titel: "Voedingscoach", bio: "Ik help u sterker en fitter te worden.", specialisaties: ["Vetverlies", "Spieropbouw"],
    pakketten: [{ naam: "Online", prijs: "$49", periode: "per maand", beschrijving: "Alles online", kenmerken: ["Plan", "Chat"] }],
    reviews: [{ naam: "Maya", tekst: "Top!" }], whatsapp: "+597 851-4920", instagram: "@fitlab" };
  assert.equal((await coach("/api/coach/winkel", "PUT", { slug: "A", winkel: base })).status, 400, "slug too short / uppercase");
  assert.equal((await coach("/api/coach/winkel", "PUT", { slug: "coach", winkel: base })).status, 409, "reserved");
  const draft = await coach("/api/coach/winkel", "PUT", { slug: "fit-lab", winkel: base });
  assert.equal(draft.status, 200, JSON.stringify(draft.data)); assert.equal(draft.data.winkel.gepubliceerd, false); assert.equal(draft.data.winkel.whatsapp, "5978514920");
  assert.equal((await fetch(`${BASE}/c/fit-lab`)).status, 404, "drafts are not public");
  assert.equal((await coach("/api/coach/winkel", "PUT", { slug: "fit-lab", winkel: { ...base, pakketten: [], gepubliceerd: true } })).status, 400, "needs a package");
  const pubd = await coach("/api/coach/winkel", "PUT", { slug: "fit-lab", winkel: { ...base, gepubliceerd: true, bio: "<script>x</script> sterk" } });
  assert.equal(pubd.status, 200); assert.match(pubd.data.url, /\/c\/fit-lab$/);
  const page = await fetch(`${BASE}/c/fit-lab`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Voedingscoach/); assert.match(html, /og:title/); assert.ok(!html.includes("<script>x</script>"), "escaped");
  assert.match(page.headers.get("content-security-policy") || "", /script-src 'self'/);
  assert.equal((await fetch(`${BASE}/c/does-not-exist`)).status, 404);
  const dir = (await anon("/api/winkels")).data;
  assert.equal(dir.find((k) => k.slug === "fit-lab").titel, "Voedingscoach");
  // a lapsed coach's storefront is hidden even when published
  const two = client();
  await two("/api/coach/login", "POST", { email: "two@t.nl", password: "coach-two-pass" }, { "cf-connecting-ip": "10.7.7.1" });
  assert.equal((await two("/api/coach/winkel", "PUT", { slug: "fit-lab", winkel: base })).status, 402, "lapsed coach cannot edit");
  // prospects send a request
  const ip = { "cf-connecting-ip": "10.7.7.2" };
  assert.equal((await anon("/api/winkel/fit-lab/aanvraag", "POST", { naam: "", email: "x@t.nl" }, ip)).status, 400);
  assert.equal((await anon("/api/winkel/nope-nope/aanvraag", "POST", { naam: "Lead", email: "lead@t.nl" }, ip)).status, 404);
  assert.equal((await anon("/api/winkel/fit-lab/aanvraag", "POST", { naam: "Bot", email: "bot@t.nl", website: "http://spam" }, ip)).status, 200, "honeypot: silently ignored");
  const ok = await anon("/api/winkel/fit-lab/aanvraag", "POST", { naam: "Lotte Lead", email: "lotte@t.nl", telefoon: "+597 123", pakket: "Online", doel: "5 kg kwijt" }, ip);
  assert.equal(ok.status, 201);
  assert.equal((await coach("/api/coach/me")).data.nieuweAanvragen, 1);
  const list = (await coach("/api/coach/aanvragen")).data;
  assert.equal(list.length, 1, "bot request not stored"); assert.equal(list[0].naam, "Lotte Lead");
  assert.deepEqual((await two("/api/coach/aanvragen")).status, 402);
  const inv = await coach(`/api/coach/aanvragen/${list[0].id}/uitnodigen`, "POST", {});
  assert.equal(inv.status, 201); assert.match(inv.data.link, /invite=/);
  assert.equal((await coach(`/api/coach/aanvragen/${list[0].id}/uitnodigen`, "POST", {})).status, 409);
  const cl = (await coach(`/api/coach/clients/${inv.data.id}`)).data;
  assert.equal(cl.email, "lotte@t.nl"); assert.match(cl.notities, /Pakket: Online/);
  assert.equal((await coach("/api/coach/aanvragen")).data[0].status, "uitgenodigd");
  assert.equal((await coach("/api/coach/me")).data.nieuweAanvragen, 0);
  // throttle: max 8 submissions per 15 minutes per IP
  const flood = { "cf-connecting-ip": "10.7.7.3" }; let last;
  for (let i = 0; i < 9; i++) last = await anon("/api/winkel/fit-lab/aanvraag", "POST", { naam: "F" + i, email: `f${i}@t.nl` }, flood);
  assert.equal(last.status, 429);
});

test("stripe connect: coach onboarding, own price, paying clients, storefront checkout", async () => {
  const k = client(), ip = { "cf-connecting-ip": "10.5.5.1" };
  assert.equal((await k("/api/coach/login", "POST", { email: "three@t.nl", password: "coach-three-pass" }, ip)).status, 200);
  let st = (await k("/api/coach/connect")).data;
  assert.equal(st.beschikbaar, true); assert.equal(st.status, null); assert.ok(st.landen.includes("BR"));
  assert.equal((await k("/api/coach/connect/prijs", "PUT", { bedrag: 99 })).status, 409, "connect first");
  assert.equal((await k("/api/coach/clients", "POST", { naam: "Too Soon", email: "soon@t.nl", betaalt: true })).status, 409, "not ready for payments");
  assert.equal((await k("/api/coach/connect", "POST", { land: "XX" })).status, 400);
  const start = await k("/api/coach/connect", "POST", { land: "BR" });
  assert.equal(start.status, 200); assert.match(start.data.url, /account_onboarding/);
  const acctId = [...accounts.keys()].pop(), a = accounts.get(acctId);
  assert.equal(a.country, "BR"); assert.equal(a.agreement, "recipient", "cross-border coach"); assert.equal(a.card, null);
  assert.equal((await k("/api/coach/connect")).data.status, "onboarding");
  onboard(acctId);
  st = (await k("/api/coach/connect")).data;
  assert.equal(st.status, "actief");
  assert.equal((await k("/api/coach/connect/prijs", "PUT", { bedrag: 2 })).status, 400);
  assert.deepEqual((await k("/api/coach/connect/prijs", "PUT", { bedrag: 120 })).data.prijs, { bedrag: 120, valuta: "USD" });
  const old = (await k("/api/coach/connect/prijs", "PUT", { bedrag: 129.5 })).data;
  assert.equal(old.prijs.bedrag, 129.5); assert.equal(deactivated.length, 1, "old price archived");
  assert.match((await k("/api/coach/connect/dashboard", "POST", {})).data.url, /express/);
  assert.equal((await coach("/api/coach/connect", "POST", { land: "US" })).status, 400, "owner is paid through the platform");
  // an invited client who pays via the app
  const inv = await k("/api/coach/clients", "POST", { naam: "Paula Pay", email: "paula@t.nl", betaalt: true });
  assert.equal(inv.status, 201);
  const paula = client();
  await paula("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "paula-pass-12", privacy: true });
  const locked = await paula("/api/me");
  assert.equal(locked.status, 402); assert.equal(locked.data.code, "abonnement");
  const info = (await paula("/api/billing/info")).data;
  assert.equal(info.status, "nodig"); assert.deepEqual(info.prijs, { bedrag: 129.5, valuta: "USD" }); assert.equal(info.coach, "Coach Three");
  const co = await paula("/api/billing/checkout", "POST", {});
  const ses = sessions.get(co.data.url.split("/").pop());
  assert.equal(ses.destination, acctId, "money goes to the coach"); assert.equal(ses.fee, null, "no platform fee by default");
  assert.equal(prices.get(ses.price).unit_amount, 12950);
  const done = await paula(`/api/checkout/client?session_id=${pay(co.data.url)}`);
  assert.equal(done.data.login, true);
  assert.equal((await paula("/api/me")).status, 200);
  const row = (await k("/api/coach/clients")).data.find((c) => c.email === "paula@t.nl");
  assert.equal(row.abonnement.status, "active");
  assert.equal((await k(`/api/coach/clients/${row.id}`, "PUT", { betaalt: false })).status, 409, "running subscription");
  // a free client can be switched to paying and back
  const free = await k("/api/coach/clients", "POST", { naam: "Free Fred", email: "fred@t.nl" });
  assert.equal((await k(`/api/coach/clients/${free.data.id}`, "PUT", { betaalt: true })).data.abonnement.status, "nodig");
  assert.equal((await k(`/api/coach/clients/${free.data.id}`, "PUT", { betaalt: false })).data.abonnement, null);
  // storefront: visitors subscribe directly at the coach's price
  const jpg = new Uint8Array(400).fill(7); jpg.set([0xff, 0xd8, 0xff, 0xe0]);
  await k("/api/coach/avatar", "POST", jpg, { "content-type": "image/jpeg" });
  await k("/api/coach/winkel", "PUT", { slug: "three-fit", winkel: { gepubliceerd: true, titel: "Coach", bio: "Bio", pakketten: [{ naam: "Online", prijs: "$129", periode: "", beschrijving: "", kenmerken: [] }] } });
  const page = await (await fetch(`${BASE}/c/three-fit?lang=en`)).text();
  assert.match(page, /data-sf-start/); assert.match(page, /\$129\.50 per month/);
  const sf = await anon("/api/winkel/three-fit/checkout", "POST", { naam: "Nina New", email: "nina@t.nl", akkoord: true }, { "cf-connecting-ip": "10.5.5.2" });
  assert.equal(sf.status, 200);
  const sfSes = sessions.get(sf.data.url.split("/").pop());
  assert.equal(sfSes.destination, acctId); assert.equal(sfSes.metadata.coach_id, String((await k("/api/coach/me")).data.id));
  const nina = await anon(`/api/checkout/client?session_id=${pay(sf.data.url)}`);
  assert.ok(nina.data.invite, "new client gets to choose a password");
  assert.ok((await k("/api/coach/clients")).data.some((c) => c.email === "nina@t.nl" && c.abonnement.status === "active"), "client belongs to this coach");
  assert.equal((await anon("/api/winkel/fit-lab/checkout", "POST", { naam: "X", email: "x@t.nl", akkoord: true }, { "cf-connecting-ip": "10.5.5.3" })).status, 200, "owner storefront uses the platform price");
});

test("languages: translated errors, account language, notifications and storefront", async () => {
  // errors follow the app's x-taal header, then the browser language
  const bad = await anon("/api/login", "POST", { email: "lang0@t.nl", password: "wrong-password" }, { "x-taal": "pt", "cf-connecting-ip": "10.6.6.1" });
  assert.equal(bad.data.error, "E-mail ou senha incorretos.");
  const al = await anon("/api/login", "POST", { email: "lang1@t.nl", password: "wrong-password" }, { "accept-language": "es-419,es;q=0.9", "cf-connecting-ip": "10.6.6.2" });
  assert.equal(al.data.error, "El correo o la contraseña no son correctos.");
  const nl = await anon("/api/login", "POST", { email: "lang2@t.nl", password: "wrong-password" }, { "cf-connecting-ip": "10.6.6.3" });
  assert.equal(nl.data.error, "E-mailadres of wachtwoord klopt niet.");
  // messages with values: the field name is translated as well
  const long = await coach("/api/coach/clients", "POST", { naam: "x".repeat(200), email: "long@t.nl" }, { "x-taal": "en" });
  assert.equal(long.status, 400); assert.match(long.data.error, /is too long\.$/);
  // the account language decides the language of push texts
  const ivy = client();
  const inv = await coach("/api/coach/clients", "POST", { naam: "Ivy Lang", email: "ivy@t.nl" });
  await ivy("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "ivy-pass-1234", privacy: true });
  assert.equal((await ivy("/api/taal", "PUT", { taal: "xx" })).status, 400);
  assert.equal((await ivy("/api/taal", "PUT", { taal: "en" })).status, 200);
  assert.equal((await ivy("/api/me")).data.taal, "en");
  await coach(`/api/coach/clients/${inv.data.id}/berichten`, "POST", { tekst: "Hoi Ivy" });
  await ivy("/api/push/subscribe", "POST", { endpoint: `http://127.0.0.1:${PUSH_PORT}/ivy`, role: "client" });
  await coach(`/api/coach/clients/${inv.data.id}/berichten`, "POST", { tekst: "Goed bezig" });
  const pend = (await ivy("/api/push/pending")).data.notificaties;
  assert.ok(pend.some((n) => n.titel === "New message from your coach" && n.tekst === "Goed bezig"), JSON.stringify(pend));
  assert.equal((await coach("/api/coach/taal", "PUT", { taal: "es" })).status, 200);
  assert.equal((await coach("/api/coach/me")).data.taal, "es");
  await coach("/api/coach/taal", "PUT", { taal: "nl" });
  // account deletion accepts the confirmation word in the user's language
  assert.equal((await ivy("/api/account/verwijderen", "POST", { password: "ivy-pass-1234", bevestig: "delete" }, { "cf-connecting-ip": "10.6.6.4" })).status, 200);
  // storefront: rendered server-side in the visitor's language, the coach's own text untouched
  const en = await (await fetch(`${BASE}/c/fit-lab?lang=en`)).text();
  assert.match(en, /<html lang="en"/); assert.match(en, /Request a spot with Coach/); assert.match(en, /Voedingscoach/);
  const es = await (await fetch(`${BASE}/c/fit-lab`, { headers: { cookie: "dc-taal=es" } })).text();
  assert.match(es, /Solicita una plaza con Coach/);
  const pt = await (await fetch(`${BASE}/c/fit-lab`, { headers: { "accept-language": "pt-BR,pt;q=0.9" } })).text();
  assert.match(pt, /Solicite uma vaga com Coach/);
});

test("root: old invite links go to /app/, landing page always reachable", async () => {
  const r1 = await fetch(`${BASE}/?invite=abc123`, { redirect: "manual" });
  assert.equal(r1.status, 302); assert.equal(new URL(r1.headers.get("location")).pathname + new URL(r1.headers.get("location")).search, "/app/?invite=abc123");
  const r2 = await fetch(`${BASE}/`, { redirect: "manual", headers: { cookie: "vc=something" } });
  assert.equal(r2.status, 200, "logged-in clients can still see the landing page");
  const r3 = await fetch(`${BASE}/`, { redirect: "manual" });
  assert.equal(r3.status, 200); assert.match(await r3.text(), /Start uw coaching/);
});

test("self-service: data export, account deletion cancels Stripe, health, owner system view", async () => {
  // a paying client (Stripe) with some data
  const buyer = client();
  const co = await buyer("/api/checkout/client", "POST", { naam: "Eva", email: "eva@t.nl", akkoord: true });
  const sid = pay(co.data.url);
  const done = await buyer(`/api/checkout/client?session_id=${sid}`);
  await buyer("/api/invite", "POST", { token: done.data.invite, password: "eva-pass-123", privacy: true });
  await buyer("/api/metingen", "POST", { datum: "2026-09-29", gewicht: 64 });
  await buyer("/api/berichten", "POST", { tekst: "Hallo" });
  const exp = await buyer("/api/account/export");
  assert.match(exp.headers.get("content-disposition"), /mijn-gegevens-/);
  assert.equal(exp.data.account.email, "eva@t.nl"); assert.equal(exp.data.metingen[0].gewicht, 64); assert.equal(exp.data.berichten[0].tekst, "Hallo");
  assert.ok(!JSON.stringify(exp.data).includes("pbkdf2"));
  assert.equal((await buyer("/api/account/verwijderen", "POST", { password: "eva-pass-123", bevestig: "ja" }, { "cf-connecting-ip": "10.9.9.9" })).status, 400);
  assert.equal((await buyer("/api/account/verwijderen", "POST", { password: "wrong-pass", bevestig: "VERWIJDEREN" }, { "cf-connecting-ip": "10.9.9.9" })).status, 400);
  const del = await buyer("/api/account/verwijderen", "POST", { password: "eva-pass-123", bevestig: "VERWIJDEREN" }, { "cf-connecting-ip": "10.9.9.9" });
  assert.equal(del.status, 200);
  assert.ok(cancelled.includes("sub_" + sid), "Stripe subscription cancelled");
  assert.equal((await buyer("/api/me")).status, 401);
  assert.ok(!(await coach("/api/coach/clients")).data.some((c) => c.email === "eva@t.nl"), "gone from the coach's list");
  // health + system view
  const h = await anon("/api/health");
  assert.equal(h.status, 200); assert.equal(h.data.db, true);
  const sys = await coach("/api/coach/admin/systeem");
  assert.equal(sys.status, 200); assert.equal(typeof sys.data.fouten24, "number"); assert.equal(sys.data.betalingen, true);
  const two = client();
  await two("/api/coach/login", "POST", { email: "three@t.nl", password: "coach-three-pass" }, { "cf-connecting-ip": "10.9.9.8" }); // active, non-owner coach
  assert.equal((await two("/api/coach/admin/systeem")).status, 403);
});

test("catch-up: unanswered check-ins of the last 7 days get their reply on the next scheduler run", async () => {
  const w = client();
  await w("/api/login", "POST", { email: "otto@t.nl", password: "otto-pass-123" }, { "cf-connecting-ip": "10.4.4.1" });
  assert.equal((await w("/api/me")).data.feedback.length, 0, "Otto checked in while automatic replies were off");
  // the coach can also ask for the reply right away
  const ottoId = (await coach("/api/coach/clients")).data.find((x) => x.email === "otto@t.nl").id;
  const kid = (await coach(`/api/coach/clients/${ottoId}`)).data.checkins[0].id;
  assert.equal((await coach(`/api/coach/clients/${ottoId}/checkins/999999/antwoord`, "POST", {})).status, 404);
  const now = await coach(`/api/coach/clients/${ottoId}/checkins/${kid}/antwoord`, "POST", {});
  assert.equal(now.data.feedback.length, 1); assert.equal(now.data.feedback[0].auto, 1);
  await coach("/api/coach/instellingen", "PUT", { autoCheckin: true });
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  const fb = (await w("/api/me")).data.feedback;
  assert.equal(fb.length, 1, "already answered by the button, the catch-up adds nothing"); assert.ok(fb[0].checkin_id);
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  assert.equal((await w("/api/me")).data.feedback.length, 1, "answered once");
});

test("email: coach gets an email copy of notifications, chat messages optional, can switch off", async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const st = (await coach("/api/coach/me")).data;
  assert.equal(st.emailAan, true); assert.equal(st.emailBerichten, false); assert.equal(st.emailBeschikbaar, true);
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Eva Mail", email: "eva-mail@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "eva-pass-1234", privacy: true });
  mails.length = 0;
  await u("/api/checkins", "POST", { datum: new Date().toISOString().slice(0, 10), energie: 3, honger: 3, slaap: 3, stress: 3, naleving: 3, training: 2, opmerking: "" });
  await wait(800);
  const m = mails.find((x) => /Eva Mail/.test(x.subject));
  assert.ok(m, "email for the check-in"); assert.deepEqual(m.to, ["coach@t.nl"]); assert.equal(m.auth, "Bearer re_test");
  assert.match(m.html, /\/coach\/#\/client\/\d+\/checkins/); assert.match(m.from, /DCRAMERE Coaching/);
  mails.length = 0;
  await u("/api/berichten", "POST", { tekst: "Vraagje" }); await wait(500);
  assert.equal(mails.length, 0, "no email per chat message by default");
  await coach("/api/coach/instellingen", "PUT", { emailBerichten: true });
  await u("/api/berichten", "POST", { tekst: "Nog een vraagje" }); await wait(500);
  assert.equal(mails.length, 1);
  await coach("/api/coach/instellingen", "PUT", { emailAan: false });
  await u("/api/berichten", "POST", { tekst: "Derde" }); await wait(500);
  assert.equal(mails.length, 1, "switched off");
  await coach("/api/coach/instellingen", "PUT", { emailAan: true, emailBerichten: false });
});

test("meal plan from the intake: own foods, same pot for lunch and dinner, once only", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Ivo Intake", email: "ivo@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "ivo-pass-1234", privacy: true });
  const intake = { doel: "Afvallen", eten: "Brood met ei, rijst met kip en bonen", koken: "avond", producten: ["kip", "rijst", "ei", "brood", "kidneybonen", "banaan", "nope"] };
  const it = await u("/api/intake", "PUT", intake);
  assert.deepEqual(it.data.producten, ["kip", "rijst", "ei", "brood", "kidneybonen", "banaan"], "unknown foods dropped");
  await u("/api/profiel", "PUT", { naam: "Ivo Intake", profiel: { ...PROFIEL, maaltijden: 3, trainingsdagen: [2, 4, 6] } });
  const r = await u("/api/metingen", "POST", { datum: "2026-10-10", gewicht: 80 });
  const plan = r.data.maaltijdplan;
  assert.ok(plan, "plan built after the first weigh-in");
  const allowed = new Set([...intake.producten, "groente", "olijfolie"]);
  const used = plan.maaltijden.flatMap((ml) => ml.items.map((i) => i.key));
  assert.ok(used.every((k) => allowed.has(k) || k === "kokosolie"), "only their own foods: " + used.join(","));
  const lunch = plan.maaltijden.find((x) => x.dagboek === "lunch"), avond = plan.maaltijden.find((x) => x.dagboek === "avond");
  assert.deepEqual(avond.items, lunch.items, "cooks the night before: same pot");
  assert.ok(plan.maaltijden.some((x) => x.train), "extra meal on training days");
  assert.equal((await u("/api/me")).data.profiel.maaltijdplan.maaltijden.length, plan.maaltijden.length);
  assert.ok((await coach("/api/push/pending")).status === 200);
  // the coach removes it → not rebuilt automatically
  await coach(`/api/coach/clients/${inv.data.id}`, "PUT", { maaltijdplan: null });
  const r2 = await u("/api/metingen", "POST", { datum: "2026-10-11", gewicht: 79.8 });
  assert.equal(r2.data.maaltijdplan, undefined);
  // switched off for the coach → nothing is built for a new client
  await coach("/api/coach/instellingen", "PUT", { autoPlan: false });
  const v = client(), inv2 = await coach("/api/coach/clients", "POST", { naam: "Nina Nee", email: "nina-nee@t.nl" });
  await v("/api/invite", "POST", { token: tokenOf(inv2.data.link), password: "nina-pass-1234", privacy: true });
  await v("/api/intake", "PUT", intake);
  await v("/api/profiel", "PUT", { naam: "Nina Nee", profiel: PROFIEL });
  assert.equal((await v("/api/metingen", "POST", { datum: "2026-10-10", gewicht: 70 })).data.maaltijdplan, undefined);
  await coach("/api/coach/instellingen", "PUT", { autoPlan: true });
});

test("blood tests: consent, manual entry, judged against the lab range, urgent values, coach brief, edit, isolation, delete", async () => {
  const u = client(), other = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Bea Bloed", email: "bea@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "bea-pass-1234", privacy: true });
  const inv2 = await coach("/api/coach/clients", "POST", { naam: "Olga Ander", email: "olga-bloed@t.nl" });
  await other("/api/invite", "POST", { token: tokenOf(inv2.data.link), password: "olga-pass-1234", privacy: true });
  await u("/api/profiel", "PUT", { naam: "Bea Bloed", profiel: PROFIEL });
  const waarden = [
    { naam: "Ferritine", waarde: "12", eenheid: "µg/L", ref_tekst: "15 - 150" },
    { naam: "Hemoglobine", waarde: "8,1", eenheid: "mmol/L", ref_tekst: "7.5 - 10.0" },
    { naam: "LDL cholesterol", waarde: 3.1, eenheid: "mmol/L", ref_tekst: "< 3.0" },
    { naam: "Vitamine D (25-OH)", waarde: 85, eenheid: "nmol/L", ref_tekst: "> 50" },
    { naam: "Urine kleur", waarde: "geel", eenheid: "" },
  ];
  // consent first; the coach sees nothing yet
  assert.equal((await u("/api/bloed", "POST", { datum: "2026-10-01", waarden })).status, 403);
  assert.equal((await u("/api/bloed/akkoord", "POST", { akkoord: false })).status, 400);
  assert.ok((await u("/api/bloed/akkoord", "POST", { akkoord: true })).data.bloedAkkoord > 0);
  assert.equal((await u("/api/bloed", "POST", { datum: "2026-10-01", waarden: [] })).status, 400);
  assert.equal((await u("/api/bloed", "POST", { datum: "2099-01-01", waarden })).status, 400, "future date");
  const drain = async () => { let all = [], n; do { n = (await coach("/api/push/pending")).data.notificaties || []; all = all.concat(n); } while (n.length); return all; };
  await drain();
  const r = await u("/api/bloed", "POST", { datum: "2026-10-01", lab: "Lab Suriname", waarden });
  assert.equal(r.status, 201);
  const b = r.data.bloed[0], by = (n) => b.waarden.find((w) => w.naam.startsWith(n));
  assert.equal(by("Ferritine").status, "laag"); assert.match(by("Ferritine").uitleg, /ijzer/i);
  assert.equal(by("Hemoglobine").waarde, 8.1, "decimal comma"); assert.equal(by("Hemoglobine").status, "normaal");
  assert.equal(by("LDL").status, "hoog"); assert.equal(by("Vitamine D").status, "normaal");
  assert.equal(by("Urine").status, "onbekend"); assert.equal(by("Urine").tekst, "geel");
  assert.equal(b.beoordeeld, 4); assert.equal(b.buiten, 2); assert.equal(b.urgent, false);
  assert.match(b.samenvatting, /2 van de 4/, "template summary without AI");
  assert.equal(b.coachNotitie, undefined, "the coach brief is not sent to the client");
  const n = await drain();
  assert.ok(n.some((x) => /Bea Bloed heeft een bloedonderzoek/.test(x.titel) && x.url.endsWith("/bloed")), JSON.stringify(n));
  // English for an English-speaking client
  const en = await u("/api/me", "GET", undefined, { "x-taal": "en" });
  assert.match(en.data.bloed[0].waarden.find((w) => w.status === "laag").uitleg, /iron/i);
  // second test: trend against the first, urgent value flags the coach
  const r2 = await u("/api/bloed", "POST", { datum: "2026-10-15", waarden: [{ naam: "Ferritin", waarde: 20, eenheid: "µg/L", ref_tekst: "15-150" }, { naam: "Kalium", waarde: 6.8, eenheid: "mmol/L", ref_tekst: "3.5 - 5.0" }] });
  const nieuw = r2.data.bloed[0];
  assert.equal(nieuw.datum, "2026-10-15", "newest first");
  assert.deepEqual(nieuw.waarden[0].vorige, { waarde: 12, datum: "2026-10-01" });
  assert.equal(nieuw.urgent, true);
  assert.ok((await drain()).some((x) => /^Let op/.test(x.titel)));
  // coach: list with brief, correction, upload needs consent confirmation, isolation, original files
  const cv = await coach(`/api/coach/clients/${inv.data.id}`);
  assert.equal(cv.data.bloed.length, 2); assert.ok(cv.data.bloed[0].coachNotitie.includes("Bea Bloed"));
  const fix = await coach(`/api/coach/clients/${inv.data.id}/bloed/${nieuw.id}`, "PUT", { waarden: [{ naam: "Kalium", waarde: 4.2, eenheid: "mmol/L", ref_tekst: "3.5 - 5.0" }] });
  assert.equal(fix.status, 200); assert.equal(fix.data.bloed[0].urgent, false); assert.equal(fix.data.bloed[0].datum, "2026-10-15", "date kept");
  const up = await coach(`/api/coach/clients/${inv.data.id}/bloed/upload`, "POST", new Uint8Array(100), { "content-type": "application/pdf" });
  assert.equal(up.status, 400, "coach must confirm consent");
  assert.equal((await u("/api/bloed/upload", "POST", new Uint8Array(100), { "content-type": "application/pdf" })).status, 503, "no AI in tests");
  assert.equal((await other(`/api/bloed/${nieuw.id}`, "PUT", { waarden })).status, 404);
  assert.equal((await other(`/api/bloed/${nieuw.id}/bestand/0`)).status, 404);
  assert.equal((await other(`/api/bloed/${nieuw.id}`, "DELETE")).data.bloed.length, 0);
  // export, delete
  assert.equal((await u("/api/account/export")).data.bloedonderzoek.length, 2);
  assert.equal((await u(`/api/bloed/${nieuw.id}`, "DELETE")).data.bloed.length, 1);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}/bloed/${b.id}`, "DELETE")).data.bloed.length, 0);
});

test("intake: training place, session length and favourite exercises → a tailored program the server accepts", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Tara Training", email: "tara@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "tara-pass-1234", privacy: true });
  const it = await u("/api/intake", "PUT", { doel: "Sterker worden", ervaring: "gevorderd", locatie: "thuis_db", duur: "45",
    oefeningen: ["goblet_squat", "push_ups", "push_ups", "nope", "<script>"] });
  assert.equal(it.status, 200);
  assert.deepEqual(it.data.oefeningen, ["goblet_squat", "push_ups"], "unknown and duplicate exercises dropped");
  assert.equal(it.data.locatie, "thuis_db"); assert.equal(it.data.duur, "45");
  assert.equal((await u("/api/intake", "PUT", { doel: "x", locatie: "maan", duur: "15" })).data.locatie, "", "unknown choices dropped");
  await u("/api/intake", "PUT", it.data);
  await u("/api/profiel", "PUT", { naam: "Tara Training", profiel: { ...PROFIEL, trainingsdagen: [1, 3, 5, 6] } });
  const c = (await coach(`/api/coach/clients/${inv.data.id}`)).data;
  assert.deepEqual(c.intake.oefeningen, ["goblet_squat", "push_ups"]);
  const def = TRL.opMaat(c.intake, c.profiel, c.naam);
  const r = await coach("/api/coach/programmas", "POST", def);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.dagen.length, 4);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`, "PUT", { programma: { id: r.data.id, start: "2026-10-19" } })).status, 200);
});

test("phone extras: daily overview at the client's local hour, icon badge count, translated manifest shortcuts", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Dana Dag", email: "dana@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "dana-pass-1234", privacy: true });
  await u("/api/profiel", "PUT", { naam: "Dana Dag", profiel: { ...PROFIEL, trainingsdagen: [0, 1, 2, 3, 4, 5] } });
  await u("/api/metingen", "POST", { datum: "2026-09-01", gewicht: 70 });
  assert.equal((await u("/api/dagoverzicht", "PUT", { uur: 3, tz: 0 })).status, 400);
  // pick the offset that makes "now" 07:xx local for Dana, so the hourly run sends it right away
  const d = (new Date().getUTCHours() - 7 + 24) % 24, tz = (d > 12 ? d - 24 : d) * 60; // a real offset (−11…+12 h) at any time of day
  assert.equal((await u("/api/dagoverzicht", "PUT", { uur: 7, tz })).data.dagoverzicht, 7);
  assert.equal((await u("/api/me")).data.dagoverzicht, 7);
  const drain = async () => { let all = [], n; do { n = (await u("/api/push/pending")).data.notificaties || []; all = all.concat(n); } while (n.length); return all; };
  await drain();
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  const sent = (await drain()).filter((n) => n.titel === "Uw dag in het kort");
  const dow = new Date(Date.now() - tz * 60000).getUTCDay();
  assert.equal(sent.length, 1, "sent once");
  assert.match(sent[0].tekst, dow === 6 ? /kcal · \d+ g eiwit · rustdag$/ : /kcal · \d+ g eiwit · trainingsdag$/);
  assert.equal((await fetch(`${BASE}/__scheduled`)).status, 200);
  assert.equal((await drain()).filter((n) => n.titel === "Uw dag in het kort").length, 0, "not twice on the same day");
  assert.equal((await u("/api/dagoverzicht", "PUT", { uur: null })).data.dagoverzicht, null);
  // badge: a due check-in (first weigh-in long ago, no check-in) + unread coach messages
  assert.equal((await u("/api/push/pending")).data.badge, 1);
  await coach(`/api/coach/clients/${inv.data.id}/berichten`, "POST", { tekst: "Hoi Dana" });
  assert.equal((await u("/api/push/pending")).data.badge, 2);
  // manifest shortcuts in the user's language
  const en = await (await fetch(`${BASE}/manifest.webmanifest`, { headers: { cookie: "dc-taal=en" } })).json();
  assert.equal(en.lang, "en"); assert.deepEqual(en.shortcuts.map((s) => s.url), ["/app/?v=checkin", "/app/?v=dagboek", "/app/?v=training", "/app/?v=coach"]);
  assert.equal(en.shortcuts[1].name, "Diary"); assert.equal(en.start_url, "/app/");
  const cm = await (await fetch(`${BASE}/coach.webmanifest`, { headers: { cookie: "dc-taal=es" } })).json();
  assert.equal(cm.scope, "/coach/"); assert.equal(cm.shortcuts.length, 3);
});

test("blood test recommendation plan: guidance per finding, kidney rule, cleared on correction, client notified", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Rik Raad", email: "rik-raad@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "rik-pass-1234", privacy: true });
  await u("/api/intake", "PUT", { doel: "Gezonder", eten: "Brood met hagelslag, rijst met kip", producten: ["kip", "rijst", "brood", "honing"] });
  await u("/api/bloed/akkoord", "POST", { akkoord: true });
  const r = await u("/api/bloed", "POST", { datum: "2026-10-10", waarden: [
    { naam: "Ferritine", waarde: 12, eenheid: "µg/L", ref_tekst: "15 - 150" }, { naam: "LDL", waarde: 4, eenheid: "mmol/L", ref_tekst: "< 3.0" },
    { naam: "Creatinine", waarde: 130, eenheid: "µmol/L", ref_tekst: "60 - 110" }, { naam: "TSH", waarde: 2, eenheid: "mU/L", ref_tekst: "0.4 - 4" }] });
  const id = r.data.bloed[0].id;
  assert.equal(r.data.bloed[0].advies, null, "made on request");
  assert.equal((await u(`/api/bloed/9999/advies`, "POST", {})).status, 404);
  const a = (await u(`/api/bloed/${id}/advies`, "POST", {})).data.bloed[0].advies;
  assert.equal(a.ai, false); assert.equal(a.taal, "nl");
  assert.equal(a.focus.length, 3, "one focus point per finding outside the range");
  assert.ok(a.meer.some((x) => /rood vlees/i.test(x.wat)) && a.meer.some((x) => /oplosbare vezels/.test(x.wat)), "iron and cholesterol guidance");
  assert.ok(a.minder.some((x) => /Extra eiwit/.test(x.wat)), "kidney value: no extra protein");
  assert.equal(new Set(a.meer.map((x) => x.wat)).size, a.meer.length, "no duplicate guidance");
  // the coach makes it again → the client is told; correcting the values clears the plan
  const drain = async () => { let all = [], n; do { n = (await u("/api/push/pending")).data.notificaties || []; all = all.concat(n); } while (n.length); return all; };
  await drain();
  const cv = await coach(`/api/coach/clients/${inv.data.id}/bloed/${id}/advies`, "POST", {});
  assert.ok(cv.data.bloed[0].advies);
  assert.ok((await drain()).some((n) => n.titel === "Uw aanbevelingsplan staat klaar"));
  const fix = await u(`/api/bloed/${id}`, "PUT", { waarden: [{ naam: "Ferritine", waarde: 40, eenheid: "µg/L", ref_tekst: "15 - 150" }] });
  assert.equal(fix.data.bloed[0].advies, null);
  const ok = (await u(`/api/bloed/${id}/advies`, "POST", {})).data.bloed[0].advies;
  assert.equal(ok.meer.length, 0); assert.match(ok.focus[0], /binnen het referentiebereik/);
  assert.ok((await u("/api/account/export")).data.bloedonderzoek[0].aanbevelingsplan);
});

test("blood plan → meal plan proposal: preview only, swaps with equal calories, same pot kept, apply via the normal save", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Mia Maal", email: "mia-maal@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "mia-pass-1234", privacy: true });
  await u("/api/profiel", "PUT", { naam: "Mia Maal", profiel: PROFIEL });
  await u("/api/metingen", "POST", { datum: "2026-10-01", gewicht: 70 });
  await u("/api/bloed/akkoord", "POST", { akkoord: true });
  const pot = [{ key: "kip", g: 150 }, { key: "rijstgekookt", g: 150 }, { key: "groente", g: 200, vast: true }];
  const plan = { maaltijden: [
    { naam: "Ontbijt", dagboek: "ontbijt", items: [{ key: "havermout", g: 60 }, { key: "honing", g: 7 }] },
    { naam: "Lunch", dagboek: "lunch", items: pot }, { naam: "Avond", dagboek: "avond", items: pot } ] };
  const id = (await u("/api/bloed", "POST", { datum: "2026-10-10", waarden: [
    { naam: "Glucose", waarde: 7.2, eenheid: "mmol/L", ref_tekst: "4.0 - 6.1" }, { naam: "Ferritine", waarde: 10, eenheid: "µg/L", ref_tekst: "15 - 150" }] })).data.id;
  const url = `/api/coach/clients/${inv.data.id}/bloed/${id}/maaltijdplan`;
  assert.equal((await coach(url, "POST", {})).status, 400, "recommendation plan first");
  await coach(`/api/coach/clients/${inv.data.id}/bloed/${id}/advies`, "POST", {});
  assert.equal((await coach(url, "POST", {})).status, 400, "no meal plan and no basis");
  // starting from a basis (the automatic menu in the dashboard) works without saving anything
  assert.equal((await coach(url, "POST", { basis: plan })).status, 200);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`)).data.maaltijdplan, null, "preview is not saved");
  await coach(`/api/coach/clients/${inv.data.id}`, "PUT", { maaltijdplan: plan });
  const r = await coach(url, "POST", {});
  assert.equal(r.status, 200); assert.equal(r.data.ai, false);
  const [ontbijt, lunch, avond] = r.data.voorstel.maaltijden;
  assert.ok(!ontbijt.items.some((x) => x.key === "honing"), "honey goes with high glucose");
  const bes = ontbijt.items.find((x) => x.key === "bessen");
  assert.ok(bes && bes.g >= 35 && bes.g <= 50, "same calories: " + JSON.stringify(bes));
  assert.ok(avond.items.some((x) => x.key === "gehakt"), "iron: red meat at dinner");
  assert.deepEqual(lunch.items, avond.items, "lunch and dinner stay one pot");
  assert.equal(avond.items.find((x) => x.key === "groente").vast, true, "fixed items stay fixed");
  assert.deepEqual(r.data.basis.maaltijden.map((m) => m.items.map((x) => x.key)), plan.maaltijden.map((m) => m.items.map((x) => x.key)), "basis = the current plan");
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`)).data.maaltijdplan.maaltijden[0].items[1].key, "honing", "still not saved");
  // apply = the normal save; the client gets it
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`, "PUT", { maaltijdplan: r.data.voorstel })).status, 200);
  assert.ok((await u("/api/me")).data.profiel.maaltijdplan.maaltijden[2].items.some((x) => x.key === "gehakt"));
  assert.equal((await u(url.replace(`/coach/clients/${inv.data.id}`, ""), "POST", {})).status, 404, "coach only");
});

test("weight unit preference: client and coach, kg kept with two decimals", async () => {
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Lars Pond", email: "lars-lb@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "lars-pass-1234", privacy: true });
  assert.equal((await u("/api/me")).data.gewichtEenheid, "kg", "default");
  assert.equal((await u("/api/eenheid", "PUT", { eenheid: "stone" })).status, 400);
  assert.equal((await u("/api/eenheid", "PUT", { eenheid: "lb" })).data.gewichtEenheid, "lb");
  assert.equal((await u("/api/me")).data.gewichtEenheid, "lb");
  assert.equal((await coach("/api/coach/eenheid", "PUT", { eenheid: "lb" })).status, 200);
  assert.equal((await coach("/api/coach/me")).data.gewichtEenheid, "lb");
  await coach("/api/coach/eenheid", "PUT", { eenheid: "kg" });
  await coach(`/api/coach/clients/${inv.data.id}`, "PUT", { programma: { id: "ppl12", start: "2026-10-05" } });
  const r = await u("/api/workouts", "PUT", { programma: "ppl12", week: 1, dag: "pushA", datum: "2026-10-05", sets: { incline_db_press: [{ kg: 45.359, reps: 8, ok: true }] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.workouts[0].sets.incline_db_press[0].kg, 45.36, "100 lb stays 100 lb");
});

test("evaluations: monthly after a complete photo set (shared), final by the coach (private until shared)", async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Eva Lueer", email: "eva-ev@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "eva-pass-1234", privacy: true });
  await u("/api/profiel", "PUT", { naam: "Eva Lueer", profiel: { ...PROFIEL, doel: -0.2, trainingsdagen: [1, 3, 5] } });
  const w = [[ "2026-09-01", 80 ], [ "2026-09-08", 79.4 ], [ "2026-09-15", 78.9 ], [ "2026-09-22", 78.5 ], [ "2026-09-29", 78 ]];
  for (const [datum, gewicht] of w) await u("/api/metingen", "POST", { datum, gewicht });
  for (const datum of ["2026-09-08", "2026-09-15", "2026-09-22"]) await u("/api/checkins", "POST", { datum, energie: 4, honger: 3, slaap: 4, stress: 2, naleving: 4, training: 3 });
  const jpeg = () => { const b = new Uint8Array(2000).fill(9); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };
  const foto = (datum, pose) => u(`/api/fotos?datum=${datum}&pose=${pose}`, "POST", jpeg(), { "content-type": "image/jpeg" });
  for (const p of ["voor", "achter", "zijkant"]) await foto("2026-09-01", p);
  await wait(800);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`)).data.evaluaties.length, 0, "the first set is the starting point");
  await foto("2026-09-29", "voor"); await foto("2026-09-29", "achter"); await wait(500);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`)).data.evaluaties.length, 0, "only when the set is complete");
  await foto("2026-09-29", "zijkant");
  let evs = [];
  for (let i = 0; i < 20 && !(evs[0] && evs[0].status === "klaar"); i++) { await wait(300); evs = (await coach(`/api/coach/clients/${inv.data.id}`)).data.evaluaties; }
  assert.equal(evs.length, 1); const m = evs[0];
  assert.equal(m.soort, "maand"); assert.equal(m.gedeeld, true); assert.equal(m.van, "2026-09-01"); assert.equal(m.tot, "2026-09-29");
  assert.equal(m.data.gewicht.verschil, -2); assert.equal(m.data.gewicht.doel, "op schema", "−0.6 %/week fits the fat-loss pace");
  assert.equal(m.data.checkins.aantal, 3); assert.equal(m.data.checkins.naleving, 4);
  assert.equal(m.data.fotos.voor.datum, "2026-09-01"); assert.equal(m.data.fotos.na.datum, "2026-09-29"); assert.ok(m.data.fotos.na.zijkant);
  assert.match(m.tekst, /80 naar 78 kg/); assert.ok(m.coachTekst);
  const me = (await u("/api/me")).data;
  assert.equal(me.evaluaties.length, 1); assert.equal(me.evaluaties[0].coachTekst, undefined, "coach notes stay with the coach");
  // re-uploading a photo of the same set does not create a second one
  await foto("2026-09-29", "voor"); await wait(500);
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}`)).data.evaluaties.length, 1);
  // final evaluation: whole period, not shared until the coach shares it
  const e = await coach(`/api/coach/clients/${inv.data.id}/evaluaties`, "POST", { soort: "eind", tot: "2026-09-30" });
  assert.equal(e.status, 201);
  const eind = e.data.evaluaties.find((x) => x.soort === "eind");
  assert.equal(eind.van, "2026-09-01"); assert.equal(eind.gedeeld, false); assert.equal(eind.status, "klaar");
  assert.equal((await u("/api/me")).data.evaluaties.length, 1);
  await coach(`/api/coach/clients/${inv.data.id}/evaluaties/${eind.id}`, "PUT", { gedeeld: true });
  assert.equal((await u("/api/me")).data.evaluaties.length, 2);
  // switched off → no automatic monthly evaluation
  await coach("/api/coach/instellingen", "PUT", { autoEvaluatie: false });
  assert.equal((await coach("/api/coach/me")).data.autoEvaluatie, false);
  await coach("/api/coach/instellingen", "PUT", { autoEvaluatie: true });
  assert.equal((await coach(`/api/coach/clients/${inv.data.id}/evaluaties/${eind.id}`, "DELETE")).data.evaluaties.length, 1);
});

test("programs: waves with %, custom exercises in seconds and per side, validation", async () => {
  const W = [{ reps: [5, 5, 5], pct: [65, 75, 85], plus: true }, { reps: [3, 3, 3], pct: [70, 80, 90], plus: true }];
  const body = (golf, eigen = {}) => ({ naam: "Wave test", data: { weken: 8, deload: false, oefeningen: { c_holdtest: { n: "Hold", eq: "Lichaamsgewicht", m: ["abs"], rust: 30, unit: "sec", side: true, cue: "x" }, ...eigen },
    dagen: [{ naam: "A", type: "lower", ex: [{ id: "back_squat", reps: [5, 5, 5], golf }, { id: "c_holdtest", reps: [30, 30] }] }] } });
  const r = await coach("/api/coach/programmas", "POST", body(W));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.deepEqual(r.data.dagen[0].ex[0].golf, W); assert.equal(r.data.oefeningen.c_holdtest.unit, "sec"); assert.equal(r.data.oefeningen.c_holdtest.side, true);
  assert.equal((await coach("/api/coach/programmas", "POST", body([W[0]]))).status, 400, "a wave needs at least 2 weeks");
  assert.equal((await coach("/api/coach/programmas", "POST", body([{ reps: [5, 5], pct: [65] }, W[1]]))).status, 400, "one % per set");
  assert.equal((await coach("/api/coach/programmas", "POST", body([{ reps: [5], pct: [150] }, W[1]]))).status, 400, "% range");
  const bad = await coach("/api/coach/programmas", "POST", body(W, { c_holdtest: { n: "Hold", eq: "Lichaamsgewicht", m: ["abs"], unit: "minutes" } }));
  assert.equal(bad.data.oefeningen.c_holdtest.unit, undefined, "unknown unit dropped");
  await coach(`/api/coach/programmas/${r.data.id.slice(1)}`, "DELETE");
  await coach(`/api/coach/programmas/${bad.data.id.slice(1)}`, "DELETE");
});

test("programs: days limited to some weeks (phases, recovery weeks), named phases, minutes", async () => {
  const ex = [{ id: "push_ups", reps: [15, 15] }];
  const body = (extra = {}) => ({ naam: "Phased", data: { weken: 4, deload: false, oefeningen: { c_bwtest: { n: "Weighted dips", eq: "Overig", m: ["triceps"], cue: "x", lg: 1 }, c_videotest: { n: "Video", eq: "Lichaamsgewicht", m: ["abs"], unit: "min", cue: "x" } },
    dagen: [{ naam: "A", ex, weken: [1, 2, 3] }, { naam: "Rec", ex: [{ id: "c_videotest", reps: [60] }], weken: [4] }, { naam: "Every", ex, weken: [1, 2, 3, 4] }],
    fasen: [{ van: 1, tot: 3, naam: "Phase 1", tekst: "Build" }, { van: 4, tot: 4, naam: "Recovery", licht: true }], ...extra } });
  const r = await coach("/api/coach/programmas", "POST", body());
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.deepEqual(r.data.dagen.map((d) => d.weken || null), [[1, 2, 3], [4], null], "all weeks = no limit");
  assert.equal(r.data.oefeningen.c_videotest.unit, "min"); assert.equal(r.data.oefeningen.c_bwtest.lg, 1); assert.equal(r.data.fasen[1].naam, "Recovery"); assert.equal(r.data.fasen[1].licht, true); assert.equal(r.data.fasen[0].licht, undefined);
  const list = (await coach("/api/coach/programmas")).data.find((p) => p.id === r.data.id);
  assert.equal(list.dagen, 2, "trainings per week = the busiest week");
  const bad = (d) => coach("/api/coach/programmas", "POST", body(d));
  assert.equal((await bad({ dagen: [{ naam: "A", ex, weken: [5] }] })).status, 400, "week beyond the program");
  assert.equal((await bad({ dagen: Array.from({ length: 8 }, (_, i) => ({ naam: `D${i}`, ex })) })).status, 400, "8 in one week");
  assert.equal((await bad({ dagen: Array.from({ length: 8 }, (_, i) => ({ naam: `D${i}`, ex, weken: [i < 4 ? 1 : 2] })) })).status, 201, "8 days over 2 weeks is fine");
  assert.equal((await bad({ fasen: [{ van: 3, tot: 2, naam: "x" }] })).status, 400, "phase weeks");
  // a client can't log a day in a week it isn't scheduled
  const u = client(), inv = await coach("/api/coach/clients", "POST", { naam: "Fay Fase", email: "fay-fase@t.nl" });
  await u("/api/invite", "POST", { token: tokenOf(inv.data.link), password: "fay-pass-1234", privacy: true });
  await coach(`/api/coach/clients/${inv.data.id}`, "PUT", { programma: { id: r.data.id, start: "2026-09-28" } });
  const put = (week, dag) => u("/api/workouts", "PUT", { programma: r.data.id, week, dag, datum: "2026-09-28", sets: {}, notitie: "" });
  assert.equal((await put(1, "d1")).status, 200);
  assert.equal((await put(4, "d1")).status, 400, "A is not on the schedule in week 4");
  assert.equal((await put(4, "d2")).status, 200);
  // long days (P90X: 24 moves + 12 ab moves): up to 40 exercises in a day, and all of them can be logged
  const many = (n) => Array.from({ length: n }, () => ex[0]);
  assert.equal((await bad({ dagen: [{ naam: "Long", ex: many(40) }] })).status, 201, "40 exercises");
  assert.equal((await bad({ dagen: [{ naam: "Long", ex: many(41) }] })).status, 400, "41 exercises");
  const log = (n) => u("/api/workouts", "PUT", { programma: r.data.id, week: 1, dag: "d1", datum: "2026-09-28", notitie: "", sets: Object.fromEntries(Array.from({ length: n }, (_, i) => [`c_move${i}`, [{ kg: null, reps: 25, ok: true }]])) });
  assert.equal((await log(40)).status, 200, "log 40"); assert.equal((await log(41)).status, 400, "log 41");
  await coach(`/api/coach/clients/${inv.data.id}`, "DELETE");
});
