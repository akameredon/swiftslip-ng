// Supabase Edge Function: paystack-init (zero-typing top-up)
// Secrets: PAYSTACK_SECRET_KEY and APP_URL. Never expose the secret key to the browser.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { ...cors, "Content-Type": "application/json" },
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const paystackKey = Deno.env.get("PAYSTACK_SECRET_KEY");
  const appUrl = Deno.env.get("APP_URL");
  if (!supabaseUrl || !serviceKey || !paystackKey || !appUrl) {
    return json({ error: "payment_service_not_configured" }, 500);
  }

  let callbackUrl: string;
  try {
    const parsed = new URL(appUrl);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") throw new Error("APP_URL must use HTTPS");
    callbackUrl = new URL("/", parsed).toString() + "?paid=1";
  } catch {
    return json({ error: "invalid_app_url_configuration" }, 500);
  }

  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "sign_in" }, 401);
  const { data: { user }, error: authError } = await admin.auth.getUser(token);
  if (authError || !user) return json({ error: "sign_in" }, 401);

  const { data: trader, error: traderError } = await admin.from("traders")
    .select("id,phone,shop_name").eq("id", user.id).maybeSingle();
  if (traderError) return json({ error: "trader_lookup_failed" }, 500);
  if (!trader) return json({ error: "no_shop" }, 400);

  const response = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${paystackKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      email: `${trader.id}@swiftslip.ng`,
      amount: 100000,
      currency: "NGN",
      callback_url: callbackUrl,
      metadata: { trader_id: trader.id, shop: trader.shop_name, phone: trader.phone },
    }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.status || !result?.data?.authorization_url) {
    return json({ error: result?.message ?? "paystack_error" }, 502);
  }
  return json({ url: result.data.authorization_url });
});
