// Regresiones de la auditoría UI/UX: foco visible, modales con semántica y
// foco atrapado/restaurado, avisos en una región viva, errores de medios
// visibles, conexión sin expulsar al login, validación del acceso y objetivos
// táctiles en pantallas de dedo.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const leer = ruta => fs.readFileSync(path.join(RAIZ, ruta), 'utf8');
const INDEX = leer('public/index.html');
const LOGIN = leer('public/login.html');

function seccion(fuente, start, end) {
    const from = fuente.indexOf(start);
    const to = fuente.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `sección localizable: ${start}`);
    return fuente.slice(from, to);
}

test('la app permite ampliar con pellizco', () => {
    const viewport = /<meta name="viewport"[^>]*content="([^"]+)"/.exec(INDEX);
    assert.ok(viewport, 'hay meta viewport');
    assert.doesNotMatch(viewport[1], /user-scalable=no/);
    assert.doesNotMatch(viewport[1], /maximum-scale=1(?:[,\s]|$)/);
});

test('todo elemento interactivo tiene foco visible', () => {
    assert.match(INDEX, /:where\(button, a, input, select, textarea, \[tabindex\]\):focus-visible\s*\{/);
});

test('los avisos usan una sola región viva, apilada y acotada', () => {
    const avisos = seccion(INDEX, 'function toastHost()', 'function debugToast(');
    assert.match(avisos, /role', 'status'|role="status"/);
    assert.match(avisos, /aria-live', 'polite'|aria-live="polite"/);
    assert.match(avisos, /toastItem/);
    assert.match(avisos, /children\.length > 3/);
    assert.match(INDEX, /#toastHost\s*\{[^}]*env\(safe-area-inset-bottom\)/s);
});

test('los errores de micrófono y cámara se muestran, no solo se depuran', () => {
    const mic = seccion(INDEX, 'async function testMic()', 'async function testCam()');
    const cam = seccion(INDEX, 'async function testCam()', 'async function deleteAccount()');
    assert.match(mic, /toast\(callMediaErrorMessage\(error, false\), 'error'\)/);
    assert.match(cam, /toast\(callMediaErrorMessage\(error, true\), 'error'\)/);
    assert.doesNotMatch(mic, /debugToast\('Sin acceso al micrófono'\)/);
    assert.doesNotMatch(cam, /debugToast\('Sin acceso a la cámara'\)/);
});

test('una caída de red no se confunde con una sesión perdida', () => {
    const arranque = INDEX.slice(INDEX.lastIndexOf("fetch('/auth/session', { cache: 'no-store' })"));
    assert.match(arranque, /mostrarSinConexion\(\)/);
    assert.match(arranque, /navigator\.onLine/);
    assert.match(INDEX, /id="offlineGate"|gate\.id = 'offlineGate'/);
});

test('la pérdida del WebSocket se comunica en la barra superior', () => {
    assert.match(INDEX, /id="connChip"[^>]*hidden/);
    const conexion = seccion(INDEX, 'function connectWS()', 'async function logout()');
    assert.match(conexion, /setConnectionState\(true\)/);
    assert.match(conexion, /setConnectionState\(false\)/);
});

test('los modales son diálogos con foco atrapado y restaurado', () => {
    const modal = seccion(INDEX, 'const Modal = {', '/* ---------- Stickers');
    assert.match(modal, /'aria-modal'|aria-modal/);
    assert.match(modal, /setAttribute\('role', 'dialog'\)/);
    assert.match(modal, /event\.key !== 'Tab'/);
    assert.match(modal, /event\.shiftKey/);
    assert.match(modal, /previous\.focus\(\)|volverAlFoco\.focus\(\)/);
});

test('los botones de colgar tienen nombre accesible', () => {
    assert.match(INDEX, /class="hang" onclick="endCall\('hangup'\)" aria-label="Colgar llamada"/);
    assert.match(INDEX, /id="banHang"[^>]*aria-label="Colgar llamada"/);
});

test('en pantallas táctiles las cabeceras respetan 44 px', () => {
    const bloque = /@media \(pointer: coarse\)\s*\{([\s\S]*?)\n        \}/.exec(INDEX);
    assert.ok(bloque, 'existe la consulta pointer: coarse');
    assert.match(bloque[1], /min-width: 44px/);
    assert.match(bloque[1], /min-height: 44px/);
});

test('la cabecera del chat usa círculos y no conserva el hover en táctil', () => {
    assert.match(INDEX, /#chatHeader \.btn\s*\{[^}]*border-radius:\s*50%/s);
    assert.match(INDEX, /@media \(hover: hover\)\s*\{[\s\S]{0,240}#inputbar \.btn:hover/);
    assert.match(INDEX, /@media \(hover: none\)\s*\{[\s\S]{0,240}#inputbar \.btn:active/);
});

test('el panel de contacto es compacto y reutiliza el interruptor existente', () => {
    const panel = seccion(INDEX, '<aside id="contactPanel"', '<aside id="groupPanel"');
    assert.match(panel, /class="cpHero"/);
    assert.match(panel, /id="cpMute"[^>]*role="switch"/);
    assert.match(panel, /id="cpDesc"[^>]*hidden/);
    assert.doesNotMatch(panel, /style="align-items:center;text-align:center"/);
    for (const id of ['cpAvatar', 'cpName', 'cpUsername', 'cpPresence', 'cpCall', 'cpVideo', 'cpChat', 'cpCommonList'])
        assert.match(panel, new RegExp(`id="${id}"`), `conserva #${id}`);
    assert.match(INDEX, /button\.getAttribute\('role'\) === 'switch'[\s\S]{0,160}aria-checked/);
    assert.match(panel, /id="cpPresenceDot"/);
    assert.match(panel, /id="cpMuteHint"/);
    assert.match(panel, /id="cpBlock"/);
    assert.match(panel, /id="cpRemove"/);
    assert.match(INDEX, /#contactPanel #cpMuteIcon\[hidden\][\s\S]{0,80}display: none/);
    assert.match(INDEX, /#contactPanel \.cpAction\s*\{[^}]*min-height: 70px/s);
    assert.match(INDEX, /blockButton\.onclick[\s\S]{0,180}chatMenuAction\('block', username\)/);
    assert.match(INDEX, /removeButton\.onclick[\s\S]{0,180}removeContactFromChat\(username\)/);
});

test('Ctrl/Cmd+K lleva al buscador de chats', () => {
    assert.match(INDEX, /event\.ctrlKey \|\| event\.metaKey/);
    assert.match(INDEX, /event\.key\.toLowerCase\(\) !== 'k'/);
    assert.match(INDEX, /document\.getElementById\('searchBox'\)/);
});

test('el acceso valida campos, marca el error y muestra el progreso', () => {
    assert.match(LOGIN, /<form id="newAccount" novalidate>/);
    assert.match(LOGIN, /setAttribute\('aria-invalid', 'true'\)/);
    assert.match(LOGIN, /removeAttribute\('aria-invalid'\)/);
    assert.match(LOGIN, /'Entrando…'|"Entrando…"|Entrando…/);
    assert.match(LOGIN, /Las contraseñas no coinciden/);
});
