// Crear/editar grupo: acción flotante única, validación junto al campo y
// auto-scroll de las secciones plegables. La página real ya tenía el resto.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const leer = ruta => fs.readFileSync(path.join(RAIZ, ruta), 'utf8');
const HTML = leer('public/group-create.html');
const JS = leer('public/js/group-create.js');
const CSS = leer('public/css/group-create.css');

test('la acción principal es un FAB con ✓ y nombre accesible', () => {
    assert.match(HTML, /<button class="fab" id="createBtn" type="button" aria-label="Crear grupo"/);
    assert.match(HTML, /id="createBtn"[\s\S]{0,240}path d="m5 12\.5 4\.2 4\.2L19 7"/);
    assert.doesNotMatch(HTML, /class="create-btn"/);
    assert.match(CSS, /\.fab \{[\s\S]{0,800}border-radius: 50%/s);
});

test('el FAB cambia de etiqueta según el modo sin inyectar texto', () => {
    assert.match(JS, /const createLabel = editMode \? 'Guardar cambios' : 'Crear grupo'/);
    assert.match(JS, /setAttribute\('aria-label', createLabel\)/);
    assert.doesNotMatch(JS, /createBtn\.textContent/);
    assert.doesNotMatch(JS, /function canCreate\(/);
});

test('los errores se muestran junto al campo, con aria-invalid y scroll', () => {
    assert.match(HTML, /id="nameError" role="alert"/);
    assert.match(HTML, /id="idError" role="alert"/);
    assert.match(JS, /function setFieldError\(element, field, message\)/);
    assert.match(JS, /setAttribute\('aria-invalid', 'true'\)/);
    assert.match(JS, /removeAttribute\('aria-invalid'\)/);
    assert.match(JS, /function scrollFieldIntoView\(element\)/);
    assert.match(JS, /scroller\.scrollTo\(\{ top: scroller\.scrollTop \+ rect\.top - view\.top - 12, behavior: 'smooth' \}\)/);
    assert.doesNotMatch(JS, /scrollIntoView/, 'el scroll nunca sale del contenedor del formulario');
    assert.match(JS, /addEventListener\('toggle'[\s\S]{0,500}scrollFieldIntoView\(details\)/);
});

test('la página usa las reglas compartidas de ID y las cachea offline', () => {
    assert.match(HTML, /<script src="\/js\/group-id\.js"><\/script>/);
    assert.match(leer('public/js/sw.js'), /\/js\/group-id\.js/);
});

test('el FAB deja hueco al final del formulario', () => {
    assert.match(CSS, /\.content \{[\s\S]{0,400}padding-bottom: calc\(86px \+ env\(safe-area-inset-bottom, 0px\)\)/s);
});
