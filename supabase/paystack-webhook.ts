// Supabase Edge Function: paystack-webhook
// Deploy: supabase functions deploy paystack-webhook --no-verify-jwt
// Secrets: PAYSTACK_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Verify every event with Paystack, then make crediting retry-safe.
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
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (!SECRET || !Deno.env.get("SUPABASE_URL") || !Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) {
    return new Response("payment service is not configured", { status: 500 });
  }

  const raw = await req.text();
  const supplied = req.headers.get("x-paystack-signature") ?? "";
  const expected = await hmacSha512(SECRET, raw);
  if (!supplied || supplied.length !== expected.length || !crypto.subtle) return new Response("bad signature", { status: 401 });
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  if (mismatch !== 0) return new Response("bad signature", { status: 401 });

  let evt: any;
  try { evt = JSON.parse(raw); } catch { return new Response("invalid JSON", { status: 400 }); }
  if (evt.event !== "charge.success") return new Response("ignored");

  const ref = evt.data?.reference;
  if (typeof ref !== "string" || !ref) return new Response("missing reference", { status: 400 });

  // Verify with Paystack; never grant credits from the webhook payload alone.
  const verifyResponse = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  if (!verifyResponse.ok) return new Response("verification temporarily unavailable", { status: 502 });
  const v = await verifyResponse.json();
  if (!v.status || v.data?.status !== "success" || v.data?.currency !== "NGN" || v.data?.amount !== PACK_KOBO) {
    return new Response("not valid", { status: 200 });
  }

  const meta = v.data.metadata ?? {};
  const traderId: string | null = typeof meta.trader_id === "string" ? meta.trader_id : null;
  const { data: inserted, error: insertError } = await db.from("payments").upsert(
    { provider: "paystack", reference: ref, trader_id: traderId, amount: 1000, status: "success", raw: v.data },
    { onConflict: "provider,reference", ignoreDuplicates: true },
  ).select("id").maybeSingle();
  if (insertError) return new Response("could not save payment", { status: 500 });

  // On a duplicate webhook, fetch the existing row instead of exiting. This lets a retry
  // recover from a previous failure between saving the payment and granting its credits.
  let payment = inserted;
  if (!payment) {
    const { data, error } = await db.from("payments").select("id,trader_id").eq("provider", "paystack").eq("reference", ref).maybeSingle();
    if (error || !data) return new Response("payment record unavailable; retry", { status: 500 });
    payment = data;
  }

  if (traderId) {
    if (!payment.trader_id) {
      const { error } = await db.from("payments").update({ trader_id: traderId }).eq("id", payment.id).is("trader_id", null);
      if (error) return new Response("could not attach trader; retry", { status: 500 });
    }
    const { error } = await db.rpc("credit_payment", { p_payment: payment.id });
    if (error) return new Response("crediting failed; retry", { status: 500 });
  } else {
    // A payment without a matched trader becomes a voucher. The schema's unique payment_id
    // index makes this safe when Paystack retries the same event.
    const { data: existingVoucher, error: voucherReadError } = await db.from("vouchers").select("code").eq("payment_id", payment.id).maybeSingle();
    if (voucherReadError) return new Response("voucher lookup failed; retry", { status: 500 });
    if (!existingVoucher) {
      const code = "SS-" + crypto.randomUUID().slice(0, 8).toUpperCase();
      const { error } = await db.from("vouchers").insert({ code, payment_id: payment.id });
      if (error) return new Response("voucher creation failed; retry", { status: 500 });
    }
  }
  return new Response("ok");
});
