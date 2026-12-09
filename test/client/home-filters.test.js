// Inicio: los filtros de la demo (Todos / No leídos / Grupos / Archivados)
// se aplican a DMs, grupos y mensajes guardados sin romper el orden existente.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('el inicio ofrece filtros de chats accesibles', () => {
    assert.match(INDEX, /role="group" aria-label="Filtrar chats"/);
    for (const filter of ['all', 'unread', 'groups', 'archived'])
        assert.match(INDEX, new RegExp(`data-contact-filter="${filter}"[^>]*aria-pressed=`));
});

test('el filtro decide qué filas se pintan en las tres listas', () => {
    assert.match(INDEX, /function chatMatchesFilter\(kind, unreadCount, archived\)/);
    assert.match(INDEX, /contactsFilter === 'archived'\) return !!archived/);
    assert.match(INDEX, /chatMatchesFilter\('dm', unreadCount, serverPref\.archived \|\| pref\.archived\)/);
    assert.match(INDEX, /chatMatchesFilter\('group', unreadCount, serverPref\.archived \|\| pref\.archived\)/);
    assert.match(INDEX, /chatMatchesFilter\('dm', savedUnread, savedPref\.archived \|\| savedSummary\.archived\)/);
});

test('los accesos generales se ocultan cuando hay un filtro activo', () => {
    assert.match(INDEX, /archivedCount && contactsFilter === 'all'/);
    assert.match(INDEX, /q === '' && contactsFilter === 'all' \? `/);
    assert.match(INDEX, /contactsFilter === 'all' \? renderCallRows\(\) : ''/);
});

test('la cabecera presenta Chats, el resumen y el acceso a Ajustes', () => {
    assert.match(INDEX, /<h1>Chats<\/h1>/);
    assert.match(INDEX, /id="chatsSub"/);
    assert.match(INDEX, /onclick="openSettings\(\)"/);
    assert.match(INDEX, /id="meName" class="visuallyHidden"/);
    assert.match(INDEX, /chatsSub\.textContent/);
    assert.match(INDEX, /conversación\$\{unreadChats === 1 \? '' : 'es'\} sin leer/);
});

test('las filas del inicio mantienen la densidad de la demo', () => {
    assert.match(INDEX, /#contacts \.contact-list-row,\s*#contacts \.archivedEntry\s*\{[^}]*min-height:\s*68px[^}]*border-bottom: 1px solid var\(--line\)/s);
    assert.match(INDEX, /#storiesRow\s*\{[^}]*border-bottom: 1px solid var\(--line\)/s);
});

test('el chip activo se marca y la lista vuelve arriba', () => {
    assert.match(INDEX, /setAttribute\('aria-pressed', String\(other === button\)\)/);
    assert.match(INDEX, /box\.scrollTop = 0/);
    assert.match(INDEX, /contactFilterEmpty/);
});
