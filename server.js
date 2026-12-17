// خادم مزامنة بسيط (بدون أي مكتبات خارجية)
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8765;
const FILE = path.join(__dirname, 'state.json');
const ROLES = ['imam', 'muadhin'];
const STATES = ['coming', 'absent', 'waiting'];

// status.ts = وقت الخادم (ms). abs[يوم][دور] = { v: رقم النسخة, on: غائب؟ }
let state = { status: { state: 'waiting', ts: 0 }, abs: {} };
try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (j && j.status) state.status = j.status;
    if (j && j.abs) state.abs = j.abs;
} catch (e) { /* أول تشغيل */ }

let saveTimer = null;
function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        try { fs.writeFileSync(FILE, JSON.stringify(state)); } catch (e) {}
    }, 500);
}

function prune() {
    // حذف الأيام الأقدم من ١٤ يوماً (بتوقيت السعودية)
    const cut = new Date(Date.now() + 3 * 3600e3 - 14 * 86400e3).toISOString().slice(0, 10);
    Object.keys(state.abs).forEach(k => { if (k < cut) delete state.abs[k]; });
}

function mergeAbs(remote) {
    let changed = false;
    if (!remote || typeof remote !== 'object') return false;
    const keys = Object.keys(remote).slice(0, 400);
    for (const dk of keys) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk)) continue;
        const r = remote[dk];
        if (!r || typeof r !== 'object') continue;
        for (const role of ROLES) {
            const e = r[role];
            if (!e || typeof e.v !== 'number' || !isFinite(e.v) || e.v < 0 || e.v > 1e6) continue;
            const v = Math.floor(e.v), on = !!e.on;
            if (!state.abs[dk]) state.abs[dk] = {};
            const cur = state.abs[dk][role];
            // الأعلى نسخةً يفوز؛ وعند التساوي "غائب" يفوز (قاعدة ثابتة لضمان تطابق الأجهزة)
            if (!cur || v > cur.v || (v === cur.v && on && !cur.on)) {
                state.abs[dk][role] = { v: v, on: on };
                changed = true;
            }
        }
    }
    return changed;
}

function applyPending(p) {
    if (!p || STATES.indexOf(p.state) < 0) return false;
    const age = Math.min(Math.max(Number(p.age) || 0, 0), 6 * 3600e3);
    const ts = Date.now() - age;
    if (ts > state.status.ts) {
        state.status = { state: p.state, ts: ts };
        return true;
    }
    return false;
}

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

function snapshot() {
    return { now: Date.now(), status: state.status, abs: state.abs };
}

const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    const url = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && url === '/state') return send(res, 200, snapshot());
    if (req.method === 'GET' && url === '/') return send(res, 200, 'Mosque server is running', 'text/plain; charset=utf-8');

    if (req.method === 'POST' && url === '/sync') {
        let body = '';
        req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
        req.on('end', () => {
            let j = {};
            try { j = JSON.parse(body || '{}'); } catch (e) { return send(res, 400, { error: 'bad json' }); }
            const a = applyPending(j.pending);
            const b = mergeAbs(j.abs);
            if (a || b) { prune(); save(); }
            send(res, 200, snapshot());
        });
        return;
    }
    send(res, 404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => console.log('Mosque server listening on ' + PORT));
