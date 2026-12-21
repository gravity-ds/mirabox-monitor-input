(function () {
    'use strict';

    var ws = null;
    var piUUID = '';
    var actionUUID = '';

    var ACTION_INPUT = {
        'com.monitor.input.usbc': 'usbc',
        'com.monitor.input.dp': 'dp',
        'com.monitor.input.hdmi1': 'hdmi1',
        'com.monitor.input.hdmi2': 'hdmi2'
    };
    var STANDARD = { usbc: 16, dp: 15, hdmi1: 17, hdmi2: 18 };
    var MSTAR = { usbc: 8, dp: 7, hdmi1: 5, hdmi2: 6 };
    var INPUT_LABEL = { usbc: 'USB-C', dp: 'DisplayPort', hdmi1: 'HDMI 1', hdmi2: 'HDMI 2' };
    var DESIGNS = ['neon', 'minimal', 'terminal', 'glass'];

    var monitors = [];
    var backend = null;
    var settings = {
        input: 'usbc', scheme: 'auto', design: 'neon', monitorId: '', customValue: ''
    };

    function $(id) { return document.getElementById(id); }

    function parseNumber(s) {
        var v = String(s == null ? '' : s).trim();
        if (!v) return null;
        var n;
        if (/^0x[0-9a-f]+$/i.test(v)) n = parseInt(v.slice(2), 16);
        else if (/^\d+$/.test(v)) n = parseInt(v, 10);
        else return null;
        if (!isFinite(n) || n < 0 || n > 255) return null;
        return n;
    }

    function hex2(n) {
        var s = Number(n).toString(16).toUpperCase();
        return s.length < 2 ? '0' + s : s;
    }

    function monitorName(m) {
        if (!m) return '';
        var name = String(m.name || 'Monitor').trim();
        var man = String(m.manufacturer || '').trim();
        if (man && name.toLowerCase().indexOf(man.toLowerCase()) !== 0) return man + ' ' + name;
        return name;
    }

    function findMonitor(id) {
        if (!id) return null;
        for (var i = 0; i < monitors.length; i++) {
            if (monitors[i].id === id) return monitors[i];
        }
        return null;
    }

    function autoMonitor() {
        var i;
        for (i = 0; i < monitors.length; i++) {
            if (monitors[i].ddcOk && (monitors[i].supportedInputs || []).length > 0) return monitors[i];
        }
        for (i = 0; i < monitors.length; i++) {
            if (monitors[i].ddcOk) return monitors[i];
        }
        for (i = 0; i < monitors.length; i++) {
            if ((monitors[i].supportedInputs || []).length > 0) return monitors[i];
        }
        return monitors.length ? monitors[0] : null;
    }

    function autoUsesMstar(m) {
        if (!m) return false;
        if (/34C2A/i.test(String(m.name || ''))) return true;
        if (m.currentInput === null || m.currentInput === undefined) return false;
        var cur = Number(m.currentInput);
        var caps = Array.isArray(m.supportedInputs) ? m.supportedInputs.map(Number) : [];
        if (caps.length > 0) return caps.indexOf(cur) < 0;
        return cur >= 5 && cur <= 8;
    }

    function renderDesigns(active) {
        var grid = $('designGrid');
        if (!grid) return;
        var cards = grid.querySelectorAll('.design-card');
        for (var i = 0; i < cards.length; i++) {
            if (cards[i].getAttribute('data-design') === active) cards[i].classList.add('active');
            else cards[i].classList.remove('active');
        }
    }

    function renderMonitors() {
        var sel = $('monitor');
        if (!sel) return;
        var cur = settings.monitorId || '';
        sel.innerHTML = '';
        var auto = document.createElement('option');
        auto.value = '';
        auto.textContent = 'Авто (первый DDC/CI монитор)';
        sel.appendChild(auto);

        var found = false;
        monitors.forEach(function (m) {
            var opt = document.createElement('option');
            opt.value = m.id;
            var name = monitorName(m);
            var parts = [];
            if (m.width && m.height) parts.push(m.width + '×' + m.height);
            if (m.ddcOk) {
                if (m.currentInput !== null && m.currentInput !== undefined) {
                    parts.push('вход 0x' + hex2(m.currentInput));
                }
            } else {
                parts.push('DDC/CI нет');
            }
            if (m.primary) parts.push('основной');
            opt.textContent = name + (parts.length ? ' · ' + parts.join(' · ') : '');
            sel.appendChild(opt);
            if (m.id === cur) found = true;
        });

        if (cur && !found) {
            var missing = document.createElement('option');
            missing.value = cur;
            missing.textContent = 'Не найден: ' + cur;
            sel.appendChild(missing);
        }
        sel.value = cur;
    }

    function updatePreview() {
        var box = $('preview');
        if (!box) return;
        var input = settings.input || 'usbc';
        var m = findMonitor(settings.monitorId) || autoMonitor();
        var scheme = settings.scheme || 'auto';
        var value = null;
        var eff = scheme;
        var err = '';

        if (scheme === 'custom') {
            value = parseNumber(settings.customValue);
            eff = 'custom';
            if (value === null) err = 'Укажите значение 0–255 (например, 8 или 0x08)';
        } else {
            if (eff === 'auto') eff = autoUsesMstar(m) ? 'mstar' : 'standard';
            var map = eff === 'mstar' ? MSTAR : STANDARD;
            value = map[input];
            if (value === undefined) err = 'Неизвестный вход';
        }

        if (err) {
            box.className = 'preview err';
            box.textContent = err;
            return;
        }
        box.className = 'preview';
        var schemeName = eff === 'mstar' ? 'TCL / MStar (5–8)' : (eff === 'standard' ? 'стандарт MCCS' : 'своё значение');
        var monText = m ? monitorName(m) : 'монитор не выбран';
        box.textContent = 'Будет отправлено: 0x' + hex2(value) + ' (' + value + ') на ' + INPUT_LABEL[input] +
            ' · ' + monText + ' · схема: ' + schemeName;
    }

    function updateStatus() {
        var el = $('status');
        if (!el) return;
        if (backend && backend.error) {
            el.className = 'status err';
            el.textContent = backend.error;
            return;
        }
        var lines = [];
        if (backend) {
            var plat = backend.platform === 'windows' ? 'Windows' : (backend.platform === 'macos' ? 'macOS' : backend.platform);
            lines.push(plat + ' ' + (backend.arch || '') + ' · backend: ' + (backend.backend || '?'));
        }
        if (!monitors.length) {
            lines.push('Мониторы с DDC/CI не найдены. Проверьте кабель и опцию DDC/CI в меню монитора.');
        } else {
            monitors.forEach(function (m) {
                var s = monitorName(m);
                if (!m.ddcOk) s += ' — DDC/CI: ' + (m.error || 'недоступен');
                else if (m.currentInput !== null && m.currentInput !== undefined) s += ' — текущий вход: 0x' + hex2(m.currentInput);
                lines.push(s);
            });
        }
        el.className = 'status';
        el.textContent = lines.join('\n');
    }

    function syncUi() {
        if ($('input')) $('input').value = settings.input || 'usbc';
        if ($('scheme')) $('scheme').value = settings.scheme || 'auto';
        if ($('customValue')) $('customValue').value = settings.customValue || '';
        if ($('customRow')) {
            if ((settings.scheme || 'auto') === 'custom') $('customRow').classList.remove('hidden');
            else $('customRow').classList.add('hidden');
        }
        renderDesigns(settings.design || 'neon');
        renderMonitors();
        updatePreview();
        updateStatus();
    }

    function sendSettings() {
        if (!ws || ws.readyState !== 1) return;
        var payload = {
            input: settings.input || 'usbc',
            scheme: settings.scheme || 'auto',
            design: (settings.design && DESIGNS.indexOf(settings.design) >= 0) ? settings.design : 'neon',
            monitorId: settings.monitorId || '',
            customValue: settings.customValue || ''
        };
        ws.send(JSON.stringify({ event: 'setSettings', context: piUUID, payload: payload }));
    }

    function requestMonitors() {
        if (ws && ws.readyState === 1) {
            ws.send(JSON.stringify({ event: 'sendToPlugin', context: piUUID, payload: { cmd: 'refresh' } }));
        }
    }

    function connectElgatoStreamDeckSocket(inPort, inPropertyInspectorUUID, inRegisterEvent, inInfo, inActionInfo) {
        piUUID = inPropertyInspectorUUID;
        var initial = {};
        try {
            var ai = JSON.parse(inActionInfo || '{}');
            actionUUID = ai.action || '';
            initial = (ai.payload && ai.payload.settings) || {};
        } catch (e) {}

        settings.input = initial.input || ACTION_INPUT[actionUUID] || 'usbc';
        settings.scheme = initial.scheme || 'auto';
        settings.design = initial.design || 'neon';
        settings.monitorId = initial.monitorId || '';
        settings.customValue = (initial.customValue !== undefined && initial.customValue !== null) ? String(initial.customValue) : '';
        syncUi();
        if ($('status')) $('status').textContent = 'Загрузка списка мониторов…';

        ws = new WebSocket('ws://127.0.0.1:' + inPort);
        ws.onopen = function () {
            ws.send(JSON.stringify({ event: inRegisterEvent, uuid: piUUID }));
            ws.send(JSON.stringify({ event: 'getSettings', context: piUUID }));
            requestMonitors();
        };
        ws.onmessage = function (evt) {
            var msg;
            try { msg = JSON.parse(evt.data); } catch (e) { return; }
            if (msg.event === 'didReceiveSettings' && msg.payload && msg.payload.settings) {
                var s = msg.payload.settings;
                if (s.input) settings.input = s.input;
                if (s.scheme) settings.scheme = s.scheme;
                if (s.design) settings.design = s.design;
                if (typeof s.monitorId === 'string') settings.monitorId = s.monitorId;
                if (s.customValue !== undefined && s.customValue !== null) settings.customValue = String(s.customValue);
                syncUi();
            }
            if (msg.event === 'sendToPropertyInspector' && msg.payload) {
                var p = msg.payload;
                if (Array.isArray(p.monitors)) {
                    monitors = p.monitors;
                    backend = p.backend || null;
                    if (p.error) backend = Object.assign({}, backend || {}, { error: p.error });
                    renderMonitors();
                    updatePreview();
                    updateStatus();
                }
            }
        };
    }

    window.connectElgatoStreamDeckSocket = connectElgatoStreamDeckSocket;

    var inputEl = $('input');
    if (inputEl) inputEl.addEventListener('change', function () {
        settings.input = inputEl.value;
        updatePreview();
        sendSettings();
    });

    var schemeEl = $('scheme');
    if (schemeEl) schemeEl.addEventListener('change', function () {
        settings.scheme = schemeEl.value;
        if ($('customRow')) {
            if (settings.scheme === 'custom') $('customRow').classList.remove('hidden');
            else $('customRow').classList.add('hidden');
        }
        updatePreview();
        sendSettings();
    });

    var customEl = $('customValue');
    if (customEl) {
        customEl.addEventListener('input', function () {
            settings.customValue = customEl.value;
            updatePreview();
            sendSettings();
        });
    }

    var monEl = $('monitor');
    if (monEl) monEl.addEventListener('change', function () {
        settings.monitorId = monEl.value;
        updatePreview();
        sendSettings();
    });

    var refreshEl = $('refresh');
    if (refreshEl) refreshEl.addEventListener('click', function () {
        if ($('status')) $('status').textContent = 'Обновление списка мониторов…';
        requestMonitors();
    });

    var grid = $('designGrid');
    if (grid) {
        grid.addEventListener('click', function (e) {
            var card = e.target.closest ? e.target.closest('.design-card') : null;
            if (!card) return;
            var d = card.getAttribute('data-design');
            if (!d) return;
            settings.design = d;
            renderDesigns(d);
            sendSettings();
        });
    }
})();
