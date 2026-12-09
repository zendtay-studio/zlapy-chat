// Hub de Ajustes: buscador, agrupación por contexto y valor de estado en la
// fila, sin alterar el orden de secciones que fija settings-order.test.js.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('el hub de Ajustes tiene buscador y grupos por contexto', () => {
    assert.match(INDEX, /class="settingsSearchInput"/);
    assert.match(INDEX, /const groups = \[/);
    assert.match(INDEX, /Tu cuenta[\s\S]{0,160}Experiencia[\s\S]{0,160}Sistema/);
    assert.match(INDEX, /settingsSearchEmpty/);
});

test('buscar oculta filas y grupos vacíos', () => {
    assert.match(INDEX, /row\.style\.display = match \? '' : 'none'/);
    assert.match(INDEX, /group\.style\.display = any \? '' : 'none'/);
});

test('Notificaciones usa tarjetas y conserva todos sus controles', () => {
    assert.match(INDEX, /settingsCard" aria-labelledby="setNotifPrefs"/);
    assert.match(INDEX, /settingsCard" aria-labelledby="setNotifDiag"/);
    for (const id of ['swPush2', 'swAlwaysPush', 'swSec', 'swSnd', 'swDebugToasts', 'pushState', 'tPush'])
        assert.match(INDEX, new RegExp(`id="${id}"`), `conserva #${id}`);
    assert.match(INDEX, /\.settingsCard \{[\s\S]{0,220}border-radius: 16px/);
});

test('las filas de Ajustes usan separadores rectos', () => {
    assert.match(INDEX, /\.setGroup \.setRow \{\s*border-radius: 0\s*\}/);
});

test('las filas resumen su estado', () => {
    assert.match(INDEX, /const stateValue = key =>/);
    assert.match(INDEX, /Notification\.permission === 'granted' \? 'Activadas'/);
    assert.match(INDEX, /key === 'version' \? `v\$\{APP_BUILD_VERSION\}`/);
    assert.match(INDEX, /class="setValue"/);
});
