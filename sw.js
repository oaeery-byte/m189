const CACHE = 'mosque189-v10';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
    e.waitUntil(
        caches.keys()
            .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', e => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);

    // مزامنة Gun (خادمك أو غيره): لا نتدخل
    // طلبات البيانات للخادم: ما نخزنها أبداً
    var isApi = /^\/(sync|state|mosques|auth|admin|mosque\/update)$/.test(url.pathname);
    if (isApi || url.hostname.endsWith('herokuapp.com') || url.hostname.endsWith('peer.ooo')) return;
    if (url.origin !== self.location.origin && url.hostname.endsWith('onrender.com')) return;

    // الصفحة نفسها: الشبكة أولاً ليصلك أي تحديث، وإن لم يوجد إنترنت فالنسخة المحفوظة
    if (req.mode === 'navigate') {
        e.respondWith(
            fetch(req).then(res => {
                const copy = res.clone();
                caches.open(CACHE).then(c => c.put('index.html', copy));
                return res;
            }).catch(() => caches.match('index.html'))
        );
        return;
    }

    // بقية الملفات (الأيقونات ومكتبة Gun): من الذاكرة أولاً مع تحديثها في الخلفية
    e.respondWith(
        caches.match(req).then(hit => {
            const net = fetch(req).then(res => {
                if (res && (res.ok || res.type === 'opaque')) {
                    const copy = res.clone();
                    caches.open(CACHE).then(c => c.put(req, copy));
                }
                return res;
            }).catch(() => hit);
            return hit || net;
        })
    );
});

self.addEventListener('notificationclick', e => {
    e.notification.close();
    e.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
            for (const c of list) { if ('focus' in c) return c.focus(); }
            return self.clients.openWindow('./');
        })
    );
});

// تنبيه من الخادم: يوصل حتى لو التطبيق مسكّر
self.addEventListener('push', e => {
    let d = {};
    try { d = e.data ? e.data.json() : {}; } catch (er) { d = { title: e.data ? e.data.text() : 'تنسيق المسجد' }; }
    e.waitUntil(self.registration.showNotification(d.title || 'تنسيق المسجد', {
        body: d.body || '', icon: 'icon-192.png', badge: 'icon-192.png', tag: d.tag || 'imam-status',
        renotify: true, vibrate: [200, 100, 200], lang: 'ar', dir: 'rtl'
    }));
});
