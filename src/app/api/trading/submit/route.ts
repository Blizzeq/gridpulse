import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { COUNTRIES } from "@/lib/countries";
import { createClient } from "@/lib/supabase/server";

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((val) => {
    const parsed = new Date(`${val}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === val;
  }, "Invalid calendar date");

const bidSchema = z.object({
  hour: z.number().int().min(0).max(23),
  price: z.number().finite().min(0).max(10000),
  volume: z.number().finite().min(0).max(1000),
});

const submitSchema = z.object({
  bids: z.array(bidSchema).length(24),
  challenge_date: isoDateSchema,
  country: z.string().refine((code) => Object.hasOwn(COUNTRIES, code), "Unknown country").default("PL"),
});

export async function POST(request: NextRequest) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = submitSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid trade submission payload" },
      { status: 400 }
    );
  }

  const { bids, challenge_date, country } = parsed.data;
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("trades")
    .insert({
      challenge_date,
      country,
      bids,
    })
    .select("id")
    .single();

  if (error) {
    console.error("Failed to insert trade:", error);
    return NextResponse.json({ error: "Failed to submit trade" }, { status: 500 });
  }

  return NextResponse.json({ trade_id: data.id });
}
