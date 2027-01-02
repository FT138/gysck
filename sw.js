/* 素材库 Service Worker
   策略：只缓存本站静态资源；Supabase 的登录/数据请求一律走网络，保证实时。
   静态资源网络优先（绕过浏览器 HTTP 缓存），离线回退缓存；
   新版本激活时自动刷新已打开的旧页面，避免一直看到旧版界面。 */
const CACHE = 'sucaiku-static-v10';
const V = '10';
const BASE = self.location.pathname.replace(/sw\.js$/, '');
const ASSETS = [
  BASE,
  BASE + 'index.html?v=' + V,
  BASE + 'style.css?v=' + V,
  BASE + 'app.js?v=' + V,
  BASE + 'config.js?v=' + V,
  BASE + 'supabase.js?v=' + V,
  BASE + 'vendor/xlsx.full.min.js',
  BASE + 'manifest.webmanifest',
  BASE + 'icon-192.png',
  BASE + 'icon-512.png',
  BASE + 'apple-touch-icon.png',
  BASE + 'favicon-96.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((list) => Promise.all(list.map((c) => {
        try {
          if (c.navigate && c.url.indexOf('sw=' + V) === -1) {
            const u = new URL(c.url);
            u.searchParams.set('sw', V);
            return c.navigate(u.toString());
          }
        } catch (_) { /* ignore */ }
        return Promise.resolve();
      })))
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);

  // 只处理 GET；跨域（Supabase）请求全部交给网络，不缓存
  if (req.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;

  // 静态资源：网络优先且绕过浏览器 HTTP 缓存，离线回退缓存
  e.respondWith(
    fetch(req, { cache: 'no-store' })
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
