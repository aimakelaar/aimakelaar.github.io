"use client";

/**
 * Kaartweergave (Leaflet + OpenStreetMap) van het woningaanbod per plaats.
 *
 * Zelfstandig client-component, veilig voor de statische export van Next:
 * Leaflet wordt pas in useEffect (dus uitsluitend client-side) dynamisch
 * geïmporteerd; tijdens de prerender wordt alleen een lege div gerenderd.
 */

import { useEffect, useRef, useState } from "react";
import type { LayerGroup, Map as LeafletMap } from "leaflet";
import "leaflet/dist/leaflet.css";

type LeafletModule = typeof import("leaflet");

type MapViewProps = {
  /** Coördinaten per plaats (bijv. data.places). */
  places: Record<string, { lat: number; lon: number }>;
  /** Aantal getoonde woningen per plaats, al gefilterd door de pagina. */
  cityCounts: Record<string, number>;
  /** Nu actieve plaatsfilters. */
  selectedCities: string[];
  /** Wordt aangeroepen als de gebruiker een plaats kiest op de kaart. */
  onSelectCity: (city: string) => void;
  /** Grote stand (staat bij de pagina zodat de omliggende balk mee-schaalt). */
  groot: boolean;
  onToggleGroot: () => void;
};

/* Regio Voorne-Putten */
const CENTER: [number, number] = [51.85, 4.25];
const ZOOM = 11;

/* Lichtblauw thema (flat design) */
const COLOR = "#17aae0";
const COLOR_SELECTED = "#0d8fd6";

const MIN_RADIUS = 6;
const MAX_RADIUS = 26;

function woningen(n: number) {
  return `${n} woning${n === 1 ? "" : "en"}`;
}

export default function MapView({ places, cityCounts, selectedCities, onSelectCity, groot, onToggleGroot }: MapViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const sizeRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const markersRef = useRef<LayerGroup | null>(null);
  const leafletRef = useRef<LeafletModule | null>(null);
  const resizeObsRef = useRef<ResizeObserver | null>(null);
  const [ready, setReady] = useState(false);

  // Grote stand: filters bovenaan in beeld scrollen en daarna de kaarthoogte
  // exact op de resterende viewportruimte zetten — zonder dat je hoeft te
  // scrollen. Meet opnieuw bij venster-resize.
  useEffect(() => {
    const el = sizeRef.current;
    if (!el) return;
    if (!groot) {
      el.style.height = "";
      setTimeout(() => mapRef.current?.invalidateSize(), 60);
      return;
    }
    const doSize = () => {
      document.getElementById("filterbalk")?.scrollIntoView({ behavior: "instant" as ScrollBehavior, block: "start" });
      const top = el.getBoundingClientRect().top;
      el.style.height = `${Math.max(320, window.innerHeight - top - 16)}px`;
      mapRef.current?.invalidateSize();
    };
    const t = setTimeout(doSize, 60);
    window.addEventListener("resize", doSize);
    return () => {
      clearTimeout(t);
      window.removeEventListener("resize", doSize);
    };
  }, [groot]);

  // Escape maakt de kaart weer klein.
  useEffect(() => {
    if (!groot) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onToggleGroot();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [groot, onToggleGroot]);

  // Altijd de nieuwste callback gebruiken in popup-knoppen die eerder zijn aangemaakt.
  const onSelectCityRef = useRef(onSelectCity);
  onSelectCityRef.current = onSelectCity;

  // Kaart één keer initialiseren (alleen client-side).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const mod = await import("leaflet");
      // Leaflet is een UMD-module; afhankelijk van de bundler zit de API op .default.
      const L: LeafletModule = (mod as { default?: LeafletModule }).default ?? mod;
      if (cancelled || !containerRef.current || mapRef.current) return;

      const map = L.map(containerRef.current, { scrollWheelZoom: false }).setView(CENTER, ZOOM);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>-bijdragers',
      }).addTo(map);

      leafletRef.current = L;
      mapRef.current = map;
      markersRef.current = L.layerGroup().addTo(map);
      // Elke maatverandering (vergroten, meeschalen met het venster) direct
      // doorgeven aan Leaflet, anders raakt de kaart "kapot" na resizen.
      resizeObsRef.current = new ResizeObserver(() => mapRef.current?.invalidateSize());
      resizeObsRef.current.observe(containerRef.current);
      setReady(true);
    })();

    return () => {
      cancelled = true;
      resizeObsRef.current?.disconnect();
      resizeObsRef.current = null;
      markersRef.current = null;
      leafletRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
      setReady(false);
    };
  }, []);

  // Markers verversen zodra de kaart klaar is of de props wijzigen.
  useEffect(() => {
    const L = leafletRef.current;
    const layer = markersRef.current;
    if (!ready || !L || !layer) return;

    layer.clearLayers();

    for (const [city, count] of Object.entries(cityCounts)) {
      if (count <= 0) continue;
      const place = places[city];
      if (!place) continue;

      const selected = selectedCities.includes(city);
      const radius = Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, 4 + 2.2 * Math.sqrt(count)));

      const marker = L.circleMarker([place.lat, place.lon], {
        radius,
        color: selected ? COLOR_SELECTED : COLOR,
        weight: selected ? 4 : 2,
        fillColor: selected ? COLOR_SELECTED : COLOR,
        fillOpacity: selected ? 0.45 : 0.3,
      });

      marker.bindTooltip(`${city} — ${woningen(count)}`, { direction: "top" });

      // Popup met plaatsnaam, aantal en een filterknop (DaisyUI-stijl).
      const content = document.createElement("div");
      content.className = "flex flex-col items-start gap-1";
      const title = document.createElement("div");
      title.className = "text-sm font-bold";
      title.textContent = city;
      const sub = document.createElement("div");
      sub.className = "text-xs opacity-70";
      sub.textContent = woningen(count);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-primary btn-xs mt-1";
      btn.textContent = "Filter op deze plaats";
      btn.addEventListener("click", () => {
        onSelectCityRef.current(city);
        marker.closePopup();
      });
      content.append(title, sub, btn);
      marker.bindPopup(content);

      marker.addTo(layer);
    }
  }, [ready, places, cityCounts, selectedCities]);

  return (
    <div className="relative">
      {/* Hoogte via sizeRef (dynamisch berekend in de grote stand); het
          Leaflet-div zelf houdt een statische className, anders wist React de
          classes die Leaflet toevoegt. */}
      <div
        ref={sizeRef}
        className="relative z-0 h-96 w-full overflow-hidden rounded-xl bg-base-200"
        role="region"
        aria-label="Kaart met woningaanbod per plaats"
      >
        <div ref={containerRef} className="h-full w-full" />
      </div>
      <button
        type="button"
        className="btn btn-sm absolute right-2 top-2 z-[1100] border-0 bg-base-100/90 shadow"
        onClick={onToggleGroot}
        title={groot ? "Kaart verkleinen (Esc)" : "Kaart schermvullend maken — de filters blijven erboven"}
        aria-label={groot ? "Kaart verkleinen" : "Kaart vergroten"}
      >
        {groot ? (
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3" />
          </svg>
        )}
      </button>
    </div>
  );
}
