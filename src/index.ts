#!/usr/bin/env node
// MCP server - Polish legislation (Dziennik Ustaw / Monitor Polski) via Sejm ELI API.
//
// Endpoint: https://api.sejm.gov.pl/eli
// Coverage: 96k+ aktow od 1918 do dzisiaj.
//
// Tooly:
//   - search_acts        - wyszukiwanie po tytule / roku / wydawcy / typie / statusie
//   - get_act            - szczegoly aktu po ELI (np. "DU/2018/1000")
//   - get_act_text       - tekst aktu (HTML albo tekst wyodrebniony z PDF)
//
// structuredContent.citations:
//   { title, url, eli, display_address, publisher, year, type, status, in_force, promulgation }
//
// Razem z mcp-saos (powszechne) + mcp-nsa (administracyjne) + mcp-eu-sparql (UE)
// dopina pelna triade prawa polskiego dla Patrona.

import "./iterator-polyfill.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

// SEJM_ELI_BASE_URL nadpisuje zrodlo (testy E2E na lokalnej atrapie Sejm ELI; jak
// SAOS_BASE_URL w mcp-saos).
const BASE_URL = (process.env.SEJM_ELI_BASE_URL ?? "https://api.sejm.gov.pl/eli").replace(/\/+$/, "");
const HTTP_TIMEOUT_MS = 30000;
const DEFAULT_USER_AGENT =
    "mcp-isap/1.5 (+https://github.com/pwasniowski/mcp-isap)";

// Throttle 500ms - api.sejm.gov.pl jest tolerancyjne ale grzecznie.
const MIN_INTERVAL_MS = 500;
let lastRequestAt = 0;
async function throttled<T>(fn: () => Promise<T>): Promise<T> {
    const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastRequestAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastRequestAt = Date.now();
    return fn();
}

/**
 * Awaria zrodla z kodem nadanym tam, gdzie sie rodzi - po STATUSIE i typie odpowiedzi.
 * Do 2026-10-13 kod ustalal regex /404|not found/ po tresci komunikatu, a HTML/200 konczyl
 * sie bledem parsera "sprobuj ponownie" (kanon MCP 6c).
 */
class ZrodloBlad extends Error {
    constructor(
        readonly code: ErrorCode,
        message: string,
    ) {
        super(message);
    }
}

// Zapora F5 przed api.sejm.gov.pl: HTTP 200 + HTML "Request Rejected" (zmierzone przy
// sejm-eli-mcp 2026-10-13; wzorzec leniwyposel/sejm-mcp `src/klient.ts:325-330`).
const ZAPORA = /Request Rejected|The requested URL was rejected/i;

function bladZapory(body: string, url: string): ZrodloBlad | null {
    if (!ZAPORA.test(body)) return null;
    const id = body.match(/support ID is:?\s*([0-9A-Za-z-]+)/i)?.[1];
    return new ZrodloBlad(
        "upstream_blocked",
        `Zapora Sejmu odrzucila zapytanie i oddala strone HTML zamiast danych: ${url}` +
            (id ? ` (numer wsparcia: ${id})` : ""),
    );
}

function bladStatusu(status: number, url: string): ZrodloBlad {
    if (status === 404 || status === 410)
        return new ZrodloBlad("not_found", `Sejm ELI nie ma takiego zasobu (${status}): ${url}`);
    if (status === 401 || status === 403)
        return new ZrodloBlad(
            "forbidden",
            `Sejm ELI odmowil dostepu (${status}): ${url}. Nie ponawiaj i nie obchodz zabezpieczen - zglos czlowiekowi`,
        );
    if (status === 429 || status >= 500)
        return new ZrodloBlad("upstream_unavailable", `Sejm ELI odpowiedzial ${status}: ${url}`);
    return new ZrodloBlad("upstream_error", `Sejm ELI odpowiedzial ${status}: ${url}`);
}

// Sejm ELI potrafi chwilowo oddac 503 "upstream connect error ... reset before headers"
// po ~15 s (zmierzone 2026-12-01: to samo zapytanie raz 503, raz 200 w 2 s). GET jest
// idempotentny, wiec JEDNO ponowienie po 502/503/504 albo bledzie sieci jest tanie i
// usuwa wiekszosc falszywych `upstream_unavailable`.
const RETRY_STATUSES = new Set([502, 503, 504]);
const RETRY_DELAY_MS = 1000;

interface Odpowiedz {
    status: number;
    ok: boolean;
    contentType: string;
    body: Uint8Array;
}

async function fetchOnce(url: string, accept: string, timeoutMs: number, fresh = false): Promise<Odpowiedz> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method: "GET",
            headers: {
                "User-Agent": DEFAULT_USER_AGENT,
                Accept: accept,
                "Accept-Language": "pl-PL,pl;q=0.9",
                // Ponowienie idzie NOWYM polaczeniem: zly stan bywa przypiety do polaczenia
                // keep-alive (zmierzone: na tym samym polaczeniu 4/4 x 503, na nowym 200).
                ...(fresh && { Connection: "close" }),
            },
            signal: controller.signal,
        });
        // Cialo czytamy w tym samym oknie timeoutu (duze PDF-y).
        const body = new Uint8Array(await res.arrayBuffer());
        return {
            status: res.status,
            ok: res.ok,
            contentType: res.headers.get("content-type") ?? "",
            body,
        };
    } finally {
        clearTimeout(timer);
    }
}

async function fetchWithRetry(url: string, accept: string, timeoutMs = HTTP_TIMEOUT_MS): Promise<Odpowiedz> {
    let res: Odpowiedz;
    try {
        res = await fetchOnce(url, accept, timeoutMs);
    } catch (e) {
        // blad sieci (TypeError) - jedno ponowienie; timeout (AbortError) nie, bo podwoilby czekanie
        if (!(e instanceof Error) || e.name !== "TypeError") throw e;
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        return fetchOnce(url, accept, timeoutMs, true);
    }
    if (RETRY_STATUSES.has(res.status)) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        res = await fetchOnce(url, accept, timeoutMs, true);
    }
    return res;
}

async function apiGet<T>(path: string): Promise<T> {
    const url = `${BASE_URL}${path}`;
    const res = await fetchWithRetry(url, "application/json");
    if (!res.ok) throw bladStatusu(res.status, url);
    const ct = res.contentType;
    const body = new TextDecoder().decode(res.body);
    if (!ct.toLowerCase().includes("json")) {
        throw (
            bladZapory(body, url) ??
            new ZrodloBlad("upstream_shape", `Sejm ELI oddal ${ct || "nieznany typ"} zamiast JSON: ${url}`)
        );
    }
    try {
        return JSON.parse(body) as T;
    } catch {
        throw new ZrodloBlad("upstream_shape", `Sejm ELI oddal uszkodzony JSON: ${url}`);
    }
}

async function apiGetText(path: string): Promise<string> {
    const url = `${BASE_URL}${path}`;
    const res = await fetchWithRetry(url, "text/html,*/*");
    if (!res.ok) throw bladStatusu(res.status, url);
    const body = new TextDecoder().decode(res.body);
    // text.html SLUSZNIE jest HTML-em - typ nie odroznia zapory od tresci, sygnatura tak.
    const zapora = bladZapory(body, url);
    if (zapora) throw zapora;
    return body;
}

// PDF tekstu jednolitego ustawy o VAT to ~4.5 MB i ~8 s pobierania - dluzszy timeout.
const PDF_TIMEOUT_MS = 90000;
const PDF_MAX_BYTES = 60 * 1024 * 1024;

async function apiGetPdf(path: string): Promise<Uint8Array> {
    const url = `${BASE_URL}${path}`;
    const res = await fetchWithRetry(url, "application/pdf,*/*", PDF_TIMEOUT_MS);
    if (!res.ok) throw bladStatusu(res.status, url);
    const buf = res.body;
    // %PDF w naglowku - inaczej to zapora albo strona bledu, nie dokument.
    const head = new TextDecoder("latin1").decode(buf.subarray(0, 1024));
    if (!head.includes("%PDF")) {
        const body = new TextDecoder().decode(buf.subarray(0, 4096));
        throw (
            bladZapory(body, url) ??
            new ZrodloBlad("upstream_shape", `Sejm ELI oddal cos innego niz PDF: ${url}`)
        );
    }
    if (buf.byteLength > PDF_MAX_BYTES) {
        throw new ZrodloBlad("upstream_shape", `PDF wiekszy niz ${PDF_MAX_BYTES} B: ${url}`);
    }
    return buf;
}

// --- Ekstrakcja tekstu z PDF -------------------------------------------------
// unpdf (MIT, unjs) = bezserwerowa kompilacja pdf.js (Apache-2.0), czysty JS, bez
// zaleznosci natywnych. Paczka jest ESM-only, a ten serwer to CommonJS z tsc - dlatego
// dynamiczny import (Node16 zostawia `import()` bez przepisywania na require).
// Cache: kilka ostatnich PDF-ow (tekst urzedowy, nie PII), zeby kolejne strony tego
// samego tekstu jednolitego nie pobieraly 4.5 MB od nowa.
const PDF_CACHE_MAX = 4;
const PDF_CACHE_TTL_MS = 60 * 60 * 1000;
const pdfCache = new Map<string, { at: number; text: string; pages: number }>();

async function pdfToText(path: string): Promise<{ text: string; pages: number }> {
    const hit = pdfCache.get(path);
    if (hit && Date.now() - hit.at < PDF_CACHE_TTL_MS) return hit;
    const bytes = await throttled(() => apiGetPdf(path));
    const { getDocumentProxy, extractText } = await import("unpdf");
    // verbosity 0: pdf.js pisze ostrzezenia przez console.log, a stdout to kanal MCP.
    const pdf = await getDocumentProxy(bytes, { verbosity: 0 });
    let pages: string[];
    let totalPages: number;
    try {
        const r = await extractText(pdf, { mergePages: false });
        pages = r.text;
        totalPages = r.totalPages;
    } finally {
        await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.();
    }
    const text = pages
        .map((p) => p.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    const entry = { at: Date.now(), text, pages: totalPages };
    pdfCache.set(path, entry);
    while (pdfCache.size > PDF_CACHE_MAX) pdfCache.delete(pdfCache.keys().next().value as string);
    return entry;
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

interface EliAct {
    address: string; // np. WDU20180001000
    ELI?: string; // np. DU/2018/1000
    displayAddress?: string; // np. "Dz.U. 2018 poz. 1000"
    title: string;
    type?: string; // Ustawa / Rozporzadzenie / ...
    publisher?: string; // DU / MP
    year?: number;
    pos?: number;
    promulgation?: string;
    announcementDate?: string;
    entryIntoForce?: string;
    status?: string;
    inForce?: string; // IN_FORCE / REPEALED / UNIFIED
    keywords?: string[];
    textHTML?: boolean;
    textPDF?: boolean;
    // Lista plikow tresci: {type: "H"|"O"|"T"|"U"|"I", fileName}. Dla wielu aktow
    // (zwlaszcza obwieszczen z tekstem jednolitym) NIE ma pozycji "H" - jest tylko PDF.
    texts?: Array<{ fileName?: string; type?: string }>;
    // Klucze maja polskie znaki, m.in. "Inf. o tekscie jednolitym" (ten akt MA
    // nowszy tekst jednolity) i "Tekst jednolity dla aktu" (ten akt JEST tekstem
    // jednolitym innego). Wartosci: {id} albo {act:{ELI}} - zaleznie od endpointu.
    references?: Record<string, Array<{ id?: string; act?: { ELI?: string } }>>;
}

interface EliSearchResponse {
    count: number;
    totalCount: number;
    offset: number;
    items: EliAct[];
}

function deriveEli(act: EliAct): string {
    if (act.ELI) return act.ELI;
    // Fallback: address = WDU20180001000 -> DU/2018/1000
    const m = act.address?.match(/^W?(DU|MP)(\d{4})0*(\d+)$/);
    if (m) return `${m[1]}/${m[2]}/${parseInt(m[3], 10)}`;
    if (act.publisher && act.year !== undefined && act.pos !== undefined) {
        return `${act.publisher}/${act.year}/${act.pos}`;
    }
    return act.address ?? "?";
}

function isapUiUrl(act: EliAct): string {
    const addr = act.address;
    if (addr) {
        return `https://isap.sejm.gov.pl/isap.nsf/DocDetails.xsp?id=${encodeURIComponent(addr)}`;
    }
    const eli = deriveEli(act);
    return `https://isap.sejm.gov.pl/isap.nsf/ByKeyword.xsp?key=${encodeURIComponent(eli)}`;
}

// ---------------------------------------------------------------------------
// Citation builder
// ---------------------------------------------------------------------------

interface IsapCitation {
    title: string;
    url: string;
    snippet?: string;
    eli: string;
    display_address?: string;
    publisher?: string;
    year?: number;
    document_type?: string;
    status?: string;
    in_force?: string;
    promulgation?: string;
}

function buildCitation(act: EliAct): IsapCitation {
    const eli = deriveEli(act);
    return {
        title: act.title ?? eli,
        url: isapUiUrl(act),
        eli,
        ...(act.displayAddress && { display_address: act.displayAddress }),
        ...(act.publisher && { publisher: act.publisher }),
        ...(act.year !== undefined && { year: act.year }),
        ...(act.type && { document_type: act.type }),
        ...(act.status && { status: act.status }),
        ...(act.inForce && { in_force: act.inForce }),
        ...(act.promulgation && { promulgation: act.promulgation }),
    };
}

// ---------------------------------------------------------------------------
// Provenance w kazdym udanym wyniku (wzorzec soba-labs/krs-mcp #1, `src/tools/common.ts:38-51`):
// zrodlo, czas pobrania, czas wytworzenia (jawne null - nie zgadujemy) i co zrobil konektor.
// Pod warunki ponownego wykorzystania informacji sektora publicznego.
// ---------------------------------------------------------------------------

function provenance(zrodla: string[], processing: string) {
    return {
        source: zrodla.length === 1 ? zrodla[0] : zrodla,
        retrieved_at: new Date().toISOString(),
        source_produced_at: null,
        processing,
    };
}

const PROCESSING_SEARCH =
    "Wyniki wyszukiwania Sejm ELI bez zmian merytorycznych; konektor sformatowal liste, " +
    "zbudowal citations i link do strony ISAP.";
const PROCESSING_ACT =
    "Metadane aktu z Sejm ELI bez zmian merytorycznych; konektor sformatowal je i zbudowal " +
    "citation oraz linki do tekstu HTML/PDF i strony ISAP.";
const PROCESSING_ACT_TEXT =
    "Konektor pobral metadane i tekst aktu z Sejm ELI (HTML, a gdy go brak - PDF, z ktorego " +
    "wyodrebnil warstwe tekstowa biblioteka unpdf/pdf.js), usunal znaczniki HTML i nadmiarowe " +
    "spacje, podzielil tekst na strony po 5000 znakow (albo wycial fragment wokol search_text) " +
    "i z referencji aktu wyliczyl text_version; tresc przepisow bez zmian. Tekst z PDF moze " +
    "zawierac naglowki stron Dziennika Ustaw i dzielenie wyrazow na koncu linii.";

// ---------------------------------------------------------------------------
// Text formatters (human readable for LLM)
// ---------------------------------------------------------------------------

function formatList(args: {
    items: EliAct[];
    total: number;
    offset?: number;
    headline: string;
}): string {
    if (args.items.length === 0) {
        return (
            args.headline +
            "\n\nBrak wynikow. Sprobuj innego slowa w tytule, szerszego zakresu lat, " +
            "albo zmien publishera (DU = Dziennik Ustaw, MP = Monitor Polski)."
        );
    }
    const lines = [
        args.headline,
        `Znaleziono: ${args.total} aktow (pokazano ${args.items.length}` +
            (args.offset ? `, od pozycji ${args.offset + 1}` : "") +
            `).`,
        "",
    ];
    for (const act of args.items) {
        const eli = deriveEli(act);
        lines.push(`[${eli}] ${act.displayAddress ?? eli} (${KIND_LABEL[classifyAct(act)]})`);
        lines.push(
            `  Typ : ${act.type ?? "?"} | Status: ${act.status ?? "?"} | ${act.inForce ?? "?"}`,
        );
        if (act.promulgation)
            lines.push(`  Data ogloszenia: ${act.promulgation}`);
        if (act.entryIntoForce)
            lines.push(`  Wejscie w zycie: ${act.entryIntoForce}`);
        lines.push(`  Tytul: ${act.title}`);
        lines.push(`  URL  : ${isapUiUrl(act)}`);
        lines.push("");
    }
    const shownTo = (args.offset ?? 0) + args.items.length;
    if (args.total > shownTo) {
        lines.push(
            `[Wiecej wynikow: ${args.total - shownTo}. Nastepna strona: offset=${shownTo}; albo zawez kryteria.]`,
        );
    }
    return lines.join("\n");
}

function formatActDetails(act: EliAct): string {
    const eli = deriveEli(act);
    const lines = [
        `=== AKT PRAWA POLSKIEGO - ${eli} ===`,
        "",
        `Tytul   : ${act.title ?? "?"}`,
        `ELI     : ${eli}`,
        `Adres   : ${act.displayAddress ?? "?"}`,
        `Typ     : ${act.type ?? "?"}`,
        `Status  : ${act.status ?? "?"}`,
        `Stan    : ${act.inForce ?? "?"}`,
    ];
    if (act.promulgation) lines.push(`Ogloszenie: ${act.promulgation}`);
    if (act.announcementDate)
        lines.push(`Data publ.: ${act.announcementDate}`);
    if (act.entryIntoForce)
        lines.push(`Wejscie : ${act.entryIntoForce}`);
    if (act.keywords?.length)
        lines.push(`Slowa klucz: ${act.keywords.join(", ")}`);
    lines.push("", `URL ISAP: ${isapUiUrl(act)}`);
    lines.push(
        `Tekst   : ${act.textHTML ? "HTML" : act.textPDF ? "tylko PDF (get_act_text wyodrebni tekst z PDF)" : "brak"}` +
            (act.textPDF ? ` | PDF: ${BASE_URL}/acts/${eli}/text.pdf` : ""),
    );
    const tj = sortEliDesc(refIds(act, REF_HAS_CONSOLIDATED));
    if (tj.length) {
        lines.push(
            "",
            `Najnowszy tekst jednolity: ${tj[0]}` +
                (tj.length > 1 ? ` (wczesniejsze: ${tj.slice(1, 4).join(", ")}${tj.length > 4 ? ", ..." : ""})` : ""),
            `  Brzmienie obowiazujace czytaj tam: get_act_text(eli="${tj[0]}", search_text="Art. ...") ` +
                `albo get_act_text(eli="${eli}", latest_consolidated=true).`,
            `  Tekst pod ${eli} to tekst OGLOSZONY (brzmienie pierwotne), nie stan na dzis.`,
        );
    }
    const after = refIds(act, REF_AMENDED_AFTER_TJ);
    if (after.length) {
        lines.push(
            "",
            `Nowelizacje po tym tekscie jednolitym (NIE sa w nim uwzglednione): ${after.join(", ")}`,
        );
    }
    const of = refIds(act, REF_CONSOLIDATED_OF);
    if (of.length) lines.push("", `Tekst jednolity aktu: ${of.join(", ")}`);
    return lines.join("\n");
}

// --- Wersja tekstu i linki do PDF ------------------------------------------
// Sejm ELI serwuje pod /text.html TEKST OGLOSZONY danego aktu. Dla aktu bazowego
// (np. Kodeks cywilny DU/1964/93) jest to brzmienie z dnia ogloszenia - dla KC
// rok 1964 - a NIE stan obowiazujacy. Brzmienie aktualne siedzi w najnowszym
// obwieszczeniu z tekstem jednolitym. Bez tego rozroznienia tool zwraca tresc
// wygladajaca na aktualna i model cytuje uchylone brzmienie jako obowiazujace.

// Strona tresci. Kodeks ma ~400 tys. znakow - dotad tool oddawal SZTYWNO pierwsze
// 5000 i nie mowil, ze reszta istnieje, wiec art. 118 KC (znak ~40 tys.) byl
// nieosiagalny mimo "sukcesu". Teraz to jest jedna strona z N, z licznikiem.
const TEXT_PAGE_CHARS = 5000;

const REF_HAS_CONSOLIDATED = "Inf. o tek"; // prefiks - klucz ma polskie znaki
const REF_CONSOLIDATED_OF = "Tekst jednolity dla aktu";
// Na obwieszczeniu z tekstem jednolitym: zmiany ogloszone PO nim - ich ten tekst nie zawiera.
const REF_AMENDED_AFTER_TJ = "Nowelizacje po tek"; // "Nowelizacje po tekście jednolitym"

/** ELI od najnowszego (rok, pozycja malejaco) - nie polegamy na kolejnosci z API. */
function sortEliDesc(elis: string[]): string[] {
    const key = (e: string) => {
        const m = e.match(/^(DU|MP)\/(\d{4})\/(\d+)$/i);
        return m ? [parseInt(m[2], 10), parseInt(m[3], 10)] : [0, 0];
    };
    return [...elis].sort((a, b) => {
        const [ya, pa] = key(a);
        const [yb, pb] = key(b);
        return yb - ya || pb - pa;
    });
}

const TEXT_TYPE_LABELS: Record<string, string> = {
    O: "tekst ogloszony",
    T: "tekst jednolity",
    U: "tekst ujednolicony",
    I: "tekst ogloszony (obraz)",
    H: "HTML",
};

function refIds(meta: EliAct, keyPrefix: string): string[] {
    const refs = meta.references;
    if (!refs) return [];
    const key = Object.keys(refs).find((k) => k.startsWith(keyPrefix));
    if (!key) return [];
    return (refs[key] ?? [])
        .map((e) => e?.id ?? e?.act?.ELI)
        .filter((v): v is string => typeof v === "string" && v.length > 0);
}

function pdfLinks(
    meta: EliAct,
    publisher: string,
    year: number,
    position: number,
): Array<{ label: string; url: string }> {
    const base = `${BASE_URL}/acts/${publisher}/${year}/${position}`;
    const out: Array<{ label: string; url: string }> = [];
    const seen = new Set<string>();
    if (meta.textPDF) {
        out.push({ label: "domyslny", url: `${base}/text.pdf` });
        seen.add(`${base}/text.pdf`);
    }
    for (const t of meta.texts ?? []) {
        if (!t?.fileName || !/\.pdf$/i.test(t.fileName)) continue;
        const url = `${base}/text/${t.type ?? "O"}/${t.fileName}`;
        if (seen.has(url)) continue;
        seen.add(url);
        out.push({ label: TEXT_TYPE_LABELS[t.type ?? ""] ?? `typ ${t.type}`, url });
    }
    return out;
}

function stripHtmlTags(s: string): string {
    return s
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/\s+/g, " ")
        .trim();
}

// ---------------------------------------------------------------------------
// Instructions (procedural orchestration) - wstrzykiwane przez Server.
// Drift test (test/drift.mjs) sprawdza spojnosc.
// Pattern z dograh-hq/dograh v1.31.0 (BSD-2) via mcp-eu-compliance v0.2.0.
// ---------------------------------------------------------------------------

const INSTRUCTIONS = `Ten serwer MCP udostepnia polska legislacje (Dziennik Ustaw + Monitor Polski) od 1918 - 96 000+ aktow przez oficjalne Sejm ELI API (api.sejm.gov.pl/eli). Identyfikator ELI (np. DU/2018/1000) jest stabilnym kluczem cytowalnosci.

## Kolejnosc wywolan

### Szukanie ustawy / rozporzadzenia
1. \`search_acts\` - po tytule (fragment, fleksja PL: "ochronie" znajdzie "o ochronie..."), roku, publisher (DU=Dziennik Ustaw, MP=Monitor Polski), typie aktu, statusie obowiazywania, dacie ogloszenia (date_from/date_to). Maks 50 wynikow na strone, dalej \`offset\`. Przy tytule wyniki sa rankowane: ustawa bazowa (przedmiot = szukana fraza) na gorze, potem jej obwieszczenia z tekstem jednolitym (najnowsze najpierw), potem inne akty, nowelizacje na koncu; \`exclude_amendments: true\` usuwa nowelizacje calkiem, \`sort: "newest"\` przywraca kolejnosc Sejm ELI (najnowsze pozycje najpierw).
2. \`get_act\` - po znalezieniu ELI (np. \`DU/2018/1000\`) pobierz metadane: tytul, typ, status, daty, slowa kluczowe, linki HTML/PDF/ISAP, a dla ustawy - NAJNOWSZY tekst jednolity; dla obwieszczenia - nowelizacje ogloszone po nim.
3. \`get_act_text\` - tekst aktu, STRONAMI po 5000 znakow. Zeby dotrzec do konkretnego przepisu podaj \`search_text\` (np. "Art. 86.") - dostaniesz fragment wokol tej frazy jednym wywolaniem (najpierw dopasowanie z wielkoscia liter, wiec "Art. 86." trafia w naglowek artykulu, a nie w odeslanie "art. 86"; kolejne trafienia: \`occurrence\`). Bez tego iteruj \`page\` (od 1) az \`pagination.has_more\` = false.

### Brzmienie OBOWIAZUJACE przepisu (np. art. 86 ustawy o VAT)
1. \`search_acts\` title="o podatku od towarow i uslug" -> ustawa bazowa (DU/2004/535) na gorze.
2. \`get_act_text\` eli="DU/2004/535", search_text="Art. 86.", latest_consolidated=true -> konektor sam przechodzi do najnowszego tekstu jednolitego (np. DU/2026/1263) i czyta go - takze gdy obwieszczenie jest tylko w PDF (\`text_format\` = pdf).
3. Jesli \`amended_after_consolidated_eli\` nie jest puste - te nowelizacje NIE sa w tekscie jednolitym; sprawdz je (\`get_act\`, \`get_act_text\`), zanim powiesz, ze brzmienie jest aktualne na dzis.

## Ktora to wersja tekstu (czytaj ZANIM zacytujesz)

Sejm ELI serwuje pod HTML **tekst ogloszony** danego aktu - czyli brzmienie z dnia ogloszenia, NIE stan na dzis.

- Akt bazowy (np. Kodeks cywilny DU/1964/93) zwraca brzmienie PIERWOTNE. Dla KC jest to tekst z 1964 r., w ktorym np. art. 118 mowi o "jednostkach gospodarki uspolecznionej" i terminie dziesieciu lat - brzmienie dawno nieobowiazujace.
- Brzmienie obowiazujace jest w najnowszym **obwieszczeniu z tekstem jednolitym**. Pole \`structuredContent.text_version\` mowi wprost, co dostales: tekst_jednolity (aktualny), tekst_jednolity_nieaktualny (byl tekstem jednolitym, ale wyszlo nowsze obwieszczenie - patrz \`superseded_by_eli\`), tekst_ogloszony_istnieje_nowszy_jednolity, tekst_ogloszony.
- Regula: pytanie o TRESC przepisu obowiazujacego -> najpierw najnowszy tekst jednolity, dopiero potem akt bazowy. Tylko \`text_version\` = tekst_jednolity przy \`in_force\` = IN_FORCE jest dowodem brzmienia na dzis. Pozostale warianty to material historyczny i kazdy z nich niesie widoczne ostrzezenie w tresci - przepisz je uzytkownikowi zamiast je pomijac.

## Twarde ograniczenia

- **Status aktu KLUCZOWY** - obowiazujacy / uchylony / wygasly musi byc w odpowiedzi koncowej. Cytowanie aktu uchylonego jako obowiazujacy = blad merytoryczny.
- **ELI w cytowaniach** - format \`PUBLISHER/YEAR/POSITION\` (np. DU/2018/1000) lub kompakt \`WDU20180001000\`. Bez ELI brak cytowalnosci.
- **Bez modyfikacji tresci** - tekst urzedowy integralny, NIE parafrazuj.
- **Tekst HTML nie zawsze istnieje** - czesc aktow (w tym swiezsze obwieszczenia z tekstem jednolitym) ma wylacznie PDF. Wtedy \`get_act_text\` czyta warstwe tekstowa urzedowego PDF (\`text_format\` = pdf; moga sie w niej trafic naglowki stron Dziennika Ustaw i dzielenie wyrazow "podat-\nnikowi"). Dopiero gdy i to sie nie uda (brak PDF, skan bez warstwy tekstowej), tool zwraca BLAD \`text_unavailable_use_pdf\` z linkami - to nie jest tresc przepisu i nie wolno na tej podstawie twierdzic, jak przepis brzmi.
- **\`structuredContent.citations\`**: title, url (isap.sejm.gov.pl), eli, status, in_force, type, promulgation_date. Cytuj w odpowiedzi.
- **\`structuredContent.provenance\`** w kazdym udanym wyniku: source (URL Sejm ELI), retrieved_at, source_produced_at (null - nie zgadujemy), processing (co zrobil konektor).

## Iteracja po bledach

Tool zwraca \`isError: true\` + tekst z prefixem \`[code]\`. Typowe kody:
- \`missing_arg\` - brakujacy \`eli\` w get_act / get_act_text. Przeczytaj inputSchema.
- \`invalid_args\` - parametr ma zly TYP wobec inputSchema (np. year jako tekst, in_force jako string) albo zly format (date_from/date_to inne niz YYYY-MM-DD). Popraw i powtorz - to blad wywolania, nie zrodla.
- \`invalid_eli\` - format ELI nieprawidlowy. Wymagany "DU/2018/1000" lub "MP/2024/123" lub kompakt "WDU20180001000".
- \`not_found\` - akt o danym ELI nie ma w bazie ALBO fraza z \`search_text\` nie wystepuje w tekscie aktu. W drugim przypadku sprawdz pisownie z polskimi znakami - wyszukiwarka ISAP tez jest na nie wrazliwa ("postepowania" da 0 wynikow, "postępowania" da komplet).
- \`text_unavailable_use_pdf\` - akt istnieje, ale tekstu nie dalo sie odczytac ani z HTML, ani z PDF (brak pliku, skan bez warstwy tekstowej, \`source\`="html" przy akcie bez HTML). Odpowiedz zawiera linki do PDF i ELI tekstow jednolitych do sprobowania. NIE traktuj tego jako braku przepisu ani nie zgaduj jego brzmienia.
- \`upstream_error\` - inny nieoczekiwany status Sejm ELI API. Powiedz uzytkownikowi o awarii zamiast zgadywac wynik.
- \`upstream_unavailable\` - timeout, blad sieci, 429 albo 5xx (konektor juz raz ponowil 502/503/504). Retry raz przed surface do uzytkownika.
- \`upstream_blocked\` - zapora przed API Sejmu oddala strone "Request Rejected" (HTTP 200 + HTML). Nie ponawiaj identycznego zapytania; uprosc parametry albo zglos czlowiekowi z numerem wsparcia. To NIE jest tresc aktu.
- \`upstream_shape\` - Sejm oddal cos innego niz JSON albo JSON w nieznanym ukladzie. To NIE jest "brak wynikow" - powiedz o awarii zrodla.
- \`forbidden\` - Sejm odmowil dostepu (401/403). Nie ponawiaj, nie obchodz zabezpieczen - zglos czlowiekowi.
- \`internal_error\` - blad tego serwera MCP, nie Sejmu. Nie ponawiaj; zglos blad konektora.

## Styl odpowiedzi

- Cytuj akty z ELI i statusem: "Ustawa o ochronie danych osobowych (DU/2018/1000, obowiazujaca)" lub "Ustawa z 1997 r. (DU/1997/133, uchylona przez DU/2018/1000)".
- Dla aktow z linii zmian (kolejne nowelizacje) wymien chronologicznie.
- NIE wymyslaj ELI - kazdy z \`structuredContent.citations\`.`;

const PUBLISHERS = ["DU", "MP"] as const;
const TYPES = [
    "Ustawa",
    "Rozporządzenie",
    "Obwieszczenie",
    "Uchwała",
    "Umowa międzynarodowa",
    "Konstytucja",
    "Postanowienie",
] as const;

const READ_ONLY_ANNOTATIONS = {
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true, // upstream Sejm ELI API
} as const;

const TOOLS = [
    {
        name: "search_acts",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Wyszukiwanie aktow prawa polskiego (Dziennik Ustaw + Monitor Polski) przez " +
            "oficjalne Sejm ELI API. Pokrycie: 96 000+ aktow od 1918. " +
            "Filtry: fragment tytulu, rok, publisher (DU/MP), typ aktu, status obowiazywania, " +
            "data ogloszenia. Przy wyszukiwaniu po tytule wyniki sa RANKOWANE: ustawa/akt " +
            "bazowy na gorze, potem obwieszczenia z tekstem jednolitym, nowelizacje na koncu " +
            "(albo wcale - `exclude_amendments`). Paginacja: `offset`. " +
            "Bledy: `upstream_error`, `invalid_args`.",
        inputSchema: {
            type: "object",
            properties: {
                title: {
                    type: "string",
                    description:
                        "Fragment tytulu (po polsku, z odmiana - np. 'ochronie' znajdzie 'ustawa o ochronie...').",
                },
                year: {
                    type: "number",
                    description: "Rok publikacji aktu.",
                    minimum: 1918,
                    maximum: 2100,
                },
                publisher: {
                    type: "string",
                    description:
                        "DU = Dziennik Ustaw (ustawy, rozporzadzenia), MP = Monitor Polski (uchwaly Sejmu, postanowienia Prezydenta, obwieszczenia).",
                    enum: ["DU", "MP"],
                },
                type: {
                    type: "string",
                    description: "Typ aktu (po polsku, dokladnie jak w bazie).",
                    enum: [...TYPES],
                },
                in_force: {
                    type: "boolean",
                    description:
                        "true = tylko obowiazujace akty. Pomin zeby objac wszystkie.",
                },
                limit: {
                    type: "number",
                    description: "Maks liczba wynikow (1-50). Domyslnie 10.",
                    minimum: 1,
                    maximum: 50,
                },
                offset: {
                    type: "number",
                    description:
                        "Ile wynikow pominac (paginacja, od 0). Nastepna strona: offset + limit. Domyslnie 0.",
                    minimum: 0,
                },
                sort: {
                    type: "string",
                    description:
                        "'relevance' (domyslnie przy podanym title): akty bazowe na gorze, potem " +
                        "obwieszczenia z tekstem jednolitym, potem pozostale, na koncu nowelizacje " +
                        "('o zmianie...', 'zmieniajace...'); w grupie obowiazujace i najnowsze najpierw. " +
                        "'newest': kolejnosc Sejm ELI (najnowsze pozycje najpierw), bez przestawiania.",
                    enum: ["relevance", "newest"],
                },
                exclude_amendments: {
                    type: "boolean",
                    description:
                        "true = pomin akty nowelizujace ('o zmianie ustawy...', 'zmieniajace rozporzadzenie...'). " +
                        "Przydatne, gdy szukasz samej ustawy bazowej i jej tekstow jednolitych.",
                },
                date_from: {
                    type: "string",
                    description: "Data ogloszenia OD (YYYY-MM-DD, wlacznie).",
                },
                date_to: {
                    type: "string",
                    description: "Data ogloszenia DO (YYYY-MM-DD, wlacznie).",
                },
            },
            required: [],
        },
    },
    {
        name: "get_act",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Pobiera szczegoly aktu po identyfikatorze ELI (np. 'DU/2018/1000' dla " +
            "Ustawy o ochronie danych osobowych z 2018 r.). Zwraca pelne metadane: " +
            "tytul, typ, status obowiazywania, wejscie w zycie, slowa kluczowe, " +
            "linki do tekstu HTML/PDF i strony ISAP.",
        inputSchema: {
            type: "object",
            properties: {
                eli: {
                    type: "string",
                    description:
                        "Identyfikator ELI w formacie PUBLISHER/YEAR/POSITION, np. 'DU/2018/1000'.",
                },
            },
            required: ["eli"],
        },
    },
    {
        name: "get_act_text",
        annotations: READ_ONLY_ANNOTATIONS,
        description:
            "Pobiera tekst aktu, stronami po 5000 znakow czystego tekstu. Zrodlo: HTML z Sejm ELI, " +
            "a gdy akt ma tylko PDF (np. nowsze obwieszczenia z tekstem jednolitym) - tekst " +
            "wyodrebniony z PDF (`structuredContent.text_format`). Odpowiedz " +
            "konczy sie licznikiem `[paginacja] strona N z M`, a `structuredContent." +
            "pagination` ma page/total_pages/has_more - iteruj `page` az has_more=false. " +
            "Zeby trafic w konkretny przepis bez przewijania, podaj `search_text` " +
            "(np. 'Art. 86.') - tool zwroci fragment wokol tej frazy. " +
            "UWAGA: dla aktu bazowego tekst to tekst OGLOSZONY (brzmienie pierwotne), " +
            "nie stan obowiazujacy - `structuredContent.text_version` to rozroznia. Po " +
            "brzmienie aktualne podaj `latest_consolidated: true` (tool przejdzie do " +
            "najnowszego tekstu jednolitego) albo ELI obwieszczenia z `consolidated_text_eli`. " +
            "Bledy: `text_unavailable_use_pdf` (nie udalo sie odczytac tekstu ani z HTML, ani z PDF), " +
            "`not_found` (brak frazy albo aktu), `invalid_eli`.",
        inputSchema: {
            type: "object",
            properties: {
                eli: {
                    type: "string",
                    description: "ELI aktu, np. 'DU/2018/1000'.",
                },
                page: {
                    type: "number",
                    description:
                        "Numer strony tekstu, liczony od 1 (5000 znakow na strone). Domyslnie 1.",
                    minimum: 1,
                },
                search_text: {
                    type: "string",
                    description:
                        "Fraza do znalezienia w tekscie aktu - zwraca fragment wokol trafienia " +
                        "zamiast strony (np. 'Art. 86.'). Ma pierwszenstwo przed `page`. Najpierw " +
                        "szukane z zachowaniem wielkosci liter (zeby 'Art. 86.' trafil w naglowek " +
                        "artykulu, a nie w odeslanie 'art. 86'), potem bez. Odstepy elastyczne, " +
                        "polskie znaki MAJA znaczenie.",
                },
                occurrence: {
                    type: "number",
                    description:
                        "Ktore trafienie `search_text` pokazac (od 1). Domyslnie 1. Liczba trafien " +
                        "jest w `structuredContent.search.occurrences`.",
                    minimum: 1,
                },
                latest_consolidated: {
                    type: "boolean",
                    description:
                        "true = jesli akt ma tekst jednolity, zwroc tekst NAJNOWSZEGO obwieszczenia " +
                        "z tekstem jednolitym zamiast tekstu ogloszonego aktu bazowego. Domyslnie false.",
                },
                source: {
                    type: "string",
                    description:
                        "'auto' (domyslnie): HTML, gdy jest, inaczej PDF. 'pdf': wymus tekst z PDF " +
                        "(urzedowy PDF Dziennika Ustaw / Monitora Polskiego). 'html': tylko HTML.",
                    enum: ["auto", "html", "pdf"],
                },
            },
            required: ["eli"],
        },
    },
] as const;

// ---------------------------------------------------------------------------
// Tool handlers
// ---------------------------------------------------------------------------

function parseEli(eli: string): {
    publisher: string;
    year: number;
    position: number;
} {
    // Akceptujemy "DU/2018/1000" lub "WDU20180001000" lub adres bez slasha
    const slashed = eli.match(/^(DU|MP)\/(\d{4})\/(\d+)$/i);
    if (slashed) {
        return {
            publisher: slashed[1].toUpperCase(),
            year: parseInt(slashed[2], 10),
            position: parseInt(slashed[3], 10),
        };
    }
    const compact = eli.match(/^W?(DU|MP)(\d{4})0*(\d+)$/i);
    if (compact) {
        return {
            publisher: compact[1].toUpperCase(),
            year: parseInt(compact[2], 10),
            position: parseInt(compact[3], 10),
        };
    }
    throw new Error(
        `Nieprawidlowy ELI: "${eli}". Wymagany format: "DU/2018/1000" albo "MP/2024/123".`,
    );
}

// --- Ranking wynikow wyszukiwania ---------------------------------------------
// Sejm ELI zwraca wyniki w kolejnosci publikacji (najnowsze najpierw), bez trafnosci.
// Dla "o podatku od towarow i uslug" daje to ~500 nowelizacji i rozporzadzen, a ustawa
// bazowa DU/2004/535 lezy na pozycji ~350 - poza kazdym rozsadnym limitem. Dlatego przy
// wyszukiwaniu po tytule pobieramy pule kandydatow i ukladamy je lokalnie.

/** Ile kandydatow pobieramy do rankingu (Sejm ELI ma domyslny limit 500). */
const RANK_POOL = 500;

type ActKind = "akt_bazowy" | "tekst_jednolity" | "inny" | "nowelizacja";

const KIND_ORDER: Record<ActKind, number> = {
    akt_bazowy: 0,
    tekst_jednolity: 1,
    inny: 2,
    nowelizacja: 3,
};

const KIND_LABEL: Record<ActKind, string> = {
    akt_bazowy: "akt bazowy",
    tekst_jednolity: "tekst jednolity (obwieszczenie)",
    inny: "inny",
    nowelizacja: "nowelizacja",
};

// "o zmianie ustawy...", "zmieniajace rozporzadzenie...", "zmieniajaca ustawe..." itd.
// Bez \b na koncu - JS-owe \b nie zna polskich liter ("zmieniajaca" konczy sie na "a").
const RE_AMENDMENT = /(?:^|\s)(?:o zmianie|o zmianach|w sprawie zmiany|zmieniaj[aą]c)/i;
const RE_CONSOLIDATED = /jednolitego tekstu|tekstu jednolitego/i;
const RE_CORRIGENDUM = /^Sprostowanie|^Obwieszczenie .* w sprawie sprostowania/i;

function classifyAct(act: EliAct): ActKind {
    const t = (act.title ?? "").trim();
    if (RE_CONSOLIDATED.test(t)) return "tekst_jednolity";
    if (RE_CORRIGENDUM.test(t)) return "inny";
    if (RE_AMENDMENT.test(t)) return "nowelizacja";
    // "Ustawa z dnia ... r. o ..." / "Rozporzadzenie ... z dnia ... r. w sprawie ..." /
    // "Ustawa z dnia ... r. - Kodeks ..." - akt samodzielny, nie zmieniajacy innego.
    if (/^(Ustawa|Rozporz[aą]dzenie|Kodeks|Konstytucja|Dekret)\b/i.test(t)) return "akt_bazowy";
    return "inny";
}

function normTitle(s: string): string {
    return s.toLowerCase().replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim();
}

/** Przedmiot aktu: czesc tytulu po dacie ("... z dnia 11 marca 2004 r. o podatku..."),
 *  a dla obwieszczenia z tekstem jednolitym - przedmiot ogloszonej ustawy. */
function actSubject(title: string): string {
    const tj = title.match(/jednolitego tekstu\s+(?:ustawy\s+)?(.*)$/i);
    if (tj) return stripLead(normTitle(tj[1]));
    const m = title.match(/\br\.\s*(.*)$/);
    return stripLead(normTitle(m ? m[1] : title));
}

/** Zdejmuje "-", "o", "ustawa" z poczatku - "podatku od..." == "o podatku od..." == "ustawa o podatku od...". */
function stripLead(s: string): string {
    return s.replace(/^(?:-\s*|ustawa\s+|ustawy\s+|o\s+)+/, "").trim();
}

/** Wynik dopasowania tytulu: 0 = przedmiot aktu to dokladnie fraza, 1 = zaczyna sie od niej, 2 = reszta. */
function titleMatch(act: EliAct, query: string | null): number {
    if (!query) return 2;
    const q = stripLead(normTitle(query));
    if (!q) return 2;
    const subj = actSubject(act.title ?? "");
    if (subj === q) return 0;
    if (subj.startsWith(q)) return 1;
    return 2;
}

const TYPE_ORDER = ["Ustawa", "Konstytucja", "Rozporządzenie"];

function rankActs(items: EliAct[], query: string | null): EliAct[] {
    const typeRank = (a: EliAct) => {
        const i = TYPE_ORDER.indexOf(a.type ?? "");
        return i < 0 ? TYPE_ORDER.length : i;
    };
    const inForceRank = (a: EliAct) => (a.inForce === "IN_FORCE" ? 0 : 1);
    const date = (a: EliAct) => a.promulgation ?? a.announcementDate ?? "";
    // Grupa: nowelizacje zawsze na koncu; reszta - najpierw akty, ktorych PRZEDMIOT to
    // szukana fraza (ustawa bazowa, potem jej teksty jednolite), dopiero potem akty,
    // ktore fraze tylko zawieraja (np. rozporzadzenia wykonawcze "w sprawie ... o podatku...").
    const group = (kind: ActKind, match: number) =>
        kind === "nowelizacja" ? 100 : (match < 2 ? 0 : 10) + KIND_ORDER[kind];
    return items
        .map((a, i) => ({ a, i, kind: classifyAct(a), match: titleMatch(a, query) }))
        .sort(
            (x, y) =>
                group(x.kind, x.match) - group(y.kind, y.match) ||
                x.match - y.match ||
                inForceRank(x.a) - inForceRank(y.a) ||
                typeRank(x.a) - typeRank(y.a) ||
                date(y.a).localeCompare(date(x.a)) ||
                x.i - y.i,
        )
        .map((e) => e.a);
}

const RE_ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

async function handleSearch(args: Record<string, unknown>) {
    const params = new URLSearchParams();
    const title =
        typeof args.title === "string" && args.title.trim() ? args.title.trim() : null;
    if (title) params.set("title", title);
    if (typeof args.year === "number") {
        params.set("year", String(Math.floor(args.year)));
    }
    if (typeof args.publisher === "string") {
        params.set("publisher", args.publisher);
    }
    if (typeof args.type === "string") {
        params.set("type", args.type);
    }
    // Sejm ELI filtruje obowiazujace TYLKO dla inForce=1 ("true" jest ignorowane -
    // dotad in_force:true zwracal po cichu takze akty uchylone; zmierzone 2026-12-01).
    if (args.in_force === true) {
        params.set("inForce", "1");
    }
    for (const [arg, api] of [
        ["date_from", "pubDateFrom"],
        ["date_to", "pubDateTo"],
    ] as const) {
        const v = args[arg];
        if (v === undefined || v === null) continue;
        if (typeof v !== "string" || !RE_ISO_DATE.test(v.trim())) {
            return errorResult(`parametr '${arg}' ma format YYYY-MM-DD, dostano "${String(v)}".`, "invalid_args");
        }
        params.set(api, v.trim());
    }
    const limit =
        typeof args.limit === "number"
            ? Math.min(50, Math.max(1, Math.floor(args.limit)))
            : 10;
    const offset = typeof args.offset === "number" ? Math.max(0, Math.floor(args.offset)) : 0;
    const sort = args.sort === "newest" || args.sort === "relevance" ? args.sort : title ? "relevance" : "newest";
    const excludeAmendments = args.exclude_amendments === true;
    // Ranking/filtr wymagaja puli kandydatow; bez nich przekazujemy limit/offset do API.
    const pooled = sort === "relevance" || excludeAmendments;

    if (pooled) {
        params.set("limit", String(RANK_POOL));
        params.set("offset", "0");
    } else {
        params.set("limit", String(limit));
        params.set("offset", String(offset));
    }

    const path = `/acts/search?${params.toString()}`;
    const data = await throttled(() => apiGet<EliSearchResponse>(path));
    // Nieznany ksztalt to awaria zrodla, nie "Brak wynikow".
    if (!Array.isArray(data?.items)) {
        throw new ZrodloBlad(
            "upstream_shape",
            `Sejm ELI oddal wynik wyszukiwania w nieznanym ukladzie (brak listy items): ${BASE_URL}${path}`,
        );
    }
    const apiTotal = data.totalCount ?? data.items.length;
    let items: EliAct[];
    let total: number;
    let note = "";
    if (pooled) {
        let pool = data.items;
        if (excludeAmendments) pool = pool.filter((a) => classifyAct(a) !== "nowelizacja");
        if (sort === "relevance") pool = rankActs(pool, title);
        total = pool.length;
        items = pool.slice(offset, offset + limit);
        const partial = apiTotal > data.items.length;
        note =
            `Kolejnosc: ${sort === "relevance" ? "trafnosc (akty bazowe > teksty jednolite > inne > nowelizacje)" : "Sejm ELI (najnowsze najpierw)"}` +
            (excludeAmendments ? ", bez nowelizacji" : "") +
            (partial
                ? `. UWAGA: ranking objal ${data.items.length} z ${apiTotal} trafien Sejm ELI - zawez kryteria (year, type, publisher, date_from), jesli szukanego aktu nie ma.`
                : ".");
    } else {
        items = data.items;
        total = apiTotal;
        note = "Kolejnosc: Sejm ELI (najnowsze najpierw).";
    }

    const zrodla = [`${BASE_URL}${path}`];
    return {
        content: [
            {
                type: "text",
                text: formatList({
                    items,
                    total,
                    offset,
                    headline: `Wynik search_acts(${params.toString()}):\n${note}`,
                }),
            },
        ],
        structuredContent: {
            citations: items.map(buildCitation),
            provenance: provenance(zrodla, PROCESSING_SEARCH),
            pagination: {
                offset,
                limit,
                returned: items.length,
                total,
                has_more: offset + items.length < total,
                next_offset: offset + items.length < total ? offset + items.length : null,
            },
            sort,
            ...(pooled && { ranked_pool: data.items.length, api_total: apiTotal }),
            act_kinds: items.map((a) => classifyAct(a)),
        },
    };
}

// Strukturalne kody bledow - drift test asercja.
type ErrorCode =
    | "missing_arg"
    | "invalid_args"
    | "invalid_eli"
    | "not_found"
    | "upstream_error"
    | "upstream_unavailable"
    | "upstream_blocked"
    | "upstream_shape"
    | "forbidden"
    | "internal_error"
    | "text_unavailable_use_pdf";

function errorResult(text: string, code: ErrorCode) {
    return {
        content: [{ type: "text" as const, text: `[${code}] ${text}` }],
        structuredContent: { error_code: code },
        isError: true,
    };
}

async function handleGetAct(args: Record<string, unknown>) {
    if (typeof args.eli !== "string") {
        return errorResult("parametr 'eli' jest wymagany (np. 'DU/2018/1000').", "missing_arg");
    }
    let parsed;
    try {
        parsed = parseEli(args.eli);
    } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err), "invalid_eli");
    }
    const { publisher, year, position } = parsed;
    const path = `/acts/${publisher}/${year}/${position}`;
    const act = await throttled(() => apiGet<EliAct>(path));
    return {
        content: [{ type: "text", text: formatActDetails(act) }],
        structuredContent: {
            citations: [buildCitation(act)],
            provenance: provenance([`${BASE_URL}${path}`], PROCESSING_ACT),
        },
    };
}

/** Wyrazenie dla frazy: odstepy elastyczne (w PDF podzial linii to "\n"), reszta doslownie. */
function needleRegex(needle: string, flags: string): RegExp {
    const esc = needle
        .trim()
        .split(/\s+/)
        .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("\\s+");
    return new RegExp(esc, flags);
}

function findAll(hay: string, needle: string): { positions: number[]; caseSensitive: boolean } {
    for (const flags of ["g", "gi"]) {
        const re = needleRegex(needle, flags);
        const positions: number[] = [];
        for (const m of hay.matchAll(re)) {
            positions.push(m.index ?? 0);
            if (positions.length >= 1000) break;
        }
        if (positions.length) return { positions, caseSensitive: flags === "g" };
    }
    return { positions: [], caseSensitive: false };
}

async function handleGetActText(args: Record<string, unknown>) {
    if (typeof args.eli !== "string") {
        return errorResult("parametr 'eli' jest wymagany (np. 'DU/2018/1000').", "missing_arg");
    }
    let parsed;
    try {
        parsed = parseEli(args.eli);
    } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err), "invalid_eli");
    }
    const page = typeof args.page === "number" ? Math.max(1, Math.floor(args.page)) : 1;
    const needle =
        typeof args.search_text === "string" && args.search_text.trim()
            ? args.search_text.trim()
            : null;
    const occurrenceWanted =
        typeof args.occurrence === "number" ? Math.max(1, Math.floor(args.occurrence)) : 1;
    const source = args.source === "html" || args.source === "pdf" ? args.source : "auto";
    const wantLatest = args.latest_consolidated === true;

    const zrodla: string[] = [];
    let { publisher, year, position } = parsed;
    zrodla.push(`${BASE_URL}/acts/${publisher}/${year}/${position}`);
    let meta = await throttled(() => apiGet<EliAct>(`/acts/${publisher}/${year}/${position}`));
    let requestedEli: string | null = null;

    // latest_consolidated: akt bazowy -> najnowsze obwieszczenie z tekstem jednolitym.
    // (Gdy podano juz obwieszczenie - przechodzimy na najnowsze obwieszczenie TEJ ustawy.)
    if (wantLatest) {
        let newest = sortEliDesc(refIds(meta, REF_HAS_CONSOLIDATED))[0];
        const baseOf = refIds(meta, REF_CONSOLIDATED_OF)[0];
        if (!newest && baseOf) {
            const b = parseEli(baseOf);
            zrodla.push(`${BASE_URL}/acts/${b.publisher}/${b.year}/${b.position}`);
            const baseMeta = await throttled(() =>
                apiGet<EliAct>(`/acts/${b.publisher}/${b.year}/${b.position}`),
            );
            newest = sortEliDesc(refIds(baseMeta, REF_HAS_CONSOLIDATED))[0];
        }
        if (newest && newest !== deriveEli(meta)) {
            requestedEli = deriveEli(meta);
            ({ publisher, year, position } = parseEli(newest));
            zrodla.push(`${BASE_URL}/acts/${publisher}/${year}/${position}`);
            meta = await throttled(() => apiGet<EliAct>(`/acts/${publisher}/${year}/${position}`));
        }
    }

    const eli = deriveEli(meta);
    const newerConsolidated = sortEliDesc(refIds(meta, REF_HAS_CONSOLIDATED));
    const consolidatedOf = refIds(meta, REF_CONSOLIDATED_OF);
    const amendedAfter = refIds(meta, REF_AMENDED_AFTER_TJ);
    const pdfs = pdfLinks(meta, publisher, year, position);
    const actPath = `/acts/${publisher}/${year}/${position}`;

    // Brak tekstu = brak tresci przepisu. To MUSI byc blad, nie sukces z proza w
    // polu tresci: wywolujacy nie odroznial "przepis brzmi tak" od "nie mam tekstu"
    // i albo przyznawal brak danych, albo zaczynal zmyslac.
    const failUnavailable = (why: string) =>
        ({
            content: [
                {
                    type: "text" as const,
                    text:
                        `[text_unavailable_use_pdf] ${why} dla ${eli}. ` +
                        `Ten tool NIE zwraca tresci tego aktu - nie twierdz, jak brzmi przepis.\n\n` +
                        (pdfs.length
                            ? pdfs.map((p) => `PDF (${p.label}): ${p.url}`).join("\n")
                            : "Brak tekstu (PDF rowniez niedostepny).") +
                        (newerConsolidated.length
                            ? `\n\nTeksty jednolite tego aktu (sprobuj get_act_text na najnowszym): ` +
                              newerConsolidated.slice(0, 3).join(", ")
                            : "") +
                        `\n\nStrona ISAP (UI): ${isapUiUrl(meta)}`,
                },
            ],
            structuredContent: {
                error_code: "text_unavailable_use_pdf" as ErrorCode,
                citations: [buildCitation(meta)],
                text_available: false,
                text_format: "pdf",
                pdf_urls: pdfs.map((p) => p.url),
                consolidated_text_eli: newerConsolidated,
            },
            isError: true,
        });

    // --- Pozyskanie tekstu: HTML (gdy jest i nie wymuszono PDF) albo PDF ----------
    let plain = "";
    let textFormat: "html" | "pdf" = "html";
    let pdfPages: number | null = null;
    let htmlProblem = "";
    if (source !== "pdf" && meta.textHTML) {
        zrodla.push(`${BASE_URL}${actPath}/text.html`);
        const html = await throttled(() => apiGetText(`${actPath}/text.html`));
        plain = stripHtmlTags(html);
        // HTTP 200 z pustym cialem zdarza sie na tym API - pusty tekst to brak tekstu.
        if (!plain) htmlProblem = "Endpoint text.html zwrocil pusta odpowiedz";
    } else if (source !== "pdf") {
        htmlProblem = "Tekst HTML nie jest udostepniany przez API";
    }
    if (!plain) {
        if (source === "html") return failUnavailable(htmlProblem || "Brak tekstu HTML");
        if (!meta.textPDF) {
            return failUnavailable(
                (htmlProblem ? `${htmlProblem}, a ` : "") + "PDF nie jest udostepniany przez API",
            );
        }
        const pdfPath = `${actPath}/text.pdf`;
        zrodla.push(`${BASE_URL}${pdfPath}`);
        try {
            const r = await pdfToText(pdfPath);
            plain = r.text;
            pdfPages = r.pages;
            textFormat = "pdf";
        } catch (e) {
            // Awaria ZRODLA (zapora, 5xx) zostaje swoim kodem; nieczytelny PDF = brak tekstu.
            if (e instanceof ZrodloBlad && e.code !== "not_found" && e.code !== "upstream_shape") throw e;
            const why = e instanceof Error ? e.message : String(e);
            return failUnavailable(
                (htmlProblem ? `${htmlProblem}; ` : "") + `nie udalo sie odczytac tekstu z PDF (${why})`,
            );
        }
        if (!plain) {
            return failUnavailable(
                (htmlProblem ? `${htmlProblem}; ` : "") +
                    "PDF nie ma warstwy tekstowej (skan?) - tekst wymaga OCR",
            );
        }
    }

    const totalPages = Math.max(1, Math.ceil(plain.length / TEXT_PAGE_CHARS));
    let start: number;
    let mode: "page" | "fragment";
    let occurrences = 0;
    let occurrenceShown = 0;
    let caseSensitive = false;

    if (needle) {
        const found = findAll(plain, needle);
        if (!found.positions.length) {
            return errorResult(
                `Fraza "${needle}" nie wystepuje w tekscie aktu ${eli} ` +
                    `(${plain.length} znakow, zrodlo: ${textFormat}). Sprawdz pisownie (polskie znaki!) albo ` +
                    `przejrzyj tekst stronami: page=1..${totalPages}.`,
                "not_found",
            );
        }
        occurrences = found.positions.length;
        caseSensitive = found.caseSensitive;
        occurrenceShown = Math.min(occurrenceWanted, occurrences);
        const idx = found.positions[occurrenceShown - 1];
        start = Math.max(0, idx - 200); // kontekst przed trafieniem
        mode = "fragment";
    } else {
        start = Math.min((page - 1) * TEXT_PAGE_CHARS, (totalPages - 1) * TEXT_PAGE_CHARS);
        mode = "page";
    }

    const end = Math.min(start + TEXT_PAGE_CHARS, plain.length);
    const body = plain.slice(start, end);
    const currentPage = Math.floor(start / TEXT_PAGE_CHARS) + 1;
    const nextPage = end < plain.length ? Math.floor(end / TEXT_PAGE_CHARS) + 1 : null;

    const isConsolidated = consolidatedOf.length > 0;
    const outOfForce = meta.inForce !== undefined && meta.inForce !== "IN_FORCE";

    // Wygasly tekst jednolity to druga pulapka tej samej klasy: tresc jest
    // prawdziwa, ale to brzmienie sprzed kolejnego obwieszczenia. Nastepce
    // znajdziemy przez akt bazowy - jedno dodatkowe zapytanie, tylko w tej galezi.
    let supersededBy: string[] = [];
    // "nie sprawdzono" != "sprawdzono, brak nastepcy" (anty-wzorzec PawelHaracz #4, 2026-10-13)
    let supersededByStatus: "ok" | "unavailable" | "not_checked" = "not_checked";
    let supersededByBlad = "";
    if (isConsolidated && outOfForce) {
        try {
            const b = parseEli(consolidatedOf[0]);
            zrodla.push(`${BASE_URL}/acts/${b.publisher}/${b.year}/${b.position}`);
            const baseMeta = await throttled(() =>
                apiGet<EliAct>(`/acts/${b.publisher}/${b.year}/${b.position}`),
            );
            supersededBy = sortEliDesc(refIds(baseMeta, REF_HAS_CONSOLIDATED)).filter((x) => x !== eli);
            supersededByStatus = "ok";
        } catch (e) {
            // best-effort - ostrzezenie nizej zostaje, ale awaria jest NAZWANA
            supersededBy = [];
            supersededByStatus = "unavailable";
            supersededByBlad = e instanceof ZrodloBlad ? e.code : "internal_error";
        }
    }

    const textVersion = isConsolidated
        ? outOfForce
            ? "tekst_jednolity_nieaktualny"
            : "tekst_jednolity"
        : newerConsolidated.length
          ? "tekst_ogloszony_istnieje_nowszy_jednolity"
          : "tekst_ogloszony";

    const lines = [
        `=== TEKST AKTU ${eli} (strona ${currentPage} z ${totalPages}) ===`,
        "",
        `Tytul : ${meta.title}`,
        `Status: ${meta.status ?? "?"} | Stan: ${meta.inForce ?? "?"}`,
        `Wersja tekstu: ${textVersion}`,
        `Zrodlo tekstu: ${textFormat === "pdf" ? `PDF (warstwa tekstowa, ${pdfPages} stron PDF)` : "HTML"}`,
    ];
    if (requestedEli) {
        lines.push(
            `Zamiast ${requestedEli} (tekst ogloszony) pokazano NAJNOWSZY tekst jednolity ${eli} (latest_consolidated=true).`,
        );
    }
    if (textVersion === "tekst_ogloszony_istnieje_nowszy_jednolity") {
        lines.push(
            "",
            `[!] UWAGA - to jest tekst OGLOSZONY (brzmienie z dnia ogloszenia aktu, ` +
                `${meta.promulgation ?? "data nieznana"}), a NIE stan prawny na dzis. ` +
                `Akt byl nowelizowany. Brzmienie obowiazujace jest w najnowszym tekscie ` +
                `jednolitym: ${newerConsolidated.slice(0, 3).join(", ")}. ` +
                `NIE cytuj ponizszej tresci jako obowiazujacej bez sprawdzenia tam. ` +
                `Aktualny tekst: get_act_text(eli="${newerConsolidated[0]}"` +
                (needle ? `, search_text="${needle}"` : "") +
                `) albo to samo wywolanie z latest_consolidated=true.`,
        );
    } else if (outOfForce) {
        lines.push(
            "",
            `[!] UWAGA - ten akt NIE OBOWIAZUJE (${meta.status ?? "?"} / ${meta.inForce}). ` +
                (supersededBy.length
                    ? `Nowszy tekst jednolity tej ustawy: ${supersededBy.slice(0, 3).join(", ")}. `
                    : "") +
                (supersededByStatus === "unavailable"
                    ? `Nie udalo sie sprawdzic nowszego tekstu jednolitego (${supersededByBlad}) - ` +
                      `brak nastepcy NIE jest potwierdzony; sprawdz akt bazowy ${consolidatedOf[0]}. `
                    : "") +
                `Ponizsza tresc jest materialem historycznym - NIE cytuj jej jako stanu ` +
                `prawnego na dzis.`,
        );
    }
    if (isConsolidated && amendedAfter.length) {
        lines.push(
            "",
            `[!] UWAGA - po tym tekscie jednolitym ogloszono nowelizacje, ktorych on NIE zawiera: ` +
                `${amendedAfter.join(", ")}. Sprawdz je (get_act), zanim uznasz brzmienie za aktualne na dzis.`,
        );
    }
    lines.push(
        "",
        ...(textFormat === "html" ? [`URL HTML: ${BASE_URL}${actPath}/text.html`] : []),
        ...pdfs.map((p) => `URL PDF (${p.label}): ${p.url}`),
        `Strona ISAP: ${isapUiUrl(meta)}`,
        "",
    );
    if (mode === "fragment") {
        lines.push(
            `--- Fragment wokol frazy "${needle}" ` +
                `(trafienie ${occurrenceShown} z ${occurrences}` +
                (caseSensitive ? "" : ", bez rozrozniania wielkosci liter") +
                `; znaki ${start}-${end} z ${plain.length}) ---`,
        );
    } else {
        lines.push(`--- Tresc (znaki ${start}-${end} z ${plain.length}) ---`);
    }
    lines.push(body, "");
    if (mode === "fragment" && occurrenceShown < occurrences) {
        lines.push(
            `[wyszukiwanie] nastepne trafienie: get_act_text(eli="${eli}", search_text="${needle}", occurrence=${occurrenceShown + 1})`,
        );
    }
    lines.push(
        nextPage
            ? `[paginacja] strona ${currentPage} z ${totalPages} | has_more: true | ` +
                  `dalej: get_act_text(eli="${eli}", page=${nextPage})`
            : `[paginacja] strona ${currentPage} z ${totalPages} | has_more: false | koniec tekstu`,
    );

    return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
            citations: [buildCitation(meta)],
            provenance: provenance(zrodla, PROCESSING_ACT_TEXT),
            text_available: true,
            text_format: textFormat,
            ...(pdfPages !== null && { pdf_pages: pdfPages }),
            text_version: textVersion,
            ...(requestedEli && { requested_eli: requestedEli, resolved_to_latest_consolidated: true }),
            consolidated_text_eli: newerConsolidated,
            superseded_by_eli: supersededBy,
            superseded_by_status: supersededByStatus,
            amended_after_consolidated_eli: amendedAfter,
            ...(mode === "fragment" && {
                search: {
                    text: needle,
                    occurrences,
                    occurrence: occurrenceShown,
                    case_sensitive: caseSensitive,
                },
            }),
            pagination: {
                page: currentPage,
                total_pages: totalPages,
                total_chars: plain.length,
                char_start: start,
                char_end: end,
                has_more: nextPage !== null,
                next_page: nextPage,
            },
        },
    };
}

// ---------------------------------------------------------------------------
// MCP Server setup
// ---------------------------------------------------------------------------

// --- Walidacja argumentow wobec ZADEKLAROWANEGO inputSchema ---------------
// setRequestHandler(CallToolRequestSchema) ze SDK waliduje tylko KOPERTE zadania;
// pola `arguments` NIE sprawdza wobec inputSchema danego toola, wiec deklaracja
// schematu byla wylacznie dokumentacja dla modelu, bez egzekucji. Zewnetrzny audyt
// (Ahmad-Faraj/mcp-conformance, check `tools-call-invalid-args`) zlapal to na
// 4 konektorach floty.
// Zakres celowo waski: TYPY + pola WYMAGANE. `enum` NIE jest egzekwowany - dotad
// wartosc spoza listy szla do upstreamu i czasem dzialala, wiec zaostrzenie tego
// byloby zmiana zachowania szersza niz naprawiana wada (osobna decyzja).
// Nieznane pola przepuszczamy swiadomie (forward-compat ze starszymi klientami).
type JsonType = "string" | "number" | "integer" | "boolean" | "array" | "object";

function typeOk(v: unknown, t: JsonType): boolean {
    switch (t) {
        case "string":  return typeof v === "string";
        case "number":  return typeof v === "number" && Number.isFinite(v);
        case "integer": return typeof v === "number" && Number.isInteger(v);
        case "boolean": return typeof v === "boolean";
        case "array":   return Array.isArray(v);
        case "object":  return typeof v === "object" && v !== null && !Array.isArray(v);
        default:        return true;
    }
}

function describeType(v: unknown): string {
    if (Array.isArray(v)) return "array";
    if (v === null) return "null";
    return typeof v;
}

// Zwraca {msg, code} albo null. Kod rozrozniony celowo: BRAK pola wymaganego to
// nadal `missing_arg` (tak bylo przed ta zmiana i tak moga na to patrzec klienci),
// a `invalid_args` jest NOWE i dotyczy wylacznie zlego TYPU. Inaczej ta poprawka
// po cichu przemianowalaby istniejacy blad.
function validateArgs(
    toolName: string,
    args: Record<string, unknown>,
): { msg: string; code: ErrorCode } | null {
    const tool = TOOLS.find((t) => t.name === toolName);
    if (!tool) return null;
    const schema = tool.inputSchema as unknown as {
        properties?: Record<string, { type?: string | string[] }>;
        required?: readonly string[];
    };
    for (const req of schema.required ?? []) {
        if (args[req] === undefined || args[req] === null) {
            return { msg: `parametr '${req}' jest wymagany.`, code: "missing_arg" };
        }
    }
    for (const [key, val] of Object.entries(args)) {
        if (val === undefined || val === null) continue;
        const spec = schema.properties?.[key];
        if (!spec || !spec.type) continue;
        // `type` w JSON Schema moze byc UNIA (np. ["string","number"] w id).
        // Bez normalizacji takie pole wpadalo w `default: return true`, czyli
        // bylo ciche NIE-walidowane - zlapane przez generyczny test, nie przez
        // czytanie kodu.
        const types = (Array.isArray(spec.type) ? spec.type : [spec.type]) as JsonType[];
        if (!types.some((t) => typeOk(val, t))) {
            return {
                msg: `parametr '${key}' ma byc typu ${types.join(" | ")}, dostano ${describeType(val)}.`,
                code: "invalid_args",
            };
        }
    }
    return null;
}

const server = new Server(
    { name: "mcp-isap", version: "1.5.1" },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
    })),
}));

// Claude Code (i niektore inne klienty MCP) pokazuja modelowi TYLKO structuredContent, gdy jest
// obecne - pelny tekst odpowiedzi (content[].text) wtedy ginie (zgloszone 2026-12-02: sklad zarzadu,
// tresc przepisu). Dlatego kazdy wynik z structuredContent dostaje w nim tez pole "text" z pelna trescia.
export function zPelnymTekstem<T>(wynik: T): T {
    const r = wynik as unknown as { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown };
    const sc = r?.structuredContent;
    if (!sc || typeof sc !== "object" || Array.isArray(sc) || !Array.isArray(r.content)) return wynik;
    const tekst = r.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n\n");
    if (!tekst) return wynik;
    const klucz = "text" in (sc as Record<string, unknown>) ? "tresc_pelna" : "text";
    r.structuredContent = { [klucz]: tekst, ...(sc as Record<string, unknown>) };
    return wynik;
}
{
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const zarejestruj = server.setRequestHandler.bind(server) as (...a: any[]) => unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server as any).setRequestHandler = (schema: unknown, handler: (...a: any[]) => unknown) =>
        zarejestruj(
            schema,
            schema === CallToolRequestSchema
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                ? async (...a: any[]) => zPelnymTekstem(await handler(...a))
                : handler,
        );
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const a = (args ?? {}) as Record<string, unknown>;

    // Bramka typow PRZED dispatchem - zeby zly typ konczyl sie czytelnym bledem
    // narzedzia, a nie zapytaniem do upstreamu ze smieciem w parametrze.
    const invalid = validateArgs(name, a);
    if (invalid) return errorResult(invalid.msg, invalid.code);

    try {
        switch (name) {
            case "search_acts":
                return await handleSearch(a);
            case "get_act":
                return await handleGetAct(a);
            case "get_act_text":
                return await handleGetActText(a);
            default:
                return errorResult(`Nieznane narzedzie: ${name}`, "missing_arg");
        }
    } catch (err: unknown) {
        // Kod nadaje warstwa HTTP po statusie i typie odpowiedzi (ZrodloBlad), nie regex po tresci.
        if (err instanceof ZrodloBlad) return errorResult(err.message, err.code);
        const msg = err instanceof Error ? err.message : String(err);
        if (err instanceof Error && (err.name === "AbortError" || err.name === "TypeError")) {
            // timeout (AbortController) albo blad sieci fetch
            return errorResult(
                `Sejm ELI nie odpowiedzial (${msg}). Sprobuj ponownie za chwile.`,
                "upstream_unavailable",
            );
        }
        return errorResult(`Blad wewnetrzny konektora: ${msg}. Nie ponawiaj - zglos blad.`, "internal_error");
    }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
    // stdout to kanal JSON-RPC: zaleznosci (pdf.js) pisza ostrzezenia przez console.log -
    // kazda taka linia zepsulaby protokol. Kierujemy je na stderr.
    console.log = console.info = console.debug = (...a: unknown[]) => console.error(...a);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    process.stderr.write("mcp-isap server started (stdio transport)\n");
}

// Pomijamy uzycie zmiennych ktore moga byc nie referencowane, zeby uniknac warningow
void PUBLISHERS;

main().catch((err) => {
    process.stderr.write(`Fatal error: ${err}\n`);
    process.exit(1);
});
