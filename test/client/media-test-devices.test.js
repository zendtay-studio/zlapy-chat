// Video y voz: las pruebas deben usar los dispositivos elegidos y la misma
// política de espejo que la llamada (frontal según ajuste, trasera sin espejo).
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

test('Probar micrófono usa el micrófono elegido', () => {
    const mic = section('async function testMic()', 'async function testCam()');
    assert.match(mic, /getCallMedia\(true, false, \{\s*audioDeviceId:\s*callDevicePrefs\(\)\.audioDeviceId\s*\}\)/);
    assert.doesNotMatch(mic, /getUserMedia\(\{ audio: true \}\)/);
});

test('Probar cámara usa la cámara elegida y aplica el espejo a la vista previa', () => {
    const cam = section('async function testCam()', 'async function deleteAccount()');
    assert.match(cam, /getCallMedia\(false, true, \{\s*videoDeviceId:\s*callDevicePrefs\(\)\.videoDeviceId\s*\}\)/);
    assert.match(cam, /applyMediaTestMirror\(\)/);
    assert.doesNotMatch(cam, /getUserMedia\(\{ video: true \}\)/);
});

test('el espejo de la prueba respeta el ajuste pero nunca invierte la trasera', () => {
    const mirror = section('function applyMediaTestMirror()', 'async function testMic()');
    assert.match(mirror, /callMirrorOn\(\)/);
    assert.match(mirror, /facingMode\s*!==\s*'environment'/);
    assert.match(mirror, /classList\.toggle\('espejo'/);
    assert.match(INDEX, /#camPrev\.espejo\s*\{/);
});

test('cambiar el ajuste de espejo actualiza la prueba sin destruir su vista previa', () => {
    const toggle = section("document.getElementById('swCamEspejo').onclick", 'return;');
    assert.match(toggle, /applyMediaTestMirror\(\)/);
    assert.match(toggle, /classList\.toggle\('on'/);
    assert.match(toggle, /aria-pressed/);
    assert.doesNotMatch(toggle, /paintSettings\(\)/);
});
