// Los avatares de grupo conservan la forma circular de .avatar, igual que los
// contactos. La burbuja de invitación era la única excepción cuadrada.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('el avatar de grupo es circular también al invitar', () => {
    assert.match(INDEX, /\.avatar \{[^}]*border-radius: 50%/s);
    assert.doesNotMatch(INDEX, /\.groupInvite \.avatar\.groupGrid\s*\{[^}]*border-radius/s);
    assert.doesNotMatch(INDEX, /avatar groupGrid" style="[^"]*border-radius/);
});
