// خادم مزامنة لعدة مساجد
// يحفظ في قاعدة بيانات Neon إذا وُجد DATABASE_URL، وإلا في ملف state.json (ينمسح مع إعادة التشغيل في Render المجاني)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
             status: { state: 'waiting', ts: 0 }, abs: {} };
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
            if (dirty.size && !saveTimer) saveTimer = setTimeout(flush, 5000);
        } else {
            dirty.clear();
            try { fs.writeFileSync(FILE, JSON.stringify({ mosques: mosques })); } catch (e) {}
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
        if (!mosques[DEFAULT_ID]) mosques[DEFAULT_ID] = defaultMosque();
    }
    Object.keys(mosques).forEach(id => {
        const m = mosques[id];
        m.hash = m.hash || { imam: '', muadhin: '' };
        m.status = m.status || { state: 'waiting', ts: 0 };
        m.abs = m.abs || {};
        if (prune(m)) markDirty(id);
    });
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
            const a = canStatus ? applyPending(m, j.pending) : false;
            const b = mergeAbs(m, j.abs, roles);
            if (prune(m) || a || b) markDirty(m.id);
            // خاص: الحالة وأيام النيابة تظهر للإمام والمؤذن برموزهم فقط
            const open = !m.hash.imam && !m.hash.muadhin;
            const visible = legacy ? open : ok;
            if (!visible) return send(res, 200, { now: Date.now(), mosque: info(m), auth: role ? false : null });
            return send(res, 200, snapshot(m, { auth: role ? ok : null, accepted: !j.pending || a || canStatus }));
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
                if (typeof c === 'string' && c.trim()) m.hash[r] = hashCode(c.trim().slice(0, 30));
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
