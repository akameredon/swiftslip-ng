// Supabase Edge Function: sync-receipts
// Deploy:  supabase functions deploy sync-receipts
// The phone sends the receipts it made (online or offline). The server checks them, stores them,
// spends credits through a database trigger, and returns the true balances.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

function hash(s: string) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h >>> 0; }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const token = req.headers.get("Authorization")?.replace("Bearer ", "");
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return json({ error: "sign_in" }, 401);

  const body = await req.json();
  const shop = body.shop;
  if (!shop?.name || !shop?.phone || !shop?.market) return json({ error: "no_shop" }, 400);

  const { data: existing } = await admin.from("traders").select("id,ref_code").eq("id", user.id).maybeSingle();
  const ref = typeof body.ref === "string" && /^[A-Z0-9]{4,12}$/.test(body.ref) ? body.ref : null;
  if (!existing) {
    // ref_code must be a real agent, otherwise ignore it.
    let refOk: string | null = null;
    if (ref) { const { data: a } = await admin.from("agents").select("code").eq("code", ref).maybeSingle(); refOk = a?.code ?? null; }
    const { error } = await admin.from("traders").insert({ id: user.id, shop_name: shop.name, phone: shop.phone, market: shop.market, bank_info: shop.bank ?? null, birthday: shop.bday || null, ref_code: refOk });
    if (error) return json({ error: error.message }, 500);
  } else {
    await admin.from("traders").update({ shop_name: shop.name, phone: shop.phone, market: shop.market, bank_info: shop.bank ?? null, birthday: shop.bday || null }).eq("id", user.id);
    if (!existing.ref_code && ref) {
      const { data: a } = await admin.from("agents").select("code").eq("code", ref).maybeSingle();
      if (a) await admin.from("traders").update({ ref_code: a.code }).eq("id", user.id);
    }
  }

  // Oldest first, so credits are spent in the order the trader used them.
  const docs = ((body.receipts ?? []) as any[]).slice().sort((a, b) => a.ts - b.ts).slice(0, 500);
  const accepted: string[] = [], rejected: string[] = [];
  for (const r of docs) {
    const items = Array.isArray(r.items) ? r.items : [];
    const sum = items.reduce((a: number, i: any) => a + Number(i.q) * Number(i.p), 0);
    const okTotal = r.type === "waybill" ? Number(r.total) >= 0 : Math.abs(sum - Number(r.total)) < 0.01;   // total must match the items
    const okDate = /^\d{4}-\d{2}-\d{2}$/.test(r.date) && Math.abs(Date.now() - Number(r.ts)) < 400 * 86400000 && Number(r.ts) < Date.now() + 86400000;
    if (!okTotal || !okDate || !r.id || !["receipt", "waybill"].includes(r.type)) { rejected.push(r.id); continue; }
    const verify = String(hash(`${r.id}|${r.total}|${body.deviceId}`) % 100000).padStart(5, "0");   // same check code printed on the picture
    const { error } = await admin.from("receipts").upsert({
      trader_id: user.id, doc_no: r.id, kind: r.type, customer: r.customer || null, items, total: r.total,
      pay_method: r.pay || null, details: r.wb && typeof r.wb === "object" ? r.wb : {}, used_pro: !r.wm, verify_code: verify, issued_on: r.date, issued_at: new Date(r.ts).toISOString(),
      created_by: user.id, source_channel: "touch", record_integrity_status: "server_received",
      payment_evidence: "staff_reported", server_received_at: new Date().toISOString(),
    }, { onConflict: "trader_id,doc_no", ignoreDuplicates: true });
    (error ? rejected : accepted).push(r.id);
  }

  const { data: bal } = await admin.from("traders").select("free_left,pro_left,tickets,is_paid,spins_used").eq("id", user.id).single();
  const { count } = await admin.from("receipts").select("*", { count: "exact", head: true }).eq("trader_id", user.id).eq("flagged", false);
  return json({ accepted, rejected, balances: bal, receipts_total: count });
});
