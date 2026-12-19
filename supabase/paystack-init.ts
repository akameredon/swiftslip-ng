// Supabase Edge Function: paystack-init   (zero-typing top-up)
// Deploy:  supabase functions deploy paystack-init
// Secrets: supabase secrets set PAYSTACK_SECRET_KEY=sk_live_xxx APP_URL=https://yourapp.netlify.app
// The app calls this with the trader's session. It returns a Paystack checkout link that already knows who is paying,
// so when the payment succeeds the webhook credits that trader and nobody types a code.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const token = req.headers.get("Authorization")?.replace("Bearer ", "");
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return json({ error: "sign_in" }, 401);
  const { data: t } = await admin.from("traders").select("id,phone,shop_name").eq("id", user.id).maybeSingle();
  if (!t) return json({ error: "no_shop" }, 400);

  const r = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("PAYSTACK_SECRET_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `${t.id}@swiftslip.ng`,            // Paystack needs an email; traders have none, so we use a placeholder
      amount: 100000,                             // N1,000 in kobo
      currency: "NGN",
      callback_url: `${Deno.env.get("APP_URL")}/?paid=1`,
      metadata: { trader_id: t.id, shop: t.shop_name, phone: t.phone },
    }),
  });
  const j = await r.json();
  if (!j.status) return json({ error: j.message ?? "paystack_error" }, 502);
  return json({ url: j.data.authorization_url });
});
