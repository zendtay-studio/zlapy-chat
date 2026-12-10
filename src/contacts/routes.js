/**
 * Rutas de contactos.
 *
 * Solicitudes de contacto (enviar, aceptar, rechazar, cancelar), lista de
 * contactos y bloqueo entre cuentas. La privacidad de cada cuenta decide qué
 * datos de los contactos puede ver quien mira su lista.
 */
'use strict';

const { Stmt } = require('../db/statements.js');
const { json } = require('../http/responses.js');
const { contactLimiter } = require('../http/rate-limit.js');
const { rejectRateLimited } = require('../http/helpers.js');
const { readGroup, writeGroupMeta } = require('../groups/store.js');
const { notifyUser, avatarPushUrl, pushNameOf } = require('../push/vapid.js');
const { broadcastUsersAround, connectContacts, push, pushName, pushStories, removeContacts, updateContactRequests } = require('../realtime/notify.js');
const { validAvatar } = require('../shared/validation.js');
const { blockedSet, groupPubCache, pendingOffers, profiles, users } = require('../state.js');
const { resolveAccount } = require('../users/helpers.js');
const { isBlockedBy, permite, permiteDescripcion, publicName } = require('../users/privacy.js');
const { saveUserToDb } = require('../users/store.js');

function getContactsRequests(req, res, url, data, actor) {
    const requests = [];
    for (const r of Stmt.listContactRequestsTo.all(req.authUser.id)) {
    const sender = users.get(r.from_id);
    if (!sender) continue;
    const profile = profiles[sender.username] || {};
    // Quien bloquea a la cuenta ve solo el nombre de usuario: ni el
    // avatar ni la descripción se incluyen en la respuesta.
    const canSeeAvatar = permite(profile, 'foto', req.authUser.username);
    const canSeeDescription = permiteDescripcion(profile, req.authUser.username);
    /* El @usuario del solicitante se pinta solo si su privacidad lo
       permite: cuando está oculto viaja su alias opaco (UUID), que es lo
       que el cliente ya conoce y con lo que puede aceptar la solicitud. */
    const visibleName = publicName(sender.username, req.authUser.username);
    const hideUsuario = visibleName !== sender.username;
    requests.push({
    id: sender.id, username: visibleName, sentAt: r.ts,
    name: isBlockedBy(profile, req.authUser.username) ? visibleName : (profile.name || visibleName),
    avatar: canSeeAvatar ? (validAvatar(profile.avatar) ? profile.avatar : '') : '',
    description: canSeeDescription ? profile.desc || '' : '',
    ...(hideUsuario ? { verUsuario: false } : {})
    });
    }
    return json(res, 200, { requests });
}

function getContactsRequestsSent(req, res, url, data, actor) {
    const requests = [];
    for (const r of Stmt.listContactRequestsFrom.all(req.authUser.id)) {
    const target = users.get(r.to_id);
    if (!target) continue;
    const profile = profiles[target.username] || {};
    /* Igual que las recibidas: el @usuario del solicitado viaja oculto
       (con su alias opaco) si su privacidad 'usuario' lo niega a quien
       envió la solicitud. */
    const visibleName = publicName(target.username, req.authUser.username);
    const hideUsuario = visibleName !== target.username;
    requests.push({
    username: visibleName,
    name: isBlockedBy(profile, req.authUser.username) ? visibleName : (profile.name || visibleName),
    sentAt: r.ts,
    ...(hideUsuario ? { verUsuario: false } : {})
    });
    }
    return json(res, 200, { requests });
}

function postContacts(req, res, url, data, actor) {
    /* Cada solicitud crea avisos en la cuenta ajena (y un correo push si la
       tiene): sin cota era la forma barata de bombardear a alguien con
       notificaciones. El par "solicitud y respuesta" comparte tope. */
    if (rejectRateLimited(res, contactLimiter, req.authUser.id, 20, 'solicitudes de contacto por minuto')) return;
    const requested = typeof data.username === 'string' ? data.username.trim() : '';
    /* El cliente puede enviar el alias opaco (UUID) de un integrante con el
       @usuario oculto: resolveAccount lo acepta solo si comparte grupo,
       es contacto o hay una solicitud pendiente. */
    const target = resolveAccount(requested, req.authUser);
    if (!target) return json(res, 404, { error: 'No account found.' });
    if (target.id === req.authUser.id) return json(res, 400, { error: 'No puedes agregarte.' });
    if (req.authUser.contacts.has(target.id)) return json(res, 200, { ok: true, status: 'contact' });
    if (isBlockedBy(profiles[target.username], actor) || isBlockedBy(profiles[actor], target.username))
        return json(res, 403, { error: 'Bloqueo activo.' });
    if (target.contacts.has(req.authUser.id)) {
        connectContacts(req.authUser, target);
        return json(res, 200, { ok: true, status: 'contact' });
    }
    // La política del destino decide el resultado: con 'nobody' no
    // acepta, con 'all' se conecta al instante y con 'request'
    // (por defecto) hace falta que acepte.
    if (target.addPolicy === 'nobody') return json(res, 403, { error: 'No acepta contactos.' });
    if (target.addPolicy === 'all') {
        connectContacts(req.authUser, target);
        return json(res, 200, { ok: true, status: 'contact' });
    }
    Stmt.insertContactRequest.run(req.authUser.id, target.id, Date.now());
    updateContactRequests(target);
    updateContactRequests(req.authUser);
    notifyUser(target.username, { title: 'Nueva solicitud', body: pushNameOf(req.authUser.username) + ' quiere agregarte', tag: 'creq-' + req.authUser.id, renotify: true, icon: avatarPushUrl(req.authUser.username), url: '/' });
    return json(res, 200, { ok: true, status: 'request' });
}

function postContactsRemove(req, res, url, data, actor) {
    const target = resolveAccount(typeof data.username === 'string' ? data.username.trim() : '', req.authUser);
    if (!target || target.id === req.authUser.id || !req.authUser.contacts.has(target.id))
        return json(res, 404, { error: 'No disponible.' });
    removeContacts(req.authUser, target);
    pushStories();
    return json(res, 200, { ok: true });
}

function postContactsCancel(req, res, url, data, actor) {
    const target = resolveAccount(typeof data.username === 'string' ? data.username.trim() : '', req.authUser);
    if (!target || target.id === req.authUser.id) return json(res, 404, { error: 'No disponible.' });
    Stmt.deleteContactRequest.run(req.authUser.id, target.id);
    updateContactRequests(req.authUser);
    updateContactRequests(target);
    return json(res, 200, { ok: true });
}

function postContactsRespond(req, res, url, data, actor) {
    if (rejectRateLimited(res, contactLimiter, req.authUser.id, 20, 'solicitudes de contacto por minuto')) return;
    const requester = resolveAccount(typeof data.username === 'string' ? data.username : '', req.authUser);
    if (!requester || requester.id === req.authUser.id) return json(res, 404, { error: 'No disponible.' });
    const row = Stmt.listContactRequestsTo.all(req.authUser.id).find(r => r.from_id === requester.id);
    if (!row) return json(res, 404, { error: 'No disponible.' });
    if (data.accept !== true && data.accept !== false) return json(res, 400, { error: 'Indica aceptar.' });
    if (data.accept) {
        if (isBlockedBy(profiles[req.authUser.username], requester.username) ||
            isBlockedBy(profiles[requester.username], req.authUser.username))
            return json(res, 403, { error: 'Bloqueo activo.' });
        connectContacts(req.authUser, requester);
    } else {
        Stmt.deleteContactRequest.run(requester.id, req.authUser.id);
        updateContactRequests(req.authUser);
        updateContactRequests(requester);
    }
    if (data.accept) push(requester, { type: 'contact-request-accepted', username: publicName(req.authUser.username, requester.username) });
    return json(res, 200, { ok: true, accepted: data.accept, username: publicName(requester.username, req.authUser.username) });
}

function postBlock(req, res, url, data, actor) {
    const target = resolveAccount(typeof data.target === 'string' ? data.target.trim() : '', req.authUser);
    if (!target || target.id === req.authUser.id) return json(res, 404, { error: 'No disponible.' });
    const set = blockedSet.get(actor) || new Set();
    const wasBlocked = set.has(target.username);
    if (wasBlocked) {
        set.delete(target.username);
        Stmt.deleteBlocked.run(req.authUser.id, target.id);
    } else {
        // Bloquear rompe el contacto, cancela las solicitudes
        // pendientes en ambos sentidos y descarta las ofertas de
        // chat que estaban en curso.
        set.add(target.username);
        Stmt.insertBlocked.run(req.authUser.id, target.id);
        removeContacts(req.authUser, target);
        Stmt.deleteContactRequest.run(req.authUser.id, target.id);
        Stmt.deleteContactRequest.run(target.id, req.authUser.id);
        for (const [key, o] of pendingOffers) {
            if ((o.from === actor && o.to === target.username) || (o.from === target.username && o.to === actor)) pendingOffers.delete(key);
        }
        /* Y las solicitudes de entrada pendientes del bloqueado desaparecen
           de los grupos que el bloqueador administra (BUG-006): si quedaran,
           otro admin las aprobaba sin saber que la puerta ya estaba cerrada. */
        for (const r of Stmt.listUserJoinRequests.all(target.id)) {
            const g = readGroup(r.gid);
            if (!g || !g.admins.some(name => byName(name)?.id === req.authUser.id)) continue;
            if (!g.joinRequests.some(jr => jr.userId === target.id)) continue;
            g.joinRequests = g.joinRequests.filter(jr => jr.userId !== target.id);
            writeGroupMeta(g);
        }
    }
    blockedSet.set(actor, set);
    profiles[actor] = profiles[actor] || { username: actor };
    profiles[actor].blocked = [...set];
    saveUserToDb(req.authUser);
    /* La vista pública de cada grupo memoriza el alias de cada miembro según
       bloqueo y privacidad: al bloquear/desbloquear quedaba obsoleta. */
    groupPubCache.clear();
    push(req.authUser, { type: 'profile', username: actor });
    broadcastUsersAround(req.authUser.id);
    pushStories();
    pushName(target.username, { type: 'blocked-change', by: publicName(actor, target.username), blocked: !wasBlocked });
    return json(res, 200, { ok: true, blocked: !wasBlocked });
}


module.exports = {
    getContactsRequests,
    getContactsRequestsSent,
    postContacts,
    postContactsRemove,
    postContactsCancel,
    postContactsRespond,
    postBlock,
};
