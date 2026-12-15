const CACHE_NAME = 'feur-lms-shell-v3-academic';
const CORE_ASSETS = ['./','./index.html','./api-bridge.js'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(CORE_ASSETS)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('feur-lms-shell-')&&k!==CACHE_NAME).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const req=event.request, url=new URL(req.url);
  if(req.method!=='GET'||url.origin!==self.location.origin||url.search) return;
  if(req.mode!=='navigate'&&!['script','style','image','font','manifest'].includes(req.destination)) return;
  event.respondWith(fetch(req).then(response=>{
    if(response.ok){const copy=response.clone();event.waitUntil(caches.open(CACHE_NAME).then(cache=>cache.put(req,copy)).catch(()=>{}));}
    return response;
  }).catch(async()=>await caches.match(req)||(req.mode==='navigate'?await caches.match('./index.html'):null)||Response.error()));
});
