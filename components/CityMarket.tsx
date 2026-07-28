"use client";

import { useEffect, useState } from "react";
import type { HistoryData, Listing, ListingsData } from "@/lib/types";

/**
 * Marktblokje in de woning-popup: cijfers over de plaats van déze woning.
 * Verkoopprijzen (over-/onderbiedingen) zijn niet openbaar; als proxy voor
 * onderhandelingsruimte tonen we vraagprijsverlagingen.
 */

function euro(n: number) {
  return new Intl.NumberFormat("nl-NL", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(n);
}

function median(a: number[]): number | null {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

function Sparkline({ values, label }: { values: number[]; label: string }) {
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * 100},${40 - ((v - min) / range) * 36 - 2}`).join(" ");
  return (
    <div title={label}>
      <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="h-10 w-full">
        <polyline points={pts} fill="none" stroke="#17aae0" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-[10px] opacity-50">
        <span>{euro(min)}</span>
        <span>{euro(max)}</span>
      </div>
    </div>
  );
}

export default function CityMarket({ data, listing }: { data: ListingsData; listing: Listing }) {
  const [history, setHistory] = useState<HistoryData | null>(null);
  useEffect(() => {
    fetch("data/history.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((h) => h && setHistory(h))
      .catch(() => {});
  }, []);

  // Cijfers voor de plaats van deze woning; te weinig data → hele regio.
  const inCity = data.listings.filter((l) => l.city === listing.city);
  const useRegion = inCity.filter((l) => l.status === "beschikbaar").length < 3;
  const pool = useRegion ? data.listings : inCity;
  const scope = useRegion ? "de regio" : listing.city;

  const teKoop = pool.filter((l) => l.status === "beschikbaar");
  const vergeven = pool.filter((l) => l.status === "onder bod" || l.status === "verkocht o.v.");
  const actief = teKoop.length + vergeven.length;
  const vergevenPct = actief ? Math.round((vergeven.length / actief) * 100) : null;
  const medPrijs = median(teKoop.map((l) => l.price ?? 0).filter(Boolean));
  const medM2 = median(
    teKoop.map((l) => (l.price && l.livingArea ? l.price / l.livingArea : 0)).filter((v) => v >= 500 && v <= 15000)
  );
  const verlaagd = teKoop.filter((l) => l.priceDropped).length;
  const verlaagdPct = teKoop.length ? Math.round((verlaagd / teKoop.length) * 100) : null;

  // Prijstrend van deze plaats uit de dagelijkse historie.
  const trend = (history?.snapshots ?? [])
    .map((s) => (useRegion ? median(Object.values(s.perCity).map((c) => c.medianPrice ?? 0).filter(Boolean)) : s.perCity[listing.city]?.medianPrice ?? null))
    .filter((v): v is number => v != null);

  const rows: [string, string, string][] = [];
  if (medPrijs) rows.push(["Middelste vraagprijs", euro(medPrijs), `Van de woningen die nu te koop staan in ${scope}`]);
  if (medM2) rows.push(["Prijs per m²", `${euro(Math.round(medM2))}/m²`, `Middelste prijs per vierkante meter in ${scope}`]);
  if (vergevenPct != null) rows.push(["Al vergeven", `${vergevenPct}%`, `Deel van het actieve aanbod in ${scope} dat al onder bod of verkocht o.v. is — hoe hoger, hoe sneller je moet zijn`]);
  if (verlaagdPct != null)
    rows.push(["In prijs verlaagd", `${verlaagdPct}%`, `Deel van het te-koop-aanbod in ${scope} waarvan de vraagprijs is gezakt — hoe hoger, hoe meer onderhandelingsruimte`]);

  if (!rows.length) return null;
  return (
    <div className="mt-3 rounded-xl bg-base-200/60 p-3">
      <div className="mb-2 text-xs font-semibold uppercase tracking-wide opacity-60">De markt in {scope}</div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
        {rows.map(([label, value, tip]) => (
          <div key={label} className="tooltip tooltip-top text-left" data-tip={tip}>
            <div className="text-sm font-bold">{value}</div>
            <div className="text-xs opacity-60">{label}</div>
          </div>
        ))}
      </div>
      {trend.length >= 2 && (
        <div className="mt-2">
          <div className="text-xs opacity-60">Verloop middelste vraagprijs in {scope}</div>
          <Sparkline values={trend} label={`Op basis van ${trend.length} dagmetingen`} />
        </div>
      )}
      <div className="mt-2 text-[10px] leading-snug opacity-50">
        Op basis van het actuele aanbod van de aangesloten makelaars. Werkelijke verkoopprijzen (over- of onderbiedingen) zijn niet openbaar; prijsverlagingen zijn daarvoor de beste indicatie.
      </div>
    </div>
  );
}
