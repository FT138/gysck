/* 素材库 Service Worker
   策略：只缓存本站静态资源；Supabase 的登录/数据请求一律走网络，保证实时。
   静态资源采用网络优先，部署新功能后刷新一次即可生效；离线时回退缓存。 */
const CACHE = 'sucaiku-static-v6';
const BASE = self.location.pathname.replace(/sw\.js$/, '');
const ASSETS = [
  BASE,
  BASE + 'index.html',
  BASE + 'style.css',
  BASE + 'app.js',
  BASE + 'config.js',
  BASE + 'supabase.js',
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
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);

  // 只处理 GET；跨域（Supabase）请求全部交给网络，不缓存
  if (req.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;

  // 静态资源：网络优先，离线回退缓存
  e.respondWith(
    fetch(req)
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
