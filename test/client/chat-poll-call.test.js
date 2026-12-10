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

test('el historial de llamadas del servidor se muestra en el chat', () => {
    assert.match(INDEX, /for \(const c of callLog\)/);
    assert.match(INDEX, /c\.peer !== key/);
    assert.match(INDEX, /id: 'calllog-' \+ c\.id/);
    assert.match(INDEX, /c\.dir === 'out' \? 'saliente' : 'entrante'/);
});
