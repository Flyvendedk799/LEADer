import type * as cheerio from "cheerio";
import type { OpportunityCandidate } from "../dedupe";
import { extractDeadline, extractExplicitDeadline } from "../extract";
import { extractStructured } from "./structured";

// ─────────────────────────────────────────────────────────────────────────
// SITE-SPECIFIC PARSERS
//
// A Source row references a parser by `parserKey`. Each parser turns a loaded
// Cheerio document into opportunity candidates. The strategy is layered:
//
//   1. Structured data first (JSON-LD / microdata) — the most robust signal and
//      what most modern public listings publish (see ./structured.ts).
//   2. Site-tuned CSS selectors (a CardConfig) as a fallback/supplement.
//
// Adding a real site = define its CardConfig (or a custom function) and set the
// Source.parserKey. Confirm robots.txt + ToS allow access first (docs/COMPLIANCE).
// ─────────────────────────────────────────────────────────────────────────

export type SiteParser = (
  $: cheerio.CheerioAPI,
  pageUrl: string,
) => OpportunityCandidate[];

/** Declarative selector config for list-style opportunity pages. */
export interface CardConfig {
  /** Selector for each repeated opportunity card/row. */
  item: string;
  /** Title selector within a card (defaults to the first heading/link). */
  title?: string;
  /** Link selector within a card (defaults to the first <a href>). */
  link?: string;
  /** Description/summary selector within a card. */
  description?: string;
  /** Organization selector within a card. */
  organization?: string;
  /** Deadline text selector within a card. */
  deadline?: string;
  /** Minimum description length to keep a card (filters nav noise). */
  minDescription?: number;
  /** Hard cap on candidates per page. */
  limit?: number;
}

function abs(href: string | undefined, pageUrl: string): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, pageUrl);
    return ["http:", "https:"].includes(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function clean(s: string | undefined): string {
  return (s || "").replace(/\s+/g, " ").trim();
}

/** Generic, config-driven card extractor used by most site parsers. */
export function extractCards(
  $: cheerio.CheerioAPI,
  pageUrl: string,
  cfg: CardConfig,
): OpportunityCandidate[] {
  const out: OpportunityCandidate[] = [];
  const seen = new Set<string>();
  const limit = cfg.limit ?? 60;
  const minDesc = cfg.minDescription ?? 30;

  $(cfg.item).each((_, el) => {
    if (out.length >= limit) return;
    const $el = $(el);

    const title = clean(
      cfg.title ? $el.find(cfg.title).first().text() : $el.find("h1,h2,h3,h4,a").first().text(),
    );
    if (!title || title.length < 6) return;

    const href = cfg.link
      ? $el.find(cfg.link).first().attr("href")
      : $el.find("a[href]").first().attr("href");

    const description = clean(
      cfg.description ? $el.find(cfg.description).first().text() : $el.text(),
    ).slice(0, 800);
    if (description.length < minDesc) return;

    const key = `${title}|${href ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);

    const deadlineText = cfg.deadline ? clean($el.find(cfg.deadline).first().text()) : "";
    const deadline = extractDeadline(deadlineText) ?? extractExplicitDeadline(description);

    out.push({
      title: title.slice(0, 250),
      description,
      rawContent: clean($el.text()).slice(0, 4000),
      url: abs(href, pageUrl) || pageUrl,
      organization: cfg.organization ? clean($el.find(cfg.organization).first().text()) || undefined : undefined,
      deadline,
      applicationRoute: "UNKNOWN",
    });
  });

  return out;
}

/**
 * Compose a parser from a CardConfig: structured data first, then cards. If both
 * yield results we prefer structured (richer) but append card-only items whose
 * URLs aren't already covered.
 */
function fromConfig(cfg: CardConfig): SiteParser {
  return ($, pageUrl) => {
    const structured = extractStructured($, pageUrl);
    const cards = extractCards($, pageUrl, cfg);
    if (!structured.length) return cards;
    // Dedupe cards against structured items by URL — but never by the pageUrl
    // fallback, or a single structured node would wipe out every card that
    // lacks an absolute link (they all fall back to pageUrl).
    const seen = new Set(structured.map((c) => c.url).filter((u) => u && u !== pageUrl));
    return [...structured, ...cards.filter((c) => c.url === pageUrl || !seen.has(c.url))];
  };
}

// ── Site configs ──────────────────────────────────────────────────────────
// Selectors target common CMS/listing markup. Tune against the live page when
// onboarding a real source; structured-data extraction covers most sites even
// before the selectors are perfect.

const ehsys = fromConfig({
  item: "article, .opportunity, .listing-item, li.result",
  title: "h2 a, h3 a, .title, a",
  link: "h2 a, h3 a, a",
  description: ".excerpt, .summary, p",
  deadline: ".deadline, time",
  minDescription: 24,
});

function ehsysProcurement($: cheerio.CheerioAPI, pageUrl: string): OpportunityCandidate[] {
  const out: OpportunityCandidate[] = [];
  const seen = new Set<string>();

  $(".table.list > a.table-row, a.table-row[href*='/indkoeb/tilbud/indsend/']").each((_, el) => {
    const $row = $(el);
    const href = $row.attr("href");
    const url = abs(href, pageUrl) || pageUrl;
    const cells = $row.children(".table-cell").not(".actions");
    const announcedText = clean(cells.eq(0).text());
    const deadlineText = clean(cells.eq(1).text());
    const organization = clean(cells.eq(2).text()) || undefined;
    const program = clean(cells.eq(3).text()) || undefined;
    const titleCell = cells.eq(4);
    const title =
      clean(titleCell.children("div").first().text()) ||
      clean(titleCell.clone().children(".hide").remove().end().text());

    if (!title || title.length < 6 || seen.has(url)) return;
    seen.add(url);
    const technicalTitle = /teknisk|technical|produkt|product|roadmap|mvp|prototype|poc|software|algoritme|algorithm|\bai\b|data|security|platform/i.test(title);

    const description = [
      title,
      organization ? `Udbyder: ${organization}` : "",
      program ? `Program: ${program}` : "",
      announcedText ? `Annonceret: ${announcedText}` : "",
      deadlineText ? `Tilbudsfrist: ${deadlineText}` : "",
      "Leverandørrettet indkøb / udbud via EHSYS.",
    ]
      .filter(Boolean)
      .join(". ");

    out.push({
      title: title.slice(0, 250),
      description,
      rawContent: clean($row.text()).slice(0, 4000),
      url,
      organization,
      category: technicalTitle
        ? "MVP / prototype"
        : program?.toLowerCase().includes("beyond beta")
          ? "Accelerator"
          : "Tender",
      postedAt: extractDeadline(announcedText),
      deadline: extractDeadline(deadlineText),
      applicationRoute: "APPLICATION",
    });
  });

  return out;
}

const beyondBeta = fromConfig({
  item: ".programme, .program-card, article, .card",
  title: "h2, h3, .card-title, a",
  link: "a",
  description: ".description, .card-text, p",
  minDescription: 24,
});

const erhvervshuse = fromConfig({
  item: ".tilskud, .programme, article, .views-row, .card",
  title: "h2 a, h3 a, .field-title, a",
  link: "h2 a, h3 a, a",
  description: ".field-summary, .teaser, .summary, p",
  deadline: ".ansoegningsfrist, .deadline, time",
  minDescription: 24,
});

const accelerator = fromConfig({
  item: ".cohort, .program, .opportunity, article, .card",
  title: "h2, h3, .title, a",
  link: "a",
  description: ".description, .summary, p",
  minDescription: 24,
});

const procurement = fromConfig({
  item: ".tender, .udbud, tr.result, article, .search-result",
  title: ".tender-title, h2 a, h3 a, a",
  link: ".tender-title a, h2 a, h3 a, a",
  description: ".tender-summary, .description, .summary, td, p",
  deadline: ".deadline, .frist, time",
  minDescription: 20,
});

/** Verified against dba-consult.dk/jobs/ on 2026-11-17. The broker is not the end buyer. */
function dbaAssignments($: cheerio.CheerioAPI, pageUrl: string): OpportunityCandidate[] {
  if (!$(".dba-job-cards").length) throw new Error("DBA listing markup changed: expected .dba-job-cards");
  return extractCards($, pageUrl, { item: ".dba-job-cards > li.job", title: "h3 a", link: "h3 a", minDescription: 10 }).map(candidate => ({
    ...candidate, description: `Freelance assignment via dba consult. ${candidate.description}`,
    rawContent: candidate.rawContent, applicationRoute: "APPLICATION", category: "Freelance contract",
  }));
}

function needAssignments($: cheerio.CheerioAPI, pageUrl: string): OpportunityCandidate[] {
  const cards = $("li").filter((_, el) => $(el).find("h3 a[href^='/it-freelance-opgaver/']").length > 0);
  if (!cards.length && !/ingen (?:ledige|aktuelle|åbne) opgaver/i.test($("main").text())) throw new Error("Need Consult listing markup changed: no assignment rows");
  const out: OpportunityCandidate[] = [];
  cards.each((_, el) => {
    const row = $(el), rawContent = clean(row.text());
    if (!row.find("span").toArray().some(span => /Åben/.test($(span).text()))) return;
    const link = row.find("h3 a").first(), title = clean(link.text());
    out.push({ title, rawContent, description: `Freelance assignment via Need Consult. ${rawContent}`, url: abs(link.attr("href"), pageUrl), applicationRoute: "APPLICATION", category: "Freelance contract" });
  });
  return out;
}

/** EIT's official procurement cards; closed/archive and non-procurement calls
 * never become leads. The linked detail is enriched by the normal crawler. */
function eitProcurement($: cheerio.CheerioAPI, pageUrl: string, kind: "urban" | "food"): OpportunityCandidate[] {
  const urban = kind === "urban";
  const cards = $(urban ? ".jet-listing-grid__item" : ".js-filter-results .card");
  if (!cards.length && !(urban ? /no (?:requests|results|items)/i : /total of 0 items/i).test($("body").text())) {
    throw new Error("EIT procurement listing markup changed or unavailable");
  }
  const out: OpportunityCandidate[] = [];
  const seen = new Set<string>();
  cards.each((_, el) => {
    const card = $(el);
    const readable = card.clone();
    readable.find("style,script").remove();
    readable.find("div,p,span,h3,h4,a,li").append(" ");
    const text = clean(readable.text());
    if (urban ? !/\bopen request\b/i.test(text) : /\bclosed\b/i.test(text) || !/\bprocurement\b/i.test(text)) return;
    const title = clean(card.find("h3").first().text());
    const url = abs(card.find(urban ? "a[href*='/request-for-proposal/']" : "h3 a[href*='/open-calls/']").first().attr("href"), pageUrl);
    const deadline = extractExplicitDeadline(text);
    if (!title || !url || !deadline || deadline.getTime() < Date.now() || seen.has(url)) return;
    // Listing snippets identify the buyer (including the specific EIT UM entity).
    const buyer = urban ? text.match(/\b(EIT Urban Mobility(?: Innovation Hub [A-Za-z ]+? (?:B\.V\.|S\.L\.)| Foundation| S\.L\.U\.)?)(?=\s|,|$)/i)?.[1] ?? "EIT Urban Mobility" : "EIT Food";
    seen.add(url);
    out.push({ title, url, organization: buyer, deadline, applicationRoute: "APPLICATION", category: "Tender", currency: "EUR", region: "Europe",
      description: `Request for proposal. ${text}`, rawContent: ("Request for proposal. " + text).slice(0, 4000) });
  });
  return out;
}

export const PARSERS: Record<string, SiteParser> = {
  "eit-urban-procurement": ($, url) => eitProcurement($, url, "urban"),
  "eit-food-procurement": ($, url) => eitProcurement($, url, "food"),
  "need-assignments": needAssignments,
  "dba-assignments": dbaAssignments,
  ehsys: ($, pageUrl) => {
    const procurementRows = ehsysProcurement($, pageUrl);
    return procurementRows.length ? procurementRows : ehsys($, pageUrl);
  },
  "ehsys-procurement": ehsysProcurement,
  "beyond-beta": beyondBeta,
  erhvervshuse,
  accelerator,
  procurement,
};

export function getParser(key?: string | null): SiteParser | null {
  if (!key) return null;
  return PARSERS[key] ?? null;
}
