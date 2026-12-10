// Chat: al alejarte del final aparece el botón para bajar, sin robar espacio
// al compositor ni mostrarse con el chat cerrado.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const INDEX = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('el botón de bajar existe y está fuera del flujo', () => {
    assert.match(INDEX, /id="jumpLatest"[^>]*aria-label="Bajar a los mensajes nuevos"/);
    assert.match(INDEX, /\.jumpLatest \{[^}]*position: absolute/s);
    assert.match(INDEX, /\.jumpLatest\.on \{[^}]*pointer-events: auto/s);
});

test('los mensajes seguidos del mismo emisor se agrupan', () => {
    assert.match(INDEX, /#msgs>\.bubble\.them\+\.bubble\.them,[\s\S]{0,90}#msgs>\.bubble\.me\+\.bubble\.me \{\s*margin-top: -3px/s);
    assert.match(INDEX, /#msgs>\.bubble\.them:has\(\+ \.bubble\.them\)/);
    assert.match(INDEX, /#msgs>\.bubble\.me:has\(\+ \.bubble\.me\)/);
});

test('solo aparece lejos del final y con el chat abierto', () => {
    assert.match(INDEX, /function updateJumpLatest\(\)/);
    assert.match(INDEX, /scrollHeight - el\.scrollTop - el\.clientHeight > 120/);
    assert.match(INDEX, /document\.body\.classList\.contains\('chat-open'\)/);
});

test('se actualiza al desplazar, al llegar mensajes y al bajar', () => {
    assert.match(INDEX, /jumpMsgsEl\.addEventListener\('scroll', updateJumpLatest/);
    assert.match(INDEX, /new MutationObserver\(\(\) => requestAnimationFrame\(updateJumpLatest\)\)/);
    assert.match(INDEX, /fechaFlotTop = el\.scrollTop;\s*updateJumpLatest\(\);/);
    assert.match(INDEX, /onclick="scrollToBottom\(true\)"/);
});
