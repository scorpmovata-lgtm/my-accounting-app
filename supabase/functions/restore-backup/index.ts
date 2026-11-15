// supabase/functions/restore-backup/index.ts
// بازیابی داده‌ها از فایل بک‌آپ JSON — نسخه ۳.۸
// ============================================================
// POST /restore-backup
//   - با JWT کاربر (فقط ادمین) → بدنه = کل فایل بک‌آپ JSON
//
// دو فرمت پشتیبانی می‌شود:
//   ۱) فرمت خام (خروجی backup-email / cron):
//      کلیدها: user_profiles, counterparties, transactions, categories,
//              transaction_comments, counterparty_access, audit_logs, telegram_links
//      ردیف‌ها snake_case → مستقیم upsert می‌شوند
//   ۲) فرمت اپ (خروجی «دانلود بک‌آپ JSON» پنل مدیریت):
//      کلیدها: users, counterparties, transactions, categories, comments,
//              grants, auditLogs
//      ردیف‌ها camelCase → به ستون‌های دیتابیس نگاشت معکوس می‌شوند
//
// رفتار بازیابی: «ادغام» (upsert بر اساس id) — ردیف‌های موجود به‌روزرسانی و
// ردیف‌های حذف‌شده بازمی‌گردند؛ داده‌های جدیدترِ بعد از بک‌آپ حذف نمی‌شوند.
//
// محدودیت‌ها: کاربرانِ حذف‌شده از auth.users بازسازی نمی‌شوند (فقط داده‌های
// جداول عمومی بازیابی می‌شوند). ردیف‌هایی که به کاربر ناموجود ارجاع دارند
// رد می‌شوند و در پاسخ گزارش می‌شوند.
//
// Deploy: supabase functions deploy restore-backup

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// نگاشت معکوس فرمت اپ (camelCase) → ستون‌های دیتابیس (snake_case)
// ---------------------------------------------------------------------------

function mapUserRow(u: Record<string, any>) {
  return {
    id: u.id,
    username: u.username,
    display_name: u.displayName,
    role: u.role,
    scope: u.scope ?? null,
    linked_counterparty_id: u.linkedCounterpartyId ?? null,
    is_active: u.isActive !== false,
  };
}

function mapCounterpartyRow(c: Record<string, any>) {
  return {
    id: c.id,
    display_name: c.displayName,
    notes: c.notes ?? null,
    linked_user_id: c.linkedUserId ?? null,
    linked_username: c.linkedUsername ?? null,
    is_shared: c.isShared !== false,
    owner_user_id: c.ownerUserId ?? null,
    created_by: c.createdBy ?? null,
    created_at: c.createdAt ?? undefined,
    archived_at: c.archivedAt ?? null,
  };
}

function mapTransactionRow(t: Record<string, any>) {
  return {
    id: t.id,
    user_id: t.userId,
    counterparty_id: t.counterpartyId,
    kind: t.kind,
    amount: Math.floor(Number(t.amount) || 0),
    currency: t.currency || "IRT",
    effective_at: t.effectiveAt,
    created_at: t.createdAt ?? undefined,
    created_by: t.createdBy ?? null,
    description: t.description ?? null,
    category_id: t.categoryId ?? null,
    status: t.status || "POSTED",
    idempotency_key: t.idempotencyKey,
  };
}

function mapCategoryRow(c: Record<string, any>) {
  return {
    id: c.id,
    user_id: c.userId,
    name: c.name,
    created_at: c.createdAt ?? undefined,
    counterparty_id: c.counterpartyId ?? null,
  };
}

function mapCommentRow(c: Record<string, any>) {
  return {
    id: c.id,
    transaction_id: c.transactionId,
    author_id: c.authorId,
    author_name: c.authorName ?? null,
    body: c.body,
    created_at: c.createdAt ?? undefined,
  };
}

function mapGrantRow(g: Record<string, any>) {
  return {
    id: g.id,
    user_id: g.userId,
    counterparty_id: g.counterpartyId,
    granted_by: g.grantedBy ?? null,
    created_at: g.createdAt ?? undefined,
  };
}

function mapAuditRow(a: Record<string, any>) {
  return {
    id: a.id,
    actor_id: a.actorId ?? null,
    actor_name: a.actorName ?? null,
    action: a.action,
    entity_type: a.entityType ?? null,
    entity_id: a.entityId ?? null,
    result: a.result || "success",
    details: a.details ?? null,
    created_at: a.createdAt ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// upsert با بازگشت به تک‌ردیفی در صورت خطای دسته‌ای (مثلاً FK ناموجود)
// ---------------------------------------------------------------------------

async function upsertTable(
  admin: ReturnType<typeof createClient>,
  table: string,
  rows: Record<string, any>[],
  restored: Record<string, number>,
  errors: Record<string, string[]>
): Promise<void> {
  if (!rows.length) {
    restored[table] = 0;
    return;
  }
  let ok = 0;
  const failed: Record<string, any>[] = [];

  const chunkSize = 400;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const { error } = await admin.from(table).upsert(chunk, { onConflict: "id" });
    if (error) failed.push(...chunk);
    else ok += chunk.length;
  }

  // ردیف‌های مردود را تک‌به‌تک دوباره تلاش می‌کنیم تا حداکثر داده بازیابی شود
  for (const row of failed) {
    const { error } = await admin.from(table).upsert([row], { onConflict: "id" });
    if (error) {
      if (!errors[table]) errors[table] = [];
      const msg = error.message + (row?.id ? " (id=" + row.id + ")" : "");
      if (errors[table].length < 5) errors[table].push(msg);
    } else {
      ok++;
    }
  }

  restored[table] = ok;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST")
    return json({ error: "متد پشتیبانی نمی‌شود — فقط POST" }, 405);

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");
    if (!SUPABASE_URL || !SERVICE_ROLE_KEY || !ANON_KEY) {
      return json({ error: "متغیرهای Supabase تنظیم نشده" }, 500);
    }

    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer "))
      return json({ error: "احراز هویت نشده" }, 401);

    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "احراز هویت نشده" }, 401);

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
    const { data: prof } = await admin
      .from("user_profiles")
      .select("role, is_active, display_name")
      .eq("id", user.id)
      .maybeSingle();
    if (!prof || prof.role !== "admin" || prof.is_active === false) {
      return json({ error: "فقط ادمین می‌تواند بازیابی انجام دهد" }, 403);
    }

    const backup = await req.json();
    if (!isObj(backup)) return json({ error: "فایل بک‌آپ نامعتبر است" }, 400);

    // ---------------------------------------------------------------
    // تشخیص فرمت و ساخت payload جداول
    // ---------------------------------------------------------------
    const restored: Record<string, number> = {};
    const errors: Record<string, string[]> = {};

    const isRaw = Array.isArray(backup.user_profiles);

    let tables: Record<string, Record<string, any>[]> = {};

    if (isRaw) {
      // فرمت خام (backup-email / cron)
      tables = {
        user_profiles: (backup.user_profiles ?? []) as Record<string, any>[],
        counterparties: (backup.counterparties ?? []) as Record<string, any>[],
        transactions: (backup.transactions ?? []) as Record<string, any>[],
        categories: (backup.categories ?? []) as Record<string, any>[],
        transaction_comments: (backup.transaction_comments ?? []) as Record<string, any>[],
        counterparty_access: (backup.counterparty_access ?? []) as Record<string, any>[],
        telegram_links: (backup.telegram_links ?? []) as Record<string, any>[],
        audit_logs: (backup.audit_logs ?? []) as Record<string, any>[],
      };
    } else if (
      Array.isArray(backup.users) &&
      Array.isArray(backup.counterparties) &&
      Array.isArray(backup.transactions)
    ) {
      // فرمت اپ (دانلود بک‌آپ JSON پنل مدیریت)
      tables = {
        user_profiles: ((backup.users ?? []) as Record<string, any>[]).map(mapUserRow),
        counterparties: ((backup.counterparties ?? []) as Record<string, any>[]).map(mapCounterpartyRow),
        transactions: ((backup.transactions ?? []) as Record<string, any>[]).map(mapTransactionRow),
        categories: ((backup.categories ?? []) as Record<string, any>[]).map(mapCategoryRow),
        transaction_comments: ((backup.comments ?? []) as Record<string, any>[]).map(mapCommentRow),
        counterparty_access: ((backup.grants ?? []) as Record<string, any>[]).map(mapGrantRow),
        audit_logs: ((backup.auditLogs ?? []) as Record<string, any>[]).map(mapAuditRow),
        telegram_links: [],
      };
    } else {
      return json(
        { error: "ساختار فایل بک‌آپ شناخته نشد — فایل خروجی همین سامانه را انتخاب کنید" },
        400
      );
    }

    // ---------------------------------------------------------------
    // upsert به ترتیب وابستگی FK
    // ---------------------------------------------------------------
    const order = [
      "user_profiles",
      "counterparties",
      "transactions",
      "categories",
      "transaction_comments",
      "counterparty_access",
      "telegram_links",
      "audit_logs",
    ];
    for (const t of order) {
      await upsertTable(admin, t, tables[t] ?? [], restored, errors);
    }

    // گزارش ممیزی
    const totalRestored = Object.values(restored).reduce((a, b) => a + b, 0);
    const errCount = Object.values(errors).reduce((a, b) => a + b.length, 0);
    await admin.from("audit_logs").insert({
      actor_id: user.id,
      actor_name: prof.display_name || "ادمین",
      action: "RESTORE_BACKUP",
      entity_type: "Backup",
      entity_id: backup?.meta?.version ? "v" + backup.meta.version : "backup",
      result: errCount > 0 ? "failure" : "success",
      details:
        "بازیابی بک‌آپ — " +
        totalRestored +
        " ردیف بازگردانده شد" +
        (errCount > 0 ? " — " + errCount + " ردیف ناموفق" : ""),
    });

    return json({
      ok: true,
      format: isRaw ? "raw" : "app",
      restored,
      errors,
      message:
        errCount > 0
          ? "بازیابی انجام شد اما " + errCount + " ردیف ناموفق بود (معمولاً به‌خاطر کاربرِ حذف‌شده از auth)"
          : "بازیابی کامل انجام شد",
    });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
