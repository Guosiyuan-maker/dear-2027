// Deno Deploy + Deno KV Backend for Dear 2027 (「冇」的新年祝福)
// Serves both static index.html AND full CORS-enabled API (/api/visit, /api/checkin, /api/admin, /api/wishes)

const kv = await Deno.openKv();
const ADMIN_KEY = Deno.env.get("ADMIN_KEY") || "2027";
const INDEX_BYTES = await Deno.readFile(new URL("./index.html", import.meta.url));

const CORS_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store, no-cache, must-revalidate",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function cleanText(val: unknown, maxLen: number): string {
  return String(val || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxLen);
}

interface CheckinRecord {
  id: string;
  nickname: string;
  wish: string;
  note: string;
  device: "mobile" | "desktop";
  visitorId: string;
  time: number;
}

async function listAllRecords(): Promise<CheckinRecord[]> {
  const out: CheckinRecord[] = [];
  for await (const entry of kv.list<CheckinRecord>({ prefix: ["records"] }, { limit: 1500 })) {
    if (entry.value) out.push(entry.value);
  }
  return out;
}

async function readLikesMap(): Promise<Record<string, number>> {
  const map: Record<string, number> = {};
  for await (const entry of kv.list<Deno.KvU64>({ prefix: ["wish_likes"] }, { limit: 1000 })) {
    const id = String(entry.key[1] || "");
    if (id && entry.value !== null && entry.value !== undefined) {
      map[id] = Number(entry.value.value ?? entry.value);
    }
  }
  return map;
}

Deno.serve(async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const p = url.pathname;

  if (request.method === "OPTIONS" && p.startsWith("/api/")) {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // 1. Silent PV counter
  if (p === "/api/visit") {
    if (request.method !== "POST") return json({ ok: false, error: "Method Not Allowed" }, 405);
    await kv.atomic().sum(["pv"], 1n).commit();
    const cur = await kv.get<Deno.KvU64>(["pv"]);
    return json({ ok: true, pv: Number(cur.value?.value ?? 1) });
  }

  // 2. Friend check-in (nickname + optional 2027 wish + optional private note to 「冇」)
  if (p === "/api/checkin") {
    if (request.method !== "POST") return json({ ok: false, error: "Method Not Allowed" }, 405);
    const body = await request.json().catch(() => ({}));
    const nickname = cleanText(body.nickname, 16);
    if (!nickname) return json({ ok: false, error: "请输入昵称" }, 400);

    let wish = cleanText(body.wish, 40);
    let note = cleanText(body.note, 120);
    if (!wish && !note && body.content) {
      if (body.kind === "wish") wish = cleanText(body.content, 40);
      else if (body.kind === "note") note = cleanText(body.content, 120);
    }

    const now = Date.now();
    const id = `${now}_${Math.random().toString(36).slice(2, 7)}`;
    const revTs = String(9999999999999 - now).padStart(13, "0");
    const rec: CheckinRecord = {
      id,
      nickname,
      wish,
      note,
      device: body.device === "mobile" ? "mobile" : "desktop",
      visitorId: cleanText(body.visitorId, 40) || `v_${now}`,
      time: now,
    };

    await kv.set(["records", revTs, id], rec);
    await kv.set(["record_idx", id], ["records", revTs, id]);
    return json({ ok: true, id });
  }

  // 3. Strictly anonymized public wish-star pool (ZERO nicknames, notes, PV, or visitorIds!)
  if (p === "/api/wishes") {
    if (request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || "").trim().slice(0, 64);
      if (!id) return json({ ok: false, error: "missing id" }, 400);
      await kv.atomic().sum(["wish_likes", id], 1n).commit();
      const cur = await kv.get<Deno.KvU64>(["wish_likes", id]);
      return json({ ok: true, id, likes: Number(cur.value?.value ?? 1) });
    }

    const [records, likesMap] = await Promise.all([listAllRecords(), readLikesMap()]);
    const seen = new Set<string>();
    const wishes: Array<{ id: string; wish: string; likes: number }> = [];
    for (const r of records) {
      const w = String(r.wish || "").trim();
      if (!w || w.length < 2 || seen.has(w)) continue;
      seen.add(w);
      const safeId = `w_${String(r.id).slice(-12)}`;
      wishes.push({ id: safeId, wish: w.slice(0, 40), likes: likesMap[safeId] || 0 });
      if (wishes.length >= 60) break;
    }
    return json({ ok: true, wishes, likesMap });
  }

  // 4. Private Admin Dashboard (?admin=2027)
  if (p === "/api/admin") {
    let providedKey = url.searchParams.get("key") || request.headers.get("x-admin-key") || "";
    let body: Record<string, unknown> | null = null;
    if (request.method === "POST") {
      body = await request.json().catch(() => ({}));
      if (!providedKey && body?.key) providedKey = String(body.key);
    }
    if (String(providedKey) !== ADMIN_KEY) {
      return json({ ok: false, error: "口令不正确" }, 401);
    }

    if (request.method === "POST" && body?.action === "delete" && body?.id) {
      const delId = String(body.id);
      const idxEntry = await kv.get<string[]>(["record_idx", delId]);
      if (idxEntry.value) {
        await kv.delete(idxEntry.value);
        await kv.delete(["record_idx", delId]);
      } else {
        for await (const e of kv.list<CheckinRecord>({ prefix: ["records"] })) {
          if (e.value?.id === delId) { await kv.delete(e.key); break; }
        }
      }
      return json({ ok: true, deleted: delId });
    }

    const [pvEntry, records] = await Promise.all([
      kv.get<Deno.KvU64>(["pv"]),
      listAllRecords(),
    ]);
    const pv = Number(pvEntry.value?.value ?? 0);
    const uniqueSet = new Set<string>();
    let wishCount = 0;
    let noteCount = 0;
    for (const r of records) {
      uniqueSet.add(r.visitorId || r.nickname);
      if (r.wish) wishCount++;
      if (r.note) noteCount++;
    }
    return json({
      ok: true,
      kvBound: true,
      stats: { pv, totalCheckins: records.length, uniqueVisitors: uniqueSet.size, wishCount, noteCount },
      records,
    });
  }

  // 5. Serve the standalone Dear 2027 webpage on /, /index.html, /dear-2027.html
  if (p === "/" || p === "/index.html" || p === "/dear-2027.html") {
    return new Response(INDEX_BYTES, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  }

  return new Response("Not Found", { status: 404 });
});
