import { NextRequest, NextResponse } from "next/server";
import { COUNTRIES } from "@/lib/countries";
import { createClient } from "@/lib/supabase/server";
import { fetchPrices as fetchFromEntsoe } from "@/lib/entsoe";

function isValidIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const parsed = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === val;
}

function parseHour(val: string): number | null {
  if (!/^\d{1,2}$/.test(val)) return null;
  const num = Number.parseInt(val, 10);
  return num >= 0 && num <= 23 ? num : null;
}

type SupabaseInstance = Awaited<ReturnType<typeof createClient>>;

interface PriceRow {
  hour: number;
  price_eur: number;
  date: string;
}

/** Bidding zones the map and the seeding pass care about. */
const MAP_COUNTRIES = [
  "DE", "FR", "PL", "ES", "IT_N", "NL", "BE", "AT", "CZ",
  "CH", "DK1", "DK2", "SE1", "SE3", "SE4", "NO1", "NO2",
  "FI", "PT", "GR", "RO", "HU", "BG", "SK", "HR", "SI",
  "EE", "LT", "LV",
] as const;

/**
 * How many zones one map request may pull from ENTSO-E. Bounds request
 * latency; whatever is left fills in on the following requests.
 */
const SEED_BATCH = 14;

/** Don't hammer ENTSO-E for a zone that just came back empty. */
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const lastAttempt = new Map<string, number>();

/**
 * In-process price cache.
 *
 * Writing to Supabase is best-effort (see ensurePrices), so a successful
 * ENTSO-E fetch is also kept here. Without it, a failing write path would mean
 * refetching every zone from ENTSO-E on every single map request.
 */
const MEM_TTL_MS = 30 * 60 * 1000;
const memPrices = new Map<string, { at: number; rows: PriceRow[] }>();

function memGet(key: string): PriceRow[] | null {
  const hit = memPrices.get(key);
  if (hit && Date.now() - hit.at < MEM_TTL_MS) return hit.rows;
  return null;
}

function shouldAttempt(key: string): boolean {
  const at = lastAttempt.get(key);
  if (at && Date.now() - at < RETRY_COOLDOWN_MS) return false;
  lastAttempt.set(key, Date.now());
  return true;
}

function isToday(date: string): boolean {
  return date === new Date().toISOString().split("T")[0];
}

async function ensurePrices(
  supabase: SupabaseInstance,
  country: string,
  date: string
): Promise<PriceRow[]> {
  const cacheKey = `${date}:${country}`;

  const remembered = memGet(cacheKey);
  if (remembered && remembered.length >= 24) return remembered;

  const { data, error } = await supabase
    .from("prices")
    .select("hour, price_eur, date")
    .eq("country", country)
    .eq("date", date)
    .order("hour");

  // Rows outside 0-23 are residue from when quarter-hourly positions were
  // stored as hours; drop them so a table full of them cannot be mistaken for
  // a complete day and block a refetch.
  const inRange = (!error && data ? (data as PriceRow[]) : [])
    .filter((r) => r.hour >= 0 && r.hour <= 23);
  const cached = inRange.length > 0 ? inRange : null;
  const distinctHours = new Set(inRange.map((r) => r.hour)).size;

  // Day-ahead prices are published around 12:00 CET for the next day, so a
  // usable day has all 24 hours. Anything short of that is worth refetching.
  const needsRefresh = !cached || (isToday(date) && distinctHours < 24);

  if (!needsRefresh) return cached;

  try {
    const entsoeData = await fetchFromEntsoe(country, date);
    if (entsoeData.length === 0) return cached ?? [];

    memPrices.set(cacheKey, { at: Date.now(), rows: entsoeData as PriceRow[] });

    const rows = entsoeData.map((p) => ({
      country,
      date,
      hour: p.hour,
      price_eur: p.price_eur,
      fetched_at: new Date().toISOString(),
    }));

    const { error: upsertError } = await supabase.from("prices").upsert(rows, {
      onConflict: "country,date,hour",
      ignoreDuplicates: false,
    });

    // Persisting is best-effort — the fetched series is returned either way.
    // Logged loudly because this write failing silently is what made the map
    // look permanently stuck on whichever zone happened to be in the table.
    if (upsertError) {
      console.error(
        `prices upsert failed for ${country}/${date}: ${upsertError.message}`
      );
    }

    return entsoeData as PriceRow[];
  } catch (e) {
    console.error(`ENTSO-E fetch failed for ${country}/${date}:`, e);
    return cached ?? [];
  }
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const country = searchParams.get("country");
  const date = searchParams.get("date");
  const hour = searchParams.get("hour");

  const supabase = await createClient();

  // All countries for one hour (map view)
  if (date && hour && !country) {
    if (!isValidIsoDate(date)) {
      return NextResponse.json({ error: "Invalid date" }, { status: 400 });
    }

    const hourNum = parseHour(hour);
    if (hourNum === null) {
      return NextResponse.json({ error: "Invalid hour" }, { status: 400 });
    }

    const { data, error } = await supabase
      .from("prices")
      .select("country, price_eur")
      .eq("date", date)
      .eq("hour", hourNum);

    if (error) {
      console.error("Failed to fetch map prices:", error);
      return NextResponse.json({ error: "Failed to load price data" }, { status: 500 });
    }

    const prices = new Map<string, number>();
    for (const row of data ?? []) {
      prices.set(row.country as string, row.price_eur as number);
    }

    // Fill in the zones we don't have yet.
    //
    // This used to run only when the table held *nothing* for the hour, so one
    // cached zone was enough to block every other one from ever being fetched:
    // the map showed a single country and a "1 countries" coverage count.
    // Seeding now works from what is actually missing.
    const missing = MAP_COUNTRIES
      .filter((c) => !prices.has(c))
      .filter((c) => memGet(`${date}:${c}`) !== null || shouldAttempt(`${date}:${c}`))
      .slice(0, SEED_BATCH);

    if (missing.length > 0) {
      const settled = await Promise.allSettled(
        missing.map(async (c) => [c, await ensurePrices(supabase, c, date)] as const)
      );

      for (const outcome of settled) {
        if (outcome.status !== "fulfilled") continue;
        const [code, series] = outcome.value;
        const point = series.find((p) => p.hour === hourNum);
        if (point) prices.set(code, point.price_eur);
      }
    }

    return buildAllCountriesResponse(
      supabase,
      [...prices].map(([c, price_eur]) => ({ country: c, price_eur })),
      date,
      hourNum
    );
  }

  // Country + date range
  const dateTo = searchParams.get("date_to");
  if (country && date && dateTo) {
    if (!Object.hasOwn(COUNTRIES, country)) {
      return NextResponse.json({ error: "Invalid country" }, { status: 400 });
    }
    if (!isValidIsoDate(date) || !isValidIsoDate(dateTo) || date > dateTo) {
      return NextResponse.json({ error: "Invalid date range" }, { status: 400 });
    }

    const { data, error } = await supabase
      .from("prices")
      .select("*")
      .eq("country", country)
      .gte("date", date)
      .lte("date", dateTo)
      .order("date")
      .order("hour");

    if (error) {
      console.error("Failed to fetch range prices:", error);
      return NextResponse.json({ error: "Failed to load price data" }, { status: 500 });
    }

    // Try to fill missing days
    if (!data || data.length === 0) {
      const result = await ensurePrices(supabase, country, date);
      return NextResponse.json(
        result.map((r) => ({
          country,
          date: r.date,
          hour: r.hour,
          price_eur: r.price_eur,
        }))
      );
    }
    return NextResponse.json(data);
  }

  // Country + date: hourly prices
  if (country && date) {
    if (!Object.hasOwn(COUNTRIES, country)) {
      return NextResponse.json({ error: "Invalid country" }, { status: 400 });
    }
    if (!isValidIsoDate(date)) {
      return NextResponse.json({ error: "Invalid date" }, { status: 400 });
    }

    const result = await ensurePrices(supabase, country, date);
    return NextResponse.json(
      result.map((r) => ({
        country,
        date: r.date ?? date,
        hour: r.hour,
        price_eur: r.price_eur,
      }))
    );
  }

  return NextResponse.json(
    { error: "Missing required parameters: country+date or date+hour" },
    { status: 400 }
  );
}

async function buildAllCountriesResponse(
  supabase: SupabaseInstance,
  data: { country: string; price_eur: number }[],
  date: string,
  hour: number
) {
  // Calculate change vs yesterday
  const yesterday = new Date(date);
  yesterday.setDate(yesterday.getDate() - 1);
  const yDate = yesterday.toISOString().split("T")[0];

  const { data: yData } = await supabase
    .from("prices")
    .select("country, price_eur")
    .eq("date", yDate)
    .eq("hour", hour);

  const yMap = new Map<string, number>();
  if (yData) {
    for (const p of yData) {
      yMap.set(p.country as string, p.price_eur as number);
    }
  }

  const result = data.map((p) => {
    const yPrice = yMap.get(p.country);
    return {
      country: p.country,
      price_eur: p.price_eur,
      change_pct:
        yPrice != null && yPrice !== 0
          ? ((p.price_eur - yPrice) / Math.abs(yPrice)) * 100
          : null,
    };
  });

  return NextResponse.json(result);
}
