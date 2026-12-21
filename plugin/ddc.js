/*
 * Cross-platform DDC/CI backend for the "Monitor Input" plugin.
 *
 * Public API:
 *   listMonitors()          -> Promise<Monitor[]>
 *   setInput(monitorId, val)-> Promise<{ok, value, id, name, error?}>
 *   getInput(monitorId)     -> Promise<{ok, value, error?}>
 *
 * Monitor:
 *   { id, name, manufacturer, serial, width, height, primary, ddcOk,
 *     currentInput, supportedInputs, error, platform, transport }
 *
 * Windows: plugin/bin/win32/ddc-helper.exe (native AOT, dxva2 / Monitor Configuration API).
 * macOS arm64: plugin/bin/mac/m1ddc (Apple Silicon IOAVService DDC).
 * macOS x64:   plugin/bin/mac/ddcctl (Intel IOKit DDC).
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

let macQuarantineCleared = false;

function run(exe, args, timeoutMs, opts) {
    return new Promise((resolve) => {
        let child;
        let out = '';
        let err = '';
        let done = false;
        let timer = null;

        function finish(result) {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            resolve(result);
        }

        try {
            child = spawn(exe, args || [], {
                windowsHide: true,
                env: Object.assign({}, process.env, { LC_ALL: 'C', LANG: 'C' })
            });
        } catch (e) {
            resolve({ code: -1, stdout: '', stderr: '', error: e });
            return;
        }

        timer = setTimeout(() => {
            try { child.kill(); } catch (e) {}
            finish({ code: -2, stdout: out, stderr: err, error: new Error('timeout') });
        }, timeoutMs || 8000);

        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child.on('error', (e) => {
            finish({ code: -1, stdout: out, stderr: err, error: e });
        });
        child.on('close', (code) => {
            finish({ code: code == null ? -1 : code, stdout: out, stderr: err, error: null });
        });
    });
}

function parseJsonOutput(text) {
    const s = String(text || '').trim();
    if (!s) return null;
    try { return JSON.parse(s); } catch (e) {}
    // In case a helper printed extra lines before JSON, try the last JSON-looking line.
    const lines = s.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (line[0] === '{') {
            try { return JSON.parse(line); } catch (e) {}
        }
    }
    return null;
}

/* ============================ Windows ============================ */

function winHelperPath() {
    return path.join(__dirname, 'bin', 'win32', 'ddc-helper.exe');
}

function normalizeWinMonitor(m) {
    return {
        id: String(m.id || ''),
        name: String(m.name || 'Monitor'),
        manufacturer: String(m.manufacturer || ''),
        model: String(m.model || ''),
        serial: String(m.serial || ''),
        width: Number(m.width) || 0,
        height: Number(m.height) || 0,
        primary: !!m.primary,
        ddcOk: !!m.ddcOk,
        currentInput: (m.currentInput === null || m.currentInput === undefined) ? null : Number(m.currentInput),
        supportedInputs: Array.isArray(m.supportedInputs) ? m.supportedInputs.map(Number) : [],
        error: (m.error && m.error !== 'DDC_UNAVAILABLE') ? m.error : null,
        platform: 'windows',
        transport: 'ddc'
    };
}

async function winList() {
    const r = await run(winHelperPath(), ['list'], 15000);
    const j = parseJsonOutput(r.stdout);
    if (!j || !j.ok) {
        const msg = (j && j.error) || (r.error && r.error.message) || (r.stderr || '').trim() || ('exit ' + r.code);
        // When the helper itself cannot start (missing binary), give a clear hint.
        if (r.error && r.error.code === 'ENOENT') throw new Error('Windows DDC helper not found: ' + winHelperPath());
        throw new Error('DDC helper failed: ' + msg);
    }
    return (j.monitors || []).map(normalizeWinMonitor);
}

async function winSet(id, value) {
    const r = await run(winHelperPath(), ['set', id || 'auto', String(value)], 10000);
    const j = parseJsonOutput(r.stdout);
    if (!j) return { ok: false, error: (r.error && r.error.message) || (r.stderr || '').trim() || ('helper exit ' + r.code) };
    return j;
}

async function winGet(id) {
    const r = await run(winHelperPath(), ['get', id || 'auto'], 10000);
    const j = parseJsonOutput(r.stdout);
    if (!j) return { ok: false, error: (r.error && r.error.message) || (r.stderr || '').trim() || ('helper exit ' + r.code) };
    return j;
}

/* ============================ macOS ============================ */

function macBin(name) {
    return path.join(__dirname, 'bin', 'mac', name);
}

function ensureMacExecutable(bin) {
    try {
        const st = fs.statSync(bin);
        if (st.size > 0) fs.chmodSync(bin, 0o755);
    } catch (e) {}

    if (!macQuarantineCleared) {
        macQuarantineCleared = true;
        // Binaries shipped inside a downloaded zip may carry a quarantine flag.
        // We only touch our own bin/mac directory; failure is harmless.
        try {
            const dir = path.join(__dirname, 'bin', 'mac');
            spawn('xattr', ['-dr', 'com.apple.quarantine', dir], { stdio: 'ignore' }).on('error', () => {});
        } catch (e) {}
    }
}

function parseM1Blocks(text) {
    const entries = [];
    let cur = null;
    const lines = String(text || '').split(/\r?\n/);
    for (const raw of lines) {
        const line = raw.replace(/\s+$/, '');
        if (!line) continue;
        if (/EDID not readable/i.test(line)) { cur = null; continue; }
        const h = line.match(/^\[(\d+)\]\s+(.*?)\s+\(([^)]*)\)\s*(.*)$/);
        if (h) {
            cur = {
                index: Number(h[1]),
                headerName: h[2].trim(),
                headerSerial: h[3].trim(),
                extra: h[4].trim(),
                details: {}
            };
            entries.push(cur);
            continue;
        }
        const d = line.match(/^\s+-\s+([^:]+):\s*(.*)$/);
        if (d && cur) {
            cur.details[d[1].trim().toLowerCase()] = d[2].trim();
        }
    }
    return entries;
}

function cleanSerial(s) {
    const v = String(s || '').trim();
    if (!v || v === '-' || v.toLowerCase() === 'none' || v === 'no serial number') return '';
    return v;
}

function parseM1Int(stdout) {
    const lines = String(stdout || '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        const m = lines[i].match(/^(-?\d+)$/);
        if (m) return Number(m[1]);
        const m2 = lines[i].match(/(?:^|\s)(\d+)\s*$/);
        if (m2) return Number(m2[1]);
    }
    return null;
}

function m1SelectFromId(id) {
    const s = String(id || '');
    if (s.indexOf('mac:serial:') === 0) return 'serial=' + s.slice('mac:serial:'.length);
    if (s.indexOf('mac:uuid:') === 0) return 'uuid=' + s.slice('mac:uuid:'.length);
    if (s.indexOf('mac:index:') === 0) return 'display ' + s.slice('mac:index:'.length);
    if (s.indexOf('mac:all:') === 0) return 'serial=' + s.slice('mac:all:'.length);
    if (s.indexOf('serial=') === 0 || s.indexOf('uuid=') === 0) return s;
    return s;
}

function normalizeM1Monitor(e, online) {
    const d = e.details || {};
    const serial = cleanSerial(d['an serial']) || cleanSerial(e.headerSerial);
    const name = (d['product name'] || e.headerName || 'Display').trim();
    const manufacturer = (d['manufacturer'] || '').trim();
    const obj = {
        id: serial ? ('mac:serial:' + serial) : '',
        name: name,
        manufacturer: manufacturer,
        model: d['model'] || '',
        serial: serial,
        width: 0,
        height: 0,
        primary: false,
        ddcOk: true,
        currentInput: null,
        supportedInputs: [],
        error: null,
        platform: 'macos',
        transport: 'm1ddc',
        _selector: serial ? ('serial=' + serial) : null,
        _online: !!online
    };
    if (d['display id'] && !/^none/i.test(d['display id'])) obj._displayId = d['display id'];
    return obj;
}

async function macListM1() {
    const exe = macBin('m1ddc');
    if (!fs.existsSync(exe)) throw new Error('macOS helper not found: ' + exe);
    ensureMacExecutable(exe);

    const rAll = await run(exe, ['display', 'list', 'all', 'detailed'], 25000);
    if (rAll.code === -1 && rAll.error) {
        const hint = rAll.error.code === 'EACCES'
            ? ' (permission denied; try chmod +x on ' + exe + ')'
            : (rAll.error.code === 'ENOEXEC' || rAll.error.code === 'EBADARCH' ? ' (binary is not compatible with this Mac; Apple Silicon macOS 15+ is required for m1ddc)' : '');
        throw new Error('m1ddc failed to start: ' + rAll.error.message + hint);
    }
    const allText = rAll.stdout || '';
    if (rAll.code !== 0 && !allText.trim()) {
        const msg = ((rAll.stderr || '') + ' ' + allText).replace(/\s+/g, ' ').trim();
        throw new Error('m1ddc failed: ' + (msg || ('exit ' + rAll.code)) + ' (Apple Silicon macOS 15+ is required)');
    }
    const rOn = await run(exe, ['display', 'list', 'detailed'], 10000);
    const onText = rOn.stdout || '';
    const onlineEntries = parseM1Blocks(onText);
    const allEntries = parseM1Blocks(allText);

    const monitors = [];
    const seen = {};

    function add(entry, online) {
        const d = entry.details || {};
        const serial = cleanSerial(d['an serial']) || cleanSerial(entry.headerSerial);
        const uuid = (d['system uuid'] || '').trim();
        const name = (d['product name'] || entry.headerName || 'Display').trim();
        const manufacturer = (d['manufacturer'] || '').trim();

        let id;
        let selector;
        let key;
        if (serial) {
            key = 'serial:' + serial;
            if (seen[key]) return;
            seen[key] = true;
            id = 'mac:serial:' + serial;
            selector = 'serial=' + serial;
        } else if (online) {
            key = uuid ? ('uuid:' + uuid) : ('idx:' + entry.index);
            if (seen[key]) return;
            seen[key] = true;
            id = uuid ? ('mac:uuid:' + uuid) : ('mac:index:' + entry.index);
            selector = uuid ? ('uuid=' + uuid) : ('display ' + entry.index);
        } else {
            // Offline entry without EDID serial cannot be addressed by m1ddc.
            return;
        }

        monitors.push({
            id: id,
            name: name,
            manufacturer: manufacturer,
            model: d['model'] || '',
            serial: serial,
            width: 0,
            height: 0,
            primary: false,
            ddcOk: true,
            currentInput: null,
            supportedInputs: [],
            error: null,
            platform: 'macos',
            transport: 'm1ddc',
            _selector: selector
        });
    }

    // "all" entries first: their serial selector works both when the monitor is
    // driven by macOS and when it is showing another input.
    for (const e of allEntries) add(e, false);
    // Online displays without an EDID serial are addressed by their system UUID.
    for (const e of onlineEntries) add(e, true);

    // Read current input sequentially: parallel DDC requests to one monitor are
    // unreliable and can shift replies.
    for (const m of monitors) {
        const sel = m._selector;
        if (!sel) continue;
        const rg = await run(exe, ['display', sel, 'get', 'input'], 5000);
        if (rg.code === 0) {
            const v = parseM1Int(rg.stdout);
            if (v !== null) {
                m.currentInput = v;
                m.ddcOk = true;
            } else {
                m.ddcOk = false;
                m.error = 'DDC_READ_FAILED';
            }
        } else {
            m.ddcOk = false;
            const txt = ((rg.stderr || '') + ' ' + (rg.stdout || '')).replace(/\s+/g, ' ').trim();
            m.error = txt || ('exit ' + rg.code);
        }
    }

    for (const m of monitors) delete m._selector;
    return monitors;
}

async function m1Set(id, value) {
    const exe = macBin('m1ddc');
    ensureMacExecutable(exe);
    const sel = m1SelectFromId(id);
    if (!sel || sel === 'display ' || sel === 'serial=') {
        return { ok: false, error: 'SELECT_MONITOR_FIRST' };
    }
    const r = await run(exe, ['display', sel, 'set', 'input', String(value)], 10000);
    if (r.code === 0) {
        return { ok: true, value: Number(value), id: id, message: (r.stdout || '').trim() };
    }
    const msg = ((r.stderr || '') + ' ' + (r.stdout || '')).replace(/\s+/g, ' ').trim();
    return { ok: false, error: msg || ('exit ' + r.code) };
}

async function m1Get(id) {
    const exe = macBin('m1ddc');
    ensureMacExecutable(exe);
    const sel = m1SelectFromId(id);
    const r = await run(exe, ['display', sel, 'get', 'input'], 6000);
    if (r.code === 0) {
        const v = parseM1Int(r.stdout);
        if (v !== null) return { ok: true, value: v, id: id };
    }
    return { ok: false, error: ((r.stderr || '') + ' ' + (r.stdout || '')).trim() || ('exit ' + r.code) };
}

/* ------------------------- Intel macOS: ddcctl ------------------------- */

function parseDdcctlDisplays(text) {
    const list = [];
    const re = /CGDisplay\s+([0-9A-Fa-f-]{36})\s+dispID\(#(\d+)\)/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
        list.push({ uuid: m[1], dispId: Number(m[2]) });
    }
    return list;
}

function parseDdcctlInput(text) {
    const s = String(text || '');
    if (/DDC send command failed/i.test(s)) return null;
    const okLine = s.match(/I:\s+VCP control #96\s+\(0x60\)\s*=\s*current:\s*(\d+),\s*max:\s*(\d+)/i);
    if (okLine) return Number(okLine[1]);
    return null;
}

async function ddcctlList() {
    const exe = macBin('ddcctl');
    if (!fs.existsSync(exe)) throw new Error('ddcctl helper not found: ' + exe);
    ensureMacExecutable(exe);

    const r = await run(exe, ['-h'], 10000);
    const text = (r.stdout || '') + '\n' + (r.stderr || '');
    if (r.code === -1 && r.error) {
        throw new Error('ddcctl failed to start: ' + r.error.message);
    }
    const displays = parseDdcctlDisplays(text);
    const monitors = [];
    for (let i = 0; i < displays.length; i++) {
        const idx = i + 1;
        const d = displays[i];
        const m = {
            id: 'mac:ddcctl:' + idx,
            name: 'Display ' + idx,
            manufacturer: '',
            model: '',
            serial: d.uuid,
            width: 0,
            height: 0,
            primary: false,
            ddcOk: true,
            currentInput: null,
            supportedInputs: [],
            error: null,
            platform: 'macos',
            transport: 'ddcctl'
        };
        const g = await run(exe, ['-d', String(idx), '-i', '?'], 6000);
        const v = parseDdcctlInput((g.stdout || '') + '\n' + (g.stderr || ''));
        if (v !== null) {
            m.currentInput = v;
        } else {
            m.ddcOk = false;
            m.error = 'DDC_READ_FAILED';
        }
        monitors.push(m);
    }
    return monitors;
}

async function ddcctlSet(id, value) {
    const exe = macBin('ddcctl');
    ensureMacExecutable(exe);
    const s = String(id || '');
    if (s.indexOf('mac:ddcctl:') !== 0) return { ok: false, error: 'SELECT_MONITOR_FIRST' };
    const idx = s.slice('mac:ddcctl:'.length);
    const r = await run(exe, ['-d', idx, '-i', String(value)], 10000);
    const text = (r.stdout || '') + '\n' + (r.stderr || '');
    if (/Failed to send DDC command|DDC send command failed|Failed to poll display/i.test(text)) {
        return { ok: false, error: text.replace(/\s+/g, ' ').trim() || 'DDC write failed' };
    }
    if (r.code !== 0) return { ok: false, error: text.replace(/\s+/g, ' ').trim() || ('exit ' + r.code) };
    return { ok: true, value: Number(value), id: id };
}

async function ddcctlGet(id) {
    const exe = macBin('ddcctl');
    ensureMacExecutable(exe);
    const s = String(id || '');
    if (s.indexOf('mac:ddcctl:') !== 0) return { ok: false, error: 'SELECT_MONITOR_FIRST' };
    const idx = s.slice('mac:ddcctl:'.length);
    const r = await run(exe, ['-d', idx, '-i', '?'], 6000);
    const v = parseDdcctlInput((r.stdout || '') + '\n' + (r.stderr || ''));
    if (v !== null) return { ok: true, value: v, id: id };
    return { ok: false, error: 'DDC read failed' };
}

function useDdcctl() {
    return IS_MAC && process.arch === 'x64';
}

/* ============================ Public API ============================ */

async function listMonitors() {
    if (IS_WIN) return winList();
    if (IS_MAC) return useDdcctl() ? ddcctlList() : macListM1();
    throw new Error('Unsupported platform: ' + process.platform);
}

async function setInput(monitorId, value) {
    if (IS_WIN) return winSet(monitorId, value);
    if (IS_MAC) return useDdcctl() ? ddcctlSet(monitorId, value) : m1Set(monitorId, value);
    return { ok: false, error: 'Unsupported platform: ' + process.platform };
}

async function getInput(monitorId) {
    if (IS_WIN) return winGet(monitorId);
    if (IS_MAC) return useDdcctl() ? ddcctlGet(monitorId) : m1Get(monitorId);
    return { ok: false, error: 'Unsupported platform: ' + process.platform };
}

function backendInfo() {
    if (IS_WIN) return { platform: 'windows', arch: process.arch, backend: 'dxva2' };
    if (IS_MAC) return { platform: 'macos', arch: process.arch, backend: useDdcctl() ? 'ddcctl' : 'm1ddc' };
    return { platform: process.platform, arch: process.arch, backend: 'none' };
}

module.exports = {
    listMonitors, setInput, getInput, backendInfo,
    _test: {
        parseM1Blocks, cleanSerial, parseM1Int, m1SelectFromId,
        parseDdcctlDisplays, parseDdcctlInput, parseJsonOutput
    }
};
