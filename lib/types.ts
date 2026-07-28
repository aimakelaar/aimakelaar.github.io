export type Status = "beschikbaar" | "onder bod" | "verkocht o.v." | "verkocht";

export type Listing = {
  id: string;
  source: string;
  sourceName: string;
  url: string;
  address: string;
  city: string;
  price: number | null;
  priceText: string;
  image: string | null;
  images?: string[];
  description?: string;
  livingArea?: number | null;
  plotArea?: number | null;
  rooms?: number | null;
  bedrooms?: number | null;
  energyLabel?: string | null;
  hasGarden?: boolean;
  amenities?: string[];
  openHouse?: string | null;
  openHouseFull?: boolean;
  status: Status;
  firstSeen: string;
  enrichedAt?: string;
  enrichVersion?: number;
  /** Prijsverloop: laatste prijswijzigingen, oudste eerst (max 6). */
  priceHistory?: { price: number; at: string }[];
  /** Gezet zodra de prijs is verlaagd t.o.v. een eerdere run. */
  priceDropped?: { from: number; at: string } | null;
};

export type HistorySnapshot = {
  date: string; // YYYY-MM-DD
  total: number;
  statuses: Record<string, number>;
  perCity: Record<string, { count: number; medianPrice: number | null; medianM2: number | null }>;
};

export type HistoryData = { snapshots: HistorySnapshot[] };

export type Socials = {
  facebook?: string | null;
  instagram?: string | null;
  tiktok?: string | null;
  youtube?: string | null;
};

export type SourceReport = {
  key: string;
  name: string;
  website: string;
  socials?: Socials | null;
  ok: boolean;
  count: number;
  error?: string;
};

export type Place = { lat: number; lon: number };

export type ListingsData = {
  generatedAt: string;
  sources: SourceReport[];
  places?: Record<string, Place>;
  listings: Listing[];
};
