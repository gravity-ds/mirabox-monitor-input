/*
 * Monitor Input — StreamDock / MiraBox plugin (Node.js 20).
 *
 * Switches the active input of a DDC/CI monitor (VCP 0x60) from a StreamDock key.
 * Works on Windows (dxva2 helper) and macOS (m1ddc on Apple Silicon, ddcctl on Intel).
 *
 * Each action is pre-bound to one input: USB-C, DisplayPort, HDMI 1 or HDMI 2.
 * The monitor, value scheme and button design are configured in the Property Inspector.
 */
'use strict';

const http = require('http');
const crypto = require('crypto');
const ddc = require('./ddc');

/* ---------- Minimal RFC6455 WebSocket client ---------- */

function createWsClient(port, handlers) {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
        host: '127.0.0.1',
        port: Number(port),
        path: '/',
        headers: {
            'Connection': 'Upgrade',
            'Upgrade': 'websocket',
            'Sec-WebSocket-Key': key,
            'Sec-WebSocket-Version': '13'
        }
    });

    let sock = null;
    let rxBuf = Buffer.alloc(0);

    function sendText(str) {
        if (!sock || sock.destroyed) return;
        const payload = Buffer.from(str, 'utf8');
        const len = payload.length;
        let headerLen = 2;
        if (len >= 126 && len < 65536) headerLen = 4;
        else if (len >= 65536) headerLen = 10;

        const frame = Buffer.alloc(headerLen + 4 + len);
        frame[0] = 0x81;
        let offset = 2;
        if (len < 126) {
            frame[1] = 0x80 | len;
        } else if (len < 65536) {
            frame[1] = 0x80 | 126;
            frame.writeUInt16BE(len, 2);
            offset = 4;
        } else {
            frame[1] = 0x80 | 127;
            frame.writeUInt32BE(0, 2);
            frame.writeUInt32BE(len, 6);
            offset = 10;
        }
        const mask = crypto.randomBytes(4);
        mask.copy(frame, offset);
        offset += 4;
        for (let i = 0; i < len; i++) {
            frame[offset + i] = payload[i] ^ mask[i & 3];
        }
        sock.write(frame);
    }

    function sendPong(data) {
        if (!sock || sock.destroyed) return;
        const pong = Buffer.alloc(6 + data.length);
        pong[0] = 0x8a;
        pong[1] = 0x80 | (data.length & 0x7f);
        const pm = crypto.randomBytes(4);
        pm.copy(pong, 2);
        for (let i = 0; i < data.length; i++) pong[6 + i] = data[i] ^ pm[i & 3];
        sock.write(pong);
    }

    function parseFrames() {
        while (rxBuf.length >= 2) {
            const b0 = rxBuf[0];
            const b1 = rxBuf[1];
            const opcode = b0 & 0x0f;
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let offset = 2;

            if (len === 126) {
                if (rxBuf.length < 4) return;
                len = rxBuf.readUInt16BE(2);
                offset = 4;
            } else if (len === 127) {
                if (rxBuf.length < 10) return;
                len = rxBuf.readUInt32BE(6);
                offset = 10;
            }

            const maskLen = masked ? 4 : 0;
            if (rxBuf.length < offset + maskLen + len) return;

            let data = rxBuf.slice(offset + maskLen, offset + maskLen + len);
            if (masked) {
                const m = rxBuf.slice(offset, offset + 4);
                data = Buffer.from(data);
                for (let i = 0; i < data.length; i++) data[i] ^= m[i & 3];
            }
            rxBuf = rxBuf.slice(offset + maskLen + len);

            if (opcode === 0x1) {
                if (handlers.onMessage) handlers.onMessage(data.toString('utf8'));
            } else if (opcode === 0x8) {
                if (sock) sock.end();
                return;
            } else if (opcode === 0x9) {
                sendPong(data);
            }
        }
    }

    req.on('upgrade', (res, socket, head) => {
        sock = socket;
        if (head && head.length) rxBuf = Buffer.concat([rxBuf, head]);
        if (handlers.onOpen) handlers.onOpen();
        if (rxBuf.length) parseFrames();

        socket.on('data', (chunk) => {
            rxBuf = Buffer.concat([rxBuf, chunk]);
            parseFrames();
        });
        socket.on('close', () => {
            if (handlers.onClose) handlers.onClose();
        });
        socket.on('error', () => {});
    });

    req.on('error', () => {
        if (handlers.onClose) handlers.onClose();
    });

    req.end();
    return { send: sendText };
}

/* ---------- Constants and state ---------- */

const ACTIONS = {
    'com.monitor.input.usbc': 'usbc',
    'com.monitor.input.dp': 'dp',
    'com.monitor.input.hdmi1': 'hdmi1',
    'com.monitor.input.hdmi2': 'hdmi2'
};

const INPUTS = {
    usbc: { label: 'USB-C' },
    dp: { label: 'DP' },
    hdmi1: { label: 'HDMI 1' },
    hdmi2: { label: 'HDMI 2' }
};

const DESIGNS = ['neon', 'minimal', 'terminal', 'glass'];

/*
 * Two input-code schemes:
 *   standard — MCCS values commonly advertised in the capability string
 *   mstar    — values actually used by some MStar/TCL monitors (TCL 34C2A:
 *              HDMI1=5, HDMI2=6, DP=7, USB-C=8; capability string still says 0x11/0x12/0x0F/0x10)
 */
const STANDARD = { usbc: 16, dp: 15, hdmi1: 17, hdmi2: 18 };
const MSTAR = { usbc: 8, dp: 7, hdmi1: 5, hdmi2: 6 };

const THEME = {
    idle: {
        bgTop: '#0e2a47', bgBot: '#07111f', accent: '#38bdf8', bright: '#e0f2fe',
        solid: '#0284c7', textSub: '#7dd3fc'
    },
    active: {
        bgTop: '#065f46', bgBot: '#022c22', accent: '#22c55e', bright: '#4ade80',
        solid: '#16a34a', textSub: '#bbf7d0'
    },
    busy: {
        bgTop: '#92400e', bgBot: '#451a03', accent: '#f59e0b', bright: '#fbbf24',
        solid: '#d97706', textSub: '#fde68a'
    },
    ok: {
        bgTop: '#065f46', bgBot: '#022c22', accent: '#22c55e', bright: '#4ade80',
        solid: '#16a34a', textSub: '#bbf7d0'
    },
    err: {
        bgTop: '#7f1d1d', bgBot: '#450a0a', accent: '#ef4444', bright: '#fecaca',
        solid: '#dc2626', textSub: '#fca5a5'
    }
};

let ws = null;
let pluginUUID = '';
let views = {};
let piContexts = {};

let monitorCache = {
    ts: 0,
    monitors: [],
    error: null,
    loading: null,
    lastAutoId: '',
    schemeById: {}
};

/* ---------- Helpers ---------- */

function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function shortText(s, maxLen) {
    const str = String(s == null ? '' : s).trim();
    if (str.length <= maxLen) return str;
    return str.slice(0, maxLen - 1) + '…';
}

function svgUrl(inner) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">' + inner + '</svg>';
    return 'data:image/svg+xml;charset=utf8,' + encodeURIComponent(svg);
}

function heroSize(txt, base) {
    const len = String(txt || '').length;
    if (len >= 6) return Math.round(base * 0.56);
    if (len === 5) return Math.round(base * 0.64);
    if (len === 4) return Math.round(base * 0.78);
    if (len === 3) return Math.round(base * 0.9);
    return base;
}

function parseNumber(s) {
    const v = String(s == null ? '' : s).trim();
    if (!v) return null;
    let n;
    if (/^0x[0-9a-f]+$/i.test(v)) n = parseInt(v.slice(2), 16);
    else if (/^\d+$/.test(v)) n = parseInt(v, 10);
    else return null;
    if (!isFinite(n) || n < 0 || n > 255) return null;
    return n;
}

function monitorLabel(m) {
    if (!m) return 'MONITOR';
    const name = String(m.name || 'Monitor').trim();
    const man = String(m.manufacturer || '').trim();
    if (man && name.toLowerCase().indexOf(man.toLowerCase()) !== 0) return man + ' ' + name;
    return name;
}

function defaultView(action) {
    return {
        action: action || '',
        input: ACTIONS[action] || 'usbc',
        scheme: 'auto',
        design: 'neon',
        monitorId: '',
        customValue: '',
        status: 'idle',
        error: '',
        timer: null
    };
}

function applySettings(v, s) {
    if (!s) return;
    if (s.input && INPUTS[s.input]) v.input = s.input;
    if (typeof s.scheme === 'string' && s.scheme) v.scheme = s.scheme;
    if (typeof s.design === 'string' && DESIGNS.indexOf(s.design) >= 0) v.design = s.design;
    if (typeof s.monitorId === 'string') v.monitorId = s.monitorId;
    if (s.customValue !== undefined && s.customValue !== null) v.customValue = String(s.customValue);
}

function monitorFor(view) {
    const list = monitorCache.monitors || [];
    if (view.monitorId) {
        for (let i = 0; i < list.length; i++) {
            if (list[i].id === view.monitorId) return list[i];
        }
        // Selected monitor is not in the list right now (unplugged / DDC list failed).
        return null;
    }
    // Auto: prefer the last good auto choice, then a monitor with working
    // DDC/CI + input capability, then any DDC-capable one.
    if (monitorCache.lastAutoId) {
        for (let i = 0; i < list.length; i++) {
            if (list[i].id === monitorCache.lastAutoId) return list[i];
        }
    }
    let pick = null;
    for (let i = 0; i < list.length && !pick; i++) {
        if (list[i].ddcOk && (list[i].supportedInputs || []).length > 0) pick = list[i];
    }
    for (let i = 0; i < list.length && !pick; i++) {
        if (list[i].ddcOk) pick = list[i];
    }
    for (let i = 0; i < list.length && !pick; i++) {
        if ((list[i].supportedInputs || []).length > 0) pick = list[i];
    }
    if (!pick) pick = list.length ? list[0] : null;
    if (pick && pick.ddcOk) monitorCache.lastAutoId = pick.id;
    return pick;
}

function resolveValue(view) {
    const input = view.input;
    const mon = monitorFor(view);
    const scheme = view.scheme || 'auto';

    if (scheme === 'custom') {
        const n = parseNumber(view.customValue);
        return { value: n, scheme: 'custom', error: n === null ? 'Укажите значение 0–255 (например, 8 или 0x08)' : null };
    }

    let eff = scheme;
    if (eff === 'auto') {
        const detected = (mon && mon.id) ? monitorCache.schemeById[mon.id] : null;
        if (detected === 'mstar' || detected === 'standard') {
            eff = detected;
        } else {
            let useMstar = false;
            if (mon && mon.currentInput !== null && mon.currentInput !== undefined) {
                const cur = Number(mon.currentInput);
                const caps = Array.isArray(mon.supportedInputs) ? mon.supportedInputs.map(Number) : [];
                if (caps.length > 0) useMstar = caps.indexOf(cur) < 0;
                else useMstar = (cur >= 5 && cur <= 8);
            }
            // Known model whose firmware uses the 5..8 scheme even while its DDC
            // readback is temporarily unavailable (e.g. monitor is on another input).
            if (!useMstar && mon && /34C2A/i.test(String(mon.name || ''))) useMstar = true;
            eff = useMstar ? 'mstar' : 'standard';
            if (mon && mon.id) {
                if (mon.currentInput !== null && mon.currentInput !== undefined) monitorCache.schemeById[mon.id] = eff;
                else if (/34C2A/i.test(String(mon.name || ''))) monitorCache.schemeById[mon.id] = eff;
            }
        }
    }
    const map = (eff === 'mstar') ? MSTAR : STANDARD;
    const val = map[input];
    if (val === undefined) return { value: null, scheme: eff, error: 'Неизвестный вход' };
    return { value: val, scheme: eff, error: null };
}

/* ---------- Button designs (144x144, Qt-safe: no tspan/rgba/style/classes) ---------- */

const RENDERERS = {

    neon: function (m) {
        const t = THEME[m.mode] || THEME.idle;
        const hs = heroSize(m.label, 58);
        const top = m.mode === 'busy' ? 'SENDING' : m.mode === 'ok' ? 'SWITCHED' : m.mode === 'err' ? 'ERROR' : m.mode === 'active' ? 'ACTIVE' : 'INPUT';
        return svgUrl(
            '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + t.bgTop + '"/><stop offset="1" stop-color="' + t.bgBot + '"/></linearGradient></defs>' +
            '<rect x="0" y="0" width="144" height="144" rx="22" fill="url(#bg)"/>' +
            '<rect x="3" y="3" width="138" height="138" rx="20" fill="none" stroke="' + t.accent + '" stroke-width="2" stroke-opacity="0.55"/>' +
            '<rect x="12" y="11" width="120" height="25" rx="12" fill="' + t.accent + '" fill-opacity="0.16"/>' +
            '<text x="21" y="29" font-family="Segoe UI" font-size="12" font-weight="bold" fill="' + t.textSub + '">' + esc(top) + '</text>' +
            '<text x="123" y="29" text-anchor="end" font-family="Consolas" font-size="13" font-weight="bold" fill="' + t.accent + '">' + esc(m.hex) + '</text>' +
            '<text x="72" y="94" text-anchor="middle" font-family="Segoe UI" font-size="' + hs + '" font-weight="bold" fill="' + t.bright + '">' + esc(m.label) + '</text>' +
            '<rect x="36" y="105" width="72" height="3" rx="1.5" fill="' + t.accent + '" fill-opacity="0.65"/>' +
            '<text x="72" y="129" text-anchor="middle" font-family="Segoe UI" font-size="14" font-weight="bold" fill="' + t.textSub + '">' + esc(m.sub) + '</text>'
        );
    },

    minimal: function (m) {
        const t = THEME[m.mode] || THEME.idle;
        const hs = heroSize(m.label, 62);
        const status = m.mode === 'busy' ? '...' : m.mode === 'ok' ? 'OK' : m.mode === 'err' ? 'ERR' : m.mode === 'active' ? 'ON' : m.hex;
        return svgUrl(
            '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + t.bgTop + '"/><stop offset="1" stop-color="' + t.bgBot + '"/></linearGradient></defs>' +
            '<rect x="0" y="0" width="144" height="144" rx="22" fill="url(#bg)"/>' +
            '<rect x="5" y="5" width="134" height="134" rx="18" fill="none" stroke="' + t.accent + '" stroke-width="1.5" stroke-opacity="0.35"/>' +
            '<circle cx="118" cy="22" r="4" fill="' + t.accent + '"/>' +
            '<text x="18" y="26" font-family="Segoe UI" font-size="11" font-weight="bold" fill="' + t.textSub + '">MONITOR INPUT</text>' +
            '<text x="72" y="88" text-anchor="middle" font-family="Segoe UI" font-size="' + hs + '" font-weight="bold" fill="' + t.bright + '">' + esc(m.label) + '</text>' +
            '<rect x="38" y="102" width="68" height="3" rx="1.5" fill="' + t.accent + '"/>' +
            '<text x="72" y="124" text-anchor="middle" font-family="Segoe UI" font-size="14" font-weight="bold" fill="' + t.textSub + '">' + esc(m.sub) + '</text>' +
            '<text x="72" y="138" text-anchor="middle" font-family="Consolas" font-size="10" font-weight="bold" fill="' + t.accent + '" fill-opacity="0.75">' + esc(status) + '</text>'
        );
    },

    terminal: function (m) {
        const t = THEME[m.mode] || THEME.idle;
        const hs = heroSize(m.label, 56);
        let scan = '';
        for (let y = 18; y < 144; y += 12) {
            scan += '<line x1="8" y1="' + y + '" x2="136" y2="' + y + '" stroke="#ffffff" stroke-opacity="0.035" stroke-width="2"/>';
        }
        const prefix = m.mode === 'busy' ? '> wait ' : m.mode === 'err' ? '> err ' : m.mode === 'ok' ? '> ok ' : '> set 60 ';
        return svgUrl(
            '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + t.bgTop + '"/><stop offset="1" stop-color="' + t.bgBot + '"/></linearGradient></defs>' +
            '<rect x="0" y="0" width="144" height="144" rx="22" fill="url(#bg)"/>' +
            '<rect x="0" y="0" width="144" height="22" rx="22" fill="#000000" fill-opacity="0.25"/>' +
            '<circle cx="16" cy="11" r="3" fill="' + t.accent + '" fill-opacity="0.8"/>' +
            '<circle cx="27" cy="11" r="3" fill="' + t.accent + '" fill-opacity="0.45"/>' +
            '<circle cx="38" cy="11" r="3" fill="' + t.accent + '" fill-opacity="0.25"/>' +
            scan +
            '<text x="10" y="43" font-family="Consolas" font-size="14" font-weight="bold" fill="' + t.accent + '">' + esc(prefix + m.hex) + '</text>' +
            '<text x="72" y="89" text-anchor="middle" font-family="Consolas" font-size="' + hs + '" font-weight="bold" fill="' + t.bright + '">' + esc(m.label) + '</text>' +
            '<rect x="10" y="101" width="124" height="1.5" fill="' + t.accent + '" fill-opacity="0.4"/>' +
            '<text x="10" y="124" font-family="Consolas" font-size="13" font-weight="bold" fill="' + t.textSub + '"># ' + esc(m.sub) + '</text>'
        );
    },

    glass: function (m) {
        const t = THEME[m.mode] || THEME.idle;
        const hs = heroSize(m.label, 60);
        return svgUrl(
            '<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + t.bgTop + '"/><stop offset="1" stop-color="' + t.bgBot + '"/></linearGradient>' +
            '<radialGradient id="glow" cx="0.5" cy="0.45" r="0.55"><stop offset="0" stop-color="' + t.accent + '" stop-opacity="0.42"/><stop offset="1" stop-color="' + t.accent + '" stop-opacity="0"/></radialGradient></defs>' +
            '<rect x="0" y="0" width="144" height="144" rx="22" fill="url(#bg)"/>' +
            '<rect x="0" y="0" width="144" height="144" rx="22" fill="url(#glow)"/>' +
            '<rect x="4" y="4" width="136" height="136" rx="20" fill="none" stroke="' + t.accent + '" stroke-width="1.5" stroke-opacity="0.45"/>' +
            '<text x="16" y="28" font-family="Segoe UI" font-size="11" font-weight="bold" fill="' + t.textSub + '" letter-spacing="1">INPUT</text>' +
            '<text x="128" y="28" text-anchor="end" font-family="Consolas" font-size="13" font-weight="bold" fill="' + t.accent + '">' + esc(m.hex) + '</text>' +
            '<text x="72" y="92" text-anchor="middle" font-family="Segoe UI" font-size="' + hs + '" font-weight="bold" fill="' + t.bright + '">' + esc(m.label) + '</text>' +
            '<rect x="46" y="105" width="52" height="2.5" rx="1.25" fill="' + t.accent + '" fill-opacity="0.75"/>' +
            '<text x="72" y="128" text-anchor="middle" font-family="Segoe UI" font-size="14" font-weight="bold" fill="' + t.textSub + '">' + esc(m.sub) + '</text>'
        );
    }
};

function buildModel(view) {
    const mon = monitorFor(view);
    const info = INPUTS[view.input] || INPUTS.usbc;
    const resolved = resolveValue(view);

    let mode = 'idle';
    if (view.status === 'busy') mode = 'busy';
    else if (view.status === 'ok') mode = 'ok';
    else if (view.status === 'err') mode = 'err';
    else if (mon && mon.currentInput !== null && mon.currentInput !== undefined &&
             resolved.value !== null && Number(mon.currentInput) === Number(resolved.value)) mode = 'active';

    return {
        input: view.input,
        label: info.label,
        sub: shortText(monitorLabel(mon), 16),
        hex: resolved.value !== null ? ('0x' + resolved.value.toString(16).toUpperCase().padStart(2, '0')) : 'ERR',
        mode: mode,
        scheme: resolved.scheme,
        value: resolved.value,
        error: resolved.error || '',
        monitor: mon
    };
}

/* ---------- StreamDock transport ---------- */

function send(event, ctx, payload) {
    if (!ws) return;
    ws.send(JSON.stringify({ event: event, context: ctx, payload: payload || {} }));
}

function clearTitle(ctx) {
    send('setTitle', ctx, { title: '', target: 0 });
}

function setImage(ctx, dataUrl) {
    send('setImage', ctx, { image: dataUrl, target: 0 });
}

function renderView(ctx) {
    const v = views[ctx];
    if (!v) return;
    const model = buildModel(v);
    const fn = RENDERERS[v.design] || RENDERERS.neon;
    clearTitle(ctx);
    setImage(ctx, fn(model));
}

function renderAll() {
    Object.keys(views).forEach(renderView);
}

function monitorsPayload(cmd) {
    return {
        cmd: cmd || 'monitors',
        monitors: monitorCache.monitors || [],
        error: monitorCache.error || null,
        ts: monitorCache.ts,
        backend: ddc.backendInfo()
    };
}

function notifyPropertyInspectors() {
    const now = Date.now();
    Object.keys(piContexts).forEach((ctx) => {
        if (now - piContexts[ctx] > 120000) {
            delete piContexts[ctx];
            return;
        }
        send('sendToPropertyInspector', ctx, monitorsPayload('monitors'));
    });
}

function refreshMonitors(force) {
    if (!force && monitorCache.monitors.length && (Date.now() - monitorCache.ts) < 12000) {
        return Promise.resolve(monitorCache);
    }
    if (monitorCache.loading) return monitorCache.loading;

    monitorCache.loading = ddc.listMonitors().then((list) => {
        monitorCache.ts = Date.now();
        monitorCache.monitors = Array.isArray(list) ? list : [];
        monitorCache.error = null;
        monitorCache.loading = null;
        notifyPropertyInspectors();
        renderAll();
        return monitorCache;
    }).catch((e) => {
        monitorCache.ts = Date.now();
        monitorCache.error = String((e && e.message) || e);
        monitorCache.loading = null;
        notifyPropertyInspectors();
        renderAll();
        return monitorCache;
    });
    return monitorCache.loading;
}

async function pressView(ctx) {
    const v = views[ctx];
    if (!v) return;
    if (v.status === 'busy') return;

    const mon = monitorFor(v);
    const resolved = resolveValue(v);
    if (resolved.error || resolved.value === null) {
        v.status = 'err';
        v.error = resolved.error || 'INVALID_VALUE';
        renderView(ctx);
        scheduleReset(ctx);
        return;
    }

    let monitorId = v.monitorId || '';
    if (!monitorId) {
        if (mon && mon.id) monitorId = mon.id;
    }

    v.status = 'busy';
    v.error = '';
    renderView(ctx);

    let res;
    try {
        res = await ddc.setInput(monitorId || 'auto', resolved.value);
    } catch (e) {
        res = { ok: false, error: String((e && e.message) || e) };
    }

    const still = views[ctx];
    if (!still) return;

    if (res && res.ok) {
        still.status = 'ok';
        still.error = '';
    } else {
        still.status = 'err';
        still.error = String((res && res.error) || 'DDC_ERROR');
    }
    renderView(ctx);
    scheduleReset(ctx);

    // Re-read monitors shortly after the switch: an input change can make DDC
    // temporarily unavailable or change the reported current input.
    setTimeout(() => { refreshMonitors(true); }, res && res.ok ? 1500 : 700);
}

function scheduleReset(ctx) {
    const v = views[ctx];
    if (!v) return;
    if (v.timer) clearTimeout(v.timer);
    const hold = (v.status === 'err') ? 3000 : 1400;
    v.timer = setTimeout(() => {
        const cur = views[ctx];
        if (!cur) return;
        cur.timer = null;
        if (cur.status !== 'busy') {
            cur.status = 'idle';
            renderView(ctx);
        }
    }, hold);
}

/* ---------- Event handling ---------- */

function handleMessage(msg) {
    if (!msg || !msg.event) return;
    switch (msg.event) {
        case 'willAppear': {
            const v = defaultView(msg.action);
            applySettings(v, (msg.payload && msg.payload.settings) || {});
            views[msg.context] = v;
            renderView(msg.context);
            refreshMonitors(false);
            break;
        }
        case 'willDisappear': {
            const v = views[msg.context];
            if (v && v.timer) clearTimeout(v.timer);
            delete views[msg.context];
            break;
        }
        case 'didReceiveSettings': {
            const v = views[msg.context];
            if (!v) break;
            applySettings(v, (msg.payload && msg.payload.settings) || {});
            if (v.status !== 'busy') {
                v.status = 'idle';
                v.error = '';
            }
            renderView(msg.context);
            refreshMonitors(false);
            break;
        }
        case 'keyDown':
        case 'dialDown': {
            pressView(msg.context);
            break;
        }
        case 'sendToPlugin': {
            const p = msg.payload || {};
            if (msg.context) piContexts[msg.context] = Date.now();
            if (p.cmd === 'list' || p.cmd === 'refresh' || !p.cmd) {
                refreshMonitors(true).then(() => {
                    if (msg.context) send('sendToPropertyInspector', msg.context, monitorsPayload('monitors'));
                });
            }
            break;
        }
        case 'systemDidWakeUp': {
            refreshMonitors(true);
            break;
        }
        default:
            break;
    }
}

/* ---------- Entry point ---------- */

function parseArgs(argv) {
    const out = {};
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-port' && argv[i + 1]) out.port = argv[++i];
        else if (a === '-pluginUUID' && argv[i + 1]) out.uuid = argv[++i];
        else if (a === '-registerEvent' && argv[i + 1]) out.registerEvent = argv[++i];
    }
    if (!out.port && argv[3]) {
        out.port = argv[3];
        out.uuid = argv[5];
        out.registerEvent = argv[7];
    }
    return out;
}

const args = parseArgs(process.argv);
if (args.port && args.uuid && args.registerEvent) {
    pluginUUID = args.uuid;
    ws = createWsClient(args.port, {
        onOpen: () => {
            ws.send(JSON.stringify({ event: args.registerEvent, uuid: pluginUUID }));
        },
        onMessage: (raw) => {
            try { handleMessage(JSON.parse(raw)); } catch (e) {}
        },
        onClose: () => {
            process.exit(0);
        }
    });
}

module.exports = {
    // exported for tests (harmless when run by StreamDock)
    _test: { resolveValue, buildModel, THEME, STANDARD, MSTAR, RENDERERS }
};
