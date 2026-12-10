// Tamaño de texto del chat por defecto: el mismo en la hoja (CSS), en las
// preferencias del cliente y en los rellenos del servidor. Si diverge, el
// servidor pisa el valor del cliente al cargar la cuenta.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const leer = ruta => fs.readFileSync(path.join(RAIZ, ruta), 'utf8');

test('el tamaño por defecto es 14 en cliente y servidor', () => {
    const index = leer('public/index.html');
    assert.match(index, /--chat-font-size:\s*14px/);
    assert.match(index, /accent:\s*'#25483c',\s*fontSize:\s*14\b/);

    const store = leer('src/users/store.js');
    assert.match(store, /chat\.fontSize\s*:\s*14\b/);
    assert.match(store, /appearance\.fontSize\s*:\s*14\b/);
    assert.doesNotMatch(store, /fontSize\)\s*\?\s*[^\n]*:\s*15\b/);
});
