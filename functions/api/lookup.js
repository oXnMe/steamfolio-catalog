import { jsonResponse } from "../_lib/auth.js";

const UA = "SteamFolio-Catalog/1.1 (https://db.pixsky.net)";

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const status = res.status;
    if (!res.ok) {
      return { ok: false, status, data: null };
    }
    const data = await res.json();
    return { ok: true, status, data };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      timeout: err?.name === "AbortError",
      error: err?.message || "request failed",
      data: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function splitPipe(val) {
  if (!val || typeof val !== "string") return [];
  const seen = new Set();
  const out = [];
  for (const part of val.split("|")) {
    const s = part.trim();
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase());
      out.push(s);
    }
  }
  return out;
}

async function queryWikidata(appid) {
  const sparql = `SELECT ?item
    (GROUP_CONCAT(DISTINCT ?seriesZh; separator="|") AS ?seriesZhs)
    (GROUP_CONCAT(DISTINCT ?seriesEn; separator="|") AS ?seriesEns)
    (GROUP_CONCAT(DISTINCT ?franZh; separator="|") AS ?franZhs)
    (GROUP_CONCAT(DISTINCT ?franEn; separator="|") AS ?franEns)
    (GROUP_CONCAT(DISTINCT ?genreEn; separator="|") AS ?genreEns)
    (GROUP_CONCAT(DISTINCT ?modeEn; separator="|") AS ?modeEns)
    WHERE {
      ?item wdt:P1733 "${appid}" .
      OPTIONAL { ?item wdt:P179 ?s .
        OPTIONAL { ?s rdfs:label ?seriesZh . FILTER(LANG(?seriesZh) IN ("zh","zh-hans","zh-cn")) }
        OPTIONAL { ?s rdfs:label ?seriesEn . FILTER(LANG(?seriesEn) = "en") } }
      OPTIONAL { ?item wdt:P8345 ?f .
        OPTIONAL { ?f rdfs:label ?franZh . FILTER(LANG(?franZh) IN ("zh","zh-hans","zh-cn")) }
        OPTIONAL { ?f rdfs:label ?franEn . FILTER(LANG(?franEn) = "en") } }
      OPTIONAL { ?item wdt:P136 ?g . ?g rdfs:label ?genreEn . FILTER(LANG(?genreEn) = "en") }
      OPTIONAL { ?item wdt:P404 ?m . ?m rdfs:label ?modeEn . FILTER(LANG(?modeEn) = "en") }
    } GROUP BY ?item LIMIT 3`;

  const res = await fetchJsonWithTimeout(
    "https://query.wikidata.org/sparql",
    {
      method: "POST",
      headers: {
        Accept: "application/sparql-results+json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": UA,
      },
      body: new URLSearchParams({ query: sparql }).toString(),
    },
    5000
  );

  if (!res.ok) {
    return {
      status: res.timeout ? "timeout" : "error",
      http_status: res.status,
      data: null,
    };
  }

  const bindings = res.data?.results?.bindings || [];
  if (!bindings.length) {
    return { status: "not_found", http_status: 200, data: null };
  }

  const qids = [];
  const seriesZh = [];
  const seriesEn = [];
  const franchisesZh = [];
  const franchisesEn = [];
  const genres = [];
  const modes = [];

  const pushAll = (target, list) => {
    for (const x of list) {
      if (!target.some((t) => t.toLowerCase() === x.toLowerCase())) {
        target.push(x);
      }
    }
  };

  for (const row of bindings) {
    const uri = row.item?.value || "";
    const m = uri.match(/\/(Q\d+)$/);
    if (m && !qids.includes(m[1])) qids.push(m[1]);
    pushAll(seriesZh, splitPipe(row.seriesZhs?.value));
    pushAll(seriesEn, splitPipe(row.seriesEns?.value));
    pushAll(franchisesZh, splitPipe(row.franZhs?.value));
    pushAll(franchisesEn, splitPipe(row.franEns?.value));
    pushAll(genres, splitPipe(row.genreEns?.value));
    pushAll(modes, splitPipe(row.modeEns?.value));
  }

  const hasEroge = genres.some((g) => /eroge|hentai|adult video game/i.test(g));
  const seriesMerged = [];
  pushAll(seriesMerged, seriesZh);
  pushAll(seriesMerged, seriesEn);
  pushAll(seriesMerged, franchisesZh);
  pushAll(seriesMerged, franchisesEn);

  return {
    status: "ok",
    http_status: 200,
    data: {
      qid: qids[0] || "",
      url: qids[0] ? `https://www.wikidata.org/wiki/${qids[0]}` : "",
      series_zh: seriesZh,
      series_en: seriesEn,
      franchises_zh: franchisesZh,
      franchises_en: franchisesEn,
      series: seriesMerged,
      genres,
      modes,
      has_eroge: hasEroge,
    },
  };
}

const LOOKUP_WINDOW_MS = 10_000;
const LOOKUP_MAX_REQ = 6;
const LOOKUP_MAX_KEYS = 1024;
const lookupBuckets = new Map();

function checkLookupRateLimit(request) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown";
  const now = Date.now();
  const cutoff = now - LOOKUP_WINDOW_MS;

  if (lookupBuckets.size >= LOOKUP_MAX_KEYS) {
    for (const [k, list] of lookupBuckets.entries()) {
      const recent = list.filter((ts) => ts > cutoff);
      if (recent.length === 0) lookupBuckets.delete(k);
      else lookupBuckets.set(k, recent);
    }
    if (lookupBuckets.size >= LOOKUP_MAX_KEYS) {
      lookupBuckets.clear();
    }
  }

  const recent = (lookupBuckets.get(ip) || []).filter((ts) => ts > cutoff);
  if (recent.length >= LOOKUP_MAX_REQ) {
    const retryAfterSec = Math.max(1, Math.ceil((recent[0] + LOOKUP_WINDOW_MS - now) / 1000));
    return retryAfterSec;
  }
  recent.push(now);
  lookupBuckets.set(ip, recent);
  return 0;
}

export async function onRequestGet({ request }) {
  const retryAfter = checkLookupRateLimit(request);
  if (retryAfter > 0) {
    return jsonResponse(
      { error: `查询过于频繁，请 ${retryAfter} 秒后再试` },
      429,
      { "Retry-After": String(retryAfter) }
    );
  }

  const url = new URL(request.url);
  const appidStr = (url.searchParams.get("appid") || "").trim();
  if (!/^\d{1,10}$/.test(appidStr)) {
    return jsonResponse({ error: "请输入有效的纯数字 Steam AppID" }, 400);
  }
  const appid = Number(appidStr);

  const [steamZhRes, steamEnRes, wikidataRes, vndbRes] = await Promise.all([
    fetchJsonWithTimeout(
      `https://store.steampowered.com/api/appdetails?appids=${appid}&l=schinese`,
      { headers: { "User-Agent": UA } },
      4500
    ),
    fetchJsonWithTimeout(
      `https://store.steampowered.com/api/appdetails?appids=${appid}&l=english&filters=basic`,
      { headers: { "User-Agent": UA } },
      3500
    ),
    queryWikidata(appid),
    fetchJsonWithTimeout(
      "https://api.vndb.org/kana/release",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": UA,
        },
        body: JSON.stringify({
          filters: ["extlink", "=", ["steam", appid]],
          fields:
            "id,title,minage,vns{id,title,alttitle,developers{name,original}},producers{name,original,developer,publisher}",
          results: 3,
        }),
      },
      3500
    ),
  ]);

  let steam = null;
  const zhNode = steamZhRes.ok ? steamZhRes.data?.[appidStr] : null;
  const enNode = steamEnRes.ok ? steamEnRes.data?.[appidStr] : null;
  if (zhNode?.success && zhNode.data) {
    const d = zhNode.data;
    const enName = enNode?.success && enNode.data?.name ? enNode.data.name : d.name || "";
    const descIds = Array.isArray(d.content_descriptors?.ids) ? d.content_descriptors.ids : [];
    steam = {
      app_id: appid,
      name: d.name || "",
      english_name: enName,
      header_image:
        d.header_image ||
        `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg`,
      developers: Array.isArray(d.developers) ? d.developers : [],
      publishers: Array.isArray(d.publishers) ? d.publishers : [],
      genres: Array.isArray(d.genres) ? d.genres.map((g) => g.description).filter(Boolean) : [],
      type: d.type || "game",
      release_date: d.release_date?.date || "",
      content_descriptor_ids: descIds,
      has_adult_only_descriptor: descIds.includes(3),
      has_sexual_descriptor: descIds.includes(1) || descIds.includes(4),
    };
  }

  let vndb = null;
  if (vndbRes.ok && Array.isArray(vndbRes.data?.results) && vndbRes.data.results.length > 0) {
    const rel = vndbRes.data.results[0];
    const vn = Array.isArray(rel.vns) && rel.vns.length > 0 ? rel.vns[0] : null;
    const devs = [];
    if (vn && Array.isArray(vn.developers)) {
      for (const d of vn.developers) {
        if (d.name && !devs.includes(d.name)) devs.push(d.name);
      }
    }
    if (Array.isArray(rel.producers)) {
      for (const p of rel.producers) {
        if (p.developer && p.name && !devs.includes(p.name)) devs.push(p.name);
      }
    }
    vndb = {
      vn_id: vn?.id || "",
      url: vn?.id ? `https://vndb.org/${vn.id}` : "",
      title: vn?.title || rel.title || "",
      alttitle: vn?.alttitle || "",
      developers: devs,
      minage: rel.minage ?? null,
    };
  }

  if (!steam && !vndb && !wikidataRes.data) {
    return jsonResponse({ error: `未找到 AppID ${appid} 的 Steam、Wikidata 或 VNDB 资料` }, 404);
  }

  return jsonResponse({
    app_id: appid,
    steam,
    wikidata: wikidataRes,
    vndb: {
      status: vndb ? "ok" : vndbRes.ok ? "not_found" : vndbRes.timeout ? "timeout" : "error",
      data: vndb,
    },
    pcgamingwiki_url: `https://www.pcgamingwiki.com/api/appid.php?appid=${appid}`,
  });
}
