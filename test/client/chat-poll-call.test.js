 // Encuestas y avisos de llamada: la jerarquía visual de la demo aplicada a
// los componentes reales del chat.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('la encuesta muestra la barra de resultados de la demo', () => {
    assert.match(INDEX, /class="pollOptionBar" aria-hidden="true"><i style="width:\$\{percent\}%"><\/i><\/span>/);
    assert.match(INDEX, /\.pollOptionBar i \{[^}]*background: var\(--accent-readable\)/s);
    assert.match(INDEX, /\.pollHeader \{\s*display: none\s*\}/);
});

test('toda llamada deja un aviso: perdida, rechazada, ocupada o contestada', () => {
    assert.match(INDEX, /function callChip\(peer, label\)/);
    assert.match(INDEX, /callChip\(call\.peer, 'Llamada perdida'\)/);
    assert.match(INDEX, /callChip\(call\.peer, 'Llamada rechazada'\)/);
    assert.match(INDEX, /callChip\(call\.peer, 'Llamada ocupada'\)/);
    assert.match(INDEX, /Llamada \$\{c\.initiator \? 'saliente' : 'entrante'\} de /);
    assert.match(INDEX, /callDurationChip\(call\);\s*stopCallLocal\(reason\)/);
});
