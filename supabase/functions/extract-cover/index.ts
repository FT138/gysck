// 素材库：自动提取封面与互动数据（Supabase Edge Function，独立版 v4）
// 完全不依赖任何外部素材库项目：
//   - 抖音：分享页 _ROUTER_DATA → 官方 aweme/detail API → Browserless 远程浏览器（可选，需配置 BROWSERLESS_API_KEY）
//   - 小红书：笔记页 window.__INITIAL_STATE__
//   - 视频号：channels.weixin.qq.com/finder-preview 匿名接口
//   - 兜底：og:image / twitter:image
// 所有平台提取到的封面统一转存到本项目的 Supabase Storage（covers bucket），
// 返回永久公开链接，避免抖音/视频号临时签名链接过期。
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL =
  (Deno.env.get("SUPABASE_URL") || "https://ufzzeukqpfrnsyfjahth.supabase.co").replace(/\/+$/, "");
const ANON_KEY =
  Deno.env.get("SUPABASE_ANON_KEY") ||
  "sb_publishable_YSu8HYsUqL7u_HVgpQSnww_rVrqt7MU";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const DEFAULT_HEADERS = {
  "User-Agent": MOBILE_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};
const SPH_HOST = "https://channels.weixin.qq.com";
const SPH_FEED_API = SPH_HOST + "/finder-preview/api/feed/get_feed_info";
const SPH_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BROWSERLESS_ENDPOINT = "https://production-ams.browserless.io/chromium/bql";
const BROWSERLESS_TIMEOUT_MS = 40_000;

type Stats = { likes: number; favorites: number; comments: number; shares: number };
type Extracted = { cover: string; coverCandidates?: string[]; title: string; copy_text?: string; copySource?: string; stats: Stats; source: string };

function cleanCopy(v: unknown): string {
  return String(v ?? "").trim().slice(0, 8000);
}

// 优先用抖音官方 AI 章节要点（chapterInfo）拼出完整内容摘要，其次退回视频简介 desc
function buildDouyinCopy(a: Record<string, unknown>): string {
  const ch = (a["chapterInfo"] && typeof a["chapterInfo"] === "object"
    ? a["chapterInfo"] : {}) as Record<string, unknown>;
  const parts: string[] = [];
  const abstract = cleanCopy(ch["chapterAbstract"]) || cleanCopy(a["chapter_abstract"]);
  if (abstract) parts.push(abstract);
  const list = Array.isArray(ch["list"]) ? ch["list"]
    : Array.isArray(a["chapter_list"]) ? (a["chapter_list"] as unknown[]) : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const desc = String(o["desc"] || "").trim();
    const detail = String(o["detail"] || "").trim();
    if (detail) parts.push((desc ? "【" + desc + "】" : "") + detail);
    else if (desc) parts.push(desc);
  }
  const desc = cleanCopy(a["desc"]);
  if (parts.length) {
    const text = parts.join("\n").slice(0, 2600);
    return desc ? text + "\n\n视频简介：" + desc : text;
  }
  return desc;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function clean(u: string): string {
  return u
    .replace(/\\u002F/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .trim();
}

function toNum(raw: unknown): number {
  if (typeof raw === "number" && isFinite(raw)) return Math.round(raw);
  const s = String(raw || "").replace(/,/g, "").trim();
  const m = s.match(/^([\d.]+)\s*(万|亿|千|w|k)?$/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  const unit = (m[2] || "").toLowerCase();
  if (unit === "万" || unit === "w") n *= 10000;
  else if (unit === "亿") n *= 100000000;
  else if (unit === "千" || unit === "k") n *= 1000;
  return Math.round(n);
}

function findFirst(v: unknown, pred: (o: Record<string, unknown>) => boolean, depth = 0): Record<string, unknown> | null {
  if (depth > 15 || v == null || typeof v !== "object") return null;
  if (!Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    if (pred(obj)) return obj;
  }
  for (const child of Array.isArray(v) ? v : Object.values(v)) {
    const f = findFirst(child, pred, depth + 1);
    if (f) return f;
  }
  return null;
}

function hashStr(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// 把任意来源的封面下载并转存到本项目 Supabase Storage，返回永久公开链接
let lastPersistErr = "";
async function persistCoverToStorage(imageUrls: string[], keySeed: string): Promise<string> {
  lastPersistErr = "";
  const candidates = imageUrls.filter((u) => /^https?:\/\//i.test(u));
  for (const candidate of candidates) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const resp = await fetch(candidate, {
        headers: {
          "User-Agent": MOBILE_UA,
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          Referer: "https://www.douyin.com/",
        },
        signal: ctrl.signal,
      });
      const buf = await resp.arrayBuffer();
      clearTimeout(timer);
      if (!resp.ok) { lastPersistErr = "img_http_" + resp.status; continue; }
      if (buf.byteLength < 100 || buf.byteLength > 8388608) { lastPersistErr = "img_size_" + buf.byteLength; continue; }

      // 规范化 MIME：抖音/视频号常返回非标准 image/jpg，Storage 只接受 image/jpeg
      const rawType = (resp.headers.get("content-type") || "image/jpeg").toLowerCase();
      const contentType = rawType.includes("png") ? "image/png" :
        rawType.includes("webp") ? "image/webp" :
        rawType.includes("gif") ? "image/gif" : "image/jpeg";
      const ext = contentType.split("/")[1];
      const path = keySeed + "." + ext;

      const up = await fetch(SUPABASE_URL + "/storage/v1/object/covers/" + path, {
        method: "POST",
        headers: {
          apikey: ANON_KEY,
          Authorization: "Bearer " + ANON_KEY,
          "Content-Type": contentType,
          "x-upsert": "true",
        },
        body: buf,
      });
      if (!up.ok) { lastPersistErr = "upload_http_" + up.status + "_" + (await up.text()).slice(0, 120); continue; }
      lastPersistErr = "";
      return SUPABASE_URL + "/storage/v1/object/public/covers/" + path;
    } catch (e) {
      lastPersistErr = String((e as Error)?.message || e);
    }
  }
  return "";
}

// ---------- 视频号：官方预览页匿名接口 ----------
function sphShortId(url: string): string {
  let m = url.match(/weixin\.qq\.com\/sph\/([A-Za-z0-9_-]+)/i);
  if (m) return m[1];
  m = url.match(/finder-preview\/pages\/sph\?id=([A-Za-z0-9_-]+)/i);
  if (m) return m[1];
  m = url.match(/[?&]id=([A-Za-z0-9_-]+)/i);
  return m ? m[1] : "";
}

async function extractShipinhao(url: string): Promise<Extracted | null> {
  const id = sphShortId(url);
  if (!id) return null;
  const resp = await fetch(SPH_FEED_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "User-Agent": SPH_UA,
      Origin: SPH_HOST,
      Referer: SPH_HOST + "/finder-preview/pages/sph?id=" + id,
    },
    body: JSON.stringify({ baseReq: { generalToken: "" }, shortUri: id }),
  });
  if (!resp.ok) return null;
  const d = await resp.json();
  if (d && d.errCode === 0 && d.data && d.data.feedInfo) {
    const feed = d.data.feedInfo;
    return {
      cover: String(feed.coverUrl || "").trim(),
      title: String(feed.description || "").trim().slice(0, 140),
      copy_text: cleanCopy(feed.description),
      stats: {
        likes: toNum(feed.likeCountFmt),
        favorites: toNum(feed.favCountFmt),
        comments: toNum(feed.commentCountFmt),
        shares: toNum(feed.forwardCountFmt),
      },
      source: "shipinhao",
    };
  }
  return null;
}

// ---------- 抖音 ----------
function isAwemeDetail(o: Record<string, unknown>): boolean {
  return typeof o["desc"] === "string" && o["statistics"] != null && typeof o["statistics"] === "object";
}

function getObj(o: Record<string, unknown>, a: string, b: string): Record<string, unknown> {
  const v = o[a] ?? o[b];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function getArr(o: Record<string, unknown>, a: string, b: string): unknown[] {
  const v = o[a] ?? o[b];
  return Array.isArray(v) ? v : [];
}
function firstUrl(o: Record<string, unknown>, a: string, b: string): string {
  const u = getArr(o, a, b);
  return u.length > 0 ? String(u[0]) : "";
}

function normalizeAweme(a: Record<string, unknown>): Extracted {
  const stats = getObj(a, "statistics", "stats");
  const video = getObj(a, "video", "video");
  const images = getArr(a, "images", "images");
  // 抖音每个候选链接的 x-signature 与其 host 绑定，必须保留原始候选列表逐一尝试
  const candidates: string[] = [];
  const collect = (obj: unknown, keys: string[]) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const o = obj as Record<string, unknown>;
    for (const k of keys) {
      const arr = o[k];
      if (Array.isArray(arr)) {
        for (const u of arr) {
          if (typeof u === "string" && u.trim()) {
            const c = clean(u);
            if (!candidates.includes(c)) candidates.push(c);
          }
        }
      }
    }
  };
  for (const k of ["cover", "origin_cover", "dynamic_cover"]) {
    collect(video[k], ["url_list", "urlList"]);
  }
  collect(video, ["cover_url_list", "coverUrlList", "origin_cover_url_list", "originCoverUrlList"]);
  if (images.length > 0 && images[0]) collect(images[0], ["url_list", "urlList"]);
  const cover = candidates[0] || "";
  return {
    cover: clean(cover),
    coverCandidates: candidates,
    title: String(a["desc"] || "").trim().slice(0, 140),
    copy_text: buildDouyinCopy(a),
    stats: {
      likes: toNum(stats["digg_count"] ?? stats["diggCount"]),
      favorites: toNum(stats["collect_count"] ?? stats["collectCount"]),
      comments: toNum(stats["comment_count"] ?? stats["commentCount"]),
      shares: toNum(stats["share_count"] ?? stats["shareCount"]),
    },
    source: "douyin",
  };
}

async function fetchText(url: string, headers?: Record<string, string>, timeout = 20000): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { headers: headers || DEFAULT_HEADERS, redirect: "follow", signal: ctrl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.text();
  } finally {
    clearTimeout(timer);
  }
}

function findAwemeDetail(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 20 || value == null || typeof value !== "object") return null;
  if (!Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    const aweme = o["aweme"];
    if (aweme && typeof aweme === "object") {
      const detail = (aweme as Record<string, unknown>)["detail"];
      if (detail && typeof detail === "object" && !Array.isArray(detail)) return detail as Record<string, unknown>;
    }
    if (typeof o["desc"] === "string" && o["statistics"] && typeof o["statistics"] === "object") return o;
    if (o["authorInfo"] && o["stats"] && (typeof o["awemeId"] === "string" || typeof o["desc"] === "string")) return o;
  }
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const f = findAwemeDetail(child, depth + 1);
    if (f) return f;
  }
  return null;
}

function extractFlightDetail(html: string): Record<string, unknown> | null {
  for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
    const src = m[1];
    if (!src.includes("self.__pace_f.push")) continue;
    const start = src.indexOf("("), end = src.lastIndexOf(")");
    if (start < 0 || end <= start) continue;
    try {
      const pushed = JSON.parse(src.slice(start + 1, end)) as unknown;
      const payload = Array.isArray(pushed) ? pushed[1] : null;
      if (typeof payload !== "string") continue;
      const i = payload.search(/[\[{]/);
      if (i < 0) continue;
      const d = findAwemeDetail(JSON.parse(payload.slice(i)) as unknown);
      if (d) return d;
    } catch { /* ignore */ }
  }
  return null;
}

function extractAwemeFromResponses(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value)) return null;
  for (const r of value) {
    if (!r || typeof r !== "object" || Array.isArray(r) || typeof (r as Record<string, unknown>)["body"] !== "string") continue;
    try {
      const d = findAwemeDetail(JSON.parse((r as Record<string, unknown>)["body"] as string) as unknown);
      if (d) return d;
    } catch { /* ignore */ }
  }
  return null;
}

// 第三层：Browserless 远程浏览器（可选，需在 Supabase Edge Functions Secrets 配置 BROWSERLESS_API_KEY）
async function browserlessDouyin(targetUrl: string): Promise<Record<string, unknown> | null> {
  const key = (Deno.env.get("BROWSERLESS_API_KEY") || "").trim();
  if (!key) return null;
  const query = `mutation DouyinFallback {
    goto(url: ${JSON.stringify(targetUrl)}, waitUntil: firstMeaningfulPaint, timeout: 20000) { status time url }
    awemeResponses: response(url: ["**/aweme/v1/web/aweme/detail/**"] timeout: 12000 wait: true) { status url body }
    html { html }
    bodyText: text(selector: "body") { text }
  }`;
  const endpoint = new URL(BROWSERLESS_ENDPOINT);
  endpoint.searchParams.set("token", key);
  endpoint.searchParams.set("timeout", String(BROWSERLESS_TIMEOUT_MS));
  endpoint.searchParams.set("blockAds", "true");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), BROWSERLESS_TIMEOUT_MS);
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const root = await resp.json() as Record<string, unknown>;
    const data = (root["data"] || {}) as Record<string, unknown>;
    const fromResp = extractAwemeFromResponses(data["awemeResponses"]);
    if (fromResp) return fromResp;
    const html = String((data["html"] as Record<string, unknown> | undefined)?.["html"] || "");
    const bodyText = String((data["bodyText"] as Record<string, unknown> | undefined)?.["text"] || "");
    if (new TextEncoder().encode(html).byteLength < 200_000 || /验证码|访问频繁|安全验证|验证后继续|异常请求/i.test(bodyText)) return null;
    return extractFlightDetail(html);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAwemeDetailById(awemeId: string, shareType: string): Promise<Record<string, unknown> | null> {
  const params = new URLSearchParams({
    aweme_id: awemeId, aid: "6383", device_platform: "webapp", channel: "channel_pc_web",
    request_source: "600", origin_type: "video_page",
    pc_client_type: "1", version_code: "190500", version_name: "19.5.0", update_version_code: "170400",
    support_h265: "0", support_dash: "1", pc_libra_divert: "Windows",
    cookie_enabled: "true", screen_width: "1920", screen_height: "1080",
    browser_language: "zh-CN", browser_platform: "Win32", browser_name: "Chrome",
    browser_version: "126.0.0.0", browser_online: "true", engine_name: "Blink",
    engine_version: "126.0.0.0", os_name: "Windows", os_version: "10",
    cpu_core_num: "8", device_memory: "8", platform: "PC", downlink: "10",
    effective_type: "4g", round_trip_time: "50",
  });
  const api = "https://www.douyin.com/aweme/v1/web/aweme/detail/?" + params.toString();
  try {
    const body = await fetchText(api, {
      ...DEFAULT_HEADERS,
      Accept: "application/json,text/plain,*/*",
      Referer: "https://www.douyin.com/" + shareType + "/" + awemeId,
    }, 12000);
    return findFirst(JSON.parse(body) as unknown, isAwemeDetail);
  } catch { return null; }
}

// Hyperbrowser 云端浏览器一次拿齐抖音：章节兜底文案 + 纯音频/播放地址（需配置 Secrets: HYPERBROWSER_API_KEY）
async function hyperbrowserDouyinMedia(awemeId: string): Promise<{ chapterCopy: string; desc: string; audioUrls: string[]; durationMs: number }> {
  const key = (Deno.env.get("HYPERBROWSER_API_KEY") || "").trim();
  if (!key) return { chapterCopy: "", desc: "", audioUrls: [], durationMs: 0 };
  const js = "(async function(){try{var r=await fetch('/aweme/v1/web/aweme/detail/?aid=6383&device_platform=webapp&channel=channel_pc_web&aweme_id=" + awemeId + "&request_source=600&origin_type=video_page&update_version_code=170400&version_code=190500&version_name=19.5.0&support_h265=0&support_dash=1',{credentials:'include'});var ad=(JSON.parse(await r.text()).aweme_detail)||{};var out=[];var ab=String(ad.chapter_abstract||'').trim();if(ab)out.push(ab);var list=Array.isArray(ad.chapter_list)?ad.chapter_list:[];list.forEach(function(o){if(!o)return;var d=String(o.desc||'').trim(),dt=String(o.detail||'').trim();if(dt)out.push((d?'【'+d+'】':'')+dt);else if(d)out.push(d);});var v=ad.video||{};function pu(uo){if(!uo)return '';if(typeof uo.main_url==='string'&&uo.main_url)return uo.main_url;if(typeof uo.backup_url==='string'&&uo.backup_url)return uo.backup_url;if(Array.isArray(uo)&&uo.length&&typeof uo[0]==='string')return uo[0];return '';}var aus=[];var bra=Array.isArray(v.bit_rate_audio)?v.bit_rate_audio:[];for(var i=0;i<bra.length;i++){var au=pu(bra[i]&&bra[i].audio_meta&&bra[i].audio_meta.url_list);if(au&&aus.indexOf(au)<0)aus.push(au);}if(v.play_addr&&Array.isArray(v.play_addr.url_list)){v.play_addr.url_list.forEach(function(u){if(u&&aus.indexOf(u)<0)aus.push(u);});}return JSON.stringify({copy:out.join('\\n'),desc:String(ad.desc||'').trim(),durationMs:Number(ad.duration||0),audioUrls:aus});}catch(e){return '{}';}})()";
  const body = {
    url: "https://www.douyin.com/video/" + awemeId,
    stealth: "ultra",
    navigation: { waitUntil: "domcontentloaded", waitFor: 4000, timeoutMs: 40000 },
    actions: { mode: "bestEffort", timeoutMs: 60000, steps: [
      { type: "wait", until: "duration", durationMs: 4000 },
      { type: "js", code: js },
    ] },
    cache: { maxAgeSeconds: 600 },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const resp = await fetch("https://api.hyperbrowser.ai/api/web/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!resp.ok) return { chapterCopy: "", desc: "", audioUrls: [], durationMs: 0 };
    const root = await resp.json() as Record<string, unknown>;
    const data = (root["data"] || {}) as Record<string, unknown>;
    const ar = (data["actionReplay"] || {}) as Record<string, unknown>;
    const results = Array.isArray(ar["results"]) ? ar["results"] : [];
    for (const r of results) {
      const val = (r as Record<string, unknown>)["value"];
      if (typeof val !== "string") continue;
      try {
        const j = JSON.parse(val) as Record<string, unknown>;
        const copy = String(j["copy"] || "").trim();
        const desc = cleanCopy(j["desc"]);
        const audioUrls = Array.isArray(j["audioUrls"]) ? (j["audioUrls"] as unknown[]).map(String).filter(Boolean) : [];
        if (copy || desc || audioUrls.length) {
          const chapterFull = copy ? (desc ? copy + "\n\n视频简介：" + desc : copy).slice(0, 2900) : "";
          return { chapterCopy: chapterFull, desc, audioUrls, durationMs: Number(j["durationMs"] || 0) };
        }
      } catch { /* next result */ }
    }
  } catch { /* ignore */ }
  finally { clearTimeout(timer); }
  return { chapterCopy: "", desc: "", audioUrls: [], durationMs: 0 };
}

// ---------- fMP4 无损切片：按 moof 边界切成约 30s 一段，无需 ffmpeg ----------
type Mp4Box = { type: string; start: number; size: number; header: number };

function mp4Boxes(buf: Uint8Array, start: number, end: number): Mp4Box[] {
  const out: Mp4Box[] = [];
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = start;
  while (pos + 8 <= end) {
    let size = dv.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = dv.getUint32(pos + 8) * 4294967296 + dv.getUint32(pos + 12);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < 8) break;
    out.push({ type, start: pos, size, header });
    pos += size;
  }
  return out;
}

function sliceFmp4Audio(data: Uint8Array, targetSec = 28): Array<{ start: number; end: number; bytes: Uint8Array }> {
  const top = mp4Boxes(data, 0, data.byteLength);
  const moov = top.find((b) => b.type === "moov");
  const ftyp = top.find((b) => b.type === "ftyp");
  if (!moov || !ftyp) return [];
  let timescale = 44100;
  const walk = (s: number, e: number, depth: number) => {
    for (const b of mp4Boxes(data, s, e)) {
      if (b.type === "mdhd") {
        const o = b.start + b.header;
        timescale = data[o] === 1 ? new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(o + 20) : new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(o + 12);
      } else if (depth < 4 && (b.type === "trak" || b.type === "mdia")) {
        walk(b.start + b.header, b.start + b.size, depth + 1);
      }
    }
  };
  walk(moov.start + moov.header, moov.start + moov.size, 0);
  if (!timescale) timescale = 44100;

  const concatU8 = (parts: Uint8Array[]): Uint8Array => {
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.byteLength; }
    return out;
  };
  const header = concatU8([data.slice(ftyp.start, ftyp.start + ftyp.size), data.slice(moov.start, moov.start + moov.size)]);

  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const zeroTfdt = (frag: Uint8Array): Uint8Array => {
    const fdv = new DataView(frag.buffer, frag.byteOffset, frag.byteLength);
    for (const b of mp4Boxes(frag, 0, frag.byteLength)) {
      if (b.type !== "moof") continue;
      for (const ct of mp4Boxes(frag, b.start + b.header, b.start + b.size)) {
        if (ct.type !== "traf") continue;
        for (const dt of mp4Boxes(frag, ct.start + ct.header, ct.start + ct.size)) {
          if (dt.type === "tfdt") {
            const o = dt.start + dt.header;
            if (frag[o] === 1) fdv.setBigUint64(o + 4, BigInt(0));
            else fdv.setUint32(o + 4, 0);
          }
        }
      }
    }
    return frag;
  };

  const frags: Array<{ start: number; end: number; dur: number }> = [];
  for (let i = 0; i < top.length; i++) {
    if (top[i].type !== "moof") continue;
    const m = top[i];
    let endOff = m.start + m.size;
    for (let j = i + 1; j < top.length; j++) {
      if (top[j].start < endOff) continue;
      if (top[j].type === "mdat") { endOff = top[j].start + top[j].size; }
      break;
    }
    let dur = 0, defaultDur = 0;
    for (const ct of mp4Boxes(data, m.start + m.header, m.start + m.size)) {
      if (ct.type !== "traf") continue;
      for (const dt of mp4Boxes(data, ct.start + ct.header, ct.start + ct.size)) {
        if (dt.type === "tfhd") {
          const o = dt.start + dt.header;
          const flags = dv.getUint32(o) & 0xffffff;
          let p = o + 8;
          if (flags & 1) p += 4;
          if (flags & 2) p += 8;
          if (flags & 8) { defaultDur = dv.getUint32(p); p += 4; }
        } else if (dt.type === "trun") {
          const o = dt.start + dt.header;
          const flags = dv.getUint32(o) & 0xffffff;
          const cnt = dv.getUint32(o + 4);
          let p = o + 8;
          if (flags & 1) p += 4;
          if (flags & 4) p += 4;
          for (let k = 0; k < cnt; k++) {
            if (flags & 0x100) { dur += dv.getUint32(p); p += 4; }
            else dur += defaultDur;
            if (flags & 0x200) p += 4;
            if (flags & 0x400) p += 4;
            if (flags & 0x800) p += 4;
          }
        }
      }
    }
    if (dur > 0) frags.push({ start: m.start, end: endOff, dur });
  }
  if (!frags.length) return [];

  const chunks: Array<{ start: number; end: number; bytes: Uint8Array }> = [];
  let curParts: Uint8Array[] = [header];
  let curLen = header.byteLength;
  let elapsed = 0;
  let startSec = 0;
  const flush = () => {
    chunks.push({ start: Math.round(startSec * 100) / 100, end: Math.round((startSec + elapsed) * 100) / 100, bytes: concatU8(curParts) });
    startSec += elapsed;
    elapsed = 0;
    curParts = [header];
    curLen = header.byteLength;
  };
  for (const f of frags) {
    if (elapsed >= targetSec && curLen > header.byteLength && chunks.length < 40) flush();
    const raw = data.slice(f.start, f.end);
    curParts.push(elapsed === 0 ? zeroTfdt(raw) : raw);
    curLen += raw.byteLength;
    elapsed += f.dur / timescale;
  }
  if (elapsed > 0.5 && curLen > header.byteLength) flush();
  return chunks;
}

function fmtTs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}

function isTimelineCopy(text: string): boolean {
  return /\[\d{1,3}:\d{2}\]\s*\S/.test(text || "");
}

async function transcribeChunkSf(chunkBytes: Uint8Array, key: string): Promise<string> {
  const endpoints = [
    "https://api.siliconflow.cn/v1/audio/transcriptions",
    "https://api.siliconflow.com/v1/audio/transcriptions",
  ];
  for (const ep of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 60_000);
      try {
        const form = new FormData();
        form.append("model", "FunAudioLLM/SenseVoiceSmall");
        form.append("file", new File([chunkBytes as unknown as BlobPart], "chunk.m4a", { type: "audio/mp4" }));
        const resp = await fetch(ep, { method: "POST", headers: { Authorization: "Bearer " + key }, body: form, signal: ctrl.signal });
        clearTimeout(timer);
        if (resp.status === 401 || resp.status === 403) return ""; // key 无效，直接终止重试
        if (!resp.ok) continue;
        const j = await resp.json() as Record<string, unknown>;
        const t = String(j["text"] || "").replace(/<\|[^|]*\|>/g, "").replace(/\s+/g, " ").trim();
        if (t) return t;
      } catch { clearTimeout(timer); }
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  return "";
}

async function transcribeAudioToTimeline(audioUrls: string[]): Promise<string> {
  const key = (Deno.env.get("SILICONFLOW_API_KEY") || "").trim();
  if (!key || !audioUrls.length) return "";
  let audioBuf: Uint8Array | null = null;
  for (const u of audioUrls.slice(0, 4)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45_000);
    try {
      const r = await fetch(u, {
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
          "Referer": "https://www.douyin.com/",
        },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!r.ok) continue;
      const ab = new Uint8Array(await r.arrayBuffer());
      if (ab.byteLength > 2048 && ab.byteLength < 60 * 1024 * 1024) { audioBuf = ab; break; }
    } catch { clearTimeout(timer); }
  }
  if (!audioBuf) return "";

  let chunks = sliceFmp4Audio(audioBuf, 28);
  if (!chunks.length) {
    // 非分片 MP4（或完整视频）：体积不大时直接整体转写（后端 FunASR 自带 VAD 自动分段）
    if (audioBuf.byteLength > 20 * 1024 * 1024) return "";
    chunks = [{ start: 0, end: audioBuf.byteLength, bytes: audioBuf }];
  }

  // 并发 4 路转写，保持顺序拼接
  const texts: string[] = new Array(chunks.length).fill("");
  let nextIdx = 0;
  const worker = async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= chunks.length) return;
      texts[i] = await transcribeChunkSf(chunks[i].bytes, key);
    }
  };
  const poolSize = Math.min(4, chunks.length);
  await Promise.all(Array.from({ length: poolSize }, () => worker()));

  const lines: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    if (texts[i]) lines.push("[" + fmtTs(chunks[i].start) + "] " + texts[i]);
  }
  return lines.join("\n");
}

async function enrichDouyinCopy(base: Extracted, awemeId: string, forceTranscript = false): Promise<Extracted> {
  const existing = (base.copy_text || "").trim();
  if (!forceTranscript && isTimelineCopy(existing) && existing.length > 120) {
    return { ...base, copySource: "transcript" };
  }
  const media = await hyperbrowserDouyinMedia(awemeId);
  if (media.audioUrls.length) {
    try {
      const timeline = await transcribeAudioToTimeline(media.audioUrls);
      if (timeline && isTimelineCopy(timeline) && timeline.length > 80) {
        const full = timeline + (media.desc ? "\n\n视频简介：" + media.desc : "");
        return { ...base, copy_text: full.slice(0, 7800), copySource: "transcript" };
      }
    } catch { /* fallback to chapter */ }
  }
  if (media.chapterCopy) {
    return { ...base, copy_text: media.chapterCopy, copySource: "chapter" };
  }
  return { ...base, copySource: existing ? "chapter" : "desc" };
}

async function extractDouyin(rawUrl: string, forceTranscript = false): Promise<Extracted | null> {
  const resolved = (await fetch(rawUrl, { headers: DEFAULT_HEADERS, redirect: "follow" })).url || rawUrl;
  const m = resolved.match(/\/(?:video|note|slides)\/(\d+)/) || rawUrl.match(/\/(?:video|note|slides)\/(\d+)/);
  if (!m) return null;
  const awemeId = m[1];
  const shareType = resolved.includes("/note/") ? "note" : resolved.includes("/slides/") ? "slides" : "video";
  const shareUrl = "https://www.iesdouyin.com/share/" + shareType + "/" + awemeId + "/";

  const hasChapter = (d: Record<string, unknown> | null) => {
    if (!d) return false;
    const ch = d["chapterInfo"];
    return Boolean(
      (ch && typeof ch === "object" && Array.isArray((ch as Record<string, unknown>)["list"])) ||
      d["chapter_abstract"] || Array.isArray(d["chapter_list"])
    );
  };

  // 第一层：分享页 _ROUTER_DATA
  let shared: Record<string, unknown> | null = null;
  try {
    const html = await fetchText(shareUrl);
    const rm = html.match(/_ROUTER_DATA\s*=\s*(\{.*?\})\s*<\/script>/s);
    if (rm) {
      const parsed = JSON.parse(rm[1]) as unknown;
      shared = findFirst(parsed, isAwemeDetail);
      if (shared && !forceTranscript && isTimelineCopy(buildDouyinCopy(shared))) return normalizeAweme(shared);
    }
  } catch { /* next layer */ }

  // 第二层：官方 detail API
  const official = await fetchAwemeDetailById(awemeId, shareType);
  if (official) return enrichDouyinCopy(normalizeAweme(official), awemeId, forceTranscript);
  if (shared) return enrichDouyinCopy(normalizeAweme(shared), awemeId, forceTranscript);

  // 第三层：Browserless（需配置 key）
  const b = await browserlessDouyin(shareUrl);
  if (b) {
    const d = findAwemeDetail(b) || b;
    return enrichDouyinCopy(normalizeAweme(d), awemeId, forceTranscript);
  }
  return null;
}

// ---------- 小红书 ----------
async function extractXiaohongshu(rawUrl: string): Promise<Extracted | null> {
  const resolved = (await fetch(rawUrl, { headers: DEFAULT_HEADERS, redirect: "follow" })).url || rawUrl;
  const m = resolved.match(/\/(?:explore|discovery\/item)\/([a-f0-9]{24})/i) || rawUrl.match(/\/([a-f0-9]{24})/i);
  const noteId = m ? m[1] : "";
  const html = await fetchText(resolved, { ...DEFAULT_HEADERS, Referer: "https://www.xiaohongshu.com/" });
  const sm = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{.*?\})\s*(?:;|<\/script>)/s);
  if (!sm) return null;
  const parsed = JSON.parse(sm[1].replace(/undefined/g, "null")) as unknown;
  const note = findFirst(parsed, (o) =>
    (typeof o["noteId"] === "string" || typeof o["desc"] === "string" || typeof o["title"] === "string") &&
    o["interactInfo"] != null && typeof o["interactInfo"] === "object");
  if (!note) return null;
  const ii = (note["interactInfo"] || {}) as Record<string, unknown>;
  const imgs = note["imageList"] as unknown[] | undefined;
  const first = imgs && imgs.length > 0 && imgs[0] && typeof imgs[0] === "object"
    ? (imgs[0] as Record<string, unknown>) : {};
  const cover = String(first["urlDefault"] || first["url"] || "").trim();
  const title = [note["title"], note["desc"]].filter((x) => typeof x === "string" && x).join(" ").trim();
  return {
    cover: clean(cover),
    title: title.slice(0, 140),
    copy_text: cleanCopy(title),
    stats: {
      likes: toNum(ii["likedCount"]),
      favorites: toNum(ii["collectedCount"]),
      comments: toNum(ii["commentCount"]),
      shares: toNum(ii["shareCount"]),
    },
    source: noteId ? "xiaohongshu" : "xiaohongshu",
  };
}

// ---------- 兜底：解析 og:image ----------
function pickCover(html: string): string {
  const patterns: RegExp[] = [
    /<meta[^>]+property=["']og:image(?::url)?["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::url)?["']/i,
    /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
    /"origin_cover"\s*:\s*\{[^}]*"url_list"\s*:\s*\[\s*"([^"]+)"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const u = clean(m[1]);
      if (/^https?:\/\//i.test(u)) return u;
      if (u.startsWith("//")) return "https:" + u;
    }
  }
  return "";
}
function pickTitle(html: string): string {
  const m = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? clean(m[1]).slice(0, 120) : "";
}

function detectPlatform(url: string): "douyin" | "xiaohongshu" | "shipinhao" | "other" {
  const u = url.toLowerCase();
  if (/douyin\.com|iesdouyin\.com/.test(u)) return "douyin";
  if (/xiaohongshu\.com|xhslink\.com/.test(u)) return "xiaohongshu";
  if (/weixin\.qq\.com\/sph|channels\.weixin\.qq\.com\/finder-preview/.test(u)) return "shipinhao";
  return "other";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "只支持 POST" }, 405);

  let url = "";
  let forceTranscript = false;
  try {
    const body = await req.json();
    url = String(body?.url || "").trim();
    forceTranscript = Boolean(body?.forceTranscript);
  } catch {
    return json({ error: "请求格式不对" }, 400);
  }
  if (!/^https?:\/\//i.test(url)) return json({ error: "链接不对" }, 400);

  const platform = detectPlatform(url);
  let result: Extracted | null = null;
  let attempts = 0;

  // 抖音/小红书偶发网络抖动，最多重试 2 次
  const maxAttempts = platform === "douyin" || platform === "xiaohongshu" ? 2 : 1;
  for (let i = 1; i <= maxAttempts; i++) {
    attempts = i;
    try {
      if (platform === "shipinhao") result = await extractShipinhao(url);
      else if (platform === "douyin") result = await extractDouyin(url, forceTranscript);
      else if (platform === "xiaohongshu") result = await extractXiaohongshu(url);
      else result = null;
      if (result && (result.cover || result.stats.likes > 0 || result.title)) break;
    } catch { /* retry */ }
    if (i < maxAttempts) await new Promise((r) => setTimeout(r, 1200));
  }

  if (!result) {
    try {
      const html = await fetchText(url, undefined, 12000);
      result = {
        cover: pickCover(html),
        title: pickTitle(html),
        copy_text: cleanCopy(pickTitle(html)),
        stats: { likes: 0, favorites: 0, comments: 0, shares: 0 },
        source: "fallback",
      };
    } catch (e) {
      return json({ cover: "", error: String((e as Error)?.message || e) });
    }
  }

  // 统一转存封面到本项目 Storage，避免临时签名过期
  const seed = platform + "/" + hashStr(url);
  const coverUrls = result.coverCandidates && result.coverCandidates.length
    ? result.coverCandidates : (result.cover ? [result.cover] : []);
  const permanent = await persistCoverToStorage(coverUrls, seed);
  return json({
    cover: permanent || result.cover,
    title: result.title,
    copy_text: result.copy_text || (platform === "douyin" ? "" : cleanCopy(result.title)),
    copy_source: result.copySource || (isTimelineCopy(result.copy_text || "") ? "transcript" : "desc"),
    stats: result.stats,
    source: result.source,
    attempts,
    persisted: Boolean(permanent),
    persistErr: lastPersistErr,
  });
});
