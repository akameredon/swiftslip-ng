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
  if (action === "register_printer" || action === "list_printers" || action === "queue_print") {
    const user = await userFromRequest(req);
    if (!user) return fail("unauthorized", 401);
    const { data: trader, error: traderError } = await admin.from("traders")
      .select("id").eq("id", user.id).maybeSingle();
    if (traderError) return fail("trader_lookup_failed", 500);
    if (!trader) return fail("shop_not_registered", 403);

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

    if (action === "list_printers") {
      const { data, error } = await admin.from("printer_devices")
        .select("id,label,connection_type,capabilities,active,last_seen_at,created_at")
        .eq("trader_id", user.id).order("created_at", { ascending: false });
      if (error) return fail("printer_list_failed", 500);
      return json({ ok: true, data: { printers: data || [] } });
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
        .select("id,doc_no,kind,customer,items,total,pay_method,verify_code,issued_on,issued_at")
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
