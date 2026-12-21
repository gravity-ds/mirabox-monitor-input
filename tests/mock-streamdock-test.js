'use strict';
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');

const PLUGIN = path.join(__dirname, '..', 'plugin', 'index.js');
const PORT = 18655;
const messages = [];
let sock = null;

function sendText(str) {
    const payload = Buffer.from(str, 'utf8');
    let header;
    if (payload.length < 126) {
        header = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
    } else {
        header = Buffer.alloc(10);
        header[0] = 0x81; header[1] = 127; header.writeUInt32BE(0, 2); header.writeUInt32BE(payload.length, 6);
    }
    sock.write(Buffer.concat([header, payload]));
}

const server = http.createServer();
server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sock = socket;
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
            const opcode = buf[0] & 0x0f;
            const masked = (buf[1] & 0x80) !== 0;
            let len = buf[1] & 0x7f;
            let off = 2;
            if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
            else if (len === 127) { if (buf.length < 10) return; len = buf.readUInt32BE(6); off = 10; }
            const maskLen = masked ? 4 : 0;
            if (buf.length < off + maskLen + len) return;
            let data = Buffer.from(buf.slice(off + maskLen, off + maskLen + len));
            if (masked) { const m = buf.slice(off, off + 4); for (let i = 0; i < data.length; i++) data[i] ^= m[i & 3]; }
            buf = buf.slice(off + maskLen + len);
            if (opcode === 1) {
                let msg;
                try { msg = JSON.parse(data.toString('utf8')); } catch (e) { continue; }
                messages.push(msg);
            } else if (opcode === 8) {
                socket.end();
            }
        }
    });
    socket.on('error', () => {});
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function decodeSvg(msg) {
    const img = msg.payload && msg.payload.image ? String(msg.payload.image) : '';
    const idx = img.indexOf(',');
    if (idx < 0) return '';
    try { return decodeURIComponent(img.slice(idx + 1)); } catch (e) { return ''; }
}
function texts(svg) {
    const out = [];
    const re = /<text[^>]*>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = re.exec(svg))) out.push(m[1]);
    return out;
}
function lastImageFor(ctx) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.event === 'setImage' && m.context === ctx) return m;
    }
    return null;
}

(async () => {
    await new Promise((res) => server.listen(PORT, '127.0.0.1', res));
    const child = spawn(process.execPath, [PLUGIN, '-port', String(PORT), '-pluginUUID', 'testUUID', '-registerEvent', 'registerPlugin', '-info', '{}'], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', (d) => process.stderr.write('[plugin stderr] ' + d));
    child.stdout.on('data', (d) => process.stdout.write('[plugin stdout] ' + d));

    let failures = 0;
    function check(name, cond, extra) {
        if (cond) console.log('PASS ' + name);
        else { failures++; console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); }
    }

    // wait for registration
    for (let i = 0; i < 50 && !messages.find((m) => m.event === 'registerPlugin'); i++) await sleep(100);
    check('plugin registers', !!messages.find((m) => m.event === 'registerPlugin' && m.uuid === 'testUUID'));

    // 1. willAppear DP action (auto scheme, neon)
    sendText(JSON.stringify({ event: 'willAppear', action: 'com.monitor.input.dp', context: 'ctx1', payload: { settings: { design: 'neon', scheme: 'auto', monitorId: '' } } }));
    await sleep(2500);
    let img = lastImageFor('ctx1');
    let svg = img ? decodeSvg(img) : '';
    console.log('ctx1 initial texts:', texts(svg));
    check('ctx1 image received', !!img);
    check('ctx1 shows DP + TCL 34C2A', texts(svg).includes('DP') && texts(svg).indexOf('TCL 34C2A') >= 0, texts(svg).join('|'));
    check('ctx1 active on DP (current 7 == dp 7)', texts(svg).includes('ACTIVE'), texts(svg).join('|'));

    // 2. PI refresh
    sendText(JSON.stringify({ event: 'sendToPlugin', context: 'pi1', payload: { cmd: 'refresh' } }));
    await sleep(2000);
    const piMsg = messages.slice().reverse().find((m) => m.event === 'sendToPropertyInspector' && m.context === 'pi1');
    check('PI gets monitors response', !!piMsg && piMsg.payload && Array.isArray(piMsg.payload.monitors));
    if (piMsg) {
        const mm = piMsg.payload.monitors;
        const tcl = mm.find((m) => m.id === 'edid:TCL3405:2609EDJ000002');
        check('TCL monitor listed with currentInput 7 and supportedInputs', !!tcl && tcl.currentInput === 7 && tcl.supportedInputs.join(',') === '17,18,15,16', JSON.stringify(tcl));
        check('backend info windows/dxva2', piMsg.payload.backend && piMsg.payload.backend.backend === 'dxva2', JSON.stringify(piMsg.payload.backend));
    }
    const st = piMsg && piMsg.payload && piMsg.payload.monitors && piMsg.payload.monitors.map((m) => texts(decodeSvg({ payload: { image: '' } }))).length;
    check('two monitors listed', piMsg && piMsg.payload.monitors.length === 2, piMsg && String(piMsg.payload.monitors.length));

    // 3. Press DP (value 7, same as current DisplayPort -> no visual change expected)
    const before = messages.length;
    sendText(JSON.stringify({ event: 'keyDown', action: 'com.monitor.input.dp', context: 'ctx1', payload: {} }));
    await sleep(500);
    const pressImgs = messages.slice(before).filter((m) => m.event === 'setImage' && m.context === 'ctx1').map((m) => texts(decodeSvg(m)));
    console.log('press image sequence:', JSON.stringify(pressImgs));
    check('press shows busy image first', pressImgs.length > 0 && pressImgs[0].includes('SENDING'), JSON.stringify(pressImgs[0] || []));
    check('press result shows SWITCHED', pressImgs.some((t) => t.includes('SWITCHED')), JSON.stringify(pressImgs));
    await sleep(2500);
    img = lastImageFor('ctx1');
    svg = decodeSvg(img);
    console.log('ctx1 after reset texts:', texts(svg));

    // 4. Error path: portable monitor without DDC, terminal design
    sendText(JSON.stringify({ event: 'willAppear', action: 'com.monitor.input.usbc', context: 'ctx2', payload: { settings: { design: 'terminal', scheme: 'standard', monitorId: 'edid:RTD0000:1' } } }));
    await sleep(500);
    const b4 = messages.length;
    sendText(JSON.stringify({ event: 'keyDown', action: 'com.monitor.input.usbc', context: 'ctx2', payload: {} }));
    await sleep(1500);
    const errImgs = messages.slice(b4).filter((m) => m.event === 'setImage' && m.context === 'ctx2').map((m) => texts(decodeSvg(m)));
    console.log('ctx2 image sequence:', JSON.stringify(errImgs));
    check('error path ends with err state (terminal "> err")', errImgs.some((t) => t.some((x) => x.indexOf('&gt; err') === 0 || x.indexOf('> err') === 0)), JSON.stringify(errImgs));

    // 5. Render all designs & labels, check Qt constraints and text
    for (const design of ['neon', 'minimal', 'terminal', 'glass']) {
        sendText(JSON.stringify({ event: 'willAppear', action: 'com.monitor.input.hdmi1', context: 'd-' + design, payload: { settings: { design: design, scheme: 'auto', monitorId: '' } } }));
    }
    await sleep(800);
    for (const design of ['neon', 'minimal', 'terminal', 'glass']) {
        const im = lastImageFor('d-' + design);
        const s = decodeSvg(im);
        const tx = texts(s);
        const forbid = /<tspan|rgba\(|<style|class=/.test(s);
        check('design ' + design + ' renders HDMI 1, no forbidden SVG, text=' + tx.join('|'), !!im && tx.includes('HDMI 1') && !forbid, s.slice(0, 200));
    }

    // 6. PI-like didReceiveSettings changes design to glass and input stays
    sendText(JSON.stringify({ event: 'didReceiveSettings', action: 'com.monitor.input.dp', context: 'ctx1', payload: { settings: { design: 'glass', scheme: 'standard', monitorId: '', input: 'dp' } } }));
    await sleep(400);
    img = lastImageFor('ctx1');
    svg = decodeSvg(img);
    check('didReceiveSettings switches design (glass)', texts(svg).includes('INPUT') && texts(svg).includes('DP') && texts(svg).includes('0x0F'), texts(svg).join('|'));

    child.kill();
    server.close();
    console.log(failures ? ('FAILURES: ' + failures) : 'ALL TESTS PASSED');
    setTimeout(() => process.exit(failures ? 1 : 0), 300);
})().catch((e) => { console.error(e); process.exit(1); });

