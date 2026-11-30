import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { lookupGift, nextPrice, safeUrl, type GiftPrice } from "@/lib/gifts";

// Gift ideas in the Kids' birthdays space.
//   GET  ?action=lookup&url=…&id=…  read a pasted product link: name, store, price (signed in)
//   POST {action:"check", ids?:[…]}  re-check prices for the signed-in user's gifts now
//   GET  ?action=cron                 daily price check for everyone (Vercel cron, see vercel.json)
// Price results live in dashboard_docs kind "giftprices" (one doc per gift id). Only this server writes them;
// the gift list itself stays on the project doc that the page already syncs.

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TABLE = "dashboard_docs";
const ID_RE = /^gf-[a-z0-9-]{3,60}$/;

type Gift = { id: string; url?: string; bought?: boolean };
type Job = { owner: string; id: string; url: string };

async function owner() {
  const session = await getServerSession(authOptions);
  return session?.user?.email?.toLowerCase() || null;
}

const dayInChicago = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

async function giftJobs(only?: string): Promise<Job[]> {
  const db = supabaseAdmin();
  if (!db) return [];
  let q = db.from(TABLE).select("owner,id,data").eq("kind", "projects");
  if (only) q = q.eq("owner", only);
  const { data, error } = await q;
  if (error) {
    console.error("gifts read", error);
    return [];
  }
  const jobs: Job[] = [];
  (data || []).forEach((row) => {
    const d = row.data as { gifts?: Gift[]; status?: string } | null;
    if (!d || !Array.isArray(d.gifts) || d.status === "done" || d.status === "archived") return;
    d.gifts.forEach((g) => {
      if (g && ID_RE.test(String(g.id)) && g.url && !g.bought && safeUrl(g.url)) jobs.push({ owner: row.owner, id: g.id, url: g.url });
    });
  });
  return jobs;
}

async function priorPrices(ownerEmail: string, ids: string[]): Promise<Record<string, GiftPrice>> {
  const db = supabaseAdmin();
  const out: Record<string, GiftPrice> = {};
  if (!db || !ids.length) return out;
  const { data } = await db.from(TABLE).select("id,data").eq("owner", ownerEmail).eq("kind", "giftprices").in("id", ids);
  (data || []).forEach((r) => (out[r.id] = r.data as GiftPrice));
  return out;
}

async function savePrice(ownerEmail: string, id: string, price: GiftPrice) {
  const db = supabaseAdmin();
  if (!db) return;
  const { error } = await db
    .from(TABLE)
    .upsert({ owner: ownerEmail, kind: "giftprices", id, data: price, updated_at: new Date().toISOString() }, { onConflict: "owner,kind,id" });
  if (error) console.error("gift price write", error);
}

// Checks a list of gifts a few at a time and stops before the function's time runs out.
async function runChecks(jobs: Job[], budgetMs: number): Promise<{ checked: number; prices: Record<string, GiftPrice> }> {
  const start = Date.now();
  const day = dayInChicago();
  const byOwner = new Map<string, Job[]>();
  jobs.forEach((j) => byOwner.set(j.owner, [...(byOwner.get(j.owner) || []), j]));
  const prices: Record<string, GiftPrice> = {};
  let checked = 0;
  for (const [who, list] of byOwner) {
    const prev = await priorPrices(who, list.map((j) => j.id));
    for (let i = 0; i < list.length; i += 4) {
      if (Date.now() - start > budgetMs) return { checked, prices };
      await Promise.all(
        list.slice(i, i + 4).map(async (j) => {
          const got = await lookupGift(j.url);
          const next = nextPrice(prev[j.id] || null, got, day);
          await savePrice(who, j.id, next);
          prices[j.id] = next;
          checked++;
        })
      );
    }
  }
  return { checked, prices };
}

function cronAllowed(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (secret) return request.headers.get("authorization") === `Bearer ${secret}`;
  return (request.headers.get("user-agent") || "").startsWith("vercel-cron/");
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const action = url.searchParams.get("action");
  if (!supabaseAdmin()) return Response.json({ error: "not_configured" }, { status: 503 });

  if (action === "cron") {
    if (!cronAllowed(request)) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const jobs = await giftJobs();
    const { checked } = await runChecks(jobs, 50_000);
    return Response.json({ ok: true, gifts: jobs.length, checked });
  }

  const email = await owner();
  if (!email) return Response.json({ error: "Unauthorized" }, { status: 401 });

  if (action === "lookup") {
    const link = url.searchParams.get("url") || "";
    if (!safeUrl(link)) return Response.json({ error: "bad_url" }, { status: 400 });
    const got = await lookupGift(link);
    const id = url.searchParams.get("id") || "";
    let price: GiftPrice | null = null;
    if (ID_RE.test(id)) {
      const prev = (await priorPrices(email, [id]))[id] || null;
      price = nextPrice(prev, got, dayInChicago());
      await savePrice(email, id, price);
    }
    return Response.json({ lookup: got, price });
  }

  return Response.json({ error: "bad_request" }, { status: 400 });
}

export async function POST(request: Request) {
  const email = await owner();
  if (!email) return Response.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin()) return Response.json({ error: "not_configured" }, { status: 503 });
  let body: { action?: string; ids?: string[] };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  if (body.action !== "check") return Response.json({ error: "bad_request" }, { status: 400 });
  const want = Array.isArray(body.ids) ? new Set(body.ids.filter((i) => ID_RE.test(String(i)))) : null;
  const jobs = (await giftJobs(email)).filter((j) => !want || want.has(j.id)).slice(0, 40);
  const { checked, prices } = await runChecks(jobs, 45_000);
  return Response.json({ ok: true, checked, total: jobs.length, prices });
}
