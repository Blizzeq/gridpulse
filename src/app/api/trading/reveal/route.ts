import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { scoreTrade } from "@/lib/scoring";

const revealSchema = z.object({
  trade_id: z.string().trim().min(1).max(128),
});

export async function POST(request: NextRequest) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = revealSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Missing or invalid trade_id" },
      { status: 400 }
    );
  }

  const { trade_id } = parsed.data;
  const supabase = await createClient();

  // Get the trade
  const { data: trade, error: tradeError } = await supabase
    .from("trades")
    .select("*")
    .eq("id", trade_id)
    .single();

  if (tradeError || !trade) {
    if (tradeError) console.error("Failed to fetch trade:", tradeError);
    return NextResponse.json(
      { error: "Trade not found" },
      { status: 404 }
    );
  }

  // Get actual prices for that day
  const { data: prices, error: priceError } = await supabase
    .from("prices")
    .select("*")
    .eq("country", trade.country)
    .eq("date", trade.challenge_date)
    .order("hour");

  if (priceError || !prices || prices.length === 0) {
    if (priceError) console.error("Failed to fetch prices for reveal:", priceError);
    return NextResponse.json(
      { error: "Price data not available for this challenge" },
      { status: 404 }
    );
  }

  const score = scoreTrade(trade.bids, prices);

  // Update trade with P&L
  const { error: updateError } = await supabase
    .from("trades")
    .update({
      pnl: score.total_pnl,
      score: score.stars,
    })
    .eq("id", trade_id);

  if (updateError) {
    console.error("Failed to update trade score:", updateError);
    return NextResponse.json(
      { error: "Failed to save trade score" },
      { status: 500 }
    );
  }

  return NextResponse.json(score);
}
