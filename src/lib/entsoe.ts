import { XMLParser } from "fast-xml-parser";
import { COUNTRIES } from "./countries";

const BASE_URL = "https://web-api.tp.entsoe.eu/api";

function getParser() {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
  });
}

function formatDate(date: Date): string {
  // ENTSO-E expects YYYYMMDDHHmm (12 chars)
  return date.toISOString().replace(/[-:T]/g, "").slice(0, 12);
}

function periodDates(dateStr: string): { start: string; end: string } {
  const d = new Date(dateStr + "T00:00:00Z");
  const next = new Date(d);
  next.setUTCDate(next.getUTCDate() + 1);
  return { start: formatDate(d), end: formatDate(next) };
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

// ENTSO-E psrType -> our simplified source categories
const PSR_MAP: Record<string, string> = {
  B01: "other", // Biomass
  B02: "coal", // Fossil Brown coal/Lignite
  B03: "gas", // Fossil Coal-derived gas
  B04: "gas", // Fossil Gas
  B05: "coal", // Fossil Hard coal
  B06: "other", // Fossil Oil
  B07: "other", // Fossil Oil shale
  B08: "other", // Fossil Peat
  B09: "other", // Geothermal
  B10: "hydro", // Hydro Pumped Storage
  B11: "hydro", // Hydro Run-of-river
  B12: "hydro", // Hydro Water Reservoir
  B13: "other", // Marine
  B14: "nuclear", // Nuclear
  B15: "other", // Other renewable
  B16: "solar", // Solar
  B17: "other", // Waste
  B18: "wind", // Wind Offshore
  B19: "wind", // Wind Onshore
  B20: "other", // Other
};

async function entsoeGet(params: Record<string, string>): Promise<string> {
  const token = process.env.ENTSOE_API_TOKEN;
  if (!token) throw new Error("ENTSOE_API_TOKEN not set");

  const paramStr = Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const finalUrl = `${BASE_URL}?securityToken=${token}&${paramStr}`;

  const res = await fetch(finalUrl, {
    cache: "no-store",
    headers: { "Accept": "application/xml" },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`ENTSO-E ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.text();
}

/** ENTSO-E period resolutions, in minutes per market time unit. */
const RESOLUTION_MINUTES: Record<string, number> = {
  PT15M: 15,
  PT30M: 30,
  PT60M: 60,
  PT1H: 60,
};

/**
 * Fetch day-ahead prices for a country on a given date.
 * Returns array of {hour, price_eur}.
 *
 * A point's `position` is an index into its period at that period's own
 * resolution — it is not an hour. Most bidding zones now publish day-ahead
 * prices at PT15M, so treating position-1 as the hour produced 96 "hours" of
 * quarter-hourly values. Switzerland was the only zone still on PT60M, which
 * is why it was the only one that looked right.
 *
 * Points are also sparse: ENTSO-E omits a position whose value repeats the
 * one before it, so the series has to be walked with the last value carried
 * forward rather than read off directly.
 */
export async function fetchPrices(
  countryCode: string,
  dateStr: string
): Promise<{ hour: number; price_eur: number; date: string }[]> {
  const country = COUNTRIES[countryCode];
  if (!country) return [];

  const { start, end } = periodDates(dateStr);
  const xml = await entsoeGet({
    documentType: "A44",
    in_Domain: country.eicCode,
    out_Domain: country.eicCode,
    periodStart: start,
    periodEnd: end,
  });

  const doc = getParser().parse(xml);
  const timeSeries = asArray(
    doc?.Publication_MarketDocument?.TimeSeries
  );

  const dayStart = Date.parse(`${dateStr}T00:00:00Z`);
  // hour -> running mean, plus the finest resolution seen for that hour.
  const buckets = new Map<number, { step: number; sum: number; count: number }>();

  for (const ts of timeSeries) {
    for (const period of asArray(ts?.Period)) {
      const step = RESOLUTION_MINUTES[period?.resolution as string];
      if (!step) continue;

      const periodStart = Date.parse(period?.timeInterval?.start ?? "");
      const periodEnd = Date.parse(period?.timeInterval?.end ?? "");
      if (Number.isNaN(periodStart) || Number.isNaN(periodEnd)) continue;

      const points = asArray(period?.Point)
        .map((pt) => ({
          pos: Number.parseInt(pt?.position ?? "", 10),
          price: Number.parseFloat(pt?.["price.amount"] ?? ""),
        }))
        .filter((p) => Number.isFinite(p.pos) && Number.isFinite(p.price))
        .sort((a, b) => a.pos - b.pos);

      if (points.length === 0) continue;

      const byPosition = new Map(points.map((p) => [p.pos, p.price]));
      const slots = Math.round((periodEnd - periodStart) / (step * 60_000));
      const lastSlot = Math.max(slots, points[points.length - 1].pos);

      let carried = points[0].price;
      for (let pos = 1; pos <= lastSlot; pos++) {
        carried = byPosition.get(pos) ?? carried;

        const at = periodStart + (pos - 1) * step * 60_000;
        const hour = Math.floor((at - dayStart) / 3_600_000);
        if (hour < 0 || hour > 23) continue;

        const bucket = buckets.get(hour);
        if (!bucket || step < bucket.step) {
          // A finer resolution supersedes a coarser one for the same hour.
          buckets.set(hour, { step, sum: carried, count: 1 });
        } else if (step === bucket.step) {
          bucket.sum += carried;
          bucket.count += 1;
        }
      }
    }
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([hour, b]) => ({
      hour,
      price_eur: Math.round((b.sum / b.count) * 100) / 100,
      date: dateStr,
    }));
}

/**
 * Fetch actual generation per type. Falls back to forecast for future dates.
 */
export async function fetchGeneration(
  countryCode: string,
  dateStr: string,
  hour?: number
): Promise<{ source_type: string; hour: number; value_mw: number }[]> {
  const country = COUNTRIES[countryCode];
  if (!country) return [];

  const { start, end } = periodDates(dateStr);

  // Try actual generation first (A75), then installed capacity (A68), then forecast (A69)
  let xml: string;
  const errors: string[] = [];
  try {
    xml = await entsoeGet({
      documentType: "A75",
      processType: "A16",
      in_Domain: country.eicCode,
      periodStart: start,
      periodEnd: end,
    });
  } catch (e) {
    console.error(`[entsoe-gen] A75 failed for ${countryCode}: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
    // Fallback to day-ahead generation forecast (A71)
    try {
      xml = await entsoeGet({
        documentType: "A71",
        processType: "A01",
        in_Domain: country.eicCode,
        periodStart: start,
        periodEnd: end,
      });
    } catch (e2) {
      console.error(`[entsoe-gen] A71 failed for ${countryCode}: ${e2 instanceof Error ? e2.message.slice(0, 200) : e2}`);
      // Fallback to wind+solar forecast (A69)
      try {
        xml = await entsoeGet({
          documentType: "A69",
          processType: "A01",
          in_Domain: country.eicCode,
          periodStart: start,
          periodEnd: end,
        });
      } catch (e3) {
        console.error(`[entsoe-gen] A69 failed for ${countryCode}: ${e3 instanceof Error ? e3.message.slice(0, 200) : e3}`);
        return [];
      }
    }
  }

  const doc = getParser().parse(xml);
  const timeSeries = asArray(
    doc?.GL_MarketDocument?.TimeSeries
  );

  // Step 1: Average sub-hourly to hourly PER PSR type
  const psrHourly = new Map<string, { sum: number; count: number }>();

  for (const ts of timeSeries) {
    const psrType =
      ts?.MktPSRType?.psrType ?? ts?.["MktPSRType"]?.["psrType"] ?? "B20";

    const periods = asArray(ts?.Period);
    for (const period of periods) {
      const resolution = period?.resolution ?? "PT60M";
      const points = asArray(period?.Point);

      let stepH = 1;
      if (resolution === "PT15M") stepH = 0.25;
      if (resolution === "PT30M") stepH = 0.5;

      for (const pt of points) {
        const pos = parseInt(pt?.position ?? "0") - 1;
        const qty = parseFloat(pt?.quantity ?? "0");
        const h = Math.floor(pos * stepH);

        if (hour !== undefined && h !== hour) continue;
        if (!isNaN(h) && !isNaN(qty)) {
          const key = `${psrType}:${h}`;
          const prev = psrHourly.get(key) ?? { sum: 0, count: 0 };
          psrHourly.set(key, { sum: prev.sum + qty, count: prev.count + 1 });
        }
      }
    }
  }

  // Step 2: Map PSR types to source categories and sum
  const result: { source_type: string; hour: number; value_mw: number }[] = [];
  for (const [key, { sum, count }] of psrHourly) {
    const [psrType, h] = key.split(":");
    const source = PSR_MAP[psrType] ?? "other";
    result.push({
      source_type: source,
      hour: parseInt(h),
      value_mw: Math.round((sum / count) * 100) / 100,
    });
  }

  return result;
}

/**
 * Fetch cross-border physical flows between two countries.
 */
export async function fetchFlows(
  fromCode: string,
  toCode: string,
  dateStr: string
): Promise<{ hour: number; flow_mw: number }[]> {
  const fromCountry = COUNTRIES[fromCode];
  const toCountry = COUNTRIES[toCode];
  if (!fromCountry || !toCountry) return [];

  const { start, end } = periodDates(dateStr);

  let xml: string;
  try {
    xml = await entsoeGet({
      documentType: "A11",
      in_Domain: fromCountry.eicCode,
      out_Domain: toCountry.eicCode,
      periodStart: start,
      periodEnd: end,
    });
  } catch {
    return [];
  }

  const doc = getParser().parse(xml);
  const timeSeries = asArray(
    doc?.Publication_MarketDocument?.TimeSeries
  );

  const result: { hour: number; flow_mw: number }[] = [];
  for (const ts of timeSeries) {
    const periods = asArray(ts?.Period);
    for (const period of periods) {
      const resolution = period?.resolution ?? "PT60M";
      const points = asArray(period?.Point);

      let stepH = 1;
      if (resolution === "PT15M") stepH = 0.25;
      if (resolution === "PT30M") stepH = 0.5;

      for (const pt of points) {
        const pos = parseInt(pt?.position ?? "0") - 1;
        const qty = parseFloat(pt?.quantity ?? "0");
        const h = Math.floor(pos * stepH);

        if (!isNaN(h) && !isNaN(qty)) {
          result.push({ hour: h, flow_mw: qty });
        }
      }
    }
  }

  // Aggregate sub-hourly to hourly
  const hourly = new Map<number, number>();
  for (const r of result) {
    hourly.set(r.hour, (hourly.get(r.hour) ?? 0) + r.flow_mw);
  }
  // Average if multiple points per hour
  const counts = new Map<number, number>();
  for (const r of result) {
    counts.set(r.hour, (counts.get(r.hour) ?? 0) + 1);
  }

  return Array.from(hourly.entries()).map(([hour, total]) => ({
    hour,
    flow_mw: Math.round(total / (counts.get(hour) ?? 1)),
  }));
}
