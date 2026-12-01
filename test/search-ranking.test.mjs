// search_acts: ranking i filtry (zgloszenie 2026-12: "o podatku od towarow i uslug" dawalo
// same nowelizacje, a ustawa bazowa DU/2004/535 lezala na ~350. pozycji w kolejnosci API;
// in_force:true wysylal inForce=true, ktore Sejm ELI ignoruje - filtrowac trzeba inForce=1).
// E2E przez MCP na lokalnej atrapie. Run: npm run test:e2e (wymaga npm run build)

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const akt = (pos, year, title, extra = {}) => ({
  address: `WDU${year}${String(pos).padStart(7, "0")}`, ELI: `DU/${year}/${pos}`, publisher: "DU",
  year, pos, title, promulgation: `${year}-01-01`, inForce: "IN_FORCE", ...extra,
});

// Kolejnosc jak w Sejm ELI: najnowsze najpierw - nowelizacje i rozporzadzenia przed ustawa.
const POOL = [
  akt(1571, 2026, "Rozporządzenie Ministra Finansów z dnia 25 listopada 2026 r. zmieniające rozporządzenie w sprawie zwrotu podatku od towarów i usług", { type: "Rozporządzenie" }),
  akt(1509, 2026, "Ustawa z dnia 22 października 2026 r. o zmianie ustawy o podatku od towarów i usług oraz niektórych innych ustaw", { type: "Ustawa" }),
  akt(1494, 2026, "Rozporządzenie Ministra Finansów z dnia 9 listopada 2026 r. w sprawie deklaracji importowej o podatku od towarów i usług", { type: "Rozporządzenie" }),
  akt(1263, 2026, "Obwieszczenie Marszałka Sejmu Rzeczypospolitej Polskiej z dnia 1 września 2026 r. w sprawie ogłoszenia jednolitego tekstu ustawy o podatku od towarów i usług", { type: "Obwieszczenie" }),
  akt(775, 2025, "Obwieszczenie Marszałka Sejmu Rzeczypospolitej Polskiej z dnia 21 maja 2025 r. w sprawie ogłoszenia jednolitego tekstu ustawy o podatku od towarów i usług", { type: "Obwieszczenie", inForce: "NOT_IN_FORCE" }),
  akt(1803, 2002, "Ustawa z dnia 4 grudnia 2002 r. zmieniająca ustawę o podatku od towarów i usług oraz o podatku akcyzowym", { type: "Ustawa", inForce: "NOT_IN_FORCE" }),
  akt(535, 2004, "Ustawa z dnia 11 marca 2004 r. o podatku od towarów i usług", { type: "Ustawa" }),
];

async function wywolaj(args) {
  const zapytania = [];
  const s = http.createServer((req, res) => {
    zapytania.push(new URL(req.url, "http://x"));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ count: POOL.length, totalCount: POOL.length, offset: 0, items: POOL }));
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const t = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "dist", "index.js")],
    env: { ...process.env, SEJM_ELI_BASE_URL: `http://127.0.0.1:${s.address().port}/eli` },
    stderr: "ignore",
  });
  const c = new Client({ name: "ranking", version: "1" });
  await c.connect(t);
  try {
    return { r: await c.callTool({ name: "search_acts", arguments: args }), zapytania };
  } finally {
    await c.close();
    s.close();
  }
}

const elis = (r) => r.structuredContent.citations.map((c) => c.eli);

test("ustawa bazowa na pierwszym miejscu, potem teksty jednolite, nowelizacje na koncu", async () => {
  const { r, zapytania } = await wywolaj({ title: "o podatku od towarów i usług" });
  assert.notEqual(r.isError, true, r.content?.[0]?.text);
  const e = elis(r);
  assert.equal(e[0], "DU/2004/535");
  assert.deepEqual(e.slice(1, 3), ["DU/2026/1263", "DU/2025/775"]);
  assert.deepEqual(e.slice(-3).sort(), ["DU/2002/1803", "DU/2026/1509", "DU/2026/1571"].sort());
  assert.equal(r.structuredContent.act_kinds[0], "akt_bazowy");
  // ranking potrzebuje puli kandydatow, nie tylko pierwszych `limit` wynikow
  assert.equal(zapytania[0].searchParams.get("limit"), "500");
});

test("exclude_amendments usuwa nowelizacje (takze 'zmieniajaca' - forma zenska)", async () => {
  const { r } = await wywolaj({ title: "podatku od towarów i usług", exclude_amendments: true });
  const e = elis(r);
  for (const x of ["DU/2002/1803", "DU/2026/1509", "DU/2026/1571"]) assert.ok(!e.includes(x), x);
  assert.equal(e[0], "DU/2004/535");
});

test("offset/limit stronicuja ranking", async () => {
  const { r } = await wywolaj({ title: "o podatku od towarów i usług", limit: 2, offset: 1 });
  assert.deepEqual(elis(r), ["DU/2026/1263", "DU/2025/775"]);
  assert.equal(r.structuredContent.pagination.next_offset, 3);
});

test("sort=newest zostawia kolejnosc API i przekazuje limit/offset do Sejm ELI", async () => {
  const { r, zapytania } = await wywolaj({ title: "o podatku", sort: "newest", limit: 3, offset: 6 });
  assert.equal(elis(r)[0], "DU/2026/1571");
  assert.equal(zapytania[0].searchParams.get("limit"), "3");
  assert.equal(zapytania[0].searchParams.get("offset"), "6");
});

test("in_force:true wysyla inForce=1 (Sejm ELI ignoruje 'true'), daty -> pubDateFrom/To", async () => {
  const { zapytania } = await wywolaj({ title: "x", in_force: true, date_from: "2026-10-01", date_to: "2026-10-31" });
  const p = zapytania[0].searchParams;
  assert.equal(p.get("inForce"), "1");
  assert.equal(p.get("pubDateFrom"), "2026-10-01");
  assert.equal(p.get("pubDateTo"), "2026-10-31");
});

test("zla data -> invalid_args bez zapytania do zrodla", async () => {
  const { r, zapytania } = await wywolaj({ title: "x", date_from: "1.10.2026" });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.error_code, "invalid_args");
  assert.equal(zapytania.length, 0);
});
