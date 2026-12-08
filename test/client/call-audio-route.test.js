// Regresión A/B del 8 de diciembre: restaurar automáticamente el altavoz de
// una llamada anterior impedía establecer la siguiente. La salida guardada
// solo puede aplicarse por una acción explícita durante la llamada actual.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
const start = INDEX.indexOf('async function setupAudioRoute()');
const end = INDEX.indexOf('function updateSpeakerBtn()', start);
const setup = INDEX.slice(start, end);

test('el arranque no restaura un altavoz de una llamada anterior', () => {
    assert.ok(start >= 0 && end > start, 'setupAudioRoute localizable');
    assert.doesNotMatch(setup, /callSpeakerPref\(/);
    assert.doesNotMatch(setup, /applySink\(/);
});

test('el arranque conserva la detección de bocina interna', () => {
    assert.match(setup, /enumerateDevices\(\)/);
    assert.match(setup, /updateSpeakerBtn\(\)/);
});

test('cambiar el altavoz explícitamente sí aplica la salida elegida', () => {
    const selectStart = INDEX.indexOf('async function selectCallSpeaker(deviceId)');
    const selectEnd = INDEX.indexOf('async function startScreenShare()', selectStart);
    const select = INDEX.slice(selectStart, selectEnd);
    assert.ok(selectStart >= 0 && selectEnd > selectStart, 'selectCallSpeaker localizable');
    assert.match(select, /await applySink\(selectedSpeakerId\)/);
});
