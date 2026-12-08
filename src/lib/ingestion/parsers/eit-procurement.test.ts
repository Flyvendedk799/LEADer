import { load } from "cheerio";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getParser } from "./index";
import { fundedProcurementSources, isFundedTechnicalNotice, isPrivateMarketplace } from "@/lib/discovery/funded-sources";
import { DEFAULT_DISCOVERY_LANES, laneCandidateGate } from "@/lib/crm/lanes";
import { citeCandidateFields } from "@/lib/discovery/field-evidence";

const urbanUrl = "https://www.eiturbanmobility.eu/join-us/request-for-proposals/";
const foodUrl = "https://www.eitfood.eu/open-procurements-overview";
const urban = `<div class="jet-listing-grid__item"><style>bad stylesheet</style><span>Open request</span><p>DEADLINE: 15 December 2026</p><h3>AI-assisted Urban Policy Evaluation: validation programme across three European cities</h3><p>EIT Urban Mobility Innovation Hub West B.V. (EIT UM) seeks a supplier to validate AI-assisted policy analysis in three cities.</p><a href="/request-for-proposal/ai-assisted-urban-policy-evaluation-validation-programme-across-three-european-cities/">View more</a></div>
<div class="jet-listing-grid__item"><span>Closed request</span><p>DEADLINE: 15 December 2026</p><h3>Closed software contract</h3><a href="/request-for-proposal/closed/">View more</a></div>`;
const food = `<div class="js-filter-results"><div class="card"><h3><a href="/open-calls/request-for-proposals-website-development-maintenance-and-digital-support-services">Request for proposals: Website Development, Maintenance and Digital Support Services</a></h3><p>Deadline: December 18, 2026</p><span>Procurement</span><p>EIT Food seeks an agency to develop and maintain its website and digital services.</p></div></div>
<div class="card"><h3><a href="/open-calls/archived">Archived</a></h3><p>Deadline: December 18, 2026</p><span>Closed Procurement</span></div>`;

describe("official funded procurement listings", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-08T12:00:00Z")); });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["urban", urban, urbanUrl, "EIT Urban Mobility Innovation Hub West B.V.", "2026-12-15"],
    ["food", food, foodUrl, "EIT Food", "2026-12-18"],
  ])("extracts only open specific %s notices with verifiable buyer and deadline", (kind, html, url, buyer, date) => {
    const rows = getParser("eit-" + kind + "-procurement")!(load(html), url);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.organization).toBe(buyer);
    expect(row.deadline?.toISOString()).toMatch(date);
    expect(row.url).not.toBe(url);
    expect(isFundedTechnicalNotice(row)).toBe(true);
    expect(laneCandidateGate(DEFAULT_DISCOVERY_LANES.find(lane => lane.slug === "funded-work")!, row).allowed).toBe(true);
    const evidence = citeCandidateFields({ ...row, provenance: { status: "read", url, retrievedAt: new Date().toISOString() } });
    expect(evidence).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "Buyer", status: "source", url }),
      expect.objectContaining({ field: "Deadline", status: "source", url }),
      expect.objectContaining({ field: "Scope", status: "source", url }),
    ]));
  });

  it("retains an official funded-cluster software notice from the national procurement list", () => {
    const row = getParser("ehsys-procurement")!(load(`<div class="table list"><a class="table-row" href="https://beyondbeta.ehsys.dk/indkoeb/tilbud/indsend/notice-id">
      <div class="table-cell">01-12-2026</div><div class="table-cell">17-12-2026 16.00</div>
      <div class="table-cell">DigitalLead</div><div class="table-cell">Beyond Beta</div>
      <div class="table-cell"><div>Development of a software prototype for a startup</div></div></a></div>`), "https://ehsys.dk/indkoeb/alle")[0];
    expect(row.organization).toBe("DigitalLead");
    expect(isFundedTechnicalNotice(row)).toBe(true);
    expect(laneCandidateGate(DEFAULT_DISCOVERY_LANES.find(lane => lane.slug === "funded-work")!, row).allowed).toBe(true);
  });

  it("uses the official aggregator and cross-border EIT listings for DK, not private freelance marketplaces", () => {
    expect(fundedProcurementSources("DK").map(s => s.parserKey)).toEqual(["ehsys-procurement", "eit-urban-procurement", "eit-food-procurement"]);
    expect(fundedProcurementSources("GLOBAL").map(s => s.parserKey)).toEqual(["eit-urban-procurement", "eit-food-procurement"]);
    expect(isPrivateMarketplace("https://needconsult.dk/it-freelance-opgaver/test")).toBe(true);
    expect(isPrivateMarketplace("https://dba-consult.dk/jobs/test")).toBe(true);
    expect(laneCandidateGate(DEFAULT_DISCOVERY_LANES.find(lane => lane.slug === "funded-work")!, {
      title: "Request for proposal: software development", rawContent: "Funded by grant; request for proposal", url: "https://upwork.com/jobs/software-development-123", deadline: new Date("2026-12-20"),
    }).allowed).toBe(false);
  });
});
