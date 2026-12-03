import { createHash } from "crypto";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { whoIs } from "@/lib/household";

export const dynamic = "force-dynamic";

// Kids' art gallery photos. The page crops and brightens each photo on the phone, then sends two JPEGs:
// a full one (about 1600px) and a thumbnail (about 480px). They live in a private Supabase Storage bucket,
// under a folder named from a hash of the owner's email. The title, date and child live in dashboard_docs
// (kind "art") through /api/store like everything else.
//   POST multipart { id, full, thumb }   save both files
//   GET  ?id=a-xxx&s=t|f                  the image (owner only), cached by the browser
//   DELETE ?id=a-xxx                      remove both files

const BUCKET = "kids-art";
const ID = /^a-[a-z0-9]{6,40}$/;
const MAX_FULL = 3.5 * 1024 * 1024;
const MAX_THUMB = 600 * 1024;

async function context() {
  const session = await getServerSession(authOptions);
  const email = (session?.user?.email || "").trim().toLowerCase();
  if (!email) return { error: Response.json({ error: "Unauthorized" }, { status: 401 }) };
  if (whoIs(email) !== "farah") return { error: Response.json({ error: "Not available" }, { status: 403 }) };
  const db = supabaseAdmin();
  if (!db) return { error: Response.json({ error: "not_configured" }, { status: 503 }) };
  const folder = createHash("sha256").update(email).digest("hex").slice(0, 24);
  return { db, folder };
}

const pathFor = (folder: string, id: string, size: "t" | "f") => `${folder}/${id}${size === "t" ? "-t" : ""}.jpg`;

let bucketReady = false;
async function ensureBucket(db: NonNullable<ReturnType<typeof supabaseAdmin>>) {
  if (bucketReady) return;
  const { data } = await db.storage.getBucket(BUCKET);
  if (!data) {
    const { error } = await db.storage.createBucket(BUCKET, { public: false, fileSizeLimit: "5MB", allowedMimeTypes: ["image/jpeg"] });
    if (error && !/already exists/i.test(error.message)) throw error;
  }
  bucketReady = true;
}

async function jpegFrom(form: FormData, key: string, max: number): Promise<Uint8Array | null> {
  const f = form.get(key);
  if (!f || typeof f === "string") return null;
  if (f.size === 0 || f.size > max) return null;
  const bytes = new Uint8Array(await f.arrayBuffer());
  // JPEG files start with FF D8 FF.
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  return bytes;
}

export async function POST(request: Request) {
  const c = await context();
  if ("error" in c) return c.error;
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: "bad_form" }, { status: 400 });
  }
  const id = String(form.get("id") || "");
  if (!ID.test(id)) return Response.json({ error: "bad_id" }, { status: 400 });
  const full = await jpegFrom(form, "full", MAX_FULL);
  const thumb = await jpegFrom(form, "thumb", MAX_THUMB);
  if (!full || !thumb) return Response.json({ error: "bad_image" }, { status: 400 });
  try {
    await ensureBucket(c.db);
  } catch (e) {
    console.error("art bucket", e);
    return Response.json({ error: "storage_failed" }, { status: 500 });
  }
  for (const [size, bytes] of [["f", full], ["t", thumb]] as const) {
    const { error } = await c.db.storage.from(BUCKET).upload(pathFor(c.folder, id, size), bytes, { contentType: "image/jpeg", upsert: true });
    if (error) {
      console.error("art upload", error);
      return Response.json({ error: "upload_failed" }, { status: 500 });
    }
  }
  return Response.json({ ok: true });
}

export async function GET(request: Request) {
  const c = await context();
  if ("error" in c) return c.error;
  const q = new URL(request.url).searchParams;
  const id = q.get("id") || "";
  if (!ID.test(id)) return Response.json({ error: "bad_id" }, { status: 400 });
  const size = q.get("s") === "f" ? "f" : "t";
  const { data, error } = await c.db.storage.from(BUCKET).download(pathFor(c.folder, id, size));
  if (error || !data) return Response.json({ error: "not_found" }, { status: 404 });
  // Each id is written once, so the browser can keep the picture.
  return new Response(await data.arrayBuffer(), {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=31536000, immutable" },
  });
}

export async function DELETE(request: Request) {
  const c = await context();
  if ("error" in c) return c.error;
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!ID.test(id)) return Response.json({ error: "bad_id" }, { status: 400 });
  const { error } = await c.db.storage.from(BUCKET).remove([pathFor(c.folder, id, "f"), pathFor(c.folder, id, "t")]);
  if (error) {
    console.error("art delete", error);
    return Response.json({ error: "delete_failed" }, { status: 500 });
  }
  return Response.json({ ok: true });
}
