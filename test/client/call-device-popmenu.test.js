// Los dispositivos de llamada usan el PopMenu de Zlapy, no el selector nativo
// del navegador (que cambia de apariencia entre Chromium, Android y escritorio).
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
function section(start, end) {
    const from = INDEX.indexOf(start);
    const to = INDEX.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `sección localizable: ${start}`);
    return INDEX.slice(from, to);
}

test('micrófono, cámara y altavoz son botones que abren un menú accesible', () => {
    for (const id of ['setCallMic', 'setCallCam', 'setCallSpk']) {
        assert.doesNotMatch(INDEX, new RegExp(`<select id="${id}"`));
        assert.match(INDEX, new RegExp(`<button class="callDeviceSelect" id="${id}"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"`));
    }
});

test('el selector abre el PopMenu compartido con la opción actual seleccionada', () => {
    const open = section('function openCallDeviceMenu(', 'async function refreshSettingsCallDevices()');
    assert.match(open, /ZlapyPopMenu\.open\(/);
    assert.match(open, /anchor:\s*button/);
    assert.match(open, /compact:\s*true/);
    assert.match(open, /selected:/);
    assert.match(open, /onClose\s*\(/);
});

test('las tres acciones de dispositivo se conservan al elegir en el menú', () => {
    const refresh = section('async function refreshSettingsCallDevices()', 'async function replaceCallAudioTrack(deviceId)');
    assert.match(refresh, /openCallDeviceMenu\(micSelect/);
    assert.match(refresh, /openCallDeviceMenu\(camSelect/);
    assert.match(refresh, /openCallDeviceMenu\(spkSelect/);
    assert.match(refresh, /replaceCallAudioTrack\(value\)/);
    assert.match(refresh, /switchCallVideoDevice\(value\)/);
    assert.match(refresh, /selectCallSpeaker\(value\)/);
    assert.doesNotMatch(refresh, /addEventListener\('change'/);
});

test('el menú funciona con flechas, Inicio, Fin y Tab y recupera el foco', () => {
    const open = section('function openCallDeviceMenu(', 'async function refreshSettingsCallDevices()');
    assert.match(open, /onOpen\(menu\)/);
    assert.match(open, /querySelector\('\.selected'\)/);
    assert.match(open, /ArrowDown/);
    assert.match(open, /ArrowUp/);
    assert.match(open, /Home/);
    assert.match(open, /End/);
    assert.match(open, /Tab/);
    assert.match(open, /button\.focus\(/);
});

test('el menú se cierra con Ajustes y al desplazar su contenido', () => {
    const close = section('function closeSheet(id, fromPop)', 'let psAvatarData');
    assert.match(close, /ZlapyPopMenu\.close\(\)/);
    const bindings = section('function bindCallDeviceSelectors()', 'let proxSensor');
    assert.match(bindings, /settingsMain\.addEventListener\('scroll'/);
});

test('el botón tiene estilo propio, flecha y texto truncado', () => {
    assert.match(INDEX, /\.callDeviceRows \.callDeviceSelect\s*\{/);
    assert.match(INDEX, /\.callDeviceSelectValue\s*\{/);
    assert.match(INDEX, /\.callDeviceSelect svg\s*\{/);
    assert.doesNotMatch(INDEX, /\.callDeviceRows select\s*\{/);
});
