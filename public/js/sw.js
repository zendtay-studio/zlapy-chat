/* La versión sale de /js/build.js: la MISMA que enseña Ajustes > Información
   técnica, para que el número visible y la caché no se desincronicen. */
importScripts('/js/build.js');
const CACHE = 'zlapy-v' + ZLAPY_BUILD;
const SHELL = ['/', '/index.html', '/login.html', '/profile.html', '/stories.html', '/view.html', '/sticker-creator.html', '/css/fonts.css', '/fonts/outfit/outfit-latin.woff2', '/fonts/outfit/outfit-latin-ext.woff2', '/css/theme.css', '/css/login.css', '/css/popmenu.css', '/css/emoji-picker.css', '/css/avatar-editor.css', '/css/sticker-editor.css', '/files/emoji/index.json', '/files/emoji/smileys-emotion.json', '/files/emoji/animals-nature.json', '/files/emoji/travel-places.json', '/files/emoji/activities.json', '/files/emoji/objects.json', '/files/emoji/symbols.json', '/files/emoji/flags.json', '/js/appearance.js', '/js/theme.js', '/js/button-theme.js', '/js/markdown-chat.js', '/js/system-messages.js', '/js/presence.js', '/js/story-row.js', '/js/fecha-flotante.js', '/js/group-id.js', '/js/build.js', '/js/interaction-guard.js', '/js/popmenu.js', '/js/emoji-picker.js', '/js/avatar-editor.js', '/js/animated-webp.js', '/js/local-data.js', '/js/sticker-editor.js', '/js/vendor/bbot-face.js', '/image/isotype-308.webp', '/image/isotype-512-full.webp', '/manifest.webmanifest'];
// Rutas navegables de la app. Sólo estas navigaciones pueden
// servirse desde la caché cuando no hay red: para el resto de rutas del
// mismo origen (p. ej. /privacy.html) no se inventa un shell que el
// usuario no pidió, se deja que la petición falle de forma explícita.
const NAV_SHELL = ['/', '/index.html', '/login.html', '/profile.html', '/stories.html', '/view.html', '/sticker-creator.html'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  // Solo GET same-origin; ni websockets ni recursos externos.
  if (e.request.method !== 'GET' || u.pathname.startsWith('/ws') || u.origin !== self.location.origin) return;
  // Solo la navegación y los archivos del SHELL tienen respaldo
  // offline. Las APIs (JSON) y los blobs no se sirven de caché: ante fallo de
  // red devuelven el error real en vez de un 504 vacío que enmascaraba bugs.
  const isNavigation = e.request.mode === 'navigate';
  const isShellAsset = SHELL.some(path => u.pathname === path || u.pathname + u.search === path);
  if (!isNavigation && !isShellAsset) return;
  // Una navegación fuera del alcance de la app no se intercepta: no se le
  // sirve el shell cacheado como si fuera la página pedida.
  if (isNavigation && !NAV_SHELL.includes(u.pathname)) return;
  e.respondWith(
    fetch(new Request(e.request, { cache: 'no-store' })).catch(() =>
      caches.match(e.request).then(resp => {
        if (resp) return resp;
        // La caché no tiene esa ruta: sólo se recurre al índice cuando la
        // navegación pedía el propio índice.
        if (isNavigation && (u.pathname === '/' || u.pathname === '/index.html'))
          return caches.match('/').then(r => r || new Response('', { status: 504, statusText: 'Gateway Timeout' }));
        return new Response('', { status: 504, statusText: 'Gateway Timeout' });
      })
    )
  );
});
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { }
  e.waitUntil(self.registration.showNotification(d.title || 'Zlapy', {
    body: d.body || 'Tienes un mensaje nuevo',
    tag: d.tag || 'chat',
    renotify: !!d.renotify,
    requireInteraction: !!d.requireInteraction,
    vibrate: d.vibrate || [100, 50, 100],
    /* Icono = foto de perfil del remitente (URL del servidor); badge = el
       iso de la app en la barra de estado. */
    icon: d.icon || '/image/isotype-308.webp',
    badge: '/image/isotype-308.webp',
    lang: 'es',
    data: { url: d.url || '/' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  /* Solo se navega a rutas propias: la URL viene del servidor (no del
     usuario), pero el service worker es el último sitio donde conviene
     comprobarlo antes de abrir una ventana. */
  let destino = '/';
  try {
    const parsed = new URL(url, self.location.origin);
    destino = parsed.origin === self.location.origin ? parsed.pathname + parsed.search : '/';
  } catch (err) { destino = '/'; }
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async list => {
    /* `navigate` no está en todos los motores y puede rechazar en clientes
       especiales (about:blank, etc.): en ese caso se intenta con el siguiente
       y, si nada funciona, se abre una ventana nueva. */
    for (const c of list) {
      if (!('focus' in c)) continue;
      try {
        if ('navigate' in c) await c.navigate(destino);
        await c.focus();
        return;
      } catch (err) { /* este cliente no sirve: el siguiente */ }
    }
    try { if (clients.openWindow) await clients.openWindow(destino); } catch (err) { }
  }));
});
