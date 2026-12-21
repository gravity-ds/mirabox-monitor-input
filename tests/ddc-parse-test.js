'use strict';
const assert = require('assert');
const t = require('../plugin/ddc.js')._test;

const allOut = `[1] 34C2A (2609EDJ000002) \n - Product name:  34C2A\n - Manufacturer:  TCL\n - AN Serial:     2609EDJ000002\n - Vendor:        12452 (0x30a4)\n - Model:         13381 (0x3445)\n - Serial:        0 (0x0000)\n - Display ID:    4360971\n - Registry ID:   0x100000abc\n[2] Office (ABC123) - no matching macOS display\n - Product name:  Office\n - Manufacturer:  Dell\n - AN Serial:     ABC123\n - Display ID:    none (not driven by macOS)\n[3] (EDID not readable: (os/kern) invalid argument)\n`;

const blocks = t.parseM1Blocks(allOut);
assert.strictEqual(blocks.length, 2);
assert.strictEqual(blocks[0].index, 1);
assert.strictEqual(blocks[0].headerName, '34C2A');
assert.strictEqual(blocks[0].headerSerial, '2609EDJ000002');
assert.strictEqual(blocks[0].details['an serial'], '2609EDJ000002');
assert.strictEqual(blocks[0].details['product name'], '34C2A');
assert.strictEqual(blocks[0].details['manufacturer'], 'TCL');
assert.strictEqual(blocks[1].extra, '- no matching macOS display');
assert.strictEqual(blocks[1].details['an serial'], 'ABC123');
assert.strictEqual(blocks[0].details['display id'], '4360971');
assert.strictEqual(blocks[0].details['registry id'], '0x100000abc');

const onOut = `[1] 34C2A (8A1B2C3D-0000-0000-1419-0104A2435078)\n - Product name:  34C2A\n - Manufacturer:  TCL\n - AN Serial:     2609EDJ000002\n - System UUID:   8A1B2C3D-0000-0000-1419-0104A2435078\n[2] Builtin (11111111-0000-0000-0000-000000000000)\n - Product name:  Builtin\n - AN Serial:     \n - System UUID:   11111111-0000-0000-0000-000000000000\n`;
const on = t.parseM1Blocks(onOut);
assert.strictEqual(on.length, 2);
assert.strictEqual(on[0].details['system uuid'], '8A1B2C3D-0000-0000-1419-0104A2435078');
assert.strictEqual(t.cleanSerial(on[1].details['an serial']), '');

assert.strictEqual(t.parseM1Int('15\n'), 15);
assert.strictEqual(t.parseM1Int('Reading input...\n7\n'), 7);
assert.strictEqual(t.parseM1Int('Writing 8\n'), 8);
assert.strictEqual(t.parseM1Int('junk'), null);

assert.strictEqual(t.m1SelectFromId('mac:serial:ABC'), 'serial=ABC');
assert.strictEqual(t.m1SelectFromId('mac:uuid:8A1B'), 'uuid=8A1B');
assert.strictEqual(t.m1SelectFromId('mac:index:2'), 'display 2');

const ddcHelp = `D: CGDisplay 8A1B2C3D-0000-0000-1419-0104A2435078 dispID(#4360971) (3440x1440 60??) HiDPI\nUse: ddcctl -d <1-..> [display#]\n`;
const disps = t.parseDdcctlDisplays(ddcHelp);
assert.strictEqual(disps.length, 1);
assert.strictEqual(disps[0].dispId, 4360971);
assert.strictEqual(t.parseDdcctlDisplays('D: CGDisplay 11111111-2222-3333-4444-555555555555 dispID(#123)')[0].dispId, 123);

const okOut = `D: querying VCP control: #96 =?\nI: VCP control #96 (0x60) = current: 7, max: 14\nD: setting VCP control #96 => 8\n`;
assert.strictEqual(t.parseDdcctlInput(okOut), 7);
const failOut = `D: querying VCP control: #96 =?\nE: DDC send command failed!\nE: VCP control #96 (0x60) = current: 0, max: 0\nI: VCP control #96 (0x60) = current: 0, max: 0\n`;
assert.strictEqual(t.parseDdcctlInput(failOut), null);

assert.deepStrictEqual(t.parseJsonOutput('{"ok":true}\n'), { ok: true });
assert.deepStrictEqual(t.parseJsonOutput('noise\n{"ok":false,"error":"X"}\n'), { ok: false, error: 'X' });

console.log('ddc.js parser tests PASSED');

