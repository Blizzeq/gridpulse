import { NextRequest, NextResponse } from "next/server";

function parseCoordinate(value: string | null, fallback: number, min: number, max: number): number | null {
  if (value === null) return fallback;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const lat = parseCoordinate(searchParams.get("lat"), 52.23, -90, 90);
  const lon = parseCoordinate(searchParams.get("lon"), 21.01, -180, 180);

  if (lat === null || lon === null) {
    return NextResponse.json(
      { error: "Invalid coordinates: lat must be -90..90 and lon must be -180..180" },
      { status: 400 }
    );
  }

  const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(lat))}&longitude=${encodeURIComponent(String(lon))}&hourly=wind_speed_10m,wind_direction_10m,shortwave_radiation,temperature_2m&forecast_days=2&timezone=Europe%2FBerlin`;

  try {
    const res = await fetch(url, { next: { revalidate: 3600 } });

    if (!res.ok) {
      console.error(`Weather upstream returned ${res.status}`);
      return NextResponse.json(
        { error: "Failed to fetch weather data" },
        { status: 502 }
      );
    }

    const data = await res.json();
    return NextResponse.json(data);
  } catch (e) {
    console.error("Weather upstream fetch failed:", e);
    return NextResponse.json(
      { error: "Failed to fetch weather data" },
      { status: 502 }
    );
  }
}
