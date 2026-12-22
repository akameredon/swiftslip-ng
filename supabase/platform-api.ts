import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const url = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-swiftslip-device-token, idempotency-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Vary": "Origin",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "X-SwiftSlip-API-Version": "1" },
});
const fail = (code: string, status: number, message?: string) => json({ ok: false, error: { code, ...(message ? { message } : {}) } }, status);

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function userFromRequest(req: Request) {
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  return error ? null : data.user;
}
async function deviceFromRequest(req: Request) {
  const token = req.headers.get("x-swiftslip-device-token") ||
    req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || token.length < 32) return null;
  const tokenHash = await sha256(token);
  const { data, error } = await admin.from("printer_devices")
    .select("id,trader_id,label,active")
    .eq("token_hash", tokenHash).eq("active", true).maybeSingle();
  return error || !data ? null : data;
}
function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const urlObj = new URL(req.url);
  const path = urlObj.pathname.replace(/\/+$/, "");
  if (req.method === "GET" && path.endsWith("/health")) {
    return json({ ok: true, service: "swiftslip-platform-api", version: "1" });
  }
  if (req.method !== "POST") return fail("method_not_allowed", 405);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return fail("invalid_json", 400); }
  const action = String(body.action || "");

  // User-facing routes require a real Supabase access token.
  if (["get_profile", "register_shop", "register_printer", "list_printers", "revoke_printer", "queue_print", "retry_print", "list_products", "save_product", "create_receipt", "list_receipts"].includes(action)) {
    const user = await userFromRequest(req);
    if (!user) return fail("unauthorized", 401);
    const { data: trader, error: traderError } = await admin.from("traders")
      .select("*").eq("id", user.id).maybeSingle();
    if (traderError) return fail("trader_lookup_failed", 500);

    if (action === "register_shop") {
      const shopName = String(body.shop_name || "").trim().slice(0, 100);
      const phone = String(body.phone || "").trim().slice(0, 32);
      const market = String(body.market || "").trim().slice(0, 100);
      if (shopName.length < 2 || phone.replace(/\D/g, "").length < 7 || market.length < 2) return fail("invalid_shop_profile", 400);
      const values = { shop_name: shopName, phone, market, bank_info: String(body.bank_info || "").trim().slice(0, 120) || null };
      const result = trader
        ? await admin.from("traders").update(values).eq("id", user.id).select("id,shop_name,phone,market,free_left,pro_left,tickets,is_paid").single()
        : await admin.from("traders").insert({ id: user.id, ...values }).select("id,shop_name,phone,market,free_left,pro_left,tickets,is_paid").single();
      if (result.error || !result.data) return fail("shop_save_failed", 500);
      return json({ ok: true, data: { profile: result.data } }, trader ? 200 : 201);
    }

    if (action === "get_profile") {
      if (!trader) return json({ ok: true, data: { profile: null } });
      const { data: agent } = await admin.from("agents").select("code,name").eq("user_id", user.id).maybeSingle();
      return json({ ok: true, data: { profile: {
        id: trader.id, shop_name: trader.shop_name, phone: trader.phone, market: trader.market,
        free_left: trader.free_left, pro_left: trader.pro_left, tickets: trader.tickets,
        is_paid: trader.is_paid, agent: agent || null,
      } } });
    }

    if (!trader) return fail("shop_not_registered", 403);

    if (action === "list_products") {
      const { data, error } = await admin.from("products")
        .select("id,name,sku,unit,unit_price,active,created_at,updated_at")
        .eq("trader_id", user.id).eq("active", true).order("name");
      if (error) return fail("product_list_failed", 500);
      return json({ ok: true, data: { products: data || [] } });
    }

    if (action === "save_product") {
      const name = String(body.name || "").trim().slice(0, 100);
      const unit = String(body.unit || "piece").trim().slice(0, 24);
      const sku = String(body.sku || "").trim().slice(0, 60) || null;
      const price = Number(body.unit_price);
      if (!name || !Number.isFinite(price) || price < 0) return fail("invalid_product", 400);
      const values = { name, unit: unit || "piece", sku, unit_price: price, updated_at: new Date().toISOString() };
      const query = isUuid(body.product_id)
        ? admin.from("products").update(values).eq("id", body.product_id).eq("trader_id", user.id)
        : admin.from("products").insert({ ...values, trader_id: user.id });
      const { data, error } = await query.select("id,name,sku,unit,unit_price,active,created_at,updated_at").single();
      if (error || !data) return fail("product_save_failed", 500);
      return json({ ok: true, data: { product: data } }, 201);
    }

    if (action === "create_receipt") {
      const kind = String(body.kind || "receipt");
      const docNo = String(body.doc_no || "").trim().slice(0, 80);
      const items = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      if (!docNo || !["receipt", "waybill"].includes(kind) || !items.length) return fail("invalid_receipt", 400);
      let total = 0;
      const cleanItems: { n: string; q: number; p: number }[] = [];
      for (const item of items) {
        const name = String(item?.n || item?.name || "").trim().slice(0, 120);
        const quantity = Number(item?.q ?? item?.quantity ?? 1);
        const price = Number(item?.p ?? item?.unit_price);
        if (!name || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(price) || price < 0) {
          return fail("invalid_receipt_item", 400);
        }
        total += quantity * price;
        cleanItems.push({ n: name, q: quantity, p: price });
      }
      if (body.total !== undefined && Math.abs(Number(body.total) - total) > 0.01) return fail("receipt_total_mismatch", 400);
      const { data: duplicate, error: duplicateError } = await admin.from("receipts")
        .select("id,doc_no,kind,total,flagged,issued_at").eq("trader_id", user.id).eq("doc_no", docNo).maybeSingle();
      if (duplicateError) return fail("receipt_lookup_failed", 500);
      if (duplicate) return json({ ok: true, data: { receipt: duplicate, duplicate_request: true } });
      const now = new Date();
      const issuedOn = /^\d{4}-\d{2}-\d{2}$/.test(String(body.issued_on || "")) ? String(body.issued_on) : now.toISOString().slice(0, 10);
      const verifyCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100000).padStart(5, "0");
      const { data: receipt, error } = await admin.from("receipts").insert({
        trader_id: user.id, doc_no: docNo, kind, customer: String(body.customer || "").trim().slice(0, 120) || null,
        items: cleanItems, total, pay_method: String(body.pay_method || "").slice(0, 40) || null,
        details: body.details && typeof body.details === "object" ? body.details : {},
        created_by: user.id, source_channel: "touch", record_integrity_status: "server_received",
        payment_evidence: "staff_reported", server_received_at: now.toISOString(),
        used_pro: false, verify_code: verifyCode, issued_on: issuedOn, issued_at: now.toISOString(),
      }).select("id,doc_no,kind,customer,items,total,pay_method,details,flagged,verify_code,issued_on,issued_at").single();
      if (error || !receipt) return fail("receipt_create_failed", 500);
      return json({ ok: true, data: { receipt, duplicate_request: false } }, 201);
    }

    if (action === "list_receipts") {
      const limit = Math.min(Math.max(Number(body.limit) || 50, 1), 100);
      const { data, error } = await admin.from("receipts")
        .select("id,doc_no,kind,customer,items,total,pay_method,details,flagged,verify_code,issued_on,issued_at")
        .eq("trader_id", user.id).order("issued_at", { ascending: false }).limit(limit);
      if (error) return fail("receipt_list_failed", 500);
      return json({ ok: true, data: { receipts: data || [] } });
    }

    if (action === "register_printer") {
      const label = String(body.label || "").trim().slice(0, 80);
      const types = ["bridge", "wifi", "ble", "bluetooth_classic", "usb", "airprint", "other"];
      const connectionType = types.includes(String(body.connection_type)) ? String(body.connection_type) : "bridge";
      if (label.length < 1) return fail("invalid_printer_label", 400);
      const token = randomToken();
      const { data, error } = await admin.from("printer_devices").insert({
        trader_id: user.id,
        label,
        connection_type: connectionType,
        capabilities: body.capabilities && typeof body.capabilities === "object" ? body.capabilities : {},
        token_hash: await sha256(token),
      }).select("id,label,connection_type,created_at").single();
      if (error || !data) return fail("printer_registration_failed", 500);
      return json({ ok: true, data: { printer: data, device_token: token, token_notice: "Copy this token now. It is shown only once." } }, 201);
    }

    if (action === "revoke_printer") {
      if (!isUuid(body.device_id)) return fail("invalid_device_id", 400);
      const { data, error } = await admin.from("printer_devices").update({ active: false })
        .eq("id", body.device_id).eq("trader_id", user.id).select("id,active").maybeSingle();
      if (error) return fail("printer_revoke_failed", 500);
      if (!data) return fail("printer_not_found", 404);
      return json({ ok: true, data: { printer: data } });
    }

    if (action === "list_printers") {
      const { data, error } = await admin.from("printer_devices")
        .select("id,label,connection_type,capabilities,active,last_seen_at,created_at")
        .eq("trader_id", user.id).order("created_at", { ascending: false });
      if (error) return fail("printer_list_failed", 500);
      return json({ ok: true, data: { printers: data || [] } });
    }

    if (action === "retry_print") {
      if (!isUuid(body.job_id)) return fail("invalid_job_id", 400);
      const now = new Date().toISOString();
      const { data, error } = await admin.from("print_jobs").update({
        status: "queued", device_id: null, attempts: 0, error_message: null,
        claimed_at: null, completed_at: null, updated_at: now,
      }).eq("id", body.job_id).eq("trader_id", user.id).eq("status", "failed")
        .select("id,status,created_at").maybeSingle();
      if (error) return fail("print_job_retry_failed", 500);
      if (!data) return fail("print_job_not_retryable", 409);
      return json({ ok: true, data: { job: data } });
    }

    if (action === "queue_print") {
      if (!isUuid(body.receipt_id)) return fail("invalid_receipt_id", 400);
      const idempotencyKey = String(req.headers.get("idempotency-key") || body.idempotency_key || "").trim();
      if (idempotencyKey.length < 8 || idempotencyKey.length > 120) return fail("idempotency_key_required", 400);
      const { data: existing, error: existingError } = await admin.from("print_jobs")
        .select("id,status,created_at").eq("trader_id", user.id).eq("idempotency_key", idempotencyKey).maybeSingle();
      if (existingError) return fail("print_job_lookup_failed", 500);
      if (existing) return json({ ok: true, data: { job: existing, duplicate_request: true } });

      const { data: receipt, error: receiptError } = await admin.from("receipts")
        .select("id,doc_no,kind,customer,items,total,pay_method,details,verify_code,issued_on,issued_at")
        .eq("id", body.receipt_id).eq("trader_id", user.id).maybeSingle();
      if (receiptError) return fail("receipt_lookup_failed", 500);
      if (!receipt) return fail("receipt_not_found", 404);

      let deviceId: string | null = null;
      if (body.device_id !== undefined && body.device_id !== null) {
        if (!isUuid(body.device_id)) return fail("invalid_device_id", 400);
        const { data: device } = await admin.from("printer_devices").select("id")
          .eq("id", body.device_id).eq("trader_id", user.id).eq("active", true).maybeSingle();
        if (!device) return fail("printer_not_found", 404);
        deviceId = device.id;
      }
      const payload = {
        schema_version: 1,
        merchant: { shop_name: trader.shop_name, phone: trader.phone, market: trader.market },
        document: receipt,
        paper_width_mm: 58,
        encoding: "utf-8",
        print_profile: "escpos-58mm",
      };
      const { data: job, error } = await admin.from("print_jobs").insert({
        trader_id: user.id, receipt_id: receipt.id, device_id: deviceId,
        idempotency_key: idempotencyKey, payload,
      }).select("id,status,created_at").single();
      if (error) {
        if (error.code === "23505") {
          const { data: duplicate } = await admin.from("print_jobs").select("id,status,created_at")
            .eq("trader_id", user.id).eq("idempotency_key", idempotencyKey).maybeSingle();
          if (duplicate) return json({ ok: true, data: { job: duplicate, duplicate_request: true } });
        }
        return fail("print_job_create_failed", 500);
      }
      return json({ ok: true, data: { job, duplicate_request: false } }, 201);
    }
  }

  // Printer bridge routes use a separate, revocable device token, never a trader's password.
  if (action === "bridge_poll" || action === "bridge_complete" || action === "bridge_heartbeat") {
    const device = await deviceFromRequest(req);
    if (!device) return fail("printer_unauthorized", 401);
    await admin.from("printer_devices").update({ last_seen_at: new Date().toISOString() }).eq("id", device.id);

    if (action === "bridge_heartbeat") return json({ ok: true, data: { printer_id: device.id } });

    if (action === "bridge_poll") {
      const { data, error } = await admin.rpc("claim_swiftslip_print_jobs", {
        p_device_id: device.id, p_limit: Math.min(Math.max(Number(body.limit) || 3, 1), 10),
      });
      if (error) return fail("print_queue_unavailable", 500);
      return json({ ok: true, data: { jobs: data || [], poll_after_seconds: 5 } });
    }

    if (!isUuid(body.job_id) || !["printed", "failed"].includes(String(body.status))) {
      return fail("invalid_job_result", 400);
    }
    const status = String(body.status);
    const update = {
      status,
      error_message: status === "failed" ? String(body.error_message || "printer_error").slice(0, 500) : null,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await admin.from("print_jobs").update(update)
      .eq("id", body.job_id).eq("device_id", device.id).eq("status", "printing")
      .select("id,status").maybeSingle();
    if (error) return fail("print_job_update_failed", 500);
    if (!data) return fail("print_job_not_owned_or_finished", 409);
    return json({ ok: true, data: { job: data } });
  }

  return fail("unknown_action", 404);
});
