import type { SourceType, Workspace } from "@/lib/types";

/** Public, buyer-operated procurement listings (not marketplaces or grant calls).
 * EHSYS is the official aggregator for Erhvervshusene and funded cluster programmes
 * such as Beyond Beta, including DigitalLead and Food & Bio Cluster Denmark.
 * EIT community procurements are open to European suppliers, including Denmark. */
export const FUNDED_PROCUREMENT_SOURCES = [
  { name: "Erhvervshusene & funded clusters — EHSYS aktuelle indkøb", url: "https://ehsys.dk/indkoeb/alle", parserKey: "ehsys-procurement", workspace: "DK", country: "DK", region: "Denmark", category: "Tender" },
  { name: "EIT Urban Mobility — requests for proposals", url: "https://www.eiturbanmobility.eu/join-us/request-for-proposals/", parserKey: "eit-urban-procurement", workspace: "GLOBAL", country: undefined, region: "Europe", category: "Tender" },
  { name: "EIT Food — open procurements", url: "https://www.eitfood.eu/open-procurements-overview", parserKey: "eit-food-procurement", workspace: "GLOBAL", country: undefined, region: "Europe", category: "Tender" },
] as const satisfies readonly { name: string; url: string; parserKey: string; workspace: Workspace; country?: string; region?: string; category: string }[];

export function fundedProcurementSources(workspace: Workspace) {
  return FUNDED_PROCUREMENT_SOURCES.filter(source => workspace === "DK" || source.workspace === "GLOBAL").map(source => ({ ...source, type: "PROCUREMENT" as SourceType, keywords: [] as string[] }));
}

export function isFundedProcurementParser(parserKey?: string | null) {
  return FUNDED_PROCUREMENT_SOURCES.some(source => source.parserKey === parserKey);
}

export function isPrivateMarketplace(url?: string | null, sourceName?: string | null) {
  let host = "";
  try { host = new URL(url ?? "").hostname.replace(/^www\./, "").toLowerCase(); } catch { /* not a URL */ }
  return /(^|\.)(?:dba-consult\.dk|needconsult\.dk|upwork\.com|freelancer\.com|fiverr\.com|malt\.com|worksome\.com|toptal\.com|brainville\.com)$/.test(host)
    || /\b(?:dba consult|need consult|private marketplace|freelance marketplace)\b/i.test(sourceName ?? "");
}


export function isFundedTechnicalNotice(item: { title: string; description?: string | null; deadline?: Date | null }) {
  return Boolean(item.deadline && item.deadline.getTime() >= Date.now() &&
    /software|website|web development|webudvikling|digital|platform|\bai\b|automation|automatisering|teknisk|technical|data|MVP|prototype|integration|app\b|system/i.test(`${item.title} ${item.description ?? ""}`));
}


export function isOfficialFundedNotice(url?: string | null) {
  try {
    const parsed = new URL(url ?? "");
    const host = parsed.hostname.replace(/^www\./, "");
    return ((host === "ehsys.dk" || host.endsWith(".ehsys.dk")) && /^\/indkoeb\/tilbud\/indsend\/[^/]+\/?$/.test(parsed.pathname))
      || (host === "eiturbanmobility.eu" && /^\/request-for-proposal\/[^/]+\/?$/.test(parsed.pathname))
      || (host === "eitfood.eu" && /^\/open-calls\/[^/]+\/?$/.test(parsed.pathname));
  } catch { return false; }
}
