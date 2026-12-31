// خادم مزامنة لعدة مساجد
// يحفظ في قاعدة بيانات Neon إذا وُجد DATABASE_URL، وإلا في ملف state.json (ينمسح مع إعادة التشغيل في Render المجاني)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');

const PORT = process.env.PORT || 8765;
const FILE = path.join(__dirname, 'state.json');
const DB_URL = process.env.DATABASE_URL || '';
const ADMIN_CODE = process.env.ADMIN_CODE || '';   // رمز صاحب التطبيق لإضافة المساجد وتغيير رموزها
const ROLES = ['imam', 'muadhin'];
const STATES = ['coming', 'absent', 'waiting'];
const MAX_MOSQUES = 300;
const DEFAULT_ID = '189';
// ملفات الصفحة اللي يقدّمها الخادم نفسه (بدل Netlify)
const STATIC = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/sw.js': ['sw.js', 'application/javascript; charset=utf-8'],
    '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
    '/icon-192.png': ['icon-192.png', 'image/png'],
    '/icon-512.png': ['icon-512.png', 'image/png'],
    '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png']
};

// mosques[id] = { id, name, city, lat, lng, hash: {imam, muadhin}, status: {state, ts}, abs: {يوم: {دور: {v, on}}} }
let mosques = {};
let ready = false;

function newMosque(id, name, city, lat, lng) {
    return { id: id, name: name, city: city, lat: lat, lng: lng, hash: { imam: '', muadhin: '' },
             status: { state: 'waiting', ts: 0 }, abs: {}, subs: [] };
}
function defaultMosque() {
    return newMosque(DEFAULT_ID, 'مسجد مضيف بن سعيدان (189)', 'المجمعة', 25.9039, 45.3453);
}

// ===== الرموز السرية (تنحفظ مشفّرة، ما تنحفظ كما هي) =====
function hashCode(code) {
    const salt = crypto.randomBytes(16).toString('hex');
    return salt + ':' + crypto.scryptSync(String(code), salt, 32).toString('hex');
}
function checkCode(stored, code) {
    if (!stored || typeof code !== 'string' || !code) return false;
    const parts = stored.split(':');
    const a = Buffer.from(parts[1], 'hex');
    const b = crypto.scryptSync(code, parts[0], 32);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// الدور مسموح إذا رمزه صحيح، أو إذا المسجد ما له رمز لهذا الدور بعد
function allowed(m, role, code) {
    if (ROLES.indexOf(role) < 0) return false;
    if (!m.hash[role]) return true;
    return checkCode(m.hash[role], code);
}
function adminOk(code) {
    if (!ADMIN_CODE || typeof code !== 'string') return false;
    const a = Buffer.from(code), b = Buffer.from(ADMIN_CODE);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ===== إعدادات عامة (مفاتيح التنبيهات) =====
let config = {};
let configDirty = false;

// ===== الحفظ =====
let pool = null;
if (DB_URL) {
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: DB_URL, max: 3 });
    pool.on('error', e => console.error('db error', e.message));
}
const dirty = new Set();
let saveTimer = null, saving = false;
function markDirty(id) {
    dirty.add(id);
    if (!saveTimer) saveTimer = setTimeout(flush, 500);
}
async function flush() {
    saveTimer = null;
    if (saving) { saveTimer = setTimeout(flush, 500); return; }
    saving = true;
    try {
        if (pool && configDirty) {
            configDirty = false;
            try {
                await pool.query('INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
                    ['main', JSON.stringify(config)]);
            } catch (e) { configDirty = true; console.error('config save failed', e.message); }
        }
        if (pool) {
            const ids = Array.from(dirty); dirty.clear();
            for (const id of ids) {
                if (!mosques[id]) continue;
                try {
                    await pool.query(
                        'INSERT INTO mosques (id, data, updated_at) VALUES ($1, $2, now()) ' +
                        'ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
                        [id, JSON.stringify(mosques[id])]);
                } catch (e) { dirty.add(id); console.error('save failed', e.message); }
            }
            if ((dirty.size || configDirty) && !saveTimer) saveTimer = setTimeout(flush, 5000);
        } else {
            dirty.clear();
            configDirty = false;
            try { fs.writeFileSync(FILE, JSON.stringify({ mosques: mosques, config: config })); } catch (e) {}
        }
    } finally { saving = false; }
}

function readFileState() {
    try {
        const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (j && j.mosques) return j.mosques;
        if (j && (j.status || j.abs)) {           // الصيغة القديمة (مسجد واحد)
            const m = defaultMosque();
            if (j.status) m.status = j.status;
            if (j.abs) m.abs = j.abs;
            return { [DEFAULT_ID]: m };
        }
    } catch (e) { /* أول تشغيل */ }
    return null;
}

async function load() {
    if (pool) {
        await pool.query('CREATE TABLE IF NOT EXISTS mosques (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
        await pool.query('CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value JSONB NOT NULL)');
        const c = await pool.query("SELECT value FROM config WHERE key = 'main'");
        config = (c.rows[0] && c.rows[0].value) || {};
        const r = await pool.query('SELECT id, data FROM mosques');
        mosques = {};
        r.rows.forEach(row => { mosques[row.id] = row.data; });
        if (!mosques[DEFAULT_ID]) {
            const old = readFileState();
            mosques[DEFAULT_ID] = (old && old[DEFAULT_ID]) || defaultMosque();
            markDirty(DEFAULT_ID);
        }
    } else {
        mosques = readFileState() || {};
        try { config = JSON.parse(fs.readFileSync(FILE, 'utf8')).config || {}; } catch (e) { config = {}; }
        if (!mosques[DEFAULT_ID]) mosques[DEFAULT_ID] = defaultMosque();
    }
    Object.keys(mosques).forEach(id => {
        const m = mosques[id];
        m.hash = m.hash || { imam: '', muadhin: '' };
        m.status = m.status || { state: 'waiting', ts: 0 };
        m.abs = m.abs || {};
        m.subs = Array.isArray(m.subs) ? m.subs : [];
        if (prune(m)) markDirty(id);
    });
    // مفاتيح التنبيهات: تنصنع مرة وحدة وتنحفظ في قاعدة البيانات
    if (!config.vapid) { config.vapid = webpush.generateVAPIDKeys(); configDirty = true; markDirty(DEFAULT_ID); }
    webpush.setVapidDetails('https://m189.onrender.com', config.vapid.publicKey, config.vapid.privateKey);
    ready = true;
    console.log('loaded ' + Object.keys(mosques).length + ' mosque(s) from ' + (pool ? 'database' : 'file'));
}

// ===== منطق المزامنة (نفس القواعد القديمة) =====
// بدون سجل: ما نحتفظ بأي يوم مضى، والحالة تنمسح إذا مر عليها يوم
function prune(m) {
    const cut = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    let changed = false;
    Object.keys(m.abs).forEach(k => { if (k < cut) { delete m.abs[k]; changed = true; } });
    if (m.status.ts && m.status.ts < Date.now() - 24 * 3600e3) { m.status = { state: 'waiting', ts: 0 }; changed = true; }
    return changed;
}

function mergeAbs(m, remote, roles) {
    let changed = false;
    if (!remote || typeof remote !== 'object' || !roles.length) return false;
    const keys = Object.keys(remote).slice(0, 400);
    for (const dk of keys) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
        const r = remote[dk];
        if (!r || typeof r !== 'object') continue;
        for (const role of roles) {
            const e = r[role];
            if (!e || typeof e.v !== 'number' || !isFinite(e.v) || e.v < 0 || e.v > 1e6) continue;
            const v = Math.floor(e.v), on = !!e.on;
            if (!m.abs[dk]) m.abs[dk] = {};
            const cur = m.abs[dk][role];
            if (!cur || v > cur.v || (v === cur.v && on && !cur.on)) {
                m.abs[dk][role] = { v: v, on: on };
                changed = true;
            }
        }
    }
    return changed;
}

function applyPending(m, p) {
    if (!p || STATES.indexOf(p.state) < 0) return false;
    const age = Math.min(Math.max(Number(p.age) || 0, 0), 6 * 3600e3);
    const ts = Date.now() - age;
    if (ts > m.status.ts) { m.status = { state: p.state, ts: ts }; return true; }
    return false;
}

function info(m) {
    return { id: m.id, name: m.name, city: m.city, lat: m.lat, lng: m.lng,
             locked: { imam: !!m.hash.imam, muadhin: !!m.hash.muadhin } };
}
function snapshot(m, extra) {
    const o = { now: Date.now(), status: m.status, abs: m.abs, mosque: info(m) };
    for (const k in extra || {}) o[k] = extra[k];
    return o;
}
function list() {
    return Object.keys(mosques).map(id => ({ id: id, name: mosques[id].name, city: mosques[id].city }))
        .sort((a, b) => a.id === DEFAULT_ID ? -1 : b.id === DEFAULT_ID ? 1 : a.name.localeCompare(b.name, 'ar'));
}

function cleanName(s) { return typeof s === 'string' ? s.replace(/[<>]/g, '').trim().slice(0, 60) : ''; }
function cleanPlace(b) {
    const lat = Number(b.lat), lng = Number(b.lng), city = cleanName(b.city);
    if (!city || !isFinite(lat) || !isFinite(lng) || lat < 15 || lat > 33 || lng < 33 || lng > 57) return null;
    return { city: city, lat: lat, lng: lng };
}
function newId() {
    let n = 1;
    Object.keys(mosques).forEach(id => { const x = Number(id.replace(/^m/, '')); if (id[0] === 'm' && x >= n) n = x + 1; });
    return 'm' + n;
}

// ===== التنبيهات (Web Push) =====
const MAX_SUBS = 60;
function cleanSub(sub) {
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 1000) return null;
    const k = sub.keys || {};
    if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 200 || k.auth.length > 100) return null;
    return { endpoint: sub.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } };
}
function pushTo(m, payload, skipEndpoint, filter) {
    const body = JSON.stringify(payload);
    (m.subs || []).forEach(s => {
        if (s.endpoint === skipEndpoint || (filter && !filter(s))) return;
        webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, { TTL: 1800, urgency: 'high' })
            .catch(e => {
                if (e.statusCode === 404 || e.statusCode === 410) {
                    m.subs = m.subs.filter(x => x.endpoint !== s.endpoint);
                    markDirty(m.id);
                } else console.error('push failed', e.statusCode || e.message);
            });
    });
}
const ROLE_AR = { imam: 'الإمام', muadhin: 'المؤذن' };
function dayLabel(dk) {
    const today = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 27 * 3600e3).toISOString().slice(0, 10);
    if (dk === today) return 'اليوم';
    if (dk === tomorrow) return 'بكرة';
    const p = dk.split('-');
    return 'يوم ' + Number(p[2]) + '/' + Number(p[1]);
}

// مواقيت الصلاة (أم القرى) بنفس حساب الصفحة، عشان تذكير ما قبل الأذان
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI, fixN = (a, b) => a - b * Math.floor(a / b);
function julian(y, mo, d) {
    if (mo <= 2) { y -= 1; mo += 12; }
    const A = Math.floor(y / 100), B = 2 - A + Math.floor(A / 4);
    return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (mo + 1)) + d + B - 1524.5;
}
function sunPos(jd) {
    const D = jd - 2451545.0;
    const g = fixN(357.529 + 0.98560028 * D, 360), q = fixN(280.459 + 0.98564736 * D, 360);
    const L = fixN(q + 1.915 * Math.sin(rad(g)) + 0.020 * Math.sin(rad(2 * g)), 360);
    const e = 23.439 - 0.00000036 * D;
    const RA = fixN(deg(Math.atan2(Math.cos(rad(e)) * Math.sin(rad(L)), Math.cos(rad(L)))) / 15, 24);
    return { decl: deg(Math.asin(Math.sin(rad(e)) * Math.sin(rad(L)))), eqt: fixN(q / 15 - RA + 12, 24) - 12 };
}
function isRamadan(y, mo, d) {
    try {
        const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { month: 'numeric', timeZone: 'Asia/Riyadh' })
            .formatToParts(new Date(Date.UTC(y, mo - 1, d, 9)));
        for (const p of parts) if (p.type === 'month') return Number(p.value) === 9;
    } catch (e) {}
    return false;
}
function prayerTimes(LAT, LNG, y, mo, d) {
    const TZ = 3, jd = julian(y, mo, d) - LNG / 360, sp = sunPos(jd + 0.5);
    const noon = 12 + TZ - LNG / 15 - sp.eqt;
    const angT = a => (1 / 15) * deg(Math.acos((-Math.sin(rad(a)) - Math.sin(rad(sp.decl)) * Math.sin(rad(LAT))) /
        (Math.cos(rad(sp.decl)) * Math.cos(rad(LAT)))));
    const asrAngle = -deg(Math.atan(1 / (1 + Math.tan(rad(Math.abs(LAT - sp.decl))))));
    const maghrib = noon + angT(0.833);
    const h = { 'الفجر': noon - angT(18.5), 'الظهر': noon, 'العصر': noon + angT(asrAngle), 'المغرب': maghrib,
                'العشاء': maghrib + (isRamadan(y, mo, d) ? 120 : 90) / 60 };
    const out = {};
    Object.keys(h).forEach(k => { out[k] = Math.ceil((Date.UTC(y, mo - 1, d) + (h[k] - TZ) * 3600000) / 60000) * 60000; });
    return out;
}
const sentPre = {};
function checkPreAdhan() {
    if (!ready) return;
    const now = Date.now(), sa = new Date(now + 3 * 3600e3);
    Object.keys(mosques).forEach(id => {
        const m = mosques[id];
        if (!(m.subs || []).some(s => s.pre)) return;
        const t = prayerTimes(m.lat, m.lng, sa.getUTCFullYear(), sa.getUTCMonth() + 1, sa.getUTCDate());
        Object.keys(t).forEach(name => {
            const left = t[name] - now, key = id + ':' + t[name];
            if (left > 0 && left <= 10 * 60000 && !sentPre[key]) {
                sentPre[key] = true;
                const hhmm = new Date(t[name]).toLocaleTimeString('ar-SA', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Riyadh' });
                pushTo(m, { title: '⏰ قرّب أذان ' + name, body: 'الأذان الساعة ' + hhmm, tag: 'pre-adhan' }, null, s => s.pre);
            }
        });
    });
    Object.keys(sentPre).forEach(k => { if (Number(k.split(':')[1]) < now - 3600e3) delete sentPre[k]; });
}
setInterval(checkPreAdhan, 30000);

// ===== الطلبات =====
function send(res, code, obj, type) {
    res.writeHead(code, {
        'Content-Type': type || 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store'
    });
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
function readBody(req, cb) {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
    req.on('end', () => {
        let j;
        try { j = JSON.parse(body || '{}'); } catch (e) { j = null; }
        cb(j && typeof j === 'object' ? j : null);
    });
}
function serveStatic(res, entry) {
    fs.readFile(path.join(__dirname, entry[0]), (err, data) => {
        if (err) {
            if (entry[0] === 'index.html') return send(res, 200, 'Mosque server is running', 'text/plain; charset=utf-8');
            return send(res, 404, { error: 'not found' });
        }
        res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache' });
        res.end(data);
    });
}
function mosqueOf(id) { return mosques[typeof id === 'string' && id ? id : DEFAULT_ID] || null; }

const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    const parts = (req.url || '/').split('?');
    const url = parts[0];
    if ((req.method === 'GET' || req.method === 'HEAD') && STATIC[url]) return serveStatic(res, STATIC[url]);
    if (!ready) return send(res, 503, { error: 'starting' });

    if (req.method === 'GET' && url === '/push/key') return send(res, 200, { key: config.vapid.publicKey });
    if (req.method === 'GET' && url === '/mosques') return send(res, 200, { mosques: list() });
    if (req.method === 'GET' && url === '/state') {
        const q = new URLSearchParams(parts[1] || '');
        const m = mosqueOf(q.get('m'));
        return m ? send(res, 200, { now: Date.now(), mosque: info(m) }) : send(res, 404, { error: 'no mosque' });
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });

    readBody(req, j => {
        if (!j) return send(res, 400, { error: 'bad json' });

        if (url === '/sync') {
            const m = mosqueOf(j.mosque);
            if (!m) return send(res, 404, { error: 'no mosque', mosques: list() });
            const role = ROLES.indexOf(j.role) >= 0 ? j.role : null;
            const ok = role ? allowed(m, role, j.code) : false;
            // الصفحات القديمة ما ترسل دور: نقبل منها فقط إذا المسجد ما له رموز بعد (مثل قبل)
            const legacy = !('role' in j);
            const roles = legacy ? ROLES.filter(r => !m.hash[r]) : (ok ? [role] : []);
            const canStatus = legacy ? !m.hash.imam : (ok && role === 'imam');
            const before = JSON.stringify(m.abs);
            const a = canStatus ? applyPending(m, j.pending) : false;
            const b = mergeAbs(m, j.abs, roles);
            const ep = typeof j.ep === 'string' ? j.ep : null;
            if (a && (m.status.state === 'coming' || m.status.state === 'absent')) {
                pushTo(m, m.status.state === 'coming'
                    ? { title: '🟢 الإمام بالطريق', body: 'الإمام في الطريق، انتظروه', tag: 'imam-status' }
                    : { title: '🔁 الإمام يحتاج نائب', body: 'ينوب المؤذن عن الإمام، أقِم الصلاة', tag: 'imam-status' }, ep);
            }
            if (b) {
                const old = JSON.parse(before);
                Object.keys(m.abs).forEach(dk => ROLES.forEach(r => {
                    const n = m.abs[dk][r], o = (old[dk] || {})[r];
                    if (n && n.on && !(o && o.on)) pushTo(m, { title: '📅 ' + ROLE_AR[r] + ' يحتاج نائب ' + dayLabel(dk), body: m.name, tag: 'deputy-' + dk + '-' + r }, ep);
                }));
            }
            if (prune(m) || a || b) markDirty(m.id);
            // خاص: الحالة وأيام النيابة تظهر للإمام والمؤذن برموزهم فقط
            const open = !m.hash.imam && !m.hash.muadhin;
            const visible = legacy ? open : ok;
            if (!visible) return send(res, 200, { now: Date.now(), mosque: info(m), auth: role ? false : null });
            return send(res, 200, snapshot(m, { auth: role ? ok : null, accepted: !j.pending || a || canStatus }));
        }

        // تسجيل الجوال لاستقبال التنبيهات (للإمام والمؤذن برموزهم فقط)
        if (url === '/push/subscribe') {
            const m = mosqueOf(j.mosque);
            if (!m) return send(res, 404, { error: 'no mosque' });
            if (!allowed(m, j.role, j.code)) return send(res, 403, { error: 'wrong code' });
            const sub = cleanSub(j.sub);
            if (!sub) return send(res, 400, { error: 'bad subscription' });
            Object.keys(mosques).forEach(id => {
                const x = mosques[id], n = x.subs.length;
                x.subs = x.subs.filter(s => s.endpoint !== sub.endpoint);
                if (x.subs.length !== n) markDirty(id);
            });
            sub.role = j.role; sub.pre = !!j.pre; sub.at = Date.now();
            m.subs.push(sub);
            if (m.subs.length > MAX_SUBS) m.subs = m.subs.slice(-MAX_SUBS);
            markDirty(m.id);
            return send(res, 200, { ok: true });
        }
        if (url === '/push/unsubscribe') {
            const ep = typeof j.endpoint === 'string' ? j.endpoint : '';
            Object.keys(mosques).forEach(id => {
                const x = mosques[id], n = x.subs.length;
                x.subs = x.subs.filter(s => s.endpoint !== ep);
                if (x.subs.length !== n) markDirty(id);
            });
            return send(res, 200, { ok: true });
        }

        if (url === '/auth') {
            const m = mosqueOf(j.mosque);
            if (!m) return send(res, 404, { error: 'no mosque' });
            return send(res, 200, { ok: allowed(m, j.role, j.code), mosque: info(m) });
        }

        // الإمام يغيّر اسم المسجد أو مدينته
        if (url === '/mosque/update') {
            const m = mosqueOf(j.mosque);
            if (!m) return send(res, 404, { error: 'no mosque' });
            const ok = (m.hash.imam && checkCode(m.hash.imam, j.code)) || adminOk(j.admin);
            if (!ok) return send(res, 403, { error: 'wrong code' });
            if ('name' in j) { const n = cleanName(j.name); if (!n) return send(res, 400, { error: 'bad name' }); m.name = n; }
            if ('city' in j) { const p = cleanPlace(j); if (!p) return send(res, 400, { error: 'bad city' }); Object.assign(m, p); }
            ROLES.forEach(r => {
                const c = j[r + 'Code'];
                if (typeof c === 'string' && c.trim()) {
                    m.hash[r] = hashCode(c.trim().slice(0, 30));
                    m.subs = m.subs.filter(s => s.role !== r || (r === 'imam' && s.endpoint === j.ep));
                }
            });
            markDirty(m.id);
            return send(res, 200, { ok: true, mosque: info(m), mosques: list() });
        }

        // صاحب التطبيق: إضافة مسجد أو تعديل رموزه
        if (url === '/admin') {
            if (!ADMIN_CODE) return send(res, 403, { error: 'no admin code set' });
            if (!adminOk(j.admin)) return send(res, 403, { error: 'wrong code' });
            if (j.action === 'check') return send(res, 200, { ok: true, mosques: list() });
            if (j.action !== 'save') return send(res, 400, { error: 'bad action' });
            let m = j.id ? mosques[j.id] : null;
            if (j.id && !m) return send(res, 404, { error: 'no mosque' });
            if (!m) {
                if (Object.keys(mosques).length >= MAX_MOSQUES) return send(res, 400, { error: 'too many' });
                const n = cleanName(j.name), p = cleanPlace(j);
                if (!n || !p) return send(res, 400, { error: 'name and city needed' });
                m = newMosque(newId(), n, p.city, p.lat, p.lng);
                mosques[m.id] = m;
            } else {
                if (j.name) { const n = cleanName(j.name); if (n) m.name = n; }
                if (j.city) { const p = cleanPlace(j); if (p) Object.assign(m, p); }
            }
            ROLES.forEach(r => {
                const c = j[r + 'Code'];
                if (typeof c === 'string' && c.trim()) m.hash[r] = hashCode(c.trim());
            });
            markDirty(m.id);
            return send(res, 200, { ok: true, mosque: info(m), mosques: list() });
        }

        send(res, 404, { error: 'not found' });
    });
});

setInterval(() => { if (ready) Object.keys(mosques).forEach(id => { if (prune(mosques[id])) markDirty(id); }); }, 3600e3);
function start() {
    load().catch(e => {
        console.error('load failed, retrying in 5s:', e.message);
        setTimeout(start, 5000);
    });
}
// قبل ما يطفي Render الخادم (عند كل تحديث): نحفظ آخر التغييرات
process.on('SIGTERM', () => {
    clearTimeout(saveTimer);
    flush().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000);
});
server.listen(PORT, '0.0.0.0', () => { console.log('Mosque server listening on ' + PORT); start(); });
