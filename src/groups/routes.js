/**
 * Rutas HTTP de grupos.
 *
 * Listar los grupos de la cuenta, descubrir los grupos públicos, ver las
 * solicitudes de entrada y crear un grupo nuevo. El contenido del grupo
 * (miembros, políticas, invitaciones) vive en store.js; aquí solo se valida
 * lo que llega y se responde.
 */
'use strict';

const crypto = require('crypto');
const { CONFIG } = require('../config.js');
const { Stmt } = require('../db/statements.js');
const { decField } = require('../crypto/field-crypto.js');
const { groupPolicies, groupSummaryFor, normalizeGroup, pub, readGroup, writeGroupMeta, writeGroupSummary } = require('./store.js');
const { json } = require('../http/responses.js');
const { readImage } = require('../profile/images.js');
const { push, pushName } = require('../realtime/notify.js');
const { validAvatar, validGroupCustomId } = require('../shared/validation.js');
const { profiles } = require('../state.js');
const { byName, resolveAccount, uniq } = require('../users/helpers.js');
const { permite } = require('../users/privacy.js');

const normalizeGroupSearch = value => String(value).normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();

function getGroupsRequests(req, res, url, data, actor) {
    const requests = [];
    for (const r of Stmt.listUserJoinRequests.all(req.authUser.id)) {
    const g = readGroup(r.gid);
    if (!g || g.memberIds.includes(req.authUser.id)) continue;
    const req0 = g.joinRequests.find(x => x.userId === req.authUser.id);
    if (req0) requests.push({
    id: g.id, name: g.name, description: g.description,
    avatar: g.avatar || '', visibility: g.visibility, sentAt: req0.ts
    });
    }
    return json(res, 200, { requests });
}

function getGroups(req, res, url, data, actor) {
    const myGids = Stmt.listUserGroups.all(req.authUser.id);
    const list = [];
    for (const r of myGids) {
    const g = readGroup(r.gid);
    if (!g) continue;
    /* pub() ya entrega las solicitudes solo a los admins y con el alias
       opaco de quien oculta su @usuario: no se sobrescriben aquí. */
    const pubG = { ...pub(g, req.authUser.id) };
    delete pubG.inviteCode;
    const summary = groupSummaryFor(req.authUser.id, g.id);
    pubG.last = summary.last;
    pubG.unread = summary.unread;
    list.push(pubG);
    }
    return json(res, 200, list);
}

function getGroupsDiscover(req, res, url, data, actor) {
    const rawQuery = url.searchParams.get('q');
    const query = rawQuery === null ? '' : rawQuery.trim();
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? 20 : Number(rawLimit);
    const rawOffset = url.searchParams.get('offset');
    const offset = rawOffset === null ? 0 : Number(rawOffset);
    if (query.length > 100) return json(res, 400, { error: 'Búsqueda demasiado larga.' });
    if (!Number.isInteger(limit) || limit < 1 || limit > 50)
        return json(res, 400, { error: 'Límite inválido.' });
    if (!Number.isInteger(offset) || offset < 0 || offset > 10000)
        return json(res, 400, { error: 'Desplazamiento inválido.' });

    let ids;
    let more = false;
    if (!query) {
        const rows = Stmt.listRecommendedPublicGroups.all(req.authUser.id, limit + 1, offset);
        more = rows.length > limit;
        ids = rows.slice(0, limit).map(row => row.id);
    } else {
        const normalizedQuery = normalizeGroupSearch(query);
        const matches = [];
        let matchCount = 0;
        for (const row of Stmt.listPublicGroupsForDiscover.all(req.authUser.id)) {
            const name = decField('groups.name', row.name);
            const description = decField('groups.description', row.description);
            if (!normalizeGroupSearch(`${name}\n${description}`).includes(normalizedQuery)) continue;
            if (matchCount >= offset) matches.push(row.id);
            matchCount++;
            if (matches.length > limit) break;
        }
        more = matches.length > limit;
        ids = matches.slice(0, limit);
    }

    const groups = [];
    for (const id of ids) {
        const row = Stmt.publicGroupDiscoverDetails.get(req.authUser.id, id, req.authUser.id);
        if (!row) continue;
        groups.push({
            id: row.id,
            name: decField('groups.name', row.name),
            description: decField('groups.description', row.description),
            avatar: readImage(row.avatar_ref),
            members: row.members,
            joinPolicy: row.join_policy,
            requested: !!row.requested
        });
    }
    return json(res, 200, { groups, more });
}

function postGroups(req, res, url, data, actor) {
    const { name, members, description, avatar, visibility, joinPolicy, writePolicy, addPolicy, editPolicy, mentionAllPolicy, contentPolicy, id: requestedId, customId: requestedCustomId } = data;
    /* ID personalizado (dirección pública de enlaces cortos): validación y
       unicidad aquí para dar un 409 con texto, no un fallo de índice. */
    const customId = typeof requestedCustomId === 'string' ? requestedCustomId.trim().toLowerCase() : '';
    if (customId && !validGroupCustomId(customId)) return json(res, 400, { error: 'El ID personalizado admite 3-32 letras minúsculas, números, guiones y guiones bajos (sin empezar por g_).' });
    if (customId && Stmt.getGroupByCustom.get(customId)) return json(res, 409, { error: 'Ese ID personalizado ya está en uso.' });
    if (typeof name !== 'string' || !name.trim() || name.length > 40) return json(res, 400, { error: 'Nombre inválido.' });
    /* Los miembros pueden llegar con el alias opaco (UUID) si su @usuario
       está oculto: resolveAccount lo acepta solo para relaciones
       autorizadas (aquí, contactos). */
    const memberAccounts = Array.isArray(members) ? members.map(m => resolveAccount(m, req.authUser)) : [];
    if (Array.isArray(members) && memberAccounts.some(m => !m || !req.authUser.contacts.has(m.id)))
        return json(res, 403, { error: 'Solo contactos.' });
    /* Privacidad «quién puede añadirme a grupos» de cada invitado. */
    for (const invitedAccount of memberAccounts) {
        if (invitedAccount && !permite(profiles[invitedAccount.username], 'grupos', actor))
            return json(res, 403, { error: 'La privacidad de ' + invitedAccount.username + ' no permite ser añadido a grupos.' });
    }
    const nextContentPolicy = Object.fromEntries(Object.keys(groupPolicies).map(k => [k, 'all']));
    if (contentPolicy && typeof contentPolicy === 'object' && !Array.isArray(contentPolicy)) {
        for (const [kind, policy] of Object.entries(contentPolicy)) {
            if (!groupPolicies[kind] || !groupPolicies[kind].includes(policy)) return json(res, 400, { error: 'Política inválida.' });
            nextContentPolicy[kind] = policy;
        }
    }
    const requestedGroupId = typeof requestedId === 'string' ? requestedId.trim() : '';
    const id = requestedGroupId && /^[a-zA-Z0-9_-]{2,80}$/.test(requestedGroupId) ? requestedGroupId
        : 'g_' + Date.now().toString(36) + crypto.randomBytes(3).toString('base64url').slice(0, 4);
    if (readGroup(id)) return json(res, 409, { error: 'ID en uso.' });
    /* Dos espacios de nombres para la misma dirección pública: una id interna
       nueva no puede pisar el customId de otro grupo (ni al revés), o los
       enlaces cortos resolverían al grupo equivocado. */
    if (customId && readGroup(customId)) return json(res, 409, { error: 'Ese ID personalizado coincide con el ID interno de otro grupo.' });
    if (Stmt.getGroupByCustom.get(id)) return json(res, 409, { error: 'Ese ID interno coincide con el ID personalizado de otro grupo.' });
    const uniqMembers = uniq([actor, ...memberAccounts.filter(Boolean).map(m => m.username)]);
    const memberIds = uniqMembers.map(m => byName(m)?.id).filter(Boolean);
    // Cota de miembros: el coste por mensaje es O(N) (fan-out a cada uno);
    // sin techo, un grupo desmedido era un generador de fan-out (SECOA-I-008).
    if (uniqMembers.length > CONFIG.maxGroupMembers)
        return json(res, 400, { error: `Los grupos admiten hasta ${CONFIG.maxGroupMembers} miembros.` });
    const g = normalizeGroup({
        id, cryptoId: crypto.randomUUID(), name: name.trim(), description: typeof description === 'string' ? description.slice(0, 500).trim() : '',
        avatar: validAvatar(avatar) ? avatar : '',
        members: uniqMembers, memberIds, admins: [actor], ownerId: req.authUser.id,
        visibility: ['public', 'private'].includes(visibility) ? visibility : 'private',
        joinPolicy: ['open', 'request', 'closed'].includes(joinPolicy) ? joinPolicy : 'request',
        writePolicy: ['all', 'admins'].includes(writePolicy) ? writePolicy : 'all',
        addPolicy: ['all', 'admins'].includes(addPolicy) ? addPolicy : 'admins',
        editPolicy: ['all', 'admins'].includes(editPolicy) ? editPolicy : 'admins',
        contentPolicy: nextContentPolicy,
        mentionAllPolicy: ['all', 'admins'].includes(mentionAllPolicy) ? mentionAllPolicy : 'admins',
        joinRequests: [], createdAt: Date.now(), customId, customIdSet: true
    });
    writeGroupMeta(g);
    for (const uuid of memberIds) writeGroupSummary(uuid, id, { gid: id, unread: 0, last: null });
    for (const m of uniqMembers) pushName(m, { type: 'group', group: pub(g, byName(m)?.id || '') });
    return json(res, 200, pub(g, req.authUser.id));
}


module.exports = {
    getGroupsRequests,
    getGroups,
    getGroupsDiscover,
    postGroups,
};
