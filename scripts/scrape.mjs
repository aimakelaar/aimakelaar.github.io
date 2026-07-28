/**
 * AI-makelaar scraper.
 *
 * Leest config/sources.json, haalt per makelaar de aanbodpagina('s) op,
 * parseert de woningen en schrijft public/data/listings.json.
 * "firstSeen" wordt overgenomen uit de vorige run zodat de site
 * nieuwe woningen kan markeren.
 *
 * Draait in GitHub Actions (cron) en lokaal via `npm run scrape`.
 */
import * as cheerio from "cheerio";
import sharp from "sharp";
import { createWorker } from "tesseract.js";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES_PATH = join(ROOT, "config", "sources.json");
const OUTPUT_PATH = join(ROOT, "public", "data", "listings.json");
const HISTORY_PATH = join(ROOT, "public", "data", "history.json");
const FEEDS_DIR = join(ROOT, "public", "feeds");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const PRICE_RE = /€\s?[\d.]{5,}/;

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} voor ${url}`);
  // Sommige oudere sites (bv. Emmastaete) serveren iso-8859-1.
  const buf = await res.arrayBuffer();
  const ct = res.headers.get("content-type") || "";
  const charset = /charset=([\w-]+)/i.exec(ct)?.[1]?.toLowerCase() || "utf-8";
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

function absUrl(href, base) {
  if (!href) return null;
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

function cleanText(s) {
  return (s || "")
    // Sommige sites (bv. De Zeeuw) dubbel-encoderen entities: "&#8216;" staat er letterlijk.
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function parsePrice(text) {
  const m = (text || "").match(/€\s?([\d.]+)/);
  if (!m) return null;
  const n = parseInt(m[1].replaceAll(".", ""), 10);
  return Number.isFinite(n) && n > 10000 ? n : null;
}

function parseStatus(text) {
  const t = (text || "").toLowerCase();
  if (t.includes("verkocht onder voorbehoud")) return "verkocht o.v.";
  if (t.includes("verkocht")) return "verkocht";
  if (t.includes("onder bod")) return "onder bod";
  if (t.includes("onder optie")) return "onder bod";
  if (t.includes("nieuw")) return "beschikbaar";
  return "beschikbaar";
}

/**
 * Splitst een adresregel als "Straatnaam 12, 3211 AB Heenvliet" of een
 * slug als "heenvliet-hugo-van-voorneweg-48" in straat en plaats.
 */
function titleCase(s) {
  return s
    .split(" ")
    .map((w) => (w.length > 2 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/**
 * Plaatsnamen van alle bronnen naar één canonieke schrijfwijze, zodat de
 * plaatsen-filter geen duplicaten toont ("Capelle Aan Den IJssel" vs
 * "Capelle aan den ijssel", "Hoogvliet Rotterdam" vs "Hoogvliet", ...).
 */
const CITY_SMALL_WORDS = new Set(["aan", "den", "de", "het", "op", "en", "van", "der", "'t", "bij", "les"]);

function canonicalCity(raw) {
  let c = cleanText(String(raw || "").replace(/[’‘`]/g, "'"));
  if (!c) return "";
  c = c.replace(/\s*\((zh|nh|ut|gld|nb)\)$/i, "").replace(/\s+zh$/i, "");
  c = c.replace(/^(hoogvliet|pernis)\s+rotterdam$/i, "$1");
  c = c
    .toLowerCase()
    .split(/\s+/)
    .map((w, i) => {
      if (i > 0 && CITY_SMALL_WORDS.has(w)) return w;
      if (w.startsWith("ij")) return "IJ" + w.slice(2);
      if (w.startsWith("'s-") && w.length > 3) return "'s-" + w[3].toUpperCase() + w.slice(4);
      return w
        .split("-")
        .map((p) => (p ? (p.startsWith("ij") ? "IJ" + p.slice(2) : p[0].toUpperCase() + p.slice(1)) : p))
        .join("-");
    })
    .join(" ");
  if (c.toLowerCase() === "'s-gravenhage") c = "Den Haag";
  if (c.toLowerCase().startsWith("jan thiel")) c = "Jan Thiel (Curaçao)";
  return c;
}

// ---------------------------------------------------------------------------
// Parsers per platform. Elke parser krijgt ($, html, source) en geeft een
// array ruwe listings terug: { url, address, city, priceText, image, statusText }.
// ---------------------------------------------------------------------------

const parsers = {
  /**
   * Topsite (cloud01.topsite.nl), variant "property": <a class="property">
   * met span.title/span.address, span.city, span.price en figcaption als statusbadge.
   * Gebruikt door o.a. Xtra, Huysvisie en Lobs.
   */
  topsiteProperty($, html, source) {
    const out = [];
    $("a.property, a.property-card").each((_, el) => {
      const $el = $(el);
      const url = absUrl($el.attr("href"), source.listUrl);
      if (!url || url.split("?")[0] === source.listUrl.split("?")[0]) return;
      let address = cleanText($el.find("span.title, span.address, figcaption h3").first().text());
      let city = cleanText($el.find("span.city").first().text());
      let priceText = cleanText($el.find("span.price").first().text());
      // Varianten met stad en prijs samen: "ZWARTEWAAL · € 375.000,- k.k.",
      // "Spijkenisse ∙ € 325.000,- k.k." of "HOOGVLIET ROTTERDAM € 370.000,- k.k."
      if (!city || !priceText) {
        const cp = cleanText($el.find(".city-price, figcaption h4").first().text());
        const i = cp.indexOf("€");
        if (i >= 0) {
          city = city || cleanText(cp.slice(0, i).replace(/[·•∙\s]+$/, ""));
          priceText = priceText || cleanText(cp.slice(i));
        }
      }
      // Status: badge-labels/stickers (Toussaint/VBW) of losse figcaption-badge (Xtra/Lobs).
      const labels = cleanText($el.find(".labels, .sticker").text());
      const caption = cleanText($el.find("figure > figcaption").first().text());
      out.push({
        url,
        address,
        city,
        priceText,
        image: absUrl($el.find("img").first().attr("src"), source.listUrl),
        statusText: labels || caption || priceText,
      });
    });
    return out;
  },

  /**
   * Housenet (o.a. Honkvast): <article class="objectcontainer"> met
   * span.street, span.location, span.obj_price en span.object_status.
   */
  housenet($, html, source) {
    const out = [];
    $("article.objectcontainer").each((_, el) => {
      const $el = $(el);
      const href = $el.find("a.img-container").first().attr("href") || $el.find("a[href]").first().attr("href");
      let url = absUrl(href, source.listUrl);
      if (!url) return;
      url = url.split("?")[0]; // sorteerparams strippen zodat het id stabiel blijft
      const statusText = cleanText($el.find(".object_status").text());
      out.push({
        url,
        address: cleanText($el.find(".datashort .street").first().text()),
        city: cleanText($el.find(".datashort .location").first().text()),
        priceText: cleanText($el.find(".datashort .obj_price").first().text()),
        image: absUrl($el.find("img").first().attr("src"), source.listUrl),
        statusText: statusText.toLowerCase().includes("nieuw") ? "beschikbaar" : statusText,
      });
    });
    return out;
  },

  /**
   * Kolpa Makelaars: SvelteKit-site; listing-kaarten staan server-side
   * gerenderd in de og-grid.
   */
  kolpa($, html, source) {
    const out = [];
    $(".og-grid a[href*='/aanbod/']").each((_, el) => {
      const $el = $(el);
      const url = absUrl($el.attr("href"), source.listUrl);
      if (!url) return;
      const address = cleanText($el.find("h3").first().text());
      const priceText = cleanText($el.find("span.text-grey-medium").first().text());
      if (!address || !priceText) return;
      out.push({
        url,
        address,
        city: cleanText($el.find("p.subtitle").first().text()),
        priceText,
        image: absUrl($el.find("picture img").first().attr("src"), source.listUrl),
        statusText: cleanText($el.find(".absolute").first().text()) || priceText,
      });
    });
    return out;
  },

  /**
   * WM Makelaardij: Vue-site met de volledige dataset als HTML-escaped JSON
   * in het :publications-attribuut van <fd-offer-overview>.
   */
  wm($, html, source) {
    const attr = $("fd-offer-overview").attr(":publications");
    if (!attr) return [];
    const pubs = JSON.parse(attr);
    return pubs
      .filter((p) => p.path && Number(p.price) >= 10000) // price < 10000 = huur p/m
      .map((p) => ({
        url: `https://wmmakelaardij.nl/woning/${p.path}`,
        address: p.address || "",
        city: p.city || "",
        priceText: `€ ${Number(p.price).toLocaleString("nl-NL")},- k.k.`,
        image: p.picture ? `https://wmmakelaardij.nl/images/${p.picture}` : null,
        statusText: String(p.status || "").replaceAll("_", " ").toLowerCase(),
      }));
  },

  /**
   * Emmastaete: verouderde tabel-site. Per woning twee <tr>'s in
   * table.woningaanbod: rij 1 adres+prijs, rij 2 foto+link.
   */
  emmastaete($, html, source) {
    const out = [];
    let current = null;
    $("table.woningaanbod tr, tr").each((_, tr) => {
      const $tr = $(tr);
      const $sub = $tr.find("td.woningaanbodsub");
      if ($sub.length) {
        const addr = cleanText($sub.first().find("strong").first().text());
        const cityLine = cleanText($sub.first().text().replace(addr, ""));
        // "3181NV Rozenburg" → "Rozenburg"; zonder postcode: laatste woordgroep zonder cijfers.
        const cityMatch =
          cityLine.match(/\d{4}\s?[A-Z]{2}\s+(.+)/) || cityLine.match(/([A-Za-zÀ-ÿ'()\- ]+)$/);
        const full = cleanText($sub.last().text());
        // "€ 345.000,- k.k.Eengezinswoning" → prijs en woningtype scheiden.
        const priceMatch = full.match(/€\s*[\d.]+,?-?\s*(?:k\.k\.|v\.o\.n\.)?/);
        const type = cleanText(full.replace(priceMatch?.[0] || "", ""));
        current = {
          address: addr,
          city: cityMatch ? cleanText(cityMatch[1]) : cleanText(cityLine),
          priceText: priceMatch ? cleanText(priceMatch[0]).replace(/^€\s*/, "€ ") : full,
          type,
        };
        return;
      }
      const $main = $tr.find("td.woningaanbod");
      if ($main.length && current) {
        const href = $main.find("a[href*='action=woningaanbod'][href*='id=']").first().attr("href");
        const url = absUrl(href, source.listUrl);
        const commercieel = /bedrijfs|kantoor|winkel|horeca/i.test(current.type || "");
        if (url && !commercieel) {
          out.push({
            ...current,
            url,
            image: absUrl($main.find("img").first().attr("src"), source.listUrl),
            statusText: current.priceText,
          });
        }
        current = null;
      }
    });
    return out;
  },

  /**
   * Ooms Makelaars: JSON-API (https://ooms.com/api/properties/available.json).
   * "html" is hier de JSON-respons.
   */
  ooms($, html, source) {
    const data = JSON.parse(html);
    return (data.objects || [])
      .filter((o) => o.buy_or_rent === "buy" && o.url)
      .map((o) => {
        const sizes = o.realworks_main_images?.[0]?.sizes || [];
        const img = sizes.find((s) => s.width >= 400) || sizes[sizes.length - 1];
        const addition = o.house_number_addition ? `-${o.house_number_addition}` : "";
        return {
          url: o.url,
          address: o.short_title || `${o.street_name} ${o.house_number}${addition}`,
          city: o.place || "",
          priceText: o.buy_price ? `€ ${Number(o.buy_price).toLocaleString("nl-NL")},- k.k.` : "",
          image: img ? absUrl(img.imageUrl, "https://ooms.com") : null,
          statusText: o.is_sold_or_rented ? "verkocht" : o.availability_status || "beschikbaar",
        };
      });
  },

  /**
   * Topsite (cloud01.topsite.nl): <figure class="object"><a href=...>
   * met .object-adres, .object-plaats, .object-prijs.
   */
  topsite($, html, source) {
    const out = [];
    $("figure.object, .object").each((_, el) => {
      const $el = $(el);
      const a = $el.find("a").first();
      const url = absUrl(a.attr("href"), source.listUrl);
      if (!url || !url.includes("/object/")) return;
      const priceText = cleanText($el.find(".object-prijs").text());
      // Topsite-markup: <h3>Adres<br><span>PLAATS</span></h3>
      const $h3 = $el.find("figcaption h3").first();
      let city = cleanText($h3.find("span").first().text());
      if (city && city === city.toUpperCase()) city = titleCase(city.toLowerCase());
      $h3.find("span").remove();
      let address = cleanText($h3.text());
      // Fallback: adres uit de URL-slug, bv. /object/heenvliet-hugo-van-voorneweg-48-1290
      if (!address) {
        const slug = url.split("/object/")[1] || "";
        const parts = slug.replace(/-\d+$/, "").split("-");
        if (parts.length > 1) {
          city = city || titleCase(parts[0]);
          address = titleCase(parts.slice(1).join(" "));
        }
      }
      out.push({
        url,
        address,
        city,
        priceText,
        image: absUrl($el.find("img").first().attr("src"), source.listUrl),
        statusText: cleanText($el.text()),
      });
    });
    return out;
  },

  /**
   * Generieke fallback: zoekt herhaalde blokken met een prijs (€ ...) en een
   * link. Werkt op de meeste server-side gerenderde aanbodpagina's.
   */
  generic($, html, source) {
    const out = [];
    const seen = new Set();
    // Kandidaat-items: elementen met een prijs erin, zo klein mogelijk.
    $("a[href]").each((_, a) => {
      const $a = $(a);
      const href = absUrl($a.attr("href"), source.listUrl);
      if (!href || seen.has(href)) return;
      if (source.detailUrlPattern && !new RegExp(source.detailUrlPattern).test(href)) return;
      // Zoek het omliggende kaart-element (max 4 niveaus omhoog) met een prijs.
      let $card = $a;
      for (let i = 0; i < 4; i++) {
        if (PRICE_RE.test($card.text())) break;
        if (!$card.parent().length) break;
        $card = $card.parent();
      }
      const text = $card.text();
      if (!PRICE_RE.test(text)) return;
      if (text.length > 1200) return; // te groot: waarschijnlijk een hele sectie
      seen.add(href);
      const address = cleanText(
        $card.find(source.addressSelector || "h2, h3, h4, .address, .adres, .street, .straat").first().text()
      );
      const city = cleanText(
        $card.find(source.citySelector || ".city, .plaats, .locality, .place").first().text()
      );
      out.push({
        url: href,
        address,
        city,
        priceText: cleanText((text.match(PRICE_RE) || [""])[0] + (text.includes("k.k.") ? " k.k." : "")),
        image: absUrl($card.find("img").first().attr("src") || $card.find("img").first().attr("data-src"), source.listUrl),
        statusText: cleanText(text),
      });
    });
    return out;
  },

  /**
   * Config-gedreven CSS-parser voor sites met eigen markup.
   * Vereist in de source-config: itemSelector, en optioneel linkSelector,
   * addressSelector, citySelector, priceSelector, imageSelector, statusSelector.
   */
  css($, html, source) {
    const out = [];
    $(source.itemSelector).each((_, el) => {
      const $el = $(el);
      const a = source.linkSelector ? $el.find(source.linkSelector).first() : $el.find("a[href]").first();
      const url = absUrl(a.attr("href") || $el.attr("href"), source.listUrl);
      if (!url) return;
      const address = cleanText($el.find(source.addressSelector).first().text());
      const priceText = source.priceSelector
        ? cleanText($el.find(source.priceSelector).first().text())
        : cleanText(($el.text().match(PRICE_RE) || [""])[0]);
      if (!address && !priceText) return; // geen woning-kaart (bv. paginerings- of filterlink)
      // Afbeelding: <img src|data-src>, of anders een background-image in een style-attribuut.
      const $img = $el.find(source.imageSelector || "img").first();
      let image = absUrl($img.attr("src") || $img.attr("data-src"), source.listUrl);
      if (!image) {
        const style = $el.find("[style*='background-image']").first().attr("style") || "";
        const m = style.match(/url\(['"]?([^'")]+)/);
        if (m) image = absUrl(m[1], source.listUrl);
      }
      out.push({
        url,
        address,
        city: source.citySelector ? cleanText($el.find(source.citySelector).first().text()) : "",
        priceText,
        image,
        statusText: source.statusSelector ? cleanText($el.find(source.statusSelector).text()) : cleanText($el.text()),
      });
    });
    return out;
  },
};

const MAX_PAGES = 10;

async function scrapeSource(source) {
  const queue = [...(source.listUrls || [source.listUrl])];
  const visited = new Set();
  const raw = [];
  const maxPages = source.maxPages || MAX_PAGES;
  while (queue.length && visited.size < maxPages) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);
    const html = await fetchHtml(url);
    const $ = cheerio.load(html);
    const parser = parsers[source.parser] || parsers.generic;
    const before = raw.length;
    raw.push(...parser($, html, { ...source, listUrl: url }));
    // Sites zonder pagineringslinks in de HTML: expliciet doortellen met een
    // querystring-parameter (bv. pageParam "page" of "_paged") tot een lege pagina.
    if (source.pageParam && raw.length > before) {
      const u = new URL(url);
      const next = Number(u.searchParams.get(source.pageParam) || 1) + 1;
      u.searchParams.set(source.pageParam, String(next));
      if (!visited.has(u.href)) queue.push(u.href);
    }
    // Volg paginering (?page=2, ?skip=12, ...) binnen dezelfde aanbodpagina.
    if (source.pagination !== false) {
      $(".pagination a[href], ul.pagination a[href], nav a[href*='page='], a[href*='skip='], a[href*='/page/'], a[href*='/pagina-']").each((_, a) => {
        const next = absUrl($(a).attr("href"), url);
        if (next && next.startsWith(url.split("?")[0]) && !visited.has(next)) queue.push(next);
      });
    }
  }
  // Normaliseren + ontdubbelen op URL.
  const byUrl = new Map();
  for (const r of raw) {
    if (!r.url || byUrl.has(r.url)) continue;
    const price = parsePrice(r.priceText);
    // "3232 CB BRIELLE" → "BRIELLE"
    r.city = (r.city || "").replace(/^\d{4}\s?[A-Z]{2}\s*/, "").trim();
    // "Bolderik 27, Oudenhoorn" → adres + plaats splitsen als er geen plaats is
    if (!r.city && r.address.includes(",")) {
      const i = r.address.lastIndexOf(",");
      r.city = cleanText(r.address.slice(i + 1));
      r.address = cleanText(r.address.slice(0, i));
    }
    // "Dorpsstraat 1 Zuidland" met city "Zuidland" → plaats uit het adres knippen
    if (r.city && r.address.toLowerCase().endsWith(r.city.toLowerCase())) {
      r.address = cleanText(r.address.slice(0, r.address.length - r.city.length));
    }
    r.city = canonicalCity(r.city);
    // Geen prijs én geen herkenbare status: dan is het geen woning-kaart
    // (bv. een "Vragen over kopen?"-CTA-tegel die op een kaart lijkt).
    const status = parseStatus(r.statusText || r.priceText);
    if (!price && status === "beschikbaar" && !/aanvraag/i.test(r.priceText || "")) continue;
    byUrl.set(r.url, {
      id: `${source.key}:${r.url}`,
      source: source.key,
      sourceName: source.name,
      url: r.url,
      address: r.address || "",
      city: r.city || "",
      price,
      priceText: r.priceText || "",
      image: r.image || null,
      status: parseStatus(r.statusText || r.priceText),
    });
  }
  return [...byUrl.values()];
}

// ---------------------------------------------------------------------------
// Verrijking: per woning de detailpagina ophalen voor (1) de echte status —
// lijstpagina's lopen achter of tonen geen "onder bod" — en (2) meerdere
// foto's + omschrijving voor de galerij/popup. Resultaat wordt 24 uur gecachet.
// ---------------------------------------------------------------------------

const ENRICH_TTL = 24 * 3600 * 1000;
const ENRICH_MAX_PER_RUN = Number(process.env.ENRICH_MAX) || 400;
const ENRICH_CONCURRENCY = 8;
// Ophogen dwingt her-verrijking af van alles wat met een oudere versie is opgehaald.
const ENRICH_VERSION = 7;
const FEATURE_KEYS = ["livingArea", "plotArea", "rooms", "bedrooms", "energyLabel", "hasGarden", "amenities", "openHouse", "openHouseFull"];

// Kenmerken die makelaars in NVM-terminologie op de detailpagina noemen.
const AMENITIES = [
  { key: "tuin", re: /(achtertuin|voortuin|zijtuin|tuin rondom|ruime tuin|zonnige tuin|besloten tuin|diepe tuin|tuin op het)/i },
  { key: "garage", re: /\bgarage\b/i },
  { key: "zwembad", re: /zwembad/i },
  { key: "balkon", re: /balkon/i },
  { key: "dakterras", re: /dakterras/i },
  { key: "zonnepanelen", re: /zonnepanel/i },
  { key: "airco", re: /\bairco/i },
  { key: "open haard", re: /open haard|houtkachel/i },
  { key: "sauna", re: /\bsauna\b/i },
  { key: "berging", re: /berging|\bschuur\b/i },
  { key: "eigen parkeerplaats", re: /\boprit\b|eigen parkeer|parkeren op eigen terrein/i },
  { key: "lift", re: /\blift\b/i },
  { key: "carport", re: /carport/i },
];

function extractAmenities(text) {
  const out = [];
  for (const { key, re } of AMENITIES) {
    const m = text.match(re);
    if (!m) continue;
    // "geen garage", "zonder balkon" → niet meetellen.
    const before = text.slice(Math.max(0, m.index - 25), m.index).toLowerCase();
    if (/\bgeen\b|\bzonder\b/.test(before)) continue;
    out.push(key);
  }
  return out;
}

/**
 * Zelfde foto, hogere resolutie: veel platforms hebben een resizer of grotere
 * varianten op dezelfde server (empirisch geverifieerd per platform).
 */
function upgradeImageUrl(u) {
  if (!u) return u;
  try {
    if (u.includes("topsite.nl")) return u.replace(/_\d{3,4}x\d{3,4}_fit/, "_1200x800_fit");
    if (u.includes("haywebattachments")) return u.replace("/$s/", "/$m/");
    if (u.includes("emmastaete.nl")) return u.replace(/image_s_/, "image_");
    if (u.includes("grevelingmakelaardij.nl")) return u.replace(/\/tnw$/, "/web");
    if (u.includes("media.ogonline.nl")) {
      return u.replace(/\/v\/([A-Za-z0-9_-]+)\.webp/, (m, b64) => {
        try {
          const cfg = JSON.parse(Buffer.from(b64, "base64").toString());
          if (cfg?.resize?.width && cfg.resize.width < 960) {
            const ratio = cfg.resize.height / cfg.resize.width;
            cfg.resize.width = 960;
            cfg.resize.height = Math.round(960 * ratio);
            return "/v/" + Buffer.from(JSON.stringify(cfg)).toString("base64url") + ".webp";
          }
        } catch {}
        return m;
      });
    }
  } catch {}
  return u;
}

// Geen echte woningfoto: placeholders, logo's, teamfoto's, iconen.
const BAD_IMAGE_RE = /(nophoto|no-photo|no-picture|no-image|placeholder|logo|icon|favicon|avatar|team|medewerker|makelaars\/|\.svg(\?|$))/i;
function isGoodImage(u) {
  return !!u && !BAD_IMAGE_RE.test(u);
}

function extractImages($, baseUrl, firstImage) {
  const urls = [];
  const push = (u) => {
    const abs = absUrl(u, baseUrl);
    if (abs && !urls.includes(abs)) urls.push(abs);
  };
  if (firstImage) push(firstImage);
  $("meta[property='og:image']").each((_, el) => push($(el).attr("content")));
  $("img").each((_, el) => {
    const src = $(el).attr("src") || $(el).attr("data-src") || ($(el).attr("srcset") || "").split(" ")[0];
    if (!src) return;
    if (!/(object|property|foto|image|media|upload|attachment|realworks|objfoto)/i.test(src)) return;
    if (!isGoodImage(src) || /(banner|kantoor)/i.test(src)) return;
    push(src);
  });
  return urls.slice(0, 6);
}

function extractDetailStatus($) {
  // Titel is het betrouwbaarst ("Verkocht: Julianastraat 8 ...").
  const title = `${$("title").text()} ${$("meta[property='og:title']").attr("content") || ""}`;
  const fromTitle = parseStatus(title);
  if (fromTitle !== "beschikbaar") return fromTitle;
  // Anders: status-/labelbadges, maar niet in links (dat zijn kaarten van
  // ándere woningen in "recent aanbod"-blokken of menu-items).
  let status = "beschikbaar";
  $("[class*='status'], [class*='badge'], [class*='banner'], [class*='label'], [class*='sticker']").each((_, el) => {
    if (el.tagName === "a" || $(el).parents("a").length) return;
    const t = cleanText($(el).text());
    if (!t || t.length > 40) return;
    const s = parseStatus(t);
    if (s === "beschikbaar") return;
    // "verkocht o.v." en "onder bod" winnen van "verkocht" (specifieker).
    if (status === "beschikbaar" || s === "verkocht o.v." || s === "onder bod") status = s;
  });
  return status;
}

function extractDescription($) {
  const og = cleanText($("meta[property='og:description']").attr("content") || "");
  if (og.length > 80) return og.slice(0, 400);
  let best = "";
  $("p").each((_, p) => {
    const t = cleanText($(p).text());
    if (t.length > best.length && t.length > 120 && /woning|kamer|woonkamer|tuin|keuken|gelegen/i.test(t)) best = t;
  });
  return best.slice(0, 400);
}

/**
 * Woningkenmerken volgens de NVM/NEN 2580-terminologie die alle
 * makelaarssites op de detailpagina hanteren.
 */
function extractFeatures($) {
  const text = cleanText($("body").text());
  const amenities = extractAmenities(text);
  const num = (re) => {
    const m = text.match(re);
    if (!m) return null;
    const n = parseInt(m[1].replace(/[.,]\d+$/, "").replaceAll(".", ""), 10);
    return Number.isFinite(n) && n > 0 && n < 100000 ? n : null;
  };
  return {
    // Let op: alleen letters na het trefwoord — Topsite plakt "Woonoppervlakte134"
    // aan elkaar en \w* zou dan cijfers van het getal opeten.
    livingArea: num(/woonoppervlak[a-z]*[^0-9]{0,20}?([\d.]+)\s*m/i),
    plotArea: num(/perceel[a-z]*[^0-9]{0,20}?([\d.]+)\s*m/i),
    rooms: num(/aantal kamers[^0-9]{0,15}(\d+)/i) ?? num(/(\d+)\s*kamers/i),
    bedrooms: num(/(\d+)\s*slaapkamer/i) ?? num(/slaapkamers?[^0-9]{0,15}(\d+)/i),
    energyLabel: text.match(/energielabel[^A-G]{0,15}([A-G](?:\+{1,4})?)(?=[\s,.]|$)/i)?.[1]?.toUpperCase() || null,
    hasGarden: amenities.includes("tuin") || /tuin\s*[:]?\s*(ja|aanwezig)/i.test(text),
    amenities,
  };
}

/**
 * Kijkdag/open-huis-vermelding uit de detailtekst, incl. signaal dat hij al
 * vol of gesloten is ("de kijkdagen zitten al vol"-probleem).
 */
function extractOpenHouse($) {
  // Menu's/footers bevatten vaak een "Open huis"-link; eerst verwijderen.
  // (Muteert $, daarom als laatste extractie aanroepen.)
  $("nav, header, footer, .menu, .navbar, [class*='cookie'], [id*='menu']").remove();
  const text = cleanText($("body").text());
  // Bewust géén "inschrijving": dat matcht de VvE-tabel ("Inschrijving KVK").
  const m = text.match(/\b(open ?huis|kijkdag\w*|bezichtigingsdag\w*)\b[^.!?]{0,120}/i);
  if (!m) return { openHouse: null, openHouseFull: false };
  const snippet = cleanText(m[0]).slice(0, 160);
  // Een echte aankondiging noemt een moment (dag, maand, tijd of "binnenkort").
  const concrete = /(\d|maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag|januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december|binnenkort|vandaag|morgen)/i.test(snippet);
  if (!concrete) return { openHouse: null, openHouseFull: false };
  const full = /(\bvol\b|volgeboekt|niet meer mogelijk|gesloten|geen (plek|ruimte|bezichtiging))/i.test(snippet);
  return { openHouse: snippet, openHouseFull: full };
}

async function enrichListing(listing, trustStatus) {
  const html = await fetchHtml(listing.url);
  const $ = cheerio.load(html);
  return {
    status: trustStatus ? listing.status : extractDetailStatus($),
    images: extractImages($, listing.url, listing.image),
    description: extractDescription($),
    ...extractFeatures($),
    ...extractOpenHouse($),
    enrichedAt: new Date().toISOString(),
    enrichVersion: ENRICH_VERSION,
  };
}

async function enrichAll(listings, sourcesByKey, previousById) {
  const now = Date.now();
  const candidates = listings.filter((l) => {
    if (sourcesByKey[l.source]?.enrich === false) return false;
    if (l.status === "verkocht" || l.status === "verkocht o.v.") return false; // verbergt de UI toch
    const prev = previousById.get(l.id);
    if (prev?.enrichedAt && prev.enrichVersion === ENRICH_VERSION && now - Date.parse(prev.enrichedAt) < ENRICH_TTL) {
      // Cache hergebruiken; lijststatus wint als die al "verder" is dan beschikbaar.
      l.images = prev.images || (l.image ? [l.image] : []);
      l.description = prev.description || "";
      l.enrichedAt = prev.enrichedAt;
      l.enrichVersion = prev.enrichVersion;
      for (const k of FEATURE_KEYS) l[k] = prev[k] ?? null;
      if (l.status === "beschikbaar" && prev.status && prev.status !== "beschikbaar") l.status = prev.status;
      return false;
    }
    return true;
  });
  // Oudste eerst, en begrensd per run zodat de cron-run snel blijft.
  candidates.sort((a, b) => {
    const pa = previousById.get(a.id)?.enrichedAt || "";
    const pb = previousById.get(b.id)?.enrichedAt || "";
    return pa.localeCompare(pb);
  });
  const todo = candidates.slice(0, ENRICH_MAX_PER_RUN);
  let done = 0;
  const workers = Array.from({ length: ENRICH_CONCURRENCY }, async () => {
    while (todo.length) {
      const l = todo.shift();
      try {
        const trustStatus = sourcesByKey[l.source]?.trustStatus === true;
        Object.assign(l, await enrichListing(l, trustStatus));
      } catch {
        l.images = l.image ? [l.image] : [];
      }
      done++;
    }
  });
  await Promise.all(workers);
  for (const l of listings) if (!l.images) l.images = l.image ? [l.image] : [];
  return done;
}

// ---------------------------------------------------------------------------
// Fotoscan: makelaars plakken vaak een "VERKOCHT"-banner ín de hoofdfoto
// zonder de status op de site aan te passen. We OCR'en de hoofdfoto van
// woningen die nog als beschikbaar staan. Omdat die banners vrijwel altijd
// rood/oranje zijn, gaat alleen een foto met genoeg rode pixels de (dure)
// OCR in; resultaten worden per foto-URL gecachet in config/fotoscan.json.
// ---------------------------------------------------------------------------

const FOTOSCAN_PATH = join(ROOT, "config", "fotoscan.json");
const PHOTO_MAX = Number(process.env.PHOTO_MAX) || 300;

async function redFraction(buf) {
  const { data, info } = await sharp(buf)
    .resize(160, 160, { fit: "inside" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let red = 0;
  const total = data.length / info.channels;
  for (let i = 0; i < data.length; i += info.channels) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (r > 130 && r - g > 55 && r - b > 55) red++;
  }
  return red / total;
}

function verdictFromText(t) {
  const u = (t || "").toUpperCase().replace(/0/g, "O");
  if (/VERKOCHT\s+ONDER\s+VOORBEHOUD/.test(u)) return "verkocht o.v.";
  if (/VERKOCHT/.test(u)) return "verkocht";
  if (/ONDER\s*BOD/.test(u)) return "onder bod";
  return null;
}

async function scanPhotos(listings) {
  let cache = {};
  if (existsSync(FOTOSCAN_PATH)) {
    try {
      cache = JSON.parse(readFileSync(FOTOSCAN_PATH, "utf8"));
    } catch {}
  }
  const mainImage = (l) => l.images?.[0] || l.image;
  const candidates = listings.filter((l) => l.status === "beschikbaar" && mainImage(l));
  const todo = candidates
    .filter((l) => cache[mainImage(l)] === undefined || cache[mainImage(l)] === "error")
    .slice(0, PHOTO_MAX);
  let worker = null;
  let scanned = 0, found = 0;
  for (const l of todo) {
    const url = mainImage(l);
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) {
        cache[url] = "error";
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      const base = await sharp(buf).resize(900, 900, { fit: "inside" }).grayscale().normalise().png().toBuffer();
      worker ||= await createWorker("eng");
      // Pass 1 vangt rechte banners (grijs, wit, rood — maakt niet uit).
      let verdict = verdictFromText((await worker.recognize(base)).data.text);
      // Pass 2, alleen bij veel rode pixels (diagonale linten): witte tekst
      // isoleren met een threshold en de foto rechtdraaien.
      if (!verdict && (await redFraction(buf)) >= 0.012) {
        for (const angle of [34, -34]) {
          const img = await sharp(buf)
            .resize(900, 900, { fit: "inside" })
            .grayscale()
            .threshold(200)
            .rotate(angle, { background: "#000000" })
            .negate()
            .png()
            .toBuffer();
          verdict = verdictFromText((await worker.recognize(img)).data.text);
          if (verdict) break;
        }
      }
      scanned++;
      cache[url] = verdict || "ok";
      if (verdict) found++;
    } catch {
      cache[url] = "error";
    }
  }
  if (worker) await worker.terminate();
  // Oordelen toepassen (ook die uit de cache van eerdere runs).
  let demoted = 0;
  for (const l of candidates) {
    const v = cache[mainImage(l)];
    if (v && v !== "ok" && v !== "error") {
      l.status = v;
      demoted++;
    }
  }
  writeFileSync(FOTOSCAN_PATH, JSON.stringify(cache));
  console.log(`fotoscan: ${todo.length} foto's bekeken, ${scanned} ge-OCR'd, ${found} nieuwe banners gevonden, ${demoted} statussen gecorrigeerd`);
}

// ---------------------------------------------------------------------------
// Geocodering van plaatsnamen (voor het straal-filter). Eenmalig per plaats
// via OpenStreetMap/Nominatim, daarna uit config/geocache.json.
// ---------------------------------------------------------------------------

const GEOCACHE_PATH = join(ROOT, "config", "geocache.json");

async function geocodeCities(listings) {
  let cache = {};
  if (existsSync(GEOCACHE_PATH)) {
    try {
      cache = JSON.parse(readFileSync(GEOCACHE_PATH, "utf8"));
    } catch {}
  }
  const cities = [...new Set(listings.map((l) => l.city).filter(Boolean))];
  const missing = cities.filter((c) => !(c in cache));
  for (const c of missing) {
    try {
      const res = await fetch(
        `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=nl&q=${encodeURIComponent(c)}`,
        { headers: { "User-Agent": "aimakelaar.github.io woningaanbod-overzicht" }, signal: AbortSignal.timeout(15000) }
      );
      const js = await res.json();
      cache[c] = js[0] ? { lat: +(+js[0].lat).toFixed(5), lon: +(+js[0].lon).toFixed(5) } : null;
    } catch {
      cache[c] = cache[c] ?? null;
    }
    await new Promise((r) => setTimeout(r, 1100)); // Nominatim: max 1 request/seconde
  }
  if (missing.length) writeFileSync(GEOCACHE_PATH, JSON.stringify(cache, null, 1));
  const places = {};
  for (const c of cities) if (cache[c]) places[c] = cache[c];
  return places;
}

/**
 * RSS-feed met de nieuwste woningen — hierop kun je met een RSS-app
 * pushmeldingen krijgen zodra er iets nieuws opduikt.
 */
function writeFeed(listings) {
  const items = [...listings]
    .filter((l) => l.status === "beschikbaar" || l.status === "onder bod")
    .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen))
    .slice(0, 50);
  const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>` +
    `<title>AI Makelaar — nieuw koopaanbod</title>` +
    `<link>https://aimakelaar.github.io/</link>` +
    `<description>Nieuwe koopwoningen in Nissewaard, Voorne-Putten, Albrandswaard en omstreken</description>` +
    items
      .map(
        (l) =>
          `<item><title>${esc(l.address)}, ${esc(l.city)} — ${esc(l.priceText || "prijs onbekend")} (${esc(l.sourceName)})</title>` +
          `<link>${esc(l.url)}</link><guid isPermaLink="false">${esc(l.id)}</guid>` +
          `<pubDate>${new Date(l.firstSeen).toUTCString()}</pubDate></item>`
      )
      .join("") +
    `</channel></rss>`;
  writeFileSync(join(ROOT, "public", "feed.xml"), xml);
}

// ---------------------------------------------------------------------------
// Prijsverloop: per woning bijhouden of de prijs is verlaagd t.o.v. de vorige
// run (priceDropped) en de laatste prijswijzigingen bewaren (priceHistory).
// ---------------------------------------------------------------------------

const PRICE_DROP_TTL = 14 * 24 * 3600 * 1000; // "verlaagd"-badge verloopt na 14 dagen
const PRICE_HISTORY_MAX = 6;

function trackPrice(l, prev, now) {
  if (!prev) {
    // Nieuwe woning: historie starten op het moment van eerste waarneming.
    l.priceHistory = l.price != null ? [{ price: l.price, at: l.firstSeen }] : [];
    l.priceDropped = null;
    return;
  }
  // Historie uit de vorige run, of initialiseren als die er nog niet was
  // (bv. data van vóór deze feature).
  let history = Array.isArray(prev.priceHistory) ? [...prev.priceHistory] : [];
  if (!history.length && prev.price != null) {
    history = [{ price: prev.price, at: prev.firstSeen || l.firstSeen }];
  }
  let dropped = prev.priceDropped ?? null;

  if (l.price != null && prev.price != null && l.price < prev.price) {
    // Verlaagd: badge zetten en wijziging in de historie opnemen.
    dropped = { from: prev.price, at: now };
    history.push({ price: l.price, at: now });
  } else if (l.price != null && prev.price != null && l.price > prev.price) {
    // Verhoogd: geen "verlaagd"-badge (meer), wél in de historie.
    dropped = null;
    history.push({ price: l.price, at: now });
  } else {
    // Gelijk (of prijs onbekend): ongewijzigd overnemen, maar de badge
    // verloopt na 14 dagen zodat oude verlagingen niet blijven hangen.
    if (dropped && Date.parse(now) - Date.parse(dropped.at) > PRICE_DROP_TTL) dropped = null;
  }
  if (!history.length && l.price != null) history = [{ price: l.price, at: l.firstSeen }];
  l.priceHistory = history.slice(-PRICE_HISTORY_MAX);
  l.priceDropped = dropped;
}

// ---------------------------------------------------------------------------
// Dagelijkse historie voor marktstatistieken: één snapshot per dag (UTC) met
// totalen, statusverdeling en medianen per plaats → public/data/history.json.
// ---------------------------------------------------------------------------

const HISTORY_MAX_SNAPSHOTS = 730; // ~2 jaar

function median(values) {
  const v = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function updateHistory(listings, now) {
  let history = { snapshots: [] };
  if (existsSync(HISTORY_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(HISTORY_PATH, "utf8"));
      if (Array.isArray(parsed?.snapshots)) history = parsed;
    } catch {}
  }
  const date = now.slice(0, 10); // ISO-string → YYYY-MM-DD (UTC)

  const statuses = {};
  const byCity = new Map();
  for (const l of listings) {
    statuses[l.status] = (statuses[l.status] || 0) + 1;
    if (!l.city) continue;
    if (!byCity.has(l.city)) byCity.set(l.city, []);
    byCity.get(l.city).push(l);
  }
  const perCity = {};
  for (const [city, ls] of byCity) {
    if (ls.length < 3) continue;
    const prices = ls.map((l) => l.price).filter((p) => Number.isFinite(p));
    const m2 = ls
      .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.livingArea) && l.livingArea > 0)
      .map((l) => l.price / l.livingArea)
      .filter((v) => v >= 500 && v <= 15000); // uitschieters (parse-fouten) eruit
    const medianPrice = median(prices);
    const medianM2 = median(m2);
    perCity[city] = {
      count: ls.length,
      medianPrice: medianPrice == null ? null : Math.round(medianPrice),
      medianM2: medianM2 == null ? null : Math.round(medianM2),
    };
  }

  // Laatste run van de dag wint: bestaande snapshot van vandaag vervangen.
  history.snapshots = history.snapshots.filter((s) => s.date !== date);
  history.snapshots.push({ date, total: listings.length, statuses, perCity });
  history.snapshots = history.snapshots.slice(-HISTORY_MAX_SNAPSHOTS);
  writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 1));
  return history.snapshots.length;
}

// ---------------------------------------------------------------------------
// Alert-feeds: aparte RSS-feeds voor prijsverlagingen en per plaats, zodat je
// gerichter pushmeldingen kunt instellen dan met de algemene feed.xml.
// ---------------------------------------------------------------------------

const CITY_FEED_MIN = 5; // alleen plaatsen met >= 5 beschikbare/onder-bod woningen

function citySlug(city) {
  return String(city || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // diacritics strippen (IJssel, Curaçao)
    .toLowerCase()
    .replace(/['’‘`]/g, "") // "'s-Gravendeel" → "s-gravendeel"
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function escXml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function rssXml(title, description, itemsXml) {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel>` +
    `<title>${escXml(title)}</title>` +
    `<link>https://aimakelaar.github.io/</link>` +
    `<description>${escXml(description)}</description>` +
    itemsXml +
    `</channel></rss>`
  );
}

function rssItem(l, title, pubDate) {
  return (
    `<item><title>${escXml(title)}</title>` +
    `<link>${escXml(l.url)}</link><guid isPermaLink="false">${escXml(l.id)}</guid>` +
    `<pubDate>${new Date(pubDate).toUTCString()}</pubDate></item>`
  );
}

function writeAlertFeeds(listings) {
  mkdirSync(FEEDS_DIR, { recursive: true });
  const eur = (n) => `€ ${Number(n).toLocaleString("nl-NL")}`;

  // 1. Prijsverlagingen (nieuwste verlaging eerst).
  const dropped = listings
    .filter((l) => l.priceDropped)
    .sort((a, b) => b.priceDropped.at.localeCompare(a.priceDropped.at))
    .slice(0, 50);
  writeFileSync(
    join(FEEDS_DIR, "feed-verlaagd.xml"),
    rssXml(
      "AI Makelaar — prijsverlagingen",
      "Koopwoningen waarvan de vraagprijs recent is verlaagd",
      dropped
        .map((l) =>
          rssItem(
            l,
            `Prijs verlaagd: ${l.address}, ${l.city} — was ${eur(l.priceDropped.from)}, nu ${
              l.price != null ? eur(l.price) : l.priceText || "prijs onbekend"
            } (${l.sourceName})`,
            l.priceDropped.at
          )
        )
        .join("")
    )
  );

  // 2. Per plaats, voor plaatsen met genoeg actueel aanbod.
  const active = listings.filter((l) => l.status === "beschikbaar" || l.status === "onder bod");
  const byCity = new Map();
  for (const l of active) {
    if (!l.city) continue;
    if (!byCity.has(l.city)) byCity.set(l.city, []);
    byCity.get(l.city).push(l);
  }
  const index = [];
  for (const [city, ls] of byCity) {
    if (ls.length < CITY_FEED_MIN) continue;
    const slug = citySlug(city);
    if (!slug) continue;
    const items = [...ls]
      .sort((a, b) => b.firstSeen.localeCompare(a.firstSeen))
      .slice(0, 50)
      .map((l) => rssItem(l, `${l.address}, ${l.city} — ${l.priceText || "prijs onbekend"} (${l.sourceName})`, l.firstSeen))
      .join("");
    writeFileSync(
      join(FEEDS_DIR, `feed-${slug}.xml`),
      rssXml(`AI Makelaar — koopaanbod ${city}`, `Nieuwe koopwoningen in ${city}`, items)
    );
    index.push({ city, slug, count: ls.length });
  }
  index.sort((a, b) => b.count - a.count);
  writeFileSync(join(FEEDS_DIR, "index.json"), JSON.stringify(index, null, 1));
  return { dropped: dropped.length, cityFeeds: index.length };
}

async function main() {
  const sources = JSON.parse(readFileSync(SOURCES_PATH, "utf8")).sources;
  let previous = { listings: [] };
  if (existsSync(OUTPUT_PATH)) {
    try {
      previous = JSON.parse(readFileSync(OUTPUT_PATH, "utf8"));
    } catch {}
  }
  const previousById = new Map(previous.listings.map((l) => [l.id, l]));
  const firstSeenById = new Map(previous.listings.map((l) => [l.id, l.firstSeen]));
  const now = new Date().toISOString();

  const listings = [];
  const sourceReports = [];
  for (const source of sources.filter((s) => s.enabled !== false)) {
    try {
      const found = await scrapeSource(source);
      for (const l of found) {
        l.firstSeen = firstSeenById.get(l.id) || now;
        trackPrice(l, previousById.get(l.id), now);
        listings.push(l);
      }
      sourceReports.push({ key: source.key, name: source.name, website: source.website, socials: source.socials || null, ok: true, count: found.length });
      console.log(`✓ ${source.name}: ${found.length} woningen`);
    } catch (err) {
      sourceReports.push({ key: source.key, name: source.name, website: source.website, socials: source.socials || null, ok: false, count: 0, error: String(err.message || err) });
      console.error(`✗ ${source.name}: ${err.message}`);
    }
  }

  const sourcesByKey = Object.fromEntries(sources.map((s) => [s.key, s]));
  const enriched = await enrichAll(listings, sourcesByKey, previousById);
  console.log(`${enriched} detailpagina's opgehaald (status + foto's), rest uit cache`);

  await scanPhotos(listings);

  // Foto's opschonen en opwaarderen naar hogere resolutie — ook voor
  // gecachte verrijkingen, daarom hier als na-bewerking.
  for (const l of listings) {
    l.images = [...new Set((l.images || []).map(upgradeImageUrl).filter(isGoodImage))].slice(0, 6);
    l.image = l.image ? upgradeImageUrl(l.image) : null;
    if (!isGoodImage(l.image)) l.image = l.images[0] || null;
    if (!l.images.length && l.image) l.images = [l.image];
  }

  const places = await geocodeCities(listings);
  console.log(`${Object.keys(places).length} plaatsen gegeocodeerd (voor straal-filter)`);

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(
    OUTPUT_PATH,
    JSON.stringify({ generatedAt: now, sources: sourceReports, places, listings }, null, 1)
  );
  writeFeed(listings);
  const snapshots = updateHistory(listings, now);
  const feeds = writeAlertFeeds(listings);
  console.log(`historie: ${snapshots} dagsnapshots → public/data/history.json`);
  console.log(`alert-feeds: ${feeds.dropped} prijsverlagingen, ${feeds.cityFeeds} plaats-feeds → public/feeds/`);
  console.log(`\n${listings.length} woningen uit ${sourceReports.filter((s) => s.ok).length}/${sourceReports.length} bronnen → public/data/listings.json + feed.xml`);

  // Faal de run alleen als álles mislukt is; één kapotte site mag de rest niet blokkeren.
  if (sourceReports.length && sourceReports.every((s) => !s.ok)) process.exit(1);
}

main();
