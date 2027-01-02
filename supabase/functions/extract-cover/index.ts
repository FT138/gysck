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
type Extracted = { cover: string; coverCandidates?: string[]; title: string; copy_text?: string; copySource?: string; stats: Stats; source: string; noSpeech?: boolean };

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
      const referer = /xiaohongshu|xhscdn|rednote/i.test(candidate) ? "https://www.xiaohongshu.com/"
        : /qq\.com|weixin/i.test(candidate) ? "https://channels.weixin.qq.com/"
        : "https://www.douyin.com/";
      const resp = await fetch(candidate, {
        headers: {
          "User-Agent": MOBILE_UA,
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          Referer: referer,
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

async function fetchShipinhaoBase(id: string): Promise<Extracted | null> {
  if (!id) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const resp = await fetch(SPH_FEED_API, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        "User-Agent": SPH_UA,
        Origin: SPH_HOST,
        Referer: SPH_HOST + "/finder-preview/pages/sph?id=" + id,
      },
      body: JSON.stringify({ baseReq: { generalToken: "" }, shortUri: id }),
    });
    clearTimeout(timer);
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
  } catch { /* ignore */ } finally {
    clearTimeout(timer);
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
type HbMedia = { chapterCopy: string; desc: string; cover: string; stats: Stats; audioUrls: string[]; durationMs: number };
async function hyperbrowserDouyinMedia(awemeId: string, pageKind = "video"): Promise<HbMedia> {
  const key = (Deno.env.get("HYPERBROWSER_API_KEY") || "").trim();
  const emptyHb = (): HbMedia => ({ chapterCopy: "", desc: "", cover: "", stats: { likes: 0, favorites: 0, comments: 0, shares: 0 }, audioUrls: [], durationMs: 0 });
  if (!key) return emptyHb();
  const js = "(async function(){try{var r=await fetch('/aweme/v1/web/aweme/detail/?aid=6383&device_platform=webapp&channel=channel_pc_web&aweme_id=" + awemeId + "&request_source=600&origin_type=video_page&update_version_code=170400&version_code=190500&version_name=19.5.0&support_h265=0&support_dash=1',{credentials:'include'});var ad=(JSON.parse(await r.text()).aweme_detail)||{};var out=[];var ab=String(ad.chapter_abstract||'').trim();if(ab)out.push(ab);var list=Array.isArray(ad.chapter_list)?ad.chapter_list:[];list.forEach(function(o){if(!o)return;var d=String(o.desc||'').trim(),dt=String(o.detail||'').trim();if(dt)out.push((d?'【'+d+'】':'')+dt);else if(d)out.push(d);});var v=ad.video||{};function pu(uo){if(!uo)return '';if(typeof uo.main_url==='string'&&uo.main_url)return uo.main_url;if(typeof uo.backup_url==='string'&&uo.backup_url)return uo.backup_url;if(Array.isArray(uo)&&uo.length&&typeof uo[0]==='string')return uo[0];return '';}var aus=[];var bra=Array.isArray(v.bit_rate_audio)?v.bit_rate_audio:[];for(var i=0;i<bra.length;i++){var au=pu(bra[i]&&bra[i].audio_meta&&bra[i].audio_meta.url_list);if(au&&aus.indexOf(au)<0)aus.push(au);}if(v.play_addr&&Array.isArray(v.play_addr.url_list)){v.play_addr.url_list.forEach(function(u){if(u&&aus.indexOf(u)<0)aus.push(u);});}var cv='';function firstU(uo){if(!uo)return '';if(Array.isArray(uo.url_list)&&uo.url_list[0])return uo.url_list[0];return pu(uo);}cv=firstU(v.cover)||firstU(v.origin_cover)||firstU(v.dynamic_cover)||'';var st=ad.statistics||{};return JSON.stringify({copy:out.join('\\n'),desc:String(ad.desc||'').trim(),cover:cv,stats:{likes:Number(st.digg_count||0),favorites:Number(st.collect_count||0),comments:Number(st.comment_count||0),shares:Number(st.share_count||0)},durationMs:Number(ad.duration||0),audioUrls:aus});}catch(e){return '{}';}})()";
  const body = {
    url: "https://www.douyin.com/" + (pageKind === "note" ? "note/" : "video/") + awemeId,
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
    if (!resp.ok) return emptyHb();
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
          return { chapterCopy: chapterFull, desc, cover: clean(String(j["cover"] || "")), stats: (j["stats"] as Stats) || emptyHb().stats, audioUrls, durationMs: Number(j["durationMs"] || 0) };
        }
      } catch { /* next result */ }
    }
  } catch { /* ignore */ }
  finally { clearTimeout(timer); }
  return emptyHb();
}

function fmtTs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}

function isTimelineCopy(text: string): boolean {
  return /\[\d{1,3}:\d{2}\]\s*\S/.test(text || "");
}

// Deepgram Nova-3 语音识别（原生逐词精确时间戳，$200 免费额度无需绑卡/无需实名）
// 需在 Supabase Secrets 配置 DEEPGRAM_API_KEY
async function downloadDouyinAudio(audioUrls: string[]): Promise<Uint8Array | null> {
  for (const u of audioUrls.slice(0, 4)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 45_000);
    try {
      const r = await fetch(u, {
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Referer": "https://www.douyin.com/",
        },
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!r.ok) continue;
      const ab = new Uint8Array(await r.arrayBuffer());
      if (ab.byteLength > 2048 && ab.byteLength < 60 * 1024 * 1024) return ab;
    } catch { clearTimeout(timer); }
  }
  return null;
}

function isAsciiAlnum(ch: string): boolean {
  return /^[A-Za-z0-9]$/.test(ch);
}

async function transcribeAudioToTimeline(audioUrls: string[]): Promise<string> {
  const toCnPunct = (s: string): string => s.replace(/, /g, "，").replace(/,/g, "，").replace(/\?/g, "？").replace(/([\u4e00-\u9fa5])!/g, "$1！");
  const key = (Deno.env.get("DEEPGRAM_API_KEY") || "").trim();
  if (!key || !audioUrls.length) return "";
  const audio = await downloadDouyinAudio(audioUrls);
  if (!audio) return "";

  const params = new URLSearchParams({
    model: "nova-3",
    language: "zh",
    punctuate: "true",
    smart_format: "true",
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const resp = await fetch("https://api.deepgram.com/v1/listen?" + params.toString(), {
      method: "POST",
      headers: {
        Authorization: "Token " + key,
        "Content-Type": "audio/mp4",
      },
      body: audio,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return "";
    const j = await resp.json() as Record<string, unknown>;
    const results = (j["results"] || {}) as Record<string, unknown>;
    const channels = Array.isArray(results["channels"]) ? results["channels"] as unknown[] : [];
    const ch0 = (channels[0] || {}) as Record<string, unknown>;
    const alts = Array.isArray(ch0["alternatives"]) ? ch0["alternatives"] as unknown[] : [];
    const alt0 = (alts[0] || {}) as Record<string, unknown>;
    const words = Array.isArray(alt0["words"]) ? alt0["words"] as unknown[] : [];
    if (!words.length) return "";
    return wordsToTimeline(words);
  } catch {
    clearTimeout(timer);
    return "";
  }
}

const toCnPunctGlobal = (s: string): string => s.replace(/, /g, "，").replace(/,/g, "，").replace(/\?/g, "？").replace(/([\u4e00-\u9fa5])!/g, "$1！");

function wordsToTimeline(words: unknown[]): string {
  const lines: string[] = [];
  let curStart = 0;
  let buf: string[] = [];
  let lastEnd = 0;
  for (const w of words) {
    if (!w || typeof w !== "object") continue;
    const wo = w as Record<string, unknown>;
    const tok = String(wo["punctuated_word"] || wo["word"] || "").trim();
    if (!tok) continue;
    const st = Number(wo["start"] || 0);
    const en = Number(wo["end"] || st);
    if (!buf.length) {
      curStart = st;
      buf.push(tok);
    } else {
      const prevLast = buf[buf.length - 1].slice(-1);
      const nextFirst = tok.charAt(0);
      buf.push((isAsciiAlnum(prevLast) && isAsciiAlnum(nextFirst) ? " " : "") + tok);
    }
    lastEnd = en;
    const dur = lastEnd - curStart;
    const curText = buf.join("");
    const hardBreak = /[。！？!?]$/.test(curText);
    if (dur >= 18 || curText.length >= 90 || (hardBreak && dur >= 6)) {
      lines.push("[" + fmtTs(curStart) + "] " + toCnPunctGlobal(curText));
      buf = [];
    }
  }
  if (buf.length) lines.push("[" + fmtTs(curStart) + "] " + toCnPunctGlobal(buf.join("")));
  return lines.join("\n");
}

function extractDeepgramTimeline(j: Record<string, unknown>): string {
  const results = (j["results"] || {}) as Record<string, unknown>;
  const channels = Array.isArray(results["channels"]) ? results["channels"] as unknown[] : [];
  const ch0 = (channels[0] || {}) as Record<string, unknown>;
  const alts = Array.isArray(ch0["alternatives"]) ? ch0["alternatives"] as unknown[] : [];
  const alt0 = (alts[0] || {}) as Record<string, unknown>;
  const words = Array.isArray(alt0["words"]) ? alt0["words"] as unknown[] : [];
  if (!words.length) return "";
  return wordsToTimeline(words);
}

async function downloadMediaBytes(u: string, referer: string): Promise<Uint8Array | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  try {
    const r = await fetch(u, {
      headers: {
        "User-Agent": SPH_UA,
        "Referer": referer,
      },
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!r.ok) return null;
    const ab = new Uint8Array(await r.arrayBuffer());
    if (ab.byteLength > 2048 && ab.byteLength < 90 * 1024 * 1024) return ab;
  } catch { clearTimeout(timer); }
  return null;
}

// 视频号/小红书等媒体转写：先让 Deepgram 服务端按 URL 直接拉流（快、省内存），失败再下载二进制上传
async function transcribeMediaUrlsToTimeline(urls: string[], referer: string): Promise<{ timeline: string; noSpeech: boolean }> {
  const key = (Deno.env.get("DEEPGRAM_API_KEY") || "").trim();
  if (!key || !urls.length) return { timeline: "", noSpeech: false };
  const params = new URLSearchParams({ model: "nova-3", language: "zh", punctuate: "true", smart_format: "true" });
  const endpoint = "https://api.deepgram.com/v1/listen?" + params.toString();

  for (const u of urls.slice(0, 2)) {
    if (!/^https?:\/\//i.test(u)) continue;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 70_000);
    try {
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Token " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ url: u }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const j = await resp.json() as Record<string, unknown>;
      const tl = extractDeepgramTimeline(j);
      if (tl && isTimelineCopy(tl)) return { timeline: tl, noSpeech: false };
      // HTTP 200 但无词 → 该视频确实无人声（纯音乐/纯画面），不再重复下载重转
      return { timeline: "", noSpeech: true };
    } catch {
      clearTimeout(timer);
    }
  }

  for (const u of urls.slice(0, 3)) {
    const bytes = await downloadMediaBytes(u, referer);
    if (!bytes) continue;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 90_000);
    try {
      const isM4a = /\.m4a(\?|$)/i.test(u);
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: "Token " + key, "Content-Type": isM4a ? "audio/mp4" : "video/mp4" },
        body: bytes,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const j = await resp.json() as Record<string, unknown>;
      const tl = extractDeepgramTimeline(j);
      if (tl && isTimelineCopy(tl)) return { timeline: tl, noSpeech: false };
      return { timeline: "", noSpeech: true };
    } catch {
      clearTimeout(timer);
    }
  }
  return { timeline: "", noSpeech: false };
}

// 通过效率坊网页版（在 Hyperbrowser 真实浏览器里执行页面自身的 parseLink）解析视频号/小红书视频直链
type XlfMedia = { videoUrl: string; title: string; desc: string; cover: string; isVideo: boolean; pics: string[]; status: number; msg: string };
async function xiaolvFangParseMedia(targetUrl: string): Promise<XlfMedia | null> {
  const key = (Deno.env.get("HYPERBROWSER_API_KEY") || "").trim();
  if (!key || !targetUrl) return null;
  const js = "(async function(){try{" +
    "window.__xlfResp=null;window.__xlfErr=null;" +
    "if(typeof window.parseLink!=='function'||(!window.jQuery&&!window.$)){return JSON.stringify({status:-9,msg:'parseLink_not_ready'});}" +
    "var $=window.jQuery||window.$;var origAjax=$.ajax;" +
    "$.ajax=function(opts){try{if(opts&&typeof opts.url==='string'&&opts.url.indexOf('/api/url/parse')>=0){var os=opts.success,oe=opts.error;" +
    "opts.success=function(resp){window.__xlfResp=resp;if(os)return os.apply(this,arguments);};" +
    "opts.error=function(xhr){window.__xlfErr={status:xhr&&xhr.status};if(oe)return oe.apply(this,arguments);};}}catch(e){}return origAjax.apply(this,arguments);};" +
    "document.querySelector('#urlInput').value=" + JSON.stringify(targetUrl) + ";" +
    "try{await parseLink();}catch(e){}" +
    "for(var i=0;i<56;i++){if(window.__xlfResp||window.__xlfErr)break;await new Promise(function(r){setTimeout(r,500);});}" +
    "var resp=window.__xlfResp;var d=resp&&resp.data?resp.data:(window.resultResponse||null);" +
    "var status=resp?Number(resp.status):(window.__xlfErr?Number(window.__xlfErr.status):-1);" +
    "var msg=resp&&resp.message?String(resp.message):'';" +
    "var vu='';if(d){vu=String(d.video_url||d.videoUrl||'');if(!vu&&Array.isArray(d.urls)&&d.urls.length)vu=String(d.urls[0]||'');}" +
    "var pics=d&&Array.isArray(d.pics)?d.pics.filter(function(x){return typeof x==='string'&&x.indexOf('http')===0;}):[];" +
    "return JSON.stringify({status:status,msg:msg,videoUrl:vu,isVideo:Boolean(d&&(d.isVideo||vu)),title:d?String(d.title||'').trim():'',desc:d?String(d.description||'').trim():'',cover:d?String(d.thumbnail||(pics[0]||'')).trim():'',pics:pics.slice(0,10)});" +
    "}catch(e){return JSON.stringify({status:-8,msg:String(e)});}})()";
  const body = {
    url: "https://www.xiaolvfang.com/",
    stealth: "ultra",
    navigation: { waitUntil: "domcontentloaded", waitFor: 2000, timeoutMs: 45000 },
    actions: { mode: "bestEffort", timeoutMs: 70000, steps: [
      { type: "wait", until: "duration", durationMs: 3000 },
      { type: "js", code: js },
    ] },
    cache: { maxAgeSeconds: 0 },
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 95_000);
  try {
    const resp = await fetch("https://api.hyperbrowser.ai/api/web/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!resp.ok) return null;
    const root = await resp.json() as Record<string, unknown>;
    const data = (root["data"] || {}) as Record<string, unknown>;
    const ar = (data["actionReplay"] || {}) as Record<string, unknown>;
    const results = Array.isArray(ar["results"]) ? ar["results"] : [];
    for (const r of results) {
      const ro = r as Record<string, unknown>;
      const val = ro["value"] !== undefined ? ro["value"] : ro["result"];
      const j = (typeof val === "string" ? JSON.parse(val) : val) as Record<string, unknown> | null;
      if (j && typeof j === "object" && ("status" in j)) {
        return {
          videoUrl: clean(String(j["videoUrl"] || "")),
          title: String(j["title"] || "").trim(),
          desc: String(j["desc"] || "").trim(),
          cover: clean(String(j["cover"] || "")),
          isVideo: Boolean(j["isVideo"]),
          pics: Array.isArray(j["pics"]) ? (j["pics"] as unknown[]).map(String) : [],
          status: Number(j["status"] || 0),
          msg: String(j["msg"] || ""),
        };
      }
    }
  } catch { /* ignore */ } finally {
    clearTimeout(timer);
  }
  return null;
}

async function extractShipinhao(rawUrl: string, forceTranscript = false): Promise<Extracted | null> {
  const id = sphShortId(rawUrl);
  const base = id ? await fetchShipinhaoBase(id) : null;
  const canonical = id ? "https://weixin.qq.com/sph/" + id : rawUrl;
  const m = await xiaolvFangParseMedia(canonical);
  const desc = cleanCopy(m && m.desc ? m.desc : (base ? base.copy_text : ""));
  const title = String((base && base.title) || (m && m.title) || desc || "").trim().slice(0, 140);
  const cover = (base && base.cover) || (m && m.cover) || "";
  const stats = (base && base.stats) || { likes: 0, favorites: 0, comments: 0, shares: 0 };
  const out: Extracted = { cover, title, copy_text: desc, stats, source: "shipinhao" };
  if (!m || !m.videoUrl) {
    return out.copy_text || out.title ? { ...out, noSpeech: false } : null;
  }
  const r = await transcribeMediaUrlsToTimeline([m.videoUrl], "https://channels.weixin.qq.com/");
  if (r.timeline && isTimelineCopy(r.timeline)) {
    const full = (r.timeline + (desc ? "\n\n视频简介：" + desc : "")).slice(0, 7800);
    return { ...out, copy_text: full, copySource: "transcript" };
  }
  return { ...out, copySource: "desc", noSpeech: r.noSpeech };
}

async function enrichDouyinCopy(base: Extracted, awemeId: string, forceTranscript = false, prefetched?: HbMedia, pageKind = "video"): Promise<Extracted> {
  const existing = (base.copy_text || "").trim();
  if (!forceTranscript && isTimelineCopy(existing) && existing.length > 80) {
    return { ...base, copySource: "transcript" };
  }
  const media = prefetched || await hyperbrowserDouyinMedia(awemeId, pageKind);
  let out: Extracted = base;
  if (media.cover && !base.cover) out = { ...out, cover: media.cover };
  if (!out.title && media.desc) out = { ...out, title: media.desc.slice(0, 140) };
  if (media.stats && (out.stats.likes || out.stats.favorites || out.stats.comments || out.stats.shares)) {
    out = { ...out, stats: out.stats };
  } else if (media.stats) {
    out = { ...out, stats: media.stats };
  }
  if (media.audioUrls.length) {
    try {
      const timeline = await transcribeAudioToTimeline(media.audioUrls);
      if (timeline && isTimelineCopy(timeline) && timeline.length >= 8) {
        const full = timeline + (media.desc ? "\n\n视频简介：" + media.desc : "");
        return { ...out, copy_text: full.slice(0, 7800), copySource: "transcript" };
      }
    } catch { /* fallback to chapter */ }
  }
  if (media.chapterCopy) {
    return { ...out, copy_text: media.chapterCopy, copySource: "chapter" };
  }
  if (!out.copy_text && media.desc) {
    return { ...out, copy_text: "视频简介：" + media.desc, copySource: "desc" };
  }
  return { ...out, copySource: existing ? "chapter" : "desc" };
}

async function resolveDouyinUrl(rawUrl: string): Promise<string> {
  try {
    const r = await fetch(rawUrl, { headers: DEFAULT_HEADERS, redirect: "follow" });
    if (r.url) return r.url;
  } catch { /* fallback */ }
  try {
    const r2 = await fetch(rawUrl, { headers: DEFAULT_HEADERS, redirect: "manual" });
    const loc = r2.headers.get("location") || "";
    if (loc) return loc;
  } catch { /* fallback */ }
  return rawUrl;
}

async function extractDouyin(rawUrl: string, forceTranscript = false): Promise<Extracted | null> {
  const resolved = await resolveDouyinUrl(rawUrl);
  const m = resolved.match(/\/(?:video|note|slides)\/(\d+)/) ||
            rawUrl.match(/\/(?:video|note|slides)\/(\d+)/) ||
            resolved.match(/[?&]aweme_id=(\d+)/) ||
            rawUrl.match(/[?&]aweme_id=(\d+)/);
  if (!m) return null;
  const awemeId = m[1];
  const shareType = (resolved.includes("/note/") || resolved.includes("/slides/")) ? "note" : "video";
  const shareUrl = "https://www.iesdouyin.com/share/" + (shareType === "note" ? "note" : "video") + "/" + awemeId + "/";

  // 需要逐字稿时直接走 Hyperbrowser（避免国内直连超时/失败浪费十几秒，也不重复消耗额度）
  if (forceTranscript) {
    const hbFast = await hyperbrowserDouyinMedia(awemeId, shareType);
    if (hbFast.desc || hbFast.audioUrls.length || hbFast.cover) {
      const baseFast: Extracted = {
        cover: hbFast.cover,
        title: (hbFast.desc || "").slice(0, 140),
        copy_text: hbFast.chapterCopy || (hbFast.desc ? "视频简介：" + hbFast.desc : ""),
        stats: hbFast.stats,
        source: "hyperbrowser",
      };
      return enrichDouyinCopy(baseFast, awemeId, true, hbFast, shareType);
    }
  }

  // 第一层：分享页 _ROUTER_DATA
  let shared: Record<string, unknown> | null = null;
  try {
    const html = await fetchText(shareUrl);
    const rm = html.match(/_ROUTER_DATA\s*=\s*(\{.*?\})\s*<\/script>/s);
    if (rm) {
      const parsed = JSON.parse(rm[1]) as unknown;
      shared = findFirst(parsed, isAwemeDetail);
      if (shared && isTimelineCopy(buildDouyinCopy(shared))) return normalizeAweme(shared);
    }
  } catch { /* next layer */ }

  // 第二层：官方 detail API（快速尝试一次）
  const official = await fetchAwemeDetailById(awemeId, shareType);
  if (official) return enrichDouyinCopy(normalizeAweme(official), awemeId, forceTranscript, undefined, shareType);
  if (shared) return enrichDouyinCopy(normalizeAweme(shared), awemeId, forceTranscript, undefined, shareType);

  // 第三层：直接走 Hyperbrowser 云浏览器（不依赖服务端直连成功，封面/数据/音频一并取回）
  const hb = await hyperbrowserDouyinMedia(awemeId, shareType);
  if (hb.desc || hb.audioUrls.length || hb.cover) {
    const base: Extracted = {
      cover: hb.cover,
      title: (hb.desc || "").slice(0, 140),
      copy_text: hb.chapterCopy || (hb.desc ? "视频简介：" + hb.desc : ""),
      stats: hb.stats,
      source: "hyperbrowser",
    };
    return enrichDouyinCopy(base, awemeId, forceTranscript, hb, shareType);
  }

  // 第四层：Browserless（兼容旧配置）
  const b = await browserlessDouyin(shareUrl);
  if (b) {
    const d = findAwemeDetail(b) || b;
    return enrichDouyinCopy(normalizeAweme(d), awemeId, forceTranscript, undefined, shareType);
  }
  return null;
}

// ---------- 小红书 ----------
async function resolveUrlSafe(rawUrl: string, timeoutMs = 10000): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(rawUrl, { headers: DEFAULT_HEADERS, redirect: "follow", signal: ctrl.signal });
    clearTimeout(timer);
    return r.url || rawUrl;
  } catch {
    clearTimeout(timer);
    return rawUrl;
  }
}

function extractXhsVideoUrls(note: Record<string, unknown>): string[] {
  const out: string[] = [];
  const video = note["video"];
  if (!video || typeof video !== "object") return out;
  const media = (video as Record<string, unknown>)["media"];
  if (!media || typeof media !== "object") return out;
  const stream = (media as Record<string, unknown>)["stream"];
  if (!stream || typeof stream !== "object") return out;
  for (const arr of Object.values(stream as Record<string, unknown>)) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const so = item as Record<string, unknown>;
      const mu = String(so["masterUrl"] || so["master_url"] || "");
      if (mu && !out.includes(mu)) out.push(mu);
      const bu = so["backupUrls"] || so["backup_urls"];
      if (Array.isArray(bu)) for (const u of bu) { const s = String(u); if (s && !out.includes(s)) out.push(s); }
    }
  }
  return out;
}

async function extractXiaohongshuNative(rawUrl: string): Promise<{ base: Extracted; desc: string; videoUrls: string[]; isVideo: boolean } | null> {
  try {
    const resolved = await resolveUrlSafe(rawUrl, 10000);
    const html = await fetchText(resolved, { ...DEFAULT_HEADERS, Referer: "https://www.xiaohongshu.com/" }, 12000);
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
    const desc = cleanCopy(note["desc"]);
    const t = String(note["title"] || "").trim();
    const videoUrls = extractXhsVideoUrls(note).map(clean);
    const isVideo = note["type"] === "video" || videoUrls.length > 0;
    const base: Extracted = {
      cover: clean(cover),
      title: (t || desc).slice(0, 140),
      copy_text: desc,
      stats: {
        likes: toNum(ii["likedCount"]),
        favorites: toNum(ii["collectedCount"]),
        comments: toNum(ii["commentCount"]),
        shares: toNum(ii["shareCount"]),
      },
      source: "xiaohongshu",
    };
    return { base, desc, videoUrls, isVideo };
  } catch { return null; }
}

async function extractXiaohongshu(rawUrl: string, forceTranscript = false): Promise<Extracted | null> {
  // 原生 SSR 多数情况下只有空壳或没有视频流，所以并行准备效率坊真实视频直链解析作为主力/兜底
  const nativeP = extractXiaohongshuNative(rawUrl);
  const xlfP = xiaolvFangParseMedia(rawUrl);
  const [nat, m] = await Promise.all([nativeP, xlfP]);

  const candidates: string[] = [];
  if (m && m.videoUrl) candidates.push(m.videoUrl);
  if (nat && nat.videoUrls.length) {
    for (const u of nat.videoUrls) if (!candidates.includes(u)) candidates.push(u);
  }

  const desc = cleanCopy((nat && nat.desc) || (m && m.desc) || (nat && nat.base.copy_text) || "");
  const title = ((nat && nat.base.title) || (m && m.title) || desc || "").trim().slice(0, 140);
  const cover = (nat && nat.base.cover) || (m && m.cover) || "";
  const stats = (nat && nat.base.stats) || { likes: 0, favorites: 0, comments: 0, shares: 0 };
  const out: Extracted = { cover, title, copy_text: desc || title, stats, source: "xiaohongshu" };

  if (!candidates.length) {
    // 图文笔记或解析失败：有文案则返回文案，标记 noSpeech 避免同一页会话内反复转写
    if (out.copy_text || out.title || out.cover) return { ...out, noSpeech: true };
    return null;
  }
  const r = await transcribeMediaUrlsToTimeline(candidates, "https://www.xiaohongshu.com/");
  if (r.timeline && isTimelineCopy(r.timeline)) {
    const full = (r.timeline + (desc ? "\n\n视频简介：" + desc : "")).slice(0, 7800);
    return { ...out, copy_text: full, copySource: "transcript" };
  }
  return { ...out, copySource: "desc", noSpeech: r.noSpeech };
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
  if (/xiaohongshu\.com|xhslink\.com|rednote\.com/.test(u)) return "xiaohongshu";
  if (/weixin\.qq\.com\/sph|channels\.weixin\.qq\.com/.test(u)) return "shipinhao";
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

  // 抖音保持原重试策略；视频号/小红书最多尝试 2 次（首次若只拿到简介且非无人声，再补试一次）
  const isSpOrXhs = platform === "shipinhao" || platform === "xiaohongshu";
  const maxAttempts = platform === "douyin" ? (forceTranscript ? 1 : 2) : (isSpOrXhs ? 2 : 1);
  for (let i = 1; i <= maxAttempts; i++) {
    attempts = i;
    try {
      if (platform === "shipinhao") result = await extractShipinhao(url, forceTranscript);
      else if (platform === "douyin") result = await extractDouyin(url, forceTranscript);
      else if (platform === "xiaohongshu") result = await extractXiaohongshu(url, forceTranscript);
      else result = null;
      if (result) {
        if (!isSpOrXhs && (result.cover || result.stats.likes > 0 || result.title)) break;
        if (isSpOrXhs && (isTimelineCopy(result.copy_text || "") || result.noSpeech || i >= maxAttempts)) break;
      }
    } catch { /* retry */ }
    if (i < maxAttempts) await new Promise((r) => setTimeout(r, 2500));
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
    no_speech: Boolean(result.noSpeech),
    stats: result.stats,
    source: result.source,
    attempts,
    persisted: Boolean(permanent),
    persistErr: lastPersistErr,
  });
});
