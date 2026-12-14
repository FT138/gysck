// 素材库：自动提取封面与互动数据（Supabase Edge Function）
// 主路径：转发到已跑通的 Content-Scraper 线上提取服务（Browserless 真实浏览器渲染，
//         可绕过抖音/小红书反爬），再把结果映射成网页期望的字段。
// 视频号：weixin.qq.com/sph/ 走官方 finder-preview 匿名接口，可拿封面/文案/互动数据；
//         封面链接带临时 token 会过期，下载后转存到 Supabase Storage 永久保存。
// 重试：线上提取服务是免费版，首次调用常因冷启动返回空数据/超时，这里自动重试。
// 兜底路径：Vercel 服务不可用时，退回直接解析分享页 og:image / 内嵌数据。
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SCRAPER_ENDPOINT =
  "https://content-scraperzip.vercel.app/api/materials/extract";
const MAX_ATTEMPTS = 3;

const SPH_HOST = "https://channels.weixin.qq.com";
const SPH_FEED_API = SPH_HOST + "/finder-preview/api/feed/get_feed_info";
const SPH_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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

function parseNum(raw: unknown): number {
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

function isGoodResult(d: any): boolean {
  if (!d) return false;
  const cover = String(d.coverImageUrl || "").trim();
  const likes = parseNum(d.likeCount);
  const favorites = parseNum(d.collectCount);
  const comments = parseNum(d.commentCount);
  const shares = parseNum(d.shareCount);
  return !!cover || likes > 0 || favorites > 0 || comments > 0 || shares > 0;
}

function mapResult(d: any, attempts: number) {
  return json({
    cover: String(d.coverImageUrl || "").trim(),
    title: String(d.caption || "").trim(),
    stats: {
      likes: parseNum(d.likeCount),
      favorites: parseNum(d.collectCount),
      comments: parseNum(d.commentCount),
      shares: parseNum(d.shareCount),
    },
    source: "scraper",
    attempts,
  });
}

// —— 视频号：官方预览页匿名接口 ——
function sphShortId(url: string): string {
  let m = url.match(/weixin\.qq\.com\/sph\/([A-Za-z0-9_-]+)/i);
  if (m) return m[1];
  m = url.match(/finder-preview\/pages\/sph\?id=([A-Za-z0-9_-]+)/i);
  if (m) return m[1];
  m = url.match(/[?&]id=([A-Za-z0-9_-]+)/i);
  return m ? m[1] : "";
}

// 把带临时 token 的封面下载下来，转存到 Supabase Storage，返回永久公开 URL
async function persistCoverToStorage(imageUrl: string, id: string): Promise<string> {
  const supabaseUrl =
    (Deno.env.get("SUPABASE_URL") || "https://ufzzeukqpfrnsyfjahth.supabase.co").replace(/\/+$/, "");
  // 用 publishable(anon) key 上传：bucket 已建好且配置了 anon insert policy。
  // Edge Function 环境里 service_role key 不保证注入，故不依赖它。
  const anonKey =
    "sb_publishable_YSu8HYsUqL7u_HVgpQSnww_rVrqt7MU";
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    const resp = await fetch(imageUrl, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) return "";
    const buf = await resp.arrayBuffer();
    if (buf.byteLength < 100 || buf.byteLength > 8388608) return "";

    // 规范化 MIME：抖音/视频号常返回非标准的 image/jpg，Storage 只接受 image/jpeg
    const rawType = (resp.headers.get("content-type") || "image/jpeg").toLowerCase();
    const contentType = rawType.includes("png") ? "image/png" :
      rawType.includes("webp") ? "image/webp" :
      rawType.includes("gif") ? "image/gif" : "image/jpeg";
    const ext = contentType.split("/")[1];
    const path = "sph/" + id + "-" + Date.now() + "." + ext;

    const up = await fetch(supabaseUrl + "/storage/v1/object/covers/" + path, {
      method: "POST",
      headers: {
        apikey: anonKey,
        Authorization: "Bearer " + anonKey,
        "Content-Type": contentType,
        "x-upsert": "true",
      },
      body: buf,
    });
    if (!up.ok) return "";
    return supabaseUrl + "/storage/v1/object/public/covers/" + path;
  } catch {
    return "";
  }
}

async function extractShipinhao(url: string) {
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
    const rawCover = String(feed.coverUrl || "").trim();
    // 封面转存到自己的存储，避免临时 token 过期；失败则退回原链接
    const cover = rawCover ? await persistCoverToStorage(rawCover, id) : "";
    const caption = String(feed.description || "").trim();
    return {
      cover: cover || rawCover,
      title: caption.slice(0, 140),
      stats: {
        likes: parseNum(feed.likeCountFmt),
        favorites: parseNum(feed.favCountFmt),
        comments: parseNum(feed.commentCountFmt),
        shares: parseNum(feed.forwardCountFmt),
      },
      source: "shipinhao",
    };
  }
  return null;
}

// —— 兜底：直接解析 HTML（原逻辑） ——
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
  const m =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? clean(m[1]).slice(0, 120) : "";
}

async function fallbackParse(url: string) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const resp = await fetch(url, {
      redirect: "follow",
      signal: ctrl.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    const html = (await resp.text()).slice(0, 2_000_000);
    return {
      cover: pickCover(html),
      title: pickTitle(html),
      stats: { likes: 0, favorites: 0, comments: 0, shares: 0 },
      source: "fallback",
    };
  } finally {
    clearTimeout(timer);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "只支持 POST" }, 405);

  let url = "";
  try {
    const body = await req.json();
    url = String(body?.url || "").trim();
  } catch {
    return json({ error: "请求格式不对" }, 400);
  }
  if (!/^https?:\/\//i.test(url)) return json({ error: "链接不对" }, 400);

  // 视频号：走官方匿名接口（优先，成功率最高）
  if (/weixin\.qq\.com\/sph\/|channels\.weixin\.qq\.com\/finder-preview/i.test(url)) {
    try {
      const r = await extractShipinhao(url);
      if (r && (r.cover || r.stats.likes > 0 || r.stats.comments > 0)) {
        return json({ ...r, attempts: 1 });
      }
    } catch {
      // 落到主路径重试
    }
  }

  // 主路径：调用线上提取服务，失败/空数据自动重试
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 45000);
      const resp = await fetch(SCRAPER_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (resp.ok) {
        const d = await resp.json();
        if (isGoodResult(d)) return mapResult(d, attempt);
      }
    } catch {
      // 本次失败，进入下一次重试
    }
    if (attempt < MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }

  // 全部重试失败，落到兜底
  try {
    const r = await fallbackParse(url);
    return json({ ...r, attempts: MAX_ATTEMPTS });
  } catch (e) {
    return json({ cover: "", error: String((e as Error)?.message || e) });
  }
});
