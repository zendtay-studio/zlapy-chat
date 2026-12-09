// Historias de quien no es contacto: el alias opaco no permite pedir el
// perfil, así que la foto debe viajar con la historia (si su privacidad lo
// permite) y el identicon del alias debe resolver para quien ya la ve.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const leer = ruta => fs.readFileSync(path.join(RAIZ, ruta), 'utf8');
const { profiles, users, usernameIndex } = require('../../src/state.js');
const { storyForViewer } = require('../../src/realtime/notify.js');
const { privacyCacheBust } = require('../../src/users/privacy.js');

test('la foto viaja con el alias oculto solo si la privacidad de foto lo permite', () => {
    profiles.autor = {
        username: 'autor',
        avatar: 'data:image/webp;base64,AAAA',
        privacy: { usuario: { mode: 'nobody' }, foto: { mode: 'server' } }
    };
    const autorId = '00000000-0000-0000-0000-000000000001';
    users.set(autorId, { id: autorId, username: 'autor', contacts: new Set() });
    usernameIndex.set('autor', autorId);

    const historia = () => ({ from: 'autor', ts: 1, viewers: [], likes: [], keys: [] });
    const permitida = storyForViewer(historia(), 'visitante');
    assert.equal(permitida.fromAvatar, 'data:image/webp;base64,AAAA');
    assert.equal(permitida.viewers, undefined, 'no se filtran los viewers');
    assert.equal(permitida.keys, undefined, 'no se filtran las claves');

    profiles.autor.privacy.foto = { mode: 'nobody' };
    privacyCacheBust(profiles.autor);
    const privada = storyForViewer(historia(), 'visitante');
    assert.equal(privada.fromAvatar, undefined, 'la foto privada no se adjunta');
});

test('la fila y el visor usan la foto que viene con la historia', () => {
    const index = leer('public/index.html');
    assert.match(index, /storyAvatars\.set\(story\.from, story\.fromAvatar\)/);
    assert.match(index, /p\.avatar \|\| storyAvatars\.get\(u\) \|\| avatarUrl\(u, p\.id\)/);
    assert.match(index, /p\.avatar \|\| s\.fromAvatar \|\| avatarUrl\(s\.from, p\.id\)/);
});

test('el identicon del alias resuelve si quien mira puede ver la historia', () => {
    const router = leer('src/http/router.js');
    assert.match(router, /const account = users\.get\(identifier\)/);
    assert.match(router, /permite\(profiles\[account\.username\], 'historias', viewer\)/);
});
