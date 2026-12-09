// Personas y grupos se distinguen por la forma: contacto circular, grupo en
// cuadrado redondeado. El collage interior debe heredar esa forma.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('contacto circular y grupo en cuadrado redondeado', () => {
    assert.match(INDEX, /\.avatar \{[^}]*border-radius: 50%/s);
    assert.match(INDEX, /\.avatar\.groupGrid \{[^}]*border-radius: 30%/s);
    assert.match(INDEX, /\.avatar\.groupGrid \.collage,\s*\.avatar\.groupGrid>img \{[^}]*border-radius: inherit/s);
});
