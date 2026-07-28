"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Listing, ListingsData, Socials, Status } from "@/lib/types";
import MapView from "@/components/MapView";
import CityMarket from "@/components/CityMarket";

const PRICE_STEPS = [100000, 200000, 300000, 400000, 500000, 600000, 750000, 1000000, 1500000];
const RADIUS_STEPS = [0, 2, 5, 10, 15, 25];
const AREA_STEPS = [50, 75, 100, 125, 150, 200];
const BEDROOM_STEPS = [1, 2, 3, 4, 5];
const NEW_DAYS = 7;
const ALL_STATUSES: Status[] = ["beschikbaar", "onder bod", "verkocht o.v.", "verkocht"];
const STATUS_LABELS: Record<Status, string> = {
  beschikbaar: "Te koop",
  "onder bod": "Onder bod",
  "verkocht o.v.": "Verkocht o.v.",
  verkocht: "Verkocht",
};

function euro(n: number) {
  return new Intl.NumberFormat("nl-NL", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(n);
}

function isNew(l: Listing, generatedAt: string) {
  return Date.parse(generatedAt) - Date.parse(l.firstSeen) < NEW_DAYS * 24 * 3600 * 1000;
}

function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function statusBadge(status: Status, size = "badge-sm") {
  const cls =
    status === "beschikbaar" ? "badge-success" : status === "onder bod" ? "badge-warning" : "badge-error";
  return <span className={`badge ${cls} ${size} whitespace-nowrap`}>{STATUS_LABELS[status]}</span>;
}

/* Energielabel in de officiële stijl: gekleurde pijlpunt, groen (A) t/m rood (G). */
const ENERGY_COLORS: Record<string, { bg: string; fg: string }> = {
  A: { bg: "#00a651", fg: "#fff" },
  B: { bg: "#50b848", fg: "#fff" },
  C: { bg: "#bfd730", fg: "#333" },
  D: { bg: "#fff200", fg: "#333" },
  E: { bg: "#fdb913", fg: "#333" },
  F: { bg: "#f37021", fg: "#fff" },
  G: { bg: "#ed1c24", fg: "#fff" },
};

function EnergyLabel({ label }: { label: string }) {
  const c = ENERGY_COLORS[label[0]?.toUpperCase()] ?? { bg: "#999", fg: "#fff" };
  return (
    <span
      className="inline-flex h-[18px] items-center text-[11px] font-bold leading-none"
      style={{
        backgroundColor: c.bg,
        color: c.fg,
        paddingLeft: "7px",
        paddingRight: "13px",
        clipPath: "polygon(0 0, calc(100% - 8px) 0, 100% 50%, calc(100% - 8px) 100%, 0 100%)",
      }}
      title={`Energielabel ${label}`}
    >
      {label}
    </span>
  );
}

/* Kenmerkenregel volgens NEN 2580-terminologie: m² wonen · perceel · slaapkamers · energielabel · tuin */
function FeatureRow({ l, detailed = false }: { l: Listing; detailed?: boolean }) {
  const parts: string[] = [];
  if (l.livingArea) parts.push(`${l.livingArea} m² wonen`);
  if (detailed && l.plotArea) parts.push(`${l.plotArea} m² perceel`);
  if (l.bedrooms) parts.push(`${l.bedrooms} slaapkamer${l.bedrooms > 1 ? "s" : ""}`);
  else if (detailed && l.rooms) parts.push(`${l.rooms} kamers`);
  if (detailed && l.amenities?.length) parts.push(...l.amenities.filter((a) => a !== "tuin" || !l.hasGarden));
  if (l.hasGarden) parts.push("tuin");
  if (!parts.length && !l.energyLabel) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs opacity-70">
      <span>{parts.join(" · ")}</span>
      {l.energyLabel && <EnergyLabel label={l.energyLabel} />}
    </div>
  );
}

/* Prijsindicatie: €/m² afgezet tegen de mediaan van dezelfde plaats (of de
   hele regio bij weinig data). Groen = relatief goedkoop, rood = duur. */
type M2Stats = { overall: number | null; cityMed: Map<string, number> };

function PriceDot({ l, stats }: { l: Listing; stats: M2Stats | null }) {
  if (!stats || !l.price || !l.livingArea) return null;
  const v = l.price / l.livingArea;
  const ref = stats.cityMed.get(l.city) ?? stats.overall;
  if (!ref) return null;
  const diff = (v - ref) / ref;
  const color = diff < -0.1 ? "#15803d" : diff > 0.1 ? "#dc2626" : "#eab308";
  const scope = stats.cityMed.has(l.city) ? `in ${l.city}` : "in de regio";
  const pct = Math.abs(Math.round(diff * 100));
  const tip =
    diff < -0.1
      ? `Relatief goedkoop: zo'n ${pct}% goedkoper dan vergelijkbare woningen ${scope}`
      : diff > 0.1
        ? `Aan de dure kant: zo'n ${pct}% duurder dan vergelijkbare woningen ${scope}`
        : `Normale prijs vergeleken met soortgelijke woningen ${scope}`;
  return (
    <span
      className="tooltip tooltip-right inline-block h-3 w-3 shrink-0 cursor-help rounded-full"
      data-tip={tip}
      style={{ backgroundColor: color }}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

function externalSearch(site: string, l: Listing) {
  return `https://www.google.com/search?q=${encodeURIComponent(`site:${site} ${l.address} ${l.city}`)}`;
}

function images(l: Listing): string[] {
  if (l.images && l.images.length) return l.images;
  return l.image ? [l.image] : [];
}

/* Fotocarrousel: pijltjes bladeren door de foto's zonder de kaart-klik te triggeren. */
function Carousel({ listing, aspect, onOpen }: { listing: Listing; aspect: string; onOpen?: () => void }) {
  const [i, setI] = useState(0);
  const imgs = images(listing);
  const step = (d: number) => (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    setI((v) => (v + d + imgs.length) % imgs.length);
  };
  return (
    <div className={`relative ${aspect} w-full overflow-hidden bg-base-300`} onClick={onOpen}>
      {imgs.length ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={imgs[i]} alt={listing.address} loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <div className="flex h-full items-center justify-center opacity-30"><HomeIcon className="h-12 w-12" /></div>
      )}
      {imgs.length > 1 && (
        <>
          <button className="btn btn-circle btn-sm absolute left-2 top-1/2 -translate-y-1/2 border-0 bg-base-100/80" onClick={step(-1)} aria-label="Vorige foto"><ChevronLeftIcon /></button>
          <button className="btn btn-circle btn-sm absolute right-2 top-1/2 -translate-y-1/2 border-0 bg-base-100/80" onClick={step(1)} aria-label="Volgende foto"><ChevronRightIcon /></button>
          <span className="badge badge-sm absolute bottom-2 right-2 bg-base-100/80">{i + 1}/{imgs.length}</span>
        </>
      )}
    </div>
  );
}

/* Flat lijn-iconen (lucide-stijl) i.p.v. emoji's. */
function makeIcon(path: React.ReactNode) {
  return function Icon({ className = "h-4 w-4" }: { className?: string }) {
    return (
      <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {path}
      </svg>
    );
  };
}
const ChevronLeftIcon = makeIcon(<polyline points="15 18 9 12 15 6" />);
const ChevronRightIcon = makeIcon(<polyline points="9 18 15 12 9 6" />);
const XIcon = makeIcon(<><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>);
const RefreshIcon = makeIcon(<><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" /></>);
const UndoIcon = makeIcon(<><polyline points="9 14 4 9 9 4" /><path d="M20 20v-7a4 4 0 0 0-4-4H4" /></>);
const CheckIcon = makeIcon(<polyline points="20 6 9 17 4 12" />);
const CalendarIcon = makeIcon(<><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></>);
const AlertIcon = makeIcon(<><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></>);
const HomeIcon = makeIcon(<><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></>);
const ArrowDownIcon = makeIcon(<><line x1="12" y1="5" x2="12" y2="19" /><polyline points="19 12 12 19 5 12" /></>);
const HeartIcon = makeIcon(<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />);
const HeartFilledIcon = makeIcon(<path fill="currentColor" d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />);
const NoteIcon = makeIcon(<><path d="M12 20h9" /><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" /></>);

/* Hele dagen sinds de woning voor het eerst gezien is. */
function daysOnMarket(l: Listing, generatedAt: string) {
  return Math.max(0, Math.floor((Date.parse(generatedAt) - Date.parse(l.firstSeen)) / (24 * 3600 * 1000)));
}

/* Detail-popup: toont wat de makelaar toont, met doorkliklinks. */
function ShareIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
    </svg>
  );
}

const SOCIAL_LABELS: [keyof Socials, string][] = [
  ["instagram", "Instagram"],
  ["facebook", "Facebook"],
  ["tiktok", "TikTok"],
  ["youtube", "YouTube"],
];

function DetailModal({ listing, socials, generatedAt, stats, marketData, isFav, onToggleFav, note, onNoteChange, onClose }: { listing: Listing; socials?: Socials | null; generatedAt: string; stats: M2Stats | null; marketData: ListingsData; isFav: boolean; onToggleFav: () => void; note: string; onNoteChange: (text: string) => void; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const dagen = daysOnMarket(listing, generatedAt);
  return (
    <div className="modal modal-open" onClick={onClose}>
      <div className="modal-box max-w-4xl p-0" onClick={(e) => e.stopPropagation()}>
        <button
          className="btn btn-circle btn-sm absolute right-3 top-3 z-10 bg-base-100/90"
          onClick={onClose}
          aria-label="Sluiten"
        >
          <XIcon />
        </button>
        <Carousel listing={listing} aspect="aspect-[3/2]" />
        <div className="p-6">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-xl font-bold">
                {listing.address}
                {isNew(listing, generatedAt) && <span className="badge badge-secondary ml-2 align-middle font-semibold text-white">NIEUW</span>}
              </h3>
              <div className="opacity-70">{listing.city}</div>
            </div>
            <div className="text-right">
              <div className="flex items-center justify-end gap-2 text-xl font-bold">
                <span>{listing.price ? `${euro(listing.price)} k.k.` : listing.priceText || "Prijs op aanvraag"}</span>
                <PriceDot l={listing} stats={stats} />
                <button
                  className={`btn btn-circle btn-ghost btn-sm ${isFav ? "text-error" : ""}`}
                  title={isFav ? "Verwijder uit favorieten" : "Bewaar als favoriet"}
                  aria-label={isFav ? "Verwijder uit favorieten" : "Bewaar als favoriet"}
                  onClick={onToggleFav}
                >
                  {isFav ? <HeartFilledIcon className="h-5 w-5" /> : <HeartIcon className="h-5 w-5" />}
                </button>
              </div>
              {listing.priceDropped && listing.price && listing.priceDropped.from > listing.price && (
                <div className="text-xs font-medium text-success">
                  Was {euro(listing.priceDropped.from)} — nu {Math.round(((listing.priceDropped.from - listing.price) / listing.priceDropped.from) * 100)}% goedkoper
                </div>
              )}
              {statusBadge(listing.status, "")}
            </div>
          </div>
          <div className="mt-2"><FeatureRow l={listing} detailed /></div>
          <CityMarket data={marketData} listing={listing} />
          {listing.openHouse && (
            <div className={`alert mt-3 py-2 text-sm ${listing.openHouseFull ? "alert-warning" : "alert-info"}`}>
              {listing.openHouseFull ? <AlertIcon className="h-4 w-4 shrink-0" /> : <CalendarIcon className="h-4 w-4 shrink-0" />}
              <span>
                {listing.openHouseFull ? "Mogelijk vol: " : ""}
                {listing.openHouse} — check dit direct bij de makelaar, kijkdagen zitten snel vol.
              </span>
            </div>
          )}
          {listing.description && <p className="mt-3 text-sm opacity-80">{listing.description}</p>}
          <div className="mt-3">
            <div className="mb-1 flex items-center gap-1 text-xs font-medium opacity-70">
              <NoteIcon className="h-3.5 w-3.5" /> Mijn notitie (privé, alleen op dit apparaat)
            </div>
            <textarea
              className="textarea textarea-sm w-full"
              rows={2}
              placeholder="Bijv. bezichtiging gepland, gebeld met de makelaar…"
              value={note}
              onChange={(e) => onNoteChange(e.target.value)}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 text-xs opacity-70">
            <span>{dagen >= 1 ? `Al ${dagen} ${dagen === 1 ? "dag" : "dagen"} te koop` : "Vandaag geplaatst"}</span>
            <span>·</span>
            <span>Bron: {listing.sourceName}</span>
            <span>·</span>
            <a className="link" href={externalSearch("funda.nl", listing)} target="_blank" rel="noopener noreferrer" title="Zoek deze woning op funda">
              Funda ↗
            </a>
            <span>·</span>
            <a className="link" href={externalSearch("huispedia.nl", listing)} target="_blank" rel="noopener noreferrer" title="Zoek deze woning op Huispedia">
              Huispedia ↗
            </a>
          </div>
          {socials && SOCIAL_LABELS.some(([k]) => socials[k]) && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <span className="opacity-50">Socials van {listing.sourceName} (nieuw aanbod staat daar vaak eerder):</span>
              {SOCIAL_LABELS.filter(([k]) => socials[k]).map(([k, label]) => (
                <a key={k} href={socials[k]!} target="_blank" rel="noopener noreferrer" className="link link-primary">
                  {label} ↗
                </a>
              ))}
            </div>
          )}
          <div className="modal-action items-center">
            <div className="mr-auto flex items-center">
              <button
                className="btn btn-circle btn-ghost tooltip tooltip-right flex items-center justify-center"
                data-tip="Delen"
                aria-label="Delen"
                onClick={() => {
                  const text = `${listing.address}, ${listing.city} — ${listing.price ? `${euro(listing.price)} k.k.` : listing.priceText || ""} (${listing.sourceName})`;
                  if (typeof navigator !== "undefined" && "share" in navigator) {
                    navigator.share({ title: `${listing.address}, ${listing.city}`, text, url: listing.url }).catch(() => {});
                  } else {
                    window.open(`https://wa.me/?text=${encodeURIComponent(`${text} ${listing.url}`)}`, "_blank", "noopener");
                  }
                }}
              >
                <ShareIcon />
              </button>
            </div>
            <a href={listing.url} target="_blank" rel="noopener noreferrer" className="btn btn-primary">
              Bekijk bij {listing.sourceName} ↗
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

type PlaceFilter = { city: string; radiusKm: number };

export default function Home() {
  const [data, setData] = useState<ListingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const [straat, setStraat] = useState("");
  const [plaatsFilters, setPlaatsFilters] = useState<PlaceFilter[]>([]);
  const [prijsMin, setPrijsMin] = useState(0);
  const [prijsMax, setPrijsMax] = useState(0);
  const [bron, setBron] = useState("");
  const [minArea, setMinArea] = useState(0);
  const [minBedrooms, setMinBedrooms] = useState(0);
  const [kenmerken, setKenmerken] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<Status[]>(["beschikbaar", "onder bod"]);
  const [alleenNieuw, setAlleenNieuw] = useState(false);
  const [alleenPrijsverlagingen, setAlleenPrijsverlagingen] = useState(false);
  const [alleenFavorieten, setAlleenFavorieten] = useState(false);
  const [sortering, setSortering] = useState("nieuwste");
  const [selected, setSelected] = useState<Listing | null>(null);
  const [kaartGroot, setKaartGroot] = useState(false);
  const [seen, setSeen] = useState<Set<string>>(new Set());
  const [favs, setFavs] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [lastViewedId, setLastViewedId] = useState<string | null>(null);
  const [verbergGezien, setVerbergGezien] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const scrollRestored = useRef(false);

  const load = useCallback(() => {
    setRefreshing(true);
    fetch(`data/listings.json?t=${Date.now()}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setRefreshing(false));
  }, []);
  useEffect(load, [load]);

  // Ververs-knop: haalt de nieuwste dataset op en meldt wat er gebeurd is.
  const handleRefresh = () => {
    const prevGen = data?.generatedAt;
    setRefreshing(true);
    fetch(`data/listings.json?t=${Date.now()}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: ListingsData) => {
        setData(d);
        setError(null);
        const tijd = new Date(d.generatedAt).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
        setToast(
          d.generatedAt === prevGen
            ? `Je hebt al de nieuwste gegevens (stand ${tijd}). Het aanbod wordt elke 30 minuten opnieuw opgehaald.`
            : `Lijst ververst — stand van ${tijd}.`
        );
        setTimeout(() => setToast(null), 6000);
      })
      .catch((e) => setError(String(e)))
      .finally(() => setRefreshing(false));
  };

  // "Gezien"-markeringen, favorieten en notities: onthouden in de browser (localStorage).
  useEffect(() => {
    try {
      setSeen(new Set(JSON.parse(localStorage.getItem("aim-gezien") || "[]")));
      setLastViewedId(localStorage.getItem("aim-last-id"));
      setFavs(new Set(JSON.parse(localStorage.getItem("aim-fav") || "[]")));
      setNotes(JSON.parse(localStorage.getItem("aim-notes") || "{}"));
    } catch {}
  }, []);
  const toggleFav = useCallback((id: string) => {
    setFavs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        localStorage.setItem("aim-fav", JSON.stringify([...next]));
      } catch {}
      return next;
    });
  }, []);
  // Notities per woning: lege tekst verwijdert de notitie weer.
  const setNote = useCallback((id: string, text: string) => {
    setNotes((prev) => {
      const next = { ...prev };
      if (text) next[id] = text;
      else delete next[id];
      try {
        localStorage.setItem("aim-notes", JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);
  const saveSeen = (next: Set<string>) => {
    try {
      localStorage.setItem("aim-gezien", JSON.stringify([...next].slice(-5000)));
    } catch {}
  };
  const markSeen = useCallback((id: string) => {
    setSeen((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      saveSeen(next);
      return next;
    });
  }, []);
  const unmarkSeen = useCallback((id: string) => {
    setSeen((prev) => {
      const next = new Set(prev);
      next.delete(id);
      saveSeen(next);
      return next;
    });
  }, []);
  const resetSeen = () => {
    setSeen(new Set());
    try {
      localStorage.removeItem("aim-gezien");
    } catch {}
    setToast("Alle gezien-markeringen zijn gewist.");
    setTimeout(() => setToast(null), 4000);
  };

  // Scrollpositie bewaren en bij terugkomst herstellen.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const onScroll = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        try {
          localStorage.setItem("aim-scroll", String(window.scrollY));
        } catch {}
      }, 300);
    };
    window.addEventListener("scroll", onScroll);
    return () => {
      clearTimeout(t);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);
  useEffect(() => {
    if (!data || scrollRestored.current) return;
    scrollRestored.current = true;
    const y = Number(localStorage.getItem("aim-scroll") || 0);
    if (y > 100) setTimeout(() => window.scrollTo({ top: y }), 100);
  }, [data]);

  // Scroll-liniaal: fractie van de pagina die gescrold is. Alleen zichtbaar
  // tijdens het scrollen; vervaagt daarna vanzelf.
  const [scrollFrac, setScrollFrac] = useState(0);
  const [scrollActief, setScrollActief] = useState(false);
  useEffect(() => {
    let raf = 0;
    let hideTimer: ReturnType<typeof setTimeout>;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        setScrollFrac(max > 0 ? Math.min(1, window.scrollY / max) : 0);
      });
      setScrollActief(true);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => setScrollActief(false), 1200);
    };
    window.addEventListener("scroll", onScroll);
    window.addEventListener("resize", onScroll);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(hideTimer);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);

  const plaatsen = useMemo(
    () => [...new Set((data?.listings ?? []).map((l) => l.city).filter(Boolean))].sort(),
    [data]
  );

  // Straatnamen (adres zonder huisnummer) voor de autocomplete.
  const straten = useMemo(
    () =>
      [...new Set(
        (data?.listings ?? [])
          .map((l) => l.address.replace(/\s+\d.*$/, "").trim())
          .filter((s) => s.length > 2)
      )].sort(),
    [data]
  );

  const filtered = useMemo(() => {
    if (!data) return [];
    const terms = straat.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    const places = data.places ?? {};
    let out = data.listings.filter((l) => {
      if (plaatsFilters.length) {
        const match = plaatsFilters.some((pf) => {
          if (l.city === pf.city) return true;
          if (pf.radiusKm > 0 && places[pf.city] && places[l.city]) {
            return distanceKm(places[pf.city], places[l.city]) <= pf.radiusKm;
          }
          return false;
        });
        if (!match) return false;
      }
      if (terms.length && !terms.some((t) => `${l.address} ${l.city}`.toLowerCase().includes(t))) return false;
      if (prijsMin && (l.price ?? 0) < prijsMin) return false;
      if (prijsMax && (l.price ?? Infinity) > prijsMax) return false;
      if (bron && l.source !== bron) return false;
      if (minArea && (l.livingArea ?? 0) < minArea) return false;
      if (minBedrooms && (l.bedrooms ?? 0) < minBedrooms) return false;
      if (kenmerken.length && !kenmerken.every((k) => (k === "tuin" ? l.hasGarden : l.amenities?.includes(k)))) return false;
      if (!statuses.includes(l.status)) return false;
      if (alleenNieuw && !isNew(l, data.generatedAt)) return false;
      if (alleenPrijsverlagingen && !l.priceDropped) return false;
      if (alleenFavorieten && !favs.has(l.id)) return false;
      if (verbergGezien && seen.has(l.id)) return false;
      return true;
    });
    const compare = (a: Listing, b: Listing) => {
      if (sortering === "prijs-op") return (a.price ?? Infinity) - (b.price ?? Infinity);
      if (sortering === "prijs-af") return (b.price ?? 0) - (a.price ?? 0);
      return Date.parse(b.firstSeen) - Date.parse(a.firstSeen);
    };
    out = [...out].sort(compare);
    return out;
  }, [data, straat, plaatsFilters, prijsMin, prijsMax, bron, minArea, minBedrooms, kenmerken, statuses, alleenNieuw, alleenPrijsverlagingen, alleenFavorieten, favs, verbergGezien, seen, sortering]);

  // Beschikbare kenmerken, afgeleid uit wat de bronnen daadwerkelijk vermelden.
  const kenmerkOpties = useMemo(() => {
    const counts = new Map<string, number>();
    for (const l of data?.listings ?? []) {
      const set = new Set(l.amenities ?? []);
      if (l.hasGarden) set.add("tuin");
      for (const a of set) counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    return [...counts.entries()]
      .filter(([, n]) => n >= 5)
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);
  }, [data]);

  // Filters onthouden: opslaan bij elke wijziging, herstellen bij terugkomst.
  const filtersLoaded = useRef(false);
  useEffect(() => {
    try {
      const f = JSON.parse(localStorage.getItem("aim-filters") || "null");
      if (f) {
        setStraat(f.straat ?? "");
        setPlaatsFilters(Array.isArray(f.plaatsFilters) ? f.plaatsFilters : []);
        setPrijsMin(f.prijsMin ?? 0);
        setPrijsMax(f.prijsMax ?? 0);
        setBron(f.bron ?? "");
        setMinArea(f.minArea ?? 0);
        setMinBedrooms(f.minBedrooms ?? 0);
        setKenmerken(Array.isArray(f.kenmerken) ? f.kenmerken : []);
        if (Array.isArray(f.statuses) && f.statuses.length) setStatuses(f.statuses);
        setAlleenNieuw(!!f.alleenNieuw);
        setAlleenPrijsverlagingen(!!f.alleenPrijsverlagingen);
        setVerbergGezien(!!f.verbergGezien);
        setSortering(f.sortering ?? "nieuwste");
      }
    } catch {}
    filtersLoaded.current = true;
  }, []);
  useEffect(() => {
    if (!filtersLoaded.current) return;
    try {
      localStorage.setItem(
        "aim-filters",
        JSON.stringify({ straat, plaatsFilters, prijsMin, prijsMax, bron, minArea, minBedrooms, kenmerken, statuses, alleenNieuw, alleenPrijsverlagingen, verbergGezien, sortering })
      );
    } catch {}
  }, [straat, plaatsFilters, prijsMin, prijsMax, bron, minArea, minBedrooms, kenmerken, statuses, alleenNieuw, alleenPrijsverlagingen, verbergGezien, sortering]);

  // Mediaan €/m² per plaats voor het prijsbolletje.
  const m2Stats = useMemo<M2Stats | null>(() => {
    if (!data) return null;
    const byCity = new Map<string, number[]>();
    const all: number[] = [];
    for (const l of data.listings) {
      if (!l.price || !l.livingArea) continue;
      const v = l.price / l.livingArea;
      if (v < 500 || v > 15000) continue;
      all.push(v);
      if (l.city) {
        if (!byCity.has(l.city)) byCity.set(l.city, []);
        byCity.get(l.city)!.push(v);
      }
    }
    const med = (a: number[]) => {
      if (!a.length) return null;
      const s = [...a].sort((x, y) => x - y);
      return s[Math.floor(s.length / 2)];
    };
    const cityMed = new Map<string, number>();
    for (const [c, arr] of byCity) if (arr.length >= 5) cityMed.set(c, med(arr)!);
    return { overall: med(all), cityMed };
  }, [data]);

  // De markeerlijn hoort ook te blijven staan als de laatst bekeken woning
  // zelf is weggefilterd (bv. door "verberg gezien"): dan komt hij op de
  // plek waar die woning gestaan zou hebben.
  const dividerAfterId = useMemo(() => {
    if (!data || !lastViewedId || filtered.length === 0) return null;
    if (filtered.some((l) => l.id === lastViewedId)) return lastViewedId;
    const anchor = data.listings.find((l) => l.id === lastViewedId);
    if (!anchor) return null;
    const compare = (a: Listing, b: Listing) => {
      if (sortering === "prijs-op") return (a.price ?? Infinity) - (b.price ?? Infinity);
      if (sortering === "prijs-af") return (b.price ?? 0) - (a.price ?? 0);
      return Date.parse(b.firstSeen) - Date.parse(a.firstSeen);
    };
    let after: string | null = "__START__";
    for (const l of filtered) {
      if (compare(l, anchor) <= 0) after = l.id;
      else break;
    }
    return after;
  }, [data, filtered, lastViewedId, sortering]);

  const openListing = useCallback(
    (l: Listing) => {
      markSeen(l.id);
      setLastViewedId(l.id);
      try {
        localStorage.setItem("aim-last-id", l.id);
      } catch {}
      setSelected(l);
    },
    [markSeen]
  );

  const nieuwCount = useMemo(
    () => (data ? data.listings.filter((l) => isNew(l, data.generatedAt)).length : 0),
    [data]
  );

  const prijsverlagingCount = useMemo(
    () => (data ? data.listings.filter((l) => l.priceDropped).length : 0),
    [data]
  );

  const favCount = useMemo(
    () => (data ? data.listings.filter((l) => favs.has(l.id)).length : 0),
    [data, favs]
  );

  // Aantal getoonde woningen per plaats (voor de kaartweergave).
  const cityCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const l of filtered) if (l.city) c[l.city] = (c[l.city] ?? 0) + 1;
    return c;
  }, [filtered]);

  const addPlaats = (city: string) => {
    if (city && !plaatsFilters.some((p) => p.city === city)) {
      setPlaatsFilters([...plaatsFilters, { city, radiusKm: 0 }]);
    }
  };

  return (
    <div className="min-h-screen bg-base-200">
      <div className="navbar sticky top-0 z-10 bg-base-100 shadow-sm">
        <div className="mx-auto flex w-full max-w-7xl items-center px-4">
          <div className="flex flex-1 items-center gap-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="logo-nav.png" alt="de AI Makelaar — Jouw Slimme Vastgoedpartner" className="h-12 w-auto py-1" />
            <span className="hidden text-sm opacity-60 xl:inline">
              Koopaanbod van {data?.sources.length ?? "…"} makelaars — Nissewaard (Spijkenisse), Voorne, Albrandswaard, Rozenburg e.o.
            </span>
          </div>
          {data && (
            <div className="flex items-center gap-2 text-xs opacity-70">
              <span>
                Bijgewerkt:{" "}
                {new Date(data.generatedAt).toLocaleString("nl-NL", { dateStyle: "short", timeStyle: "short" })}
              </span>
              <button className="btn btn-ghost btn-xs" onClick={handleRefresh} disabled={refreshing} title="Nieuwste gegevens ophalen">
                {refreshing ? <span className="loading loading-spinner loading-xs" /> : <><RefreshIcon className="h-3.5 w-3.5" /> Ververs</>}
              </button>
            </div>
          )}
        </div>
      </div>

      <main className="mx-auto max-w-7xl p-4">
        {/* Filters — allemaal optioneel */}
        <div id="filterbalk" className="card scroll-mt-20 bg-base-100 shadow-sm">
          <div className="card-body gap-3 p-4">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Plaats toevoegen</span>
                <select className="select select-sm w-full" value="" onChange={(e) => addPlaats(e.target.value)}>
                  <option value="">Kies plaats…</option>
                  {plaatsen.filter((p) => !plaatsFilters.some((f) => f.city === p)).map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Prijs min.</span>
                <select className="select select-sm w-full" value={prijsMin} onChange={(e) => setPrijsMin(Number(e.target.value))}>
                  <option value={0}>Geen voorkeur</option>
                  {PRICE_STEPS.map((p) => (
                    <option key={p} value={p}>{euro(p)}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Prijs max.</span>
                <select className="select select-sm w-full" value={prijsMax} onChange={(e) => setPrijsMax(Number(e.target.value))}>
                  <option value={0}>Geen voorkeur</option>
                  {PRICE_STEPS.map((p) => (
                    <option key={p} value={p}>{euro(p)}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Makelaar</span>
                <select className="select select-sm w-full" value={bron} onChange={(e) => setBron(e.target.value)}>
                  <option value="">Alle makelaars</option>
                  {(data?.sources ?? []).map((s) => (
                    <option key={s.key} value={s.key}>{s.name}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Min. woonoppervlak</span>
                <select className="select select-sm w-full" value={minArea} onChange={(e) => setMinArea(Number(e.target.value))}>
                  <option value={0}>Geen voorkeur</option>
                  {AREA_STEPS.map((a) => (
                    <option key={a} value={a}>{a} m²</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Min. slaapkamers</span>
                <select className="select select-sm w-full" value={minBedrooms} onChange={(e) => setMinBedrooms(Number(e.target.value))}>
                  <option value={0}>Geen voorkeur</option>
                  {BEDROOM_STEPS.map((b) => (
                    <option key={b} value={b}>{b}+</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Straat (optioneel)</span>
                <input
                  className="input input-sm w-full"
                  list="straten-list"
                  placeholder="begin te typen…"
                  value={straat}
                  onChange={(e) => setStraat(e.target.value)}
                />
                <datalist id="straten-list">
                  {straten.map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </label>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Kenmerken</span>
                <div className="dropdown w-full">
                  <div tabIndex={0} role="button" className="select select-sm w-full items-center">
                    <span className="truncate">
                      {kenmerken.length === 0 ? "Geen voorkeur" : kenmerken.length <= 2 ? kenmerken.join(", ") : `${kenmerken.length} gekozen`}
                    </span>
                  </div>
                  <div tabIndex={0} className="dropdown-content z-20 mt-1 max-h-72 w-52 overflow-y-auto rounded-box bg-base-100 p-3 shadow">
                    {kenmerkOpties.map((k) => (
                      <label key={k} className="flex cursor-pointer items-center gap-2 py-1">
                        <input
                          type="checkbox"
                          className="checkbox checkbox-primary checkbox-sm"
                          checked={kenmerken.includes(k)}
                          onChange={(e) =>
                            setKenmerken(e.target.checked ? [...kenmerken, k] : kenmerken.filter((x) => x !== k))
                          }
                        />
                        <span className="text-sm capitalize">{k}</span>
                      </label>
                    ))}
                    {kenmerkOpties.length === 0 && <span className="text-sm opacity-60">Nog geen kenmerken bekend</span>}
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Status</span>
                <div className="dropdown w-full">
                  <div tabIndex={0} role="button" className="select select-sm w-full items-center">
                    <span className="truncate">
                      {statuses.length === ALL_STATUSES.length
                        ? "Alles"
                        : statuses.length === 0
                          ? "Geen"
                          : statuses.map((s) => STATUS_LABELS[s]).join(", ")}
                    </span>
                  </div>
                  <div tabIndex={0} className="dropdown-content z-20 mt-1 w-52 rounded-box bg-base-100 p-3 shadow">
                    {ALL_STATUSES.map((s) => (
                      <label key={s} className="flex cursor-pointer items-center gap-2 py-1">
                        <input
                          type="checkbox"
                          className="checkbox checkbox-primary checkbox-sm"
                          checked={statuses.includes(s)}
                          onChange={(e) =>
                            setStatuses(e.target.checked ? [...statuses, s] : statuses.filter((x) => x !== s))
                          }
                        />
                        <span className="text-sm">{STATUS_LABELS[s]}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-xs font-medium opacity-70">Sorteren</span>
                <select className="select select-sm w-full" value={sortering} onChange={(e) => setSortering(e.target.value)}>
                  <option value="nieuwste">Nieuwste eerst</option>
                  <option value="prijs-op">Prijs oplopend</option>
                  <option value="prijs-af">Prijs aflopend</option>
                </select>
              </label>
            </div>

            {/* Gekozen plaatsen, elk met eigen straal */}
            {plaatsFilters.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {plaatsFilters.map((pf) => (
                  <div key={pf.city} className="badge badge-lg gap-1 bg-base-200 py-4">
                    <span className="font-medium">{pf.city}</span>
                    <select
                      className="select select-xs w-auto"
                      value={pf.radiusKm}
                      onChange={(e) =>
                        setPlaatsFilters(plaatsFilters.map((p) => (p.city === pf.city ? { ...p, radiusKm: Number(e.target.value) } : p)))
                      }
                      title={`Straal rond ${pf.city}`}
                    >
                      {RADIUS_STEPS.map((r) => (
                        <option key={r} value={r}>{r === 0 ? "alleen deze plaats" : `+ ${r} km`}</option>
                      ))}
                    </select>
                    <button className="btn btn-circle btn-ghost btn-xs" onClick={() => setPlaatsFilters(plaatsFilters.filter((p) => p.city !== pf.city))} aria-label={`${pf.city} verwijderen`}>
                      ✕
                    </button>
                  </div>
                ))}
                <button className="btn btn-ghost btn-xs" onClick={() => setPlaatsFilters([])}>alles wissen</button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4">
              <span className="flex items-center gap-1">
                <label className="flex cursor-pointer items-center gap-2">
                  <input type="checkbox" className="toggle toggle-primary toggle-sm" checked={verbergGezien} onChange={(e) => setVerbergGezien(e.target.checked)} />
                  <span className="text-sm">Verberg gezien</span>
                </label>
                {seen.size > 0 && (
                  <button
                    className="badge badge-ghost badge-sm cursor-pointer gap-1 hover:badge-error"
                    onClick={resetSeen}
                    title="Alle gezien-markeringen wissen"
                  >
                    {seen.size} ✕
                  </button>
                )}
              </span>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="toggle toggle-primary toggle-sm" checked={alleenNieuw} onChange={(e) => setAlleenNieuw(e.target.checked)} />
                <span className="text-sm">
                  Alleen nieuw (laatste {NEW_DAYS} dagen)
                  {nieuwCount > 0 && <span className="badge badge-secondary badge-sm ml-1 text-white">{nieuwCount}</span>}
                </span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="toggle toggle-primary toggle-sm" checked={alleenPrijsverlagingen} onChange={(e) => setAlleenPrijsverlagingen(e.target.checked)} />
                <span className="text-sm">
                  Alleen prijsverlagingen
                  {prijsverlagingCount > 0 && <span className="badge badge-success badge-sm ml-1">{prijsverlagingCount}</span>}
                </span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="toggle toggle-primary toggle-sm" checked={alleenFavorieten} onChange={(e) => setAlleenFavorieten(e.target.checked)} />
                <span className="text-sm">
                  Alleen favorieten
                  {favCount > 0 && <span className="badge badge-ghost badge-sm ml-1">{favCount}</span>}
                </span>
              </label>
              <span className="ml-auto text-sm opacity-60">{data ? `${filtered.length} woningen` : ""}</span>
            </div>
          </div>
        </div>

        {/* Kaartweergave: direct onder de filters, standaard open. In de grote
            stand verbreedt de hele balk mee tot de volle vensterbreedte. */}
        {data?.places && (
          <div
            className={`collapse collapse-arrow mt-4 bg-base-100 shadow-sm ${kaartGroot ? "ml-[calc(50%-50vw+0.75rem)] w-[calc(100vw-1.5rem)]" : ""}`}
          >
            <input type="checkbox" defaultChecked />
            <div className="collapse-title text-sm font-medium">Kaart — aanbod per plaats</div>
            <div className="collapse-content">
              <MapView
                places={data.places}
                cityCounts={cityCounts}
                selectedCities={plaatsFilters.map((p) => p.city)}
                onSelectCity={addPlaats}
                groot={kaartGroot}
                onToggleGroot={() => setKaartGroot((v) => !v)}
              />
              <div className="mt-2 text-xs opacity-60">Klik op een bubbel en kies "Filter op deze plaats" — de straal stel je daarna in bij de plaats-chip.</div>
            </div>
          </div>
        )}

        {/* Resultaten */}
        {error && (
          <div className="alert alert-error mt-4">
            <span>Het aanbod kan niet geladen worden ({error}). Draai eerst `npm run scrape` of wacht op de eerstvolgende automatische update.</span>
          </div>
        )}
        {!data && !error && (
          <div className="mt-16 flex justify-center">
            <span className="loading loading-spinner loading-lg" />
          </div>
        )}
        {data && filtered.length === 0 && (
          <div className="alert mt-4">
            <span>Geen woningen gevonden met deze filters. Pas de filters aan om meer aanbod te zien.</span>
          </div>
        )}

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {data && dividerAfterId === "__START__" && (
            <div id="was-hier" className="col-span-full flex items-center gap-3 py-2">
              <div className="h-px flex-1 bg-secondary/40" />
              <span className="rounded-full border border-secondary/40 bg-secondary/10 px-3 py-1 text-xs font-medium text-primary"><UndoIcon className="mr-1 inline h-3 w-3" />hier was je gebleven</span>
              <div className="h-px flex-1 bg-secondary/40" />
            </div>
          )}
          {data &&
            filtered.map((l) => {
              const dagen = daysOnMarket(l, data.generatedAt);
              return (
              <Fragment key={l.id}>
              <div
                className={`card cursor-pointer bg-base-100 shadow-sm transition-shadow hover:shadow-lg ${seen.has(l.id) ? "opacity-70" : ""}`}
                onClick={() => openListing(l)}
              >
                <figure className="relative">
                  <Carousel listing={l} aspect="aspect-[3/2]" />
                  {isNew(l, data.generatedAt) && (
                    <span className="badge badge-secondary absolute left-2 top-2 z-[5] font-semibold text-white">NIEUW</span>
                  )}
                  <div className="absolute right-2 top-2 z-[5] flex flex-col items-end gap-1">
                    {seen.has(l.id) && (
                      <button
                        className="badge badge-neutral badge-sm cursor-pointer hover:badge-error"
                        title="Markering 'gezien' verwijderen"
                        onClick={(e) => {
                          e.stopPropagation();
                          unmarkSeen(l.id);
                        }}
                      >
                        <CheckIcon className="h-3 w-3" /> Gezien <XIcon className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      className={`btn btn-circle btn-xs border-0 bg-base-100/80 ${favs.has(l.id) ? "text-error" : ""}`}
                      title={favs.has(l.id) ? "Verwijder uit favorieten" : "Bewaar als favoriet"}
                      aria-label={favs.has(l.id) ? "Verwijder uit favorieten" : "Bewaar als favoriet"}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFav(l.id);
                      }}
                    >
                      {favs.has(l.id) ? <HeartFilledIcon className="h-3.5 w-3.5" /> : <HeartIcon className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                  <div className="absolute bottom-2 left-2 z-[5] flex flex-col items-start gap-1">
                    {l.priceDropped && (
                      <span className="badge badge-success gap-1" title={l.price ? `Was ${euro(l.priceDropped.from)}` : undefined}>
                        <ArrowDownIcon className="h-3 w-3" /> Prijs verlaagd
                      </span>
                    )}
                    {l.openHouse && (
                      <span className={`badge ${l.openHouseFull ? "badge-neutral" : "badge-info"}`} title={l.openHouse}>
                        {l.openHouseFull ? "Kijkdag vol" : "Open huis / kijkdag"}
                      </span>
                    )}
                  </div>
                </figure>
                <div className="card-body gap-1 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <h2 className="card-title text-base leading-tight">{l.address || "Adres onbekend"}</h2>
                    {statusBadge(l.status)}
                  </div>
                  <div className="text-sm opacity-70">{l.city}</div>
                  <div className="mt-1 flex items-center gap-2 text-lg font-bold">
                    <span>{l.price ? `${euro(l.price)} k.k.` : l.priceText || "Prijs op aanvraag"}</span>
                    <PriceDot l={l} stats={m2Stats} />
                  </div>
                  <FeatureRow l={l} />
                  <div className="mt-1 flex items-center justify-between gap-2 text-xs opacity-50">
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="truncate">{l.sourceName}</span>
                      {notes[l.id] && (
                        <span title={notes[l.id]} className="shrink-0">
                          <NoteIcon className="h-3.5 w-3.5" />
                        </span>
                      )}
                    </span>
                    {dagen >= 1 && <span className={`shrink-0 ${dagen >= 30 ? "font-medium" : ""}`}>{dagen} dgn</span>}
                  </div>
                </div>
              </div>
              {/* Markeerlijn onder de laatst bekeken woning */}
              {l.id === dividerAfterId && (
                <div id="was-hier" className="col-span-full flex items-center gap-3 py-2">
                  <div className="h-px flex-1 bg-secondary/40" />
                  <span className="rounded-full border border-secondary/40 bg-secondary/10 px-3 py-1 text-xs font-medium text-primary"><UndoIcon className="mr-1 inline h-3 w-3" />hier was je gebleven</span>
                  <div className="h-px flex-1 bg-secondary/40" />
                </div>
              )}
              </Fragment>
              );
            })}
        </div>

        {/* Bronnenstatus */}
        {data && (
          <div className="collapse collapse-arrow mt-6 bg-base-100 shadow-sm">
            <input type="checkbox" />
            <div className="collapse-title text-sm font-medium">
              Bronnen ({data.sources.filter((s) => s.ok).length}/{data.sources.length} gelukt)
            </div>
            <div className="collapse-content">
              <ul className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
                {data.sources.map((s) => (
                  <li key={s.key} className="flex items-center gap-2">
                    <span className={`badge badge-xs ${s.ok ? "badge-success" : "badge-error"}`} />
                    <a className="link-hover link" href={s.website} target="_blank" rel="noopener noreferrer">{s.name}</a>
                    <span className="opacity-50">{s.ok ? `${s.count} woningen` : s.error}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        <footer className="space-y-1 py-8 text-center text-xs opacity-60">
          <div>
            AI Makelaar toont het openbare aanbod van regionale makelaars en verwijst voor details altijd door naar de makelaar zelf. Funda- en Huispedia-links zijn zoekopdrachten; de makelaarssites zijn leidend.
          </div>
          <div>
            Kijkdagen vóór zijn? Abonneer je met een RSS-app (bijv. Feedly) op{" "}
            <a className="link" href="feed.xml">de feed met nieuwe woningen</a>{" "}
            voor een melding zodra er iets nieuws opduikt — het aanbod wordt elke 30 minuten ververst.
          </div>
        </footer>
      </main>

      {/* Scroll-liniaal: zie waar je bent in de lijst; klik om te springen. */}
      {data && filtered.length > 12 && (
        <div
          className={`fixed bottom-6 right-2 top-24 z-20 w-2.5 cursor-pointer rounded-full bg-base-100/50 transition-opacity duration-500 ${scrollActief ? "opacity-100" : "pointer-events-none opacity-0"}`}
          style={{
            backgroundImage:
              "repeating-linear-gradient(to bottom, transparent 0px, transparent 9px, rgba(18,58,107,0.08) 9px, rgba(18,58,107,0.08) 11px)",
          }}
          title="Liniaal: je positie in de lijst — klik om te springen"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const frac = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
            const max = document.documentElement.scrollHeight - window.innerHeight;
            window.scrollTo({ top: frac * max, behavior: "smooth" });
          }}
        >
          <div className="absolute w-full rounded-full bg-secondary/60" style={{ top: `${scrollFrac * 92}%`, height: "8%" }} />
          <div
            className="pointer-events-none absolute right-4 -translate-y-1/2 whitespace-nowrap rounded-full border border-base-300 bg-base-100/95 px-2.5 py-0.5 text-xs text-base-content/70 shadow-sm"
            style={{ top: `${4 + scrollFrac * 92}%` }}
          >
            woning {Math.min(filtered.length, Math.max(1, Math.round(scrollFrac * filtered.length)))} van {filtered.length}
          </div>
        </div>
      )}

      {/* Zwevende knop: spring terug naar waar je gebleven was */}
      {data && dividerAfterId && (
        <button
          className="btn btn-secondary btn-sm fixed bottom-4 left-1/2 z-20 -translate-x-1/2 text-white shadow-lg"
          onClick={() => document.getElementById("was-hier")?.scrollIntoView({ behavior: "smooth", block: "center" })}
          title="Spring naar de plek waar je gebleven was"
        >
          <UndoIcon className="h-4 w-4" /> verder waar je was
        </button>
      )}

      {toast && (
        <div className="toast toast-center z-30">
          <div className="alert alert-info shadow-lg">
            <span>{toast}</span>
          </div>
        </div>
      )}

      {selected && data && (
        <DetailModal
          key={selected.id}
          listing={selected}
          socials={data.sources.find((s) => s.key === selected.source)?.socials}
          generatedAt={data.generatedAt}
          stats={m2Stats}
          marketData={data}
          isFav={favs.has(selected.id)}
          onToggleFav={() => toggleFav(selected.id)}
          note={notes[selected.id] ?? ""}
          onNoteChange={(text) => setNote(selected.id, text)}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}
