import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Vary": "Origin",
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
});
const fail = (code: string, status: number, message?: string) =>
  json({ ok: false, error: { code, ...(message ? { message } : {}) } }, status);

type User = { id: string; email?: string; is_anonymous?: boolean; email_confirmed_at?: string | null; phone_confirmed_at?: string | null };
type Context = { businessId: string; role: "owner" | "manager" | "cashier" | "auditor" | "lender"; trader: any; settings: any };

const isPermanent = (u: User) =>
  u.is_anonymous !== true && Boolean(u.email_confirmed_at || u.phone_confirmed_at);
const isUuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const amount = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n >= 0 && n <= 999999999999 ? Math.round(n * 100) / 100 : null;
};
async function getUser(req: Request): Promise<User | null> {
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  return error || !data.user ? null : data.user as User;
}
async function getContext(user: User, requestedBusinessId?: unknown): Promise<Context | null> {
  if (!isPermanent(user)) return null;
  const businessId = typeof requestedBusinessId === "string" && isUuid(requestedBusinessId)
    ? requestedBusinessId : user.id;
  const { data: trader } = await admin.from("traders").select("*").eq("id", businessId).maybeSingle();
  if (!trader) return null;
  let role: Context["role"] = "owner";
  if (businessId !== user.id) {
    const { data: member } = await admin.from("business_memberships")
      .select("role,status").eq("business_id", businessId).eq("user_id", user.id).eq("status", "active").maybeSingle();
    if (!member) return null;
    role = member.role;
  }
  const { data: settings } = await admin.from("business_security_settings")
    .select("*").eq("business_id", businessId).maybeSingle();
  return {
    businessId, role, trader,
    settings: settings || {
      staff_access_enabled: false, lender_access_enabled: false, staff_access_ready: false, lender_access_ready: false,
      require_permanent_owner: true, require_maker_checker: true, require_daily_reconciliation: true,
    },
  };
}
async function appendEvent(ctx: Context, user: User, family: string, action: string, entityType: string,
  entityId: string | null, eventAmount: number | null, source: string, details: Record<string, unknown>) {
  const { error } = await admin.rpc("append_business_event", {
    p_business_id: ctx.businessId, p_actor_user_id: user.id, p_family: family, p_action: action,
    p_entity_type: entityType, p_entity_id: entityId, p_amount: eventAmount, p_source: source,
    p_details: details, p_request_id: crypto.randomUUID(),
  });
  if (error) throw new Error("audit_event_write_failed");
}
function requireRole(ctx: Context, allowed: Context["role"][]) {
  return allowed.includes(ctx.role);
}
function requireStaffEnabled(ctx: Context) {
  if (ctx.role === "owner") return true;
  if (ctx.settings.staff_access_enabled !== true) return false;
  if (ctx.role === "lender" && ctx.settings.lender_access_enabled !== true) return false;
  return true;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  if (req.method === "GET" && url.pathname.endsWith("/health")) {
    return json({ ok: true, service: "swiftslip-trust-api", version: "1" });
  }
  if (req.method !== "POST") return fail("method_not_allowed", 405);

  const user = await getUser(req);
  if (!user) return fail("unauthorized", 401);
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return fail("invalid_json", 400); }
  const action = String(body.action || "");

  if (action === "accept_staff_invite") {
    if (!isPermanent(user) || !user.email) return fail("permanent_verified_account_required", 403);
    let inviteQuery = admin.from("business_memberships")
      .select("id,business_id,role,status")
      .eq("user_id", user.id).ilike("invited_email", user.email).eq("status", "invited");
    if (isUuid(body.business_id)) inviteQuery = inviteQuery.eq("business_id", body.business_id);
    const { data: invitations, error } = await inviteQuery;
    if (error || !invitations || invitations.length === 0) return fail("invite_not_found", 404);
    if (invitations.length !== 1) return fail("multiple_invites_require_business_id", 409);
    const membership = invitations[0];
    // Identity activation grants no business data access; all staff routes remain gated.
    const { data: settings } = await admin.from("business_security_settings")
      .select("business_id").eq("business_id", membership.business_id).maybeSingle();
    if (!settings) return fail("business_security_not_initialized", 409);
    const { error: updateError } = await admin.from("business_memberships").update({
      user_id: user.id, status: "active", activated_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }).eq("id", membership.id).eq("status", "invited");
    if (updateError) return fail("invite_accept_failed", 500);
    const ctx = await getContext(user, membership.business_id);
    if (ctx) await appendEvent(ctx, user, "security", "staff_invite_accepted", "membership", membership.id, null, "admin", { role: membership.role });
    return json({ ok: true, data: { business_id: membership.business_id, role: membership.role } });
  }

  const ctx = await getContext(user, body.business_id);
  if (!ctx) return fail(isPermanent(user) ? "business_access_denied" : "permanent_account_required", 403);

  if (action === "trust_status") {
    if (ctx.role !== "owner") return fail("owner_only", 403);
    const [{ count: staffCount }, { count: eventCount }, { count: pendingApprovals }, { count: openReconciliations }] = await Promise.all([
      admin.from("business_memberships").select("id", { count: "exact", head: true }).eq("business_id", ctx.businessId).in("status", ["invited", "active", "suspended"]),
      admin.from("business_events").select("id", { count: "exact", head: true }).eq("business_id", ctx.businessId),
      admin.from("approval_requests").select("id", { count: "exact", head: true }).eq("business_id", ctx.businessId).eq("status", "pending"),
      admin.from("cash_reconciliations").select("id", { count: "exact", head: true }).eq("business_id", ctx.businessId).eq("status", "submitted"),
    ]);
    const { data: members } = await admin.from("business_memberships")
      .select("id,invited_email,role,status,created_at,activated_at").eq("business_id", ctx.businessId).order("created_at", { ascending: false });
    const { count: legacyReceipts } = await admin.from("receipts").select("id", { count: "exact", head: true })
      .eq("trader_id", ctx.businessId).eq("record_integrity_status", "legacy_unverified");
    return json({ ok: true, data: {
      owner_account_permanent: isPermanent(user),
      staff_access_enabled: ctx.settings.staff_access_enabled === true,
      lender_access_enabled: ctx.settings.lender_access_enabled === true,
      staff_access_ready: ctx.settings.staff_access_ready === true,
      lender_access_ready: ctx.settings.lender_access_ready === true,
      require_maker_checker: ctx.settings.require_maker_checker !== false,
      require_daily_reconciliation: ctx.settings.require_daily_reconciliation !== false,
      staff_count: staffCount || 0, event_count: eventCount || 0,
      pending_approvals: pendingApprovals || 0, unreconciled_periods: openReconciliations || 0,
      legacy_unverified_receipts: legacyReceipts || 0, staff: members || [],
    } });
  }

  if (action === "set_staff_access" || action === "set_lender_access") {
    if (ctx.role !== "owner") return fail("owner_only", 403);
    const enabled = body.enabled === true;
    if (enabled && action === "set_staff_access" && ctx.settings.staff_access_ready !== true) return fail("staff_workflows_not_ready",409);
    if (enabled && action === "set_lender_access" && ctx.settings.lender_access_ready !== true) return fail("lender_evidence_package_not_ready",409);
    const field = action === "set_staff_access" ? "staff_access_enabled" : "lender_access_enabled";
    const values: Record<string, unknown> = { business_id: ctx.businessId, [field]: enabled, updated_by: user.id, updated_at: new Date().toISOString() };
    const { error } = await admin.from("business_security_settings").upsert(values, { onConflict: "business_id" });
    if (error) return fail("security_setting_update_failed", 500);
    await appendEvent(ctx, user, "security", enabled ? field + "_enabled" : field + "_disabled", "security_settings", ctx.businessId, null, "admin", {});
    return json({ ok: true, data: { [field]: enabled } });
  }

  if (action === "invite_staff") {
    if (ctx.role !== "owner") return fail("owner_only", 403);
    // Invitations may be staged before launch. Activation alone grants no business data access.
    const email = String(body.email || "").trim().toLowerCase();
    const role = String(body.role || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !["manager","cashier","auditor","lender"].includes(role)) return fail("invalid_invitation", 400);
    const { data: prior } = await admin.from("business_memberships").select("id,status")
      .eq("business_id", ctx.businessId).ilike("invited_email", email).maybeSingle();
    if (prior && prior.status !== "revoked") return fail("membership_already_exists", 409);
    const { data: invited, error: inviteError } = await admin.auth.admin.inviteUserByEmail(email, {
      data: { swiftslip_business_id: ctx.businessId, swiftslip_role: role },
    });
    if (inviteError || !invited.user) return fail("auth_invitation_failed", 502, inviteError?.message);
    if (prior) {
      const { error } = await admin.from("business_memberships").update({
        user_id: invited.user.id, role, status: "invited", invited_by: user.id, activated_at: null, updated_at: new Date().toISOString(),
      }).eq("id", prior.id);
      if (error) return fail("membership_save_failed", 500);
    } else {
      const { error } = await admin.from("business_memberships").insert({
        business_id: ctx.businessId, user_id: invited.user.id, invited_email: email,
        role, status: "invited", invited_by: user.id,
      });
      if (error) return fail("membership_save_failed", 500);
    }
    await appendEvent(ctx, user, "security", "staff_invited", "membership", invited.user.id, null, "admin", { email, role });
    return json({ ok: true, data: { email, role, status: "invited" } }, 201);
  }

  if (action === "set_staff_status") {
    if (ctx.role !== "owner") return fail("owner_only", 403);
    if (!isUuid(body.membership_id) || !["suspended","revoked","active"].includes(String(body.status))) return fail("invalid_membership_update", 400);
    const { data: member } = await admin.from("business_memberships").select("id,user_id,role,status,activated_at")
      .eq("id", body.membership_id).eq("business_id", ctx.businessId).maybeSingle();
    if (!member) return fail("membership_not_found", 404);
    if (body.status === "active" && (!member.user_id || !member.activated_at)) return fail("invite_must_be_accepted_first", 409);
    const { error } = await admin.from("business_memberships").update({ status: body.status, updated_at: new Date().toISOString() })
      .eq("id", member.id);
    if (error) return fail("membership_update_failed", 500);
    await appendEvent(ctx, user, "security", "staff_status_changed", "membership", member.id, null, "admin", { role: member.role, from: member.status, to: body.status });
    return json({ ok: true, data: { membership_id: member.id, status: body.status } });
  }

  if (action === "list_receipts") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager","cashier","auditor","lender"])) return fail("role_not_permitted", 403);
    let query = admin.from("receipts").select("id,doc_no,kind,customer,items,total,pay_method,details,flagged,verify_code,issued_on,issued_at,created_by,source_channel,record_integrity_status,payment_evidence,server_received_at")
      .eq("trader_id", ctx.businessId).order("issued_at", { ascending: false }).limit(Math.min(Math.max(Number(body.limit) || 50,1),100));
    if (ctx.role === "cashier") query = query.eq("created_by", user.id);
    const { data, error } = await query;
    if (error) return fail("receipt_list_failed", 500);
    return json({ ok: true, data: { receipts: data || [] } });
  }

  if (action === "create_receipt") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager","cashier"])) return fail("role_not_permitted", 403);
    const kind = String(body.kind || "receipt");
    const docNo = String(body.doc_no || "").trim().slice(0,80);
    const items = Array.isArray(body.items) ? body.items.slice(0,100) : [];
    if (!docNo || !["receipt","waybill"].includes(kind) || !items.length) return fail("invalid_receipt", 400);
    const cleanItems: { n: string; q: number; p: number }[] = [];
    let total = 0;
    for (const item of items) {
      const name = String(item?.n || item?.name || "").trim().slice(0,120);
      const q = Number(item?.q ?? item?.quantity ?? 1);
      const p = Number(item?.p ?? item?.unit_price);
      if (!name || !Number.isFinite(q) || q <= 0 || !Number.isFinite(p) || p < 0) return fail("invalid_receipt_item", 400);
      total += q * p; cleanItems.push({ n: name, q, p });
    }
    if (body.total !== undefined && Math.abs(Number(body.total) - total) > 0.01) return fail("receipt_total_mismatch", 400);
    const { data: duplicate } = await admin.from("receipts").select("id,doc_no,total,issued_at")
      .eq("trader_id", ctx.businessId).eq("doc_no", docNo).maybeSingle();
    if (duplicate) return json({ ok: true, data: { receipt: duplicate, duplicate_request: true } });
    const now = new Date();
    const verifyCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 100000).padStart(5,"0");
    const { data: receipt, error } = await admin.from("receipts").insert({
      trader_id: ctx.businessId, created_by: user.id, source_channel: "touch",
      record_integrity_status: "server_received", payment_evidence: "staff_reported", server_received_at: now.toISOString(),
      doc_no: docNo, kind, customer: String(body.customer || "").trim().slice(0,120) || null,
      items: cleanItems, total, pay_method: String(body.pay_method || "").slice(0,40) || null,
      details: body.details && typeof body.details === "object" ? body.details : {},
      used_pro: false, verify_code: verifyCode, issued_on: now.toISOString().slice(0,10), issued_at: now.toISOString(),
    }).select("id,doc_no,kind,customer,items,total,pay_method,details,flagged,verify_code,issued_on,issued_at,created_by,record_integrity_status,payment_evidence").single();
    if (error || !receipt) return fail("receipt_create_failed", 500);
    return json({ ok: true, data: { receipt, duplicate_request: false } }, 201);
  }

  if (action === "request_approval") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager","cashier"])) return fail("role_not_permitted", 403);
    const type = String(body.request_type || "");
    const reason = String(body.reason || "").trim();
    const supported = ["refund","void","price_override","receipt_correction","expense","inventory_adjustment"];
    const value = body.amount === undefined || body.amount === null ? null : amount(body.amount);
    if (!supported.includes(type) || reason.length < 3 || reason.length > 1000 || (body.amount != null && value === null)) return fail("invalid_approval_request", 400);
    if (body.receipt_id != null && !isUuid(body.receipt_id)) return fail("invalid_receipt_id", 400);
    if (body.receipt_id) {
      const { data: receipt } = await admin.from("receipts").select("id").eq("id",body.receipt_id).eq("trader_id",ctx.businessId).maybeSingle();
      if (!receipt) return fail("receipt_not_found",404);
    }
    const { data: request, error } = await admin.from("approval_requests").insert({
      business_id:ctx.businessId,request_type:type,requested_by:user.id,receipt_id:body.receipt_id || null,
      amount:value,reason,request_data:body.request_data && typeof body.request_data === "object" ? body.request_data : {},
    }).select("id,status,request_type,created_at").single();
    if (error || !request) return fail("approval_request_failed",500);
    await appendEvent(ctx,user,"financial","approval_requested","approval_request",request.id,value,"admin",{request_type:type,receipt_id:body.receipt_id || null});
    return json({ok:true,data:{request}},201);
  }

  if (action === "decide_approval") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager"])) return fail("role_not_permitted",403);
    if (!isUuid(body.request_id) || !["approved","rejected"].includes(String(body.decision))) return fail("invalid_approval_decision",400);
    const {data: request}=await admin.from("approval_requests").select("*").eq("id",body.request_id).eq("business_id",ctx.businessId).eq("status","pending").maybeSingle();
    if (!request) return fail("approval_not_pending",404);
    if (request.requested_by===user.id) return fail("maker_cannot_approve_own_request",403);
    const {data,error}=await admin.from("approval_requests").update({
      status:body.decision,decided_by:user.id,decided_at:new Date().toISOString(),
      decision_note:String(body.decision_note||"").trim().slice(0,1000)||null,
    }).eq("id",request.id).eq("status","pending").select("id,status,decided_by,decided_at").maybeSingle();
    if(error||!data) return fail("approval_decision_failed",409);
    await appendEvent(ctx,user,"financial","approval_"+body.decision,"approval_request",request.id,request.amount,"admin",{request_type:request.request_type,requested_by:request.requested_by});
    return json({ok:true,data:{request:data}});
  }

  if (action === "submit_reconciliation") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager"])) return fail("role_not_permitted",403);
    const start=String(body.period_start||""), end=String(body.period_end||"");
    if(!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||end<start) return fail("invalid_reconciliation_period",400);
    const fields=["expected_cash","counted_cash","expected_transfer","counted_transfer","expected_card","counted_card"];
    const values:Record<string,number>={};
    for(const f of fields){const n=amount(body[f]);if(n===null)return fail("invalid_reconciliation_amount",400);values[f]=n;}
    const {data,error}=await admin.from("cash_reconciliations").insert({
      business_id:ctx.businessId,period_start:start,period_end:end,submitted_by:user.id,...values,
      notes:String(body.notes||"").trim().slice(0,2000)||null,
    }).select("id,status,period_start,period_end,created_at").single();
    if(error||!data)return fail("reconciliation_submit_failed",409);
    const variance=(values.counted_cash-values.expected_cash)+(values.counted_transfer-values.expected_transfer)+(values.counted_card-values.expected_card);
    await appendEvent(ctx,user,"financial","reconciliation_submitted","cash_reconciliation",data.id,variance,"admin",{...values,period_start:start,period_end:end});
    return json({ok:true,data:{reconciliation:data,variance}},201);
  }

  if (action === "review_reconciliation") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager"])) return fail("role_not_permitted",403);
    if(!isUuid(body.reconciliation_id)||!["reviewed","disputed"].includes(String(body.decision)))return fail("invalid_reconciliation_review",400);
    const {data: prior}=await admin.from("cash_reconciliations").select("*").eq("id",body.reconciliation_id).eq("business_id",ctx.businessId).eq("status","submitted").maybeSingle();
    if(!prior)return fail("reconciliation_not_submitted",404);
    if(prior.submitted_by===user.id)return fail("maker_cannot_review_own_reconciliation",403);
    const {data,error}=await admin.from("cash_reconciliations").update({
      status:body.decision,reviewed_by:user.id,reviewed_at:new Date().toISOString(),
      review_note:String(body.review_note||"").trim().slice(0,2000)||null,
    }).eq("id",prior.id).eq("status","submitted").select("id,status,reviewed_by,reviewed_at").maybeSingle();
    if(error||!data)return fail("reconciliation_review_failed",409);
    await appendEvent(ctx,user,"financial","reconciliation_"+body.decision,"cash_reconciliation",prior.id,null,"admin",{submitted_by:prior.submitted_by});
    return json({ok:true,data:{reconciliation:data}});
  }

  if (action === "list_approvals") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager","cashier","auditor"])) return fail("role_not_permitted",403);
    let query=admin.from("approval_requests").select("id,request_type,requested_by,decided_by,status,receipt_id,amount,reason,request_data,decision_note,created_at,decided_at")
      .eq("business_id",ctx.businessId).order("created_at",{ascending:false}).limit(Math.min(Math.max(Number(body.limit)||50,1),100));
    if(ctx.role==="cashier") query=query.eq("requested_by",user.id);
    const {data,error}=await query;
    if(error)return fail("approval_list_failed",500);
    return json({ok:true,data:{approvals:data||[]}});
  }

  if (action === "list_reconciliations") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager","auditor","lender"])) return fail("role_not_permitted",403);
    const {data,error}=await admin.from("cash_reconciliations")
      .select("id,period_start,period_end,submitted_by,reviewed_by,status,expected_cash,counted_cash,expected_transfer,counted_transfer,expected_card,counted_card,notes,review_note,created_at,reviewed_at")
      .eq("business_id",ctx.businessId).order("period_start",{ascending:false}).limit(Math.min(Math.max(Number(body.limit)||50,1),100));
    if(error)return fail("reconciliation_list_failed",500);
    return json({ok:true,data:{reconciliations:data||[]}});
  }

  if (action === "list_events") {
    if (!requireStaffEnabled(ctx) || !requireRole(ctx, ["owner","manager","cashier","auditor","lender"])) return fail("role_not_permitted",403);
    let query=admin.from("business_events").select("id,sequence,actor_user_id,family,action,entity_type,entity_id,amount,currency,source,details,occurred_at,previous_hash,event_hash")
      .eq("business_id",ctx.businessId).order("sequence",{ascending:false}).limit(Math.min(Math.max(Number(body.limit)||100,1),250));
    if(ctx.role==="cashier") query=query.eq("actor_user_id",user.id);
    const {data,error}=await query;
    if(error)return fail("event_list_failed",500);
    return json({ok:true,data:{events:data||[]}});
  }

  return fail("unknown_action",404);
});
