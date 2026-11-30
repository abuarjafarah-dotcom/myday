// Gift ideas: read a product page the user pasted and pull out its name, store and price.
// Used by /api/gifts for the first look-up and by the daily price check (Vercel cron).
// Many big stores turn automated readers away; we say so plainly ("blocked") instead of guessing a price.

export type GiftLookup = {
  status: "ok" | "noprice" | "blocked" | "error";
  name?: string;
  store?: string;
  price?: number;
  currency?: string;
  url?: string;
};

export type GiftPrice = {
  now: number | null;
  low: number | null;
  status: GiftLookup["status"];
  checkedAt: number;
  history: [string, number][];
  okAt?: number | null;
  url?: string;
};

const STORES: [RegExp, string][] = [
  [/(^|\.)amazon\./, "Amazon"],
  [/(^|\.)amzn\./, "Amazon"],
  [/(^|\.)target\.com$/, "Target"],
  [/(^|\.)walmart\.com$/, "Walmart"],
  [/(^|\.)scheels\.com$/, "Scheels"],
  [/(^|\.)costco\.com$/, "Costco"],
  [/(^|\.)lego\.com$/, "LEGO"],
  [/(^|\.)kizik\.com$/, "Kizik"],
  [/(^|\.)stonz\./, "Stonz"],
  [/(^|\.)tonies\.com$/, "Tonies"],
  [/(^|\.)etsy\.com$/, "Etsy"],
  [/(^|\.)kohls\.com$/, "Kohl's"],
  [/(^|\.)bestbuy\.com$/, "Best Buy"],
  [/(^|\.)crateandbarrel\.com$|(^|\.)crateandkids\.com$/, "Crate & Kids"],
  [/(^|\.)potterybarnkids\.com$/, "Pottery Barn Kids"],
  [/(^|\.)barnesandnoble\.com$/, "Barnes & Noble"],
  [/(^|\.)nordstrom\.com$/, "Nordstrom"],
];

export function storeFromHost(host: string): string {
  const h = host.toLowerCase().replace(/^www\./, "");
  const hit = STORES.find(([re]) => re.test(h));
  if (hit) return hit[1];
  const base = h.split(".").slice(-2, -1)[0] || h;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

// Only public web pages: no private network addresses, no odd ports or schemes.
export function safeUrl(raw: string): URL | null {
  let u: URL;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h.endsWith(".local") || h.endsWith(".internal") || h === "localhost") return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":") || h.startsWith("[")) return null;
  return u;
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&reg;|&trade;|&copy;/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/\s+/g, " ")
    .trim();

function toPrice(v: unknown): number | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).replace(/[^0-9.,]/g, "").replace(/,(?=\d{3}\b)/g, "").replace(",", ".");
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 && n < 100000 ? Math.round(n * 100) / 100 : undefined;
}

function meta(html: string, key: string): string | undefined {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const a = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${k}["'][^>]*content=["']([^"']*)["']`, "i").exec(html);
  if (a) return decode(a[1]);
  const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${k}["']`, "i").exec(html);
  return b ? decode(b[1]) : undefined;
}

type Found = { name?: string; price?: number; currency?: string; brand?: string };

function fromOffers(offers: unknown, out: Found) {
  const list = Array.isArray(offers) ? offers : [offers];
  for (const o of list) {
    if (!o || typeof o !== "object") continue;
    const r = o as Record<string, unknown>;
    const spec = r.priceSpecification as Record<string, unknown> | Record<string, unknown>[] | undefined;
    const specPrice = Array.isArray(spec) ? spec[0]?.price : spec?.price;
    const p = toPrice(r.price ?? r.lowPrice ?? specPrice);
    if (p !== undefined) {
      out.price = p;
      out.currency = String(r.priceCurrency || (Array.isArray(spec) ? spec[0]?.priceCurrency : spec?.priceCurrency) || "") || undefined;
      return;
    }
  }
}

function walkLd(node: unknown, out: Found, depth = 0) {
  if (!node || depth > 6 || out.price !== undefined) return;
  if (Array.isArray(node)) {
    node.forEach((n) => walkLd(n, out, depth + 1));
    return;
  }
  if (typeof node !== "object") return;
  const r = node as Record<string, unknown>;
  const type = ([] as unknown[]).concat(r["@type"] || []).map(String);
  if (type.some((t) => /^(Product|ProductGroup|IndividualProduct)$/i.test(t))) {
    if (!out.name && typeof r.name === "string") out.name = decode(r.name);
    if (!out.brand && r.brand) out.brand = typeof r.brand === "string" ? r.brand : String((r.brand as Record<string, unknown>).name || "");
    if (r.offers) fromOffers(r.offers, out);
    if (out.price === undefined && Array.isArray(r.hasVariant)) r.hasVariant.forEach((v) => walkLd(v, out, depth + 1));
  }
  if (r["@graph"]) walkLd(r["@graph"], out, depth + 1);
  if (r.mainEntity) walkLd(r.mainEntity, out, depth + 1);
}

const BLOCK_SIGNS = [
  /captcha/i,
  /robot check/i,
  /are you a (?:human|robot)/i,
  /access denied/i,
  /px-captcha|perimeterx/i,
  /request unsuccessful\. incapsula/i,
  /enable javascript and cookies to continue/i,
  /pardon our interruption/i,
];

// Pure parser, so it can be tested without the network.
export function parseProductPage(html: string, pageUrl: string): GiftLookup {
  const out: Found = {};
  const ld = html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const block of ld) {
    const body = block.replace(/^<script[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
    try {
      walkLd(JSON.parse(body), out);
    } catch {
      /* some stores ship broken JSON-LD; the meta tags below still work */
    }
    if (out.price !== undefined) break;
  }
  if (out.price === undefined) {
    const m = meta(html, "product:price:amount") || meta(html, "og:price:amount") || meta(html, "price") || meta(html, "twitter:data1");
    const p = toPrice(m);
    if (p !== undefined) {
      out.price = p;
      out.currency = meta(html, "product:price:currency") || meta(html, "og:price:currency") || meta(html, "priceCurrency") || out.currency;
    }
  }
  if (out.price === undefined) {
    // Data that some stores embed in the page for their own app (Target, Walmart, Shopify themes).
    const pats = [
      /"current_retail"\s*:\s*([\d.]+)/,
      /"currentPrice"\s*:\s*\{[^{}]*?"price"\s*:\s*([\d.]+)/,
      /"priceAmount"\s*:\s*"?([\d.]+)/,
      /itemprop=["']price["'][^>]*content=["']([\d.,]+)["']/i,
    ];
    for (const re of pats) {
      const m = re.exec(html);
      const p = m ? toPrice(m[1]) : undefined;
      if (p !== undefined) {
        out.price = p;
        break;
      }
    }
  }
  let host = "";
  try {
    host = new URL(pageUrl).hostname;
  } catch {
    /* ignore */
  }
  const title = (() => {
    const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    return t ? decode(t[1]) : undefined;
  })();
  const name = out.name || meta(html, "og:title") || meta(html, "twitter:title") || title;
  const siteName = meta(html, "og:site_name");
  const store = host ? storeFromHost(host) : siteName || "";
  const cleanName = name ? cleanTitle(name, [store, siteName || ""]) : undefined;

  if (out.price === undefined && BLOCK_SIGNS.some((re) => re.test(html.slice(0, 60000)))) {
    return { status: "blocked", store, url: pageUrl };
  }
  return {
    status: out.price !== undefined ? "ok" : "noprice",
    name: cleanName,
    store,
    price: out.price,
    currency: out.currency && /^[A-Z]{3}$/.test(out.currency) ? out.currency : undefined,
    url: pageUrl,
  };
}

// "Kizik Kids Lima - Kizik" -> "Kizik Kids Lima"; "Amazon.com: LEGO City ..." -> "LEGO City ..."
function cleanTitle(t: string, sites: string[]): string {
  let s = t.replace(/^Amazon\.com\s*:\s*/i, "").replace(/\s*:\s*(Toys & Games|Clothing, Shoes & Jewelry|Baby)\s*$/i, "");
  for (const site of sites.filter(Boolean)) {
    const k = site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`\\s*[|\\-–—:]\\s*${k}(\\.com)?\\s*$`, "i"), "");
  }
  s = s.replace(/\s*[|]\s*[^|]{2,30}$/, "");
  return s.length > 140 ? s.slice(0, 137).trimEnd() + "…" : s;
}

const UA = "Mozilla/5.0 (compatible; MyDayGiftList/1.0; personal price check)";

export async function lookupGift(raw: string, timeoutMs = 9000): Promise<GiftLookup> {
  const u = safeUrl(raw);
  if (!u) return { status: "error" };
  const store = storeFromHost(u.hostname);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const res = await fetch(u.toString(), {
      redirect: "follow",
      signal: ctrl.signal,
      headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" },
      cache: "no-store",
    });
    clearTimeout(timer);
    const finalUrl = safeUrl(res.url) ? res.url : u.toString();
    if (res.status === 401 || res.status === 403 || res.status === 429 || res.status === 503) {
      return { status: "blocked", store, url: finalUrl };
    }
    if (!res.ok) return { status: "error", store, url: finalUrl };
    const type = res.headers.get("content-type") || "";
    if (type && !/html|xml/i.test(type)) return { status: "noprice", store, url: finalUrl };
    // Read at most ~2 MB.
    const reader = res.body?.getReader();
    let html = "";
    if (reader) {
      const dec = new TextDecoder();
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        html += dec.decode(value, { stream: true });
        if (size > 2_000_000) {
          await reader.cancel();
          break;
        }
      }
    } else {
      html = await res.text();
    }
    const found = parseProductPage(html, finalUrl);
    return Object.assign({ store }, found, { store: found.store || store });
  } catch {
    return { status: "error", store, url: u.toString() };
  }
}

// Folds a fresh look-up into the stored price record: keeps the lowest seen and a short daily history.
export function nextPrice(prev: GiftPrice | null, got: GiftLookup, day: string): GiftPrice {
  const history = (prev?.history || []).filter((h) => h[0] !== day);
  if (got.status === "ok" && got.price !== undefined) history.push([day, got.price]);
  const trimmed = history.slice(-60);
  const lows = trimmed.map((h) => h[1]);
  const ok = got.status === "ok" && got.price !== undefined;
  return {
    now: got.status === "ok" && got.price !== undefined ? got.price : prev?.now ?? null,
    low: lows.length ? Math.min(...lows) : prev?.low ?? null,
    status: got.status,
    checkedAt: Date.now(),
    history: trimmed,
    okAt: ok ? Date.now() : prev?.okAt ?? null,
    url: got.url,
  };
}
