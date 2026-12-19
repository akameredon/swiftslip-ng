// Supabase Edge Function: paystack-webhook
// Deploy:  supabase functions deploy paystack-webhook --no-verify-jwt
// Secrets: supabase secrets set PAYSTACK_SECRET_KEY=sk_live_xxx
// In Paystack dashboard > Settings > API & Webhooks, set the webhook URL to
//   https://<project-ref>.functions.supabase.co/paystack-webhook
// Payments start from the paystack-init function, which puts metadata.trader_id on the transaction. Amount must be 100000 kobo.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const SECRET = Deno.env.get("PAYSTACK_SECRET_KEY")!;
const PACK_KOBO = 100000; // N1,000

async function hmacSha512(key: string, body: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  const raw = await req.text();
  // 1. Prove the call really came from Paystack.
  if ((await hmacSha512(SECRET, raw)) !== req.headers.get("x-paystack-signature")) return new Response("bad signature", { status: 401 });
  const evt = JSON.parse(raw);
  if (evt.event !== "charge.success") return new Response("ignored");

  // 2. Never trust the webhook body alone. Ask Paystack again.
  const ref = evt.data.reference as string;
  const v = await (await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, { headers: { Authorization: `Bearer ${SECRET}` } })).json();
  if (!v.status || v.data.status !== "success" || v.data.currency !== "NGN" || v.data.amount !== PACK_KOBO) return new Response("not valid", { status: 200 });

  // 3. Find the trader.
  const meta = v.data.metadata ?? {};
  let traderId: string | null = meta.trader_id ?? null;
  if (!traderId && meta.phone) {
    const { data } = await db.from("traders").select("id").eq("phone", meta.phone).maybeSingle();
    traderId = data?.id ?? null;
  }

  // 4. Save the payment once (unique provider+reference), then create a voucher so the phone can unlock by link.
  const { data: pay, error } = await db.from("payments").upsert(
    { provider: "paystack", reference: ref, trader_id: traderId, amount: 1000, status: "success", raw: v.data },
    { onConflict: "provider,reference", ignoreDuplicates: true },
  ).select("id").maybeSingle();
  if (error || !pay) return new Response("duplicate", { status: 200 });

  if (traderId) {
    await db.rpc("credit_payment", { p_payment: pay.id }); // adds 50 Pro, 10 tickets, and the agent's N500
  } else {
    const code = "SS-" + crypto.randomUUID().slice(0, 8).toUpperCase();
    await db.from("vouchers").insert({ code, payment_id: pay.id });
    // Show this code on your payment success page, or send it by SMS/WhatsApp. App link: https://yourapp.netlify.app/?unlock=<code>
  }
  return new Response("ok");
});

// Selar: same idea. Selar can POST a webhook on each sale. Verify with Selar's signature header (see their docs),
// insert a payments row with provider = 'selar' and reference = their order id, then create a voucher whose code
// is shown in the Selar post-payment message as a link:  https://yourapp.netlify.app/?unlock=<code>
