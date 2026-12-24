// A spoken app request end to end: a throwaway account linked to an OpenBelt workspace says it (macOS `say`), uploaded as a
// board does, through Whisper, the router and the builder. Proves the app is live in OpenBelt, the board shows its name, and
// a second memo changes that app instead of making another.
//
// Look at the Paperbot collection on the workspace's Apps page yourself: only a signed-in person can read it.
//
//   AI=remote sh tools/local-worker.sh --var OPENBELT_URL:https://acme.dev.openbelt.dev:8471 &
//   OPENBELT_TOKEN_FILE=<file with the dev server's token> node tools/e2e/voice-app.mjs --openbelt https://acme.dev.openbelt.dev:8471 \
//     ["make me a game where ..." ["now make the ..."]]
//
// Writes build/e2e/voice-app.json; exit 1 if a step failed. Each build costs up to $0.25.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpClient, openbeltArgs } from "./openbelt.mjs";

const args = process.argv.slice(2);
const { url: OB, token: OB_TOKEN } = openbeltArgs(args);
const B = (process.env.BASE ?? "http://127.0.0.1:8787").replace(/\/$/, "");
if (/paperbot\.ca$|workers\.dev$/.test(B) && !/dev\.paperbot\.ca$/.test(B)) { console.error("Not against production."); process.exit(2); }
const said = args.filter((a, i) => a !== "--openbelt" && args[i - 1] !== "--openbelt");
const [MAKE, CHANGE] = said.length ? said : ["Make me a game where a shark eats fish and gets bigger.", "In my shark game, make the shark green."];
const mcp = mcpClient(OB, OB_TOKEN, "voice-app-e2e");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) }); console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : `  ${String(detail).slice(0, 400)}`}`); };

// ---- a throwaway account, linked to the workspace, with a board token ----
let cookie = "";
const web = async (path, method = "GET", body) => {
  const r = await fetch(B + path, { method, headers: { origin: B, cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  if (r.headers.getSetCookie().length) cookie = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
};
const owner = readFileSync("build/.dev.vars", "utf8").match(/^DEVICE_TOKEN=(.+)$/m)[1].trim();
const admin = async (path, body) => {
  const r = await fetch(B + path, { method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
};
const dir = mkdtempSync(join(tmpdir(), "paperbot-voice-app-"));
const tag = Date.now().toString(36);

/** Say it, upload it, and wait for the board's final view. */
async function memo(board, n, text) {
  const wav = join(dir, `${n}.wav`), id = `app${tag}-${n}`, t0 = Date.now();
  execFileSync("say", ["-o", wav, "--data-format=LEI16@16000", text]);
  const headers = { authorization: `Bearer ${board}`, "x-pv-fw": "1.2.0" };
  await fetch(`${B}/v1/recordings/${id}`, { method: "PUT", headers: { ...headers, "content-type": "audio/wav" }, body: readFileSync(wav) });
  let view;
  do { await sleep(2000); view = await (await fetch(`${B}/v1/recordings/${id}`, { headers })).json(); }
  while (["processing", "researching"].includes(view.status) && Date.now() - t0 < 400_000);
  const rec = await web(`/api/tasks/${id}`);
  console.log(`  ${Math.round((Date.now() - t0) / 1000)} s, $${rec.agent_cost ?? "?"}, heard ${JSON.stringify(rec.transcript)}\n  board: ${JSON.stringify(view)}\n  app: ${rec.agent_result?.app_url}`);
  if (process.env.VERBOSE) for (const s of rec.steps ?? []) console.log(`    ${s.kind}: ${s.text}`);
  return { view, rec };
}

try {
  await admin("/admin/auth-migrate");
  await web("/api/auth/sign-up/email", "POST", { email: `voice-${tag}@example.com`, password: crypto.randomUUID(), name: "Sam Rivera" });
  const uid = (await web("/api/auth/get-session")).user.id;
  await web("/api/me"); // makes the inbox
  await admin(`/admin/test/openbelt?inbox=u:${uid}`, { token: OB_TOKEN, workspace: "e2e" });
  const board = (await web("/v1/setup/claim", "POST", { device: "0a0b0c0d0e0f" })).token;

  const names = async () => (await mcp("app_list", { limit: 50 })).apps.map((a) => a.app);
  const before = await names();
  const one = await memo(board, 1, MAKE);
  const made = (await names()).filter((a) => !before.includes(a));
  check("the memo is routed as an app and finishes", one.rec.kind === "app" && one.view.status === "done", JSON.stringify(one.view));
  check("one new app is live in OpenBelt", made.length === 1, made.join(", "));
  check("the board shows the app's name", one.view.summary === `App: ${made[0]}`, one.view.summary);
  check("the web app's link opens it", one.rec.agent_result?.app_url?.includes(`/_apps/${made[0]}`), one.rec.agent_result?.app_url);
  const page = await mcp("check_app", { app: made[0], readonly: true, width: 390 });
  check("the live app opens with no errors", !/\bFAILED\b/.test(JSON.stringify(page)) && !(page.errors?.length), JSON.stringify(page).slice(0, 400));

  if (CHANGE) {
    const version = async () => (await mcp("app_info", { app: made[0] })).version;
    const v1 = await version();
    const two = await memo(board, 2, CHANGE);
    check("a second memo changes the same app", two.view.status === "done" && two.view.summary === `App: ${made[0]}` && (await version()) !== v1, JSON.stringify(two.view));
    check("…and makes no other app", (await names()).filter((a) => !before.includes(a)).length === 1);
  }
} catch (e) {
  check("ran to the end", false, e?.stack ?? e);
} finally {
  if (cookie) await web("/api/account", "DELETE").catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  mkdirSync("build/e2e", { recursive: true });
  writeFileSync("build/e2e/voice-app.json", JSON.stringify(results, null, 1));
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}
