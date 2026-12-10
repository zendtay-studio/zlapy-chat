// La ficha del grupo adopta la jerarquía compacta de la demo sin perder
// ninguna de sus funciones: solicitudes, búsqueda, permisos y salida.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const leer = ruta => fs.readFileSync(path.join(RAIZ, ruta), 'utf8');
const HTML = leer('public/group-details.html');
const JS = leer('public/js/group-details.js');
const CSS = leer('public/css/group-details.css');

test('la ficha conserva sus funciones y añade el enlace de invitación', () => {
    for (const id of ['memberSearch', 'infoDetails', 'requestsCard', 'leaveBtn', 'deleteBtn', 'inviteCard', 'inviteLink', 'copyInviteMain', 'muteHint'])
        assert.match(HTML, new RegExp(`id="${id}"`), `existe #${id}`);
});

test('el silencio es un interruptor con estado accesible', () => {
    assert.match(HTML, /id="muteQuick"[^>]*role="switch"[^>]*aria-checked="false"/);
    assert.match(JS, /setAttribute\('aria-checked', String\(state\.muted\)\)/);
    assert.match(JS, /refs\.muteHint\.textContent/);
});

test('el enlace de invitación se construye una sola vez y se puede copiar', () => {
    assert.equal((JS.match(/function groupInviteLink\(\)/g) || []).length, 1);
    assert.match(JS, /copyInviteMain\.addEventListener\('click', copyInviteLink\)/);
    assert.match(JS, /inviteLink\.textContent = invite\.replace/);
});

test('el aviso de lista vacía no se muestra cuando hay integrantes', () => {
    assert.match(JS, /refs\.memberEmpty\.hidden = state\.membersMore \|\| filtered\.length > 0/);
    assert.doesNotMatch(JS, /refs\.memberEmpty\.hidden = !\(/);
});

test('Añadir respeta la política del grupo, no solo el rol', () => {
    assert.match(JS, /function canAdd\(\)\s*\{\s*return Boolean\(state\.group && \(\['all', 'request'\]\.includes\(state\.group\.addPolicy\) \|\| isAdmin\(\)\)\)/);
});

test('la portada es compacta y las acciones son tarjetas', () => {
    assert.match(HTML, /class="hero-identity"/);
    assert.match(HTML, /class="hero-meta-line"/);
    assert.match(CSS, /\.hero \{[\s\S]{0,260}display: flex;[\s\S]{0,120}flex-wrap: wrap/s);
    assert.match(CSS, /\.quick-actions \{[\s\S]{0,320}grid-template-columns: repeat\(auto-fit, minmax\(0, 1fr\)\)/s);
    assert.match(CSS, /#muteIcon\[hidden\][\s\S]{0,80}display: none/);
});
