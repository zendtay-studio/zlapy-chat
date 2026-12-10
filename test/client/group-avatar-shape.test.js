// Personas y grupos se distinguen por la forma: contacto circular, grupo en
// cuadrado redondeado. El collage interior debe heredar esa forma.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const leer = ruta => fs.readFileSync(path.join(RAIZ, ruta), 'utf8');

test('contacto circular y grupo en cuadrado redondeado', () => {
    const index = leer('public/index.html');
    assert.match(index, /\.avatar \{[^}]*border-radius: 50%/s);
    assert.match(index, /\.avatar\.groupGrid \{\s*border-radius: 30%/s);
    assert.match(index, /\.avatar\.groupGrid \.collage,\s*\.avatar\.groupGrid>img \{[^}]*border-radius: inherit/s);
});

test('la ficha y el editor de grupo usan la misma forma', () => {
    assert.match(leer('public/css/group-details.css'),
        /\.hero-avatar,[\s\S]{0,120}border-radius: 30%/);
    assert.match(leer('public/css/group-create.css'),
        /\.avatar,\s*\.avatar-art,\s*\.avatar-img \{\s*border-radius: 30%/);
});

test('el chat directo restablece el avatar circular', () => {
    assert.match(leer('public/index.html'), /async function openChat\([^)]*\) \{\s*document\.getElementById\('chatAvatar'\)\.className = 'avatar sm';/);
});
