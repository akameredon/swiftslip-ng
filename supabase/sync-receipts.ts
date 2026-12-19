// Supabase Edge Function: sync-receipts   (set SYNC_URL in index.html to this function's URL)
// Deploy:  supabase functions deploy sync-receipts
// The phone sends everything it made while offline. The server checks it and stores it.
// Call it with the trader's Supabase session token in the Authorization header.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const url = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type" };

function hash(s: string) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h >>> 0; }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const token = req.headers.get("Authorization")?.replace("Bearer ", "");
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return new Response("sign in first", { status: 401, headers: cors });

  const body = await req.json();
  const { data: trader } = await admin.from("traders").select("*").eq("id", user.id).maybeSingle();

  // First sync: create the shop row. ref_code is taken once from the link the trader used.
  if (!trader) {
    await admin.from("traders").insert({
      id: user.id, shop_name: body.shop.name, phone: body.shop.phone, market: body.shop.market,
      bank_info: body.shop.bank, birthday: body.shop.bday || null, ref_code: body.ref ?? null,
    });
  }

  let accepted = 0, rejected = 0;
  for (const r of (body.receipts ?? []) as any[]) {
    // Anti-fraud: re-compute the check code the phone printed on the picture.
    const expect = String(hash(`${r.id}|${r.total}|${body.deviceId}`) % 100000).padStart(5, "0");
    const claimedTotal = (r.items ?? []).reduce((a: number, i: any) => a + i.q * i.p, 0);
    if (r.type === "receipt" && Math.abs(claimedTotal - r.total) > 0.01) { rejected++; continue; }   // total does not match items
    const { error } = await admin.from("receipts").upsert({
      trader_id: user.id, doc_no: r.id, kind: r.type, customer: r.customer || null, items: r.items, total: r.total,
      pay_method: r.pay || null, used_pro: !r.wm, verify_code: expect, issued_on: r.date, issued_at: new Date(r.ts).toISOString(),
    }, { onConflict: "trader_id,doc_no", ignoreDuplicates: true });
    error ? rejected++ : accepted++;
  }

  // Server is the source of truth for balances. The phone replaces its numbers with these.
  const { data: fresh } = await admin.from("traders").select("free_left,pro_left,tickets,is_paid,spins_used").eq("id", user.id).single();
  const { count } = await admin.from("receipts").select("*", { count: "exact", head: true }).eq("trader_id", user.id);
  return new Response(JSON.stringify({ accepted, rejected, balances: fresh, receipts_total: count }), { headers: { ...cors, "Content-Type": "application/json" } });
});

// Weekly raffle (run with Supabase cron, Sundays 18:00 WAT):
//   insert into raffle_draws (week_of, winner_id, prize, drawn_at)
//   select date_trunc('week', now())::date,
//          (select id from traders t, generate_series(1, t.tickets) order by random() limit 1),
//          'N10,000 cash', now();
// Then message the winner on WhatsApp from their phone number in the traders table.
