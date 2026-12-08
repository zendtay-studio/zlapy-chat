// Segundo plano: la pérdida temporal de señalización no debe colgar una
// llamada WebRTC activa; al volver se sincronizan ICE y el micrófono.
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

test('el temporizador no cuelga por perder el WebSocket y al abrir se sincroniza', () => {
    const timer = section('function startCallTimer()', 'async function startCall(video)');
    assert.doesNotMatch(timer, /wsLostAt[^\n]*10000/);
    const connect = section('function connectWS()', 'async function logout()');
    assert.match(connect, /type:\s*'call-sync'/);
});

test('una oferta aceptada deja de considerarse llamada sin contestar', () => {
    const accepted = section('function onCallAccepted(m)', 'async function onCallSdp(m)');
    assert.match(accepted, /call\.state\s*=\s*'connecting'/);
});

test('solo quien inició la llamada reinicia ICE para evitar ofertas cruzadas', () => {
    const start = section('async function startCall(video)', 'function onCallIncoming(m)');
    const incoming = section('function onCallIncoming(m)', 'function toggleIncomingMedia(kind)');
    assert.match(start, /initiator:\s*true/);
    assert.match(incoming, /initiator:\s*false/);
    assert.match(INDEX, /createOffer\(\{\s*iceRestart:\s*true\s*\}\)/);
});

test('la respuesta de sincronización no crea un bucle en quien contestó', () => {
    const sync = section('function onCallSync(m)', 'function onCallPeerSync(m)');
    assert.match(sync, /if \(!c\.initiator\) return;/);
});

test('el límite de recuperación ICE se pospone mientras la pestaña está dormida', () => {
    const watchdog = section('function armCallIceRecoveryTimeout(c)', 'async function recoverCallIce(c');
    assert.match(watchdog, /document\.hidden/);
    assert.match(watchdog, /setTimeout\(check, 5000\)/);
});

test('la recuperación de micrófono respeta el silencio manual y reutiliza el sender', () => {
    const recover = section('async function recoverCallMedia()', 'function bindCallDeviceSelectors()');
    assert.match(recover, /audioManuallyMuted/);
    assert.match(recover, /replaceTrack\(newTrack\)/);
    const mute = section('async function toggleMute()', 'function onCallMute(m)');
    assert.match(mute, /audioManuallyMuted\s*=\s*true/);
    assert.match(mute, /audioManuallyMuted\s*=\s*false/);
});

test('al volver a primer plano se recuperan micrófono, reproducción y señalización', () => {
    const visible = section("document.addEventListener('visibilitychange', () => {\n                    if (document.hidden || !call) return;", '/* Al volver a la app se refresca la lista');
    assert.match(visible, /recoverCallMedia\(\)/);
    assert.match(visible, /requestWakeLock\(\)/);
    assert.match(visible, /connectWS\(\)/);
});
