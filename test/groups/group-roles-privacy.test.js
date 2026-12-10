// Roles y privacidad de grupos:
//  · privacidad «quién puede añadirme a grupos»
//  · addPolicy 'request' (añadir contacto queda pendiente de aprobación)
//  · lista negra al expulsar (no se puede volver a entrar hasta desbanear)
//  · rol modelador con permisos elegidos por el admin
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { startServer, stop, api, register } = require('../helpers.js');

async function makeContacts(base, a, b) {
    const aName = a.json.user.username;
    const bName = b.json.user.username;
    await api(base, 'POST', '/contacts', { username: bName }, a.cookie);
    await api(base, 'POST', '/contacts/respond', { username: aName, accept: true }, b.cookie);
}

test('la privacidad «añadirme a grupos» bloquea altas y creación conmigo dentro', async () => {
    const srv = await startServer();
    try {
        const ana = await register(srv.base, 'ana');
        const beto = await register(srv.base, 'beto');
        await makeContacts(srv.base, ana, beto);

        const grupo = await api(srv.base, 'POST', '/groups', { name: 'Equipo' }, ana.cookie);
        assert.equal(grupo.status, 200);
        const gid = grupo.json.id;

        // beto no quiere que le metan en grupos.
        const priv = await api(srv.base, 'POST', '/profile',
            { username: 'beto', privacy: { grupos: { mode: 'nobody', users: [] } } }, beto.cookie);
        assert.equal(priv.status, 200);

        const alta = await api(srv.base, 'POST', '/groups/' + gid, { addMember: 'beto' }, ana.cookie);
        assert.equal(alta.status, 403, 'con «nadie» no pueden añadirlo');
        const creacion = await api(srv.base, 'POST', '/groups', { name: 'Otra', members: ['beto'] }, ana.cookie);
        assert.equal(creacion.status, 403, 'tampoco al crear un grupo con él dentro');

        // Con «solo contactos» (por defecto) sí puede un contacto.
        await api(srv.base, 'POST', '/profile',
            { username: 'beto', privacy: { grupos: { mode: 'contacts', users: [] } } }, beto.cookie);
        const alta2 = await api(srv.base, 'POST', '/groups/' + gid, { addMember: 'beto' }, ana.cookie);
        assert.equal(alta2.status, 200);
    } finally { await stop(srv); }
});

test('addPolicy «request»: el no-admin propone y un admin aprueba', async () => {
    const srv = await startServer();
    try {
        const ana = await register(srv.base, 'ana');
        const beto = await register(srv.base, 'beto');
        const cira = await register(srv.base, 'cira');
        await makeContacts(srv.base, ana, beto);
        await makeContacts(srv.base, beto, cira);

        const creado = await api(srv.base, 'POST', '/groups', { name: 'Equipo' }, ana.cookie);
        const gid = creado.json.id;
        await api(srv.base, 'POST', '/groups/' + gid, { addMember: 'beto' }, ana.cookie);

        const modo = await api(srv.base, 'POST', '/groups/' + gid, { addPolicy: 'request' }, ana.cookie);
        assert.equal(modo.status, 200);
        assert.equal(modo.json.addPolicy, 'request', 'el modo se conserva al leerlo');

        const propuesta = await api(srv.base, 'POST', '/groups/' + gid, { addMember: 'cira' }, beto.cookie);
        assert.equal(propuesta.status, 200);
        assert.equal(propuesta.json.requested, true, 'queda pendiente, no entra');

        const vista = await api(srv.base, 'GET', '/groups/' + gid + '?light=1', null, ana.cookie);
        assert.ok((vista.json.joinRequests || []).some(r => r.username === 'cira'), 'la solicitud llega al admin');

        const aprobada = await api(srv.base, 'POST', '/groups/' + gid, { approveJoin: 'cira' }, ana.cookie);
        assert.equal(aprobada.status, 200);
        assert.ok((aprobada.json.members || []).includes('cira'), 'tras aprobar, cira es miembro');
    } finally { await stop(srv); }
});

test('expulsar banea: no se vuelve por enlace hasta que un admin lo levanta', async () => {
    const srv = await startServer();
    try {
        const ana = await register(srv.base, 'ana');
        const beto = await register(srv.base, 'beto');
        await makeContacts(srv.base, ana, beto);
        const creado = await api(srv.base, 'POST', '/groups', { name: 'Equipo', joinPolicy: 'open' }, ana.cookie);
        const gid = creado.json.id;
        await api(srv.base, 'POST', '/groups/' + gid, { addMember: 'beto' }, ana.cookie);
        const detalle = await api(srv.base, 'GET', '/groups/' + gid + '?light=1', null, ana.cookie);
        const inviteCode = detalle.json.inviteCode;
        assert.ok(inviteCode);

        const fuera = await api(srv.base, 'POST', '/groups/' + gid, { removeMember: 'beto' }, ana.cookie);
        assert.equal(fuera.status, 200);
        assert.ok((fuera.json.banned || []).includes('beto'), 'el expulsado queda en la lista negra');

        const rejoin = await api(srv.base, 'POST', '/groups/' + gid, { join: true, inviteCode }, beto.cookie);
        assert.equal(rejoin.status, 404, 'no puede volver con el enlace');

        const desbaneo = await api(srv.base, 'POST', '/groups/' + gid, { unbanMember: 'beto' }, ana.cookie);
        assert.equal(desbaneo.status, 200);
        /* La expulsión rotó el código: tras desbanear hace falta el nuevo. */
        const detalle2 = await api(srv.base, 'GET', '/groups/' + gid + '?light=1', null, ana.cookie);
        const rejoin2 = await api(srv.base, 'POST', '/groups/' + gid, { join: true, inviteCode: detalle2.json.inviteCode }, beto.cookie);
        assert.equal(rejoin2.status, 200, 'desbaneado, vuelve a entrar');
    } finally { await stop(srv); }
});

test('el modelador solo ejerce los permisos que el admin le otorga', async () => {
    const srv = await startServer();
    try {
        const ana = await register(srv.base, 'ana');
        const beto = await register(srv.base, 'beto');
        const cira = await register(srv.base, 'cira');
        await makeContacts(srv.base, ana, beto);
        const creado = await api(srv.base, 'POST', '/groups', { name: 'Equipo' }, ana.cookie);
        const gid = creado.json.id;
        await api(srv.base, 'POST', '/groups/' + gid, { addMember: 'beto' }, ana.cookie);

        const nombrar = await api(srv.base, 'POST', '/groups/' + gid,
            { approveModerator: 'beto', modPerms: ['approve'] }, ana.cookie);
        assert.equal(nombrar.status, 200);
        assert.ok((nombrar.json.moderators || []).includes('beto'));

        // cira pide entrar (necesita el código, grupo privado).
        await makeContacts(srv.base, cira, beto);
        const detalle = await api(srv.base, 'GET', '/groups/' + gid + '?light=1', null, ana.cookie);
        const solicitud = await api(srv.base, 'POST', '/groups/' + gid,
            { join: true, inviteCode: detalle.json.inviteCode }, cira.cookie);
        assert.equal(solicitud.status, 200);

        // Con 'approve' puede aprobar…
        const aprobada = await api(srv.base, 'POST', '/groups/' + gid, { approveJoin: 'cira' }, beto.cookie);
        assert.equal(aprobada.status, 200);
        // …pero no expulsar (no tiene 'kick').
        const expulsar = await api(srv.base, 'POST', '/groups/' + gid, { removeMember: 'cira' }, beto.cookie);
        assert.equal(expulsar.status, 403);
        // Ni cambiar ajustes del grupo.
        const ajustes = await api(srv.base, 'POST', '/groups/' + gid, { joinPolicy: 'closed' }, beto.cookie);
        assert.equal(ajustes.status, 403);

        // El admin le amplía permisos y entonces sí puede expulsar.
        await api(srv.base, 'POST', '/groups/' + gid, { approveModerator: 'beto', modPerms: ['approve', 'kick'] }, ana.cookie);
        const expulsar2 = await api(srv.base, 'POST', '/groups/' + gid, { removeMember: 'cira' }, beto.cookie);
        assert.equal(expulsar2.status, 200);
    } finally { await stop(srv); }
});
