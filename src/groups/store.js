/**
 * Grupos.
 *
 * Guarda los grupos (miembros, políticas, invitaciones) y el material de
 * cifrado extremo a extremo de cada uno. `readGroup` normaliza y cachea el
 * grupo en memoria; `pub` decide qué campos ve cada usuario según sea admin o
 * no, y el resumen por grupo lleva la cuenta de no leídos.
 */
'use strict';

const crypto = require('crypto');
const { rowToMessage } = require('../chat/messages.js');
const { decorateForClient, resolveName } = require('../chat/summaries.js');
const { decryptAtRest, encryptAtRest, encryptForUser } = require('../crypto/setup.js');
const { decField, decFieldOrNull, encField } = require('../crypto/field-crypto.js');
const { aadGroupKeys, ctxGroupSummary } = require('../crypto/aad.js');
const { Stmt, deleteGroupSummary } = require('../db/statements.js');
const { db } = require('../db/database.js');
const { pruneBlobHashes } = require('../db/transactions.js');
const { readImage, storeImage } = require('../profile/images.js');
const { push } = require('../realtime/notify.js');
const { groupCache, groupPubCache, users } = require('../state.js');
const { publicName } = require('../users/privacy.js');
const { byName, parseJsonSafe } = require('../users/helpers.js');
const { makeCache } = require('../shared/cache.js');

// Grupos — carga con caché
const groupPolicies = {
    text: ['all', 'admins'],
    image: ['all', 'admins', 'off'],
    video: ['all', 'admins', 'off'],
    audio: ['all', 'admins', 'off'],
    file: ['all', 'admins', 'off'],
    sticker: ['all', 'admins', 'off'],
    contact: ['all', 'admins', 'off'],
    poll: ['all', 'admins', 'off']
};

/* Permisos que un admin puede otorgar a un modelador. */
const MOD_PERMS = Object.freeze(['approve', 'kick', 'ban', 'delete']);
/* Peso de cada permiso para resumir el «nivel» del modelador en la UI:
   1 = moderación básica (aprobar/borrar), 2 = además expulsar, 3 = completo
   (gestiona la lista negra). Se calcula del conjunto REAL de permisos. */
const MOD_LEVEL_WEIGHT = Object.freeze({ approve: 1, delete: 1, kick: 2, ban: 3 });
const modLevelOf = perms => (Array.isArray(perms) ? perms : [])
    .reduce((max, perm) => Math.max(max, MOD_LEVEL_WEIGHT[perm] || 0), 0);

/* ¿La cuenta es admin del grupo? */
function isGroupAdmin(g, userId) {
    return !!g && !!userId && (g.admins || []).some(name => byName(name)?.id === userId);
}

/* ¿La cuenta puede ejercer `perm` en el grupo? Admin siempre; modelador solo
   los permisos que un admin le otorgó. */
function canGroup(g, userId, perm = '') {
    if (isGroupAdmin(g, userId)) return true;
    if (!g || !userId || !MOD_PERMS.includes(perm)) return false;
    return ((g.modPerms || {})[userId] || []).includes(perm);
}

function normalizeGroup(g) {
    if (!g || typeof g !== 'object') return g;
    if (typeof g.cryptoId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(g.cryptoId))
        g.cryptoId = crypto.randomUUID();
    g.members = Array.isArray(g.members) ? g.members : [];
    g.admins = Array.isArray(g.admins) ? g.admins : [];
    g.memberIds = Array.isArray(g.memberIds) ? g.memberIds : [];
    g.description = typeof g.description === 'string' ? g.description : '';
    g.visibility = g.visibility === 'public' ? 'public' : 'private';
    g.joinPolicy = ['open', 'request', 'closed'].includes(g.joinPolicy) ? g.joinPolicy : 'request';
    g.writePolicy = g.writePolicy === 'admins' ? 'admins' : 'all';
    g.addPolicy = ['all', 'admins', 'request'].includes(g.addPolicy) ? g.addPolicy : 'admins';
    g.editPolicy = g.editPolicy === 'all' ? 'all' : 'admins';
    g.mentionAllPolicy = g.mentionAllPolicy === 'all' ? 'all' : 'admins';
    g.contentPolicy = g.contentPolicy && typeof g.contentPolicy === 'object' ? g.contentPolicy : {};
    for (const [kind, policies] of Object.entries(groupPolicies))
        if (!policies.includes(g.contentPolicy[kind])) g.contentPolicy[kind] = 'all';
    g.joinRequests = Array.isArray(g.joinRequests) ? g.joinRequests : [];
    g.keyboxes = Array.isArray(g.keyboxes) ? g.keyboxes : [];
    /* Modeladores y lista negra (ids de cuenta estables ante renombrados). */
    g.moderators = Array.isArray(g.moderators) ? g.moderators : [];
    g.modPerms = g.modPerms && typeof g.modPerms === 'object' && !Array.isArray(g.modPerms) ? g.modPerms : {};
    g.banned = Array.isArray(g.banned) ? g.banned.filter(id => typeof id === 'string') : [];
    g.bannedBy = g.bannedBy && typeof g.bannedBy === 'object' && !Array.isArray(g.bannedBy) ? g.bannedBy : {};
    /* ID personalizado (dirección pública, p. ej. «equipo»): se guarda EN
       CLARO a propósito —el índice único y la resolución por enlace corto
       necesitan buscarla tal cual— y solo la válida el backend (3-32
       [a-z0-9_-], sin el prefijo «g_» reservado a las ids internas). */
    g.customId = typeof g.customId === 'string' ? g.customId.trim().toLowerCase() : '';
    g.ownerId = typeof g.ownerId === 'string' ? g.ownerId : '';
    g.createdAt = Number.isFinite(g.createdAt) ? g.createdAt : Date.now();
    /* El código de invitación es una credencial: si la fila existente no se
       puede descifrar NO se inventa otro (sería cambiar la puerta sin
       avisar). El grupo queda sin código hasta que se repare. */
    if (!g.inviteCode && !g.keepInviteCode)
        g.inviteCode = crypto.randomBytes(18).toString('base64url');
    return g;
}

/* Caché de GRUPOS INEXISTENTES (gid → marca de tiempo). Los gids que no
   existen NO se cacheaban, así que barrer 200 objetivos con ids aleatorios
   era una compila SQL por petición cada vez (una vía barata de congelar el
   servicio con consultas inútiles). Con shared/cache ("Redis sin Redis") la
   vida (ttl) caduca y desaloja sola; el tope (max) desaloja por uso, sin
   barrido manual. TTL corto: si el grupo nace poco después, groupCache (que
   va primero) lo tapa. */
const GROUP_NEG_TTL_MS = 5000;
const GROUP_NEG_MAX = 4096;
const groupNegCache = makeCache({ max: GROUP_NEG_MAX, ttl: GROUP_NEG_TTL_MS });
const groupNegMiss = (gid, ahora) => groupNegCache.set(gid, ahora);
const invalidateGroupNegCache = gid => groupNegCache.delete(gid);

function readGroup(gid) {
    /* El gid llega de sitios sin validar (frames WS, cuerpos HTTP): se acota
       aquí porque esta función guarda la cadena como clave de caché. Sin
       cota, un frame de 256 KB llenaba la caché negativa con claves enormes. */
    if (typeof gid !== 'string' || !gid || gid.length > 80) return null;
    if (groupCache.has(gid)) return groupCache.get(gid);
    // Marcar inexistencia: la caché caduca por TTL; cualquier valor vivo
    // impide repetir el SELECT. groupNegMiss guarda la hora para depurar.
    const ahora = Date.now();
    if (groupNegCache.get(gid) !== undefined) return null;
    const row = Stmt.getGroup.get(gid);
    if (!row) { groupNegMiss(gid, ahora); return null; }
    const keys = decryptGroupKeys(row.keys_cipher, gid);
    const inviteCode = decFieldOrNull('groups.invite_code', row.invite_code);
    const g = normalizeGroup({
        id: row.id,
        cryptoId: keys.cryptoId || row.crypto_id,
        name: decField('groups.name', row.name),
        description: decField('groups.description', row.description),
        avatar: readImage(row.avatar_ref),
        ownerId: row.owner_id || '',
        visibility: row.visibility,
        joinPolicy: row.join_policy,
        writePolicy: row.write_policy,
        addPolicy: row.add_approval ? 'request' : row.add_policy,
        editPolicy: row.edit_policy,
        mentionAllPolicy: row.mention_all_policy,
        contentPolicy: parseJsonSafe(decField('groups.content_policy', row.content_policy), {}),
        inviteCode: inviteCode === null ? '' : inviteCode,
        keepInviteCode: inviteCode === null,
        customId: row.custom_id || '',
        createdAt: row.created_at,
        keyboxes: keys.keyboxes || [],
        members: [], memberIds: [], admins: [], moderators: [], joinRequests: []
    });
    const memberRows = Stmt.listGroupMembers.all(gid);
    g.memberIds = memberRows.map(r => r.user_id).filter(id => users.has(id));
    g.members = g.memberIds.map(id => users.get(id).username);
    g.admins = memberRows
        .filter(r => r.role === 'admin' && users.has(r.user_id))
        .map(r => users.get(r.user_id).username);
    g.moderators = memberRows
        .filter(r => r.role === 'moderator' && users.has(r.user_id))
        .map(r => users.get(r.user_id).username);
    g.modPerms = {};
    for (const r of memberRows) {
        if (r.role !== 'moderator') continue;
        const perms = parseJsonSafe(r.mod_perms, []);
        g.modPerms[r.user_id] = Array.isArray(perms) ? perms.filter(p => MOD_PERMS.includes(p)) : [];
    }
    const banRows = Stmt.listGroupBans.all(gid);
    g.banned = banRows.map(r => r.user_id).filter(id => users.has(id));
    g.bannedBy = {};
    for (const r of banRows) if (r.banned_by) g.bannedBy[r.user_id] = users.get(r.banned_by)?.username || '';
    if (row.owner_id) {
        const ownerName = users.get(row.owner_id)?.username;
        if (ownerName && !g.admins.includes(ownerName)) g.admins.push(ownerName);
    }
    // Un grupo vivo siempre tiene al menos un administrador.
    if (!g.admins.length && g.members.length) g.admins.push(g.members[0]);
    g.joinRequests = Stmt.listJoinRequests.all(gid).map(r => ({
        userId: r.user_id,
        username: decField('group_join_requests.username', r.username),
        ts: r.ts
    }));
    groupCache.set(gid, g);
    return g;
}

/* Resuelve un identificador de grupo: la id interna (g_…) o la ID
   personalizada. Los enlaces cortos usan la personalizada cuando existe;
   todo lo demás sigue usando la interna. La segunda consulta solo ocurre
   cuando la id interna no existe (los fallos se cachean igual). */
function resolveGroup(identifier) {
    if (typeof identifier !== 'string' || !identifier) return null;
    const group = readGroup(identifier);
    if (group) return group;
    if (identifier.startsWith('g_')) return null;
    const row = Stmt.getGroupByCustom.get(identifier.toLowerCase());
    return row ? readGroup(row.id) : null;
}

/* El material de cifrado extremo a extremo (cryptoId + keyboxes) viaja en una
   sola columna cifrada: no es «el grupo entero», solo las claves.

   M7: el sobre va ATADO a su grupo (AAD con el gid). Antes, cualquier
   `keys_cipher` de la tabla valía en cualquier otra fila: copiar el de un
   grupo sobre el de otro dejaba a los miembros del segundo leyendo el canal
   del primero. Los valores heredados (sin AAD) se siguen leyendo y se re-atan
   en la siguiente escritura. */
function decryptGroupKeys(cipher, gid = '') {
    if (!cipher) return {};
    let plain = gid ? decryptAtRest(cipher, aadGroupKeys(gid)) : null;
    if (typeof plain !== 'string') plain = decryptAtRest(cipher);
    if (!plain) return {};
    const value = parseJsonSafe(plain, null);
    return value && typeof value === 'object' ? value : {};
}

function writeGroupMeta(g) {
    const normalized = normalizeGroup(g);
    const keysCipher = encryptAtRest(JSON.stringify({
        cryptoId: normalized.cryptoId,
        keyboxes: Array.isArray(normalized.keyboxes) ? normalized.keyboxes : []
    }), aadGroupKeys(normalized.id));
    const ownerId = users.has(normalized.ownerId) ? normalized.ownerId : null;
    /* El avatar del grupo va al almacén de blobs (cifrado en reposo); en la
       fila solo queda su hash. La cuota se cobra AL DUEÑO del grupo (M13):
       sin usuario, un admin podía subir avatares de grupo sin límite
       saltándose la cuota por cuenta. Si el grupo no tiene dueño, se cobra
       el primer administrador; si tampoco, se conserva la imagen anterior. */
    const prevRow = Stmt.getGroup.get(normalized.id);
    const quotaOwner = ownerId
        || (normalized.members || []).map(name => byName(name)?.id).find(id => id && users.has(id))
        || '';
    const avatarRef = storeImage(typeof normalized.avatar === 'string' ? normalized.avatar : '',
        { userId: quotaOwner || undefined })
        || (prevRow ? prevRow.avatar_ref : '');
    /* El ID personalizado se PRESERVA si el payload no lo trae (los
       editores que no la tocan no deben borrarla); `customIdSet` marca
       que viene de un flujo que SÍ la edita, y entonces manda su valor
       —incluso vacío, que es la forma de quitarla. */
    const customId = normalized.customIdSet ? normalized.customId : ((prevRow && prevRow.custom_id) || '');
    const columns = [
        normalized.cryptoId,
        encField('groups.name', normalized.name || normalized.id),
        encField('groups.description', normalized.description || ''),
        avatarRef,
        ownerId,
        normalized.visibility === 'public' ? 'public' : 'private',
        ['open', 'request', 'closed'].includes(normalized.joinPolicy) ? normalized.joinPolicy : 'request',
        normalized.writePolicy === 'admins' ? 'admins' : 'all',
        normalized.addPolicy === 'request' ? 'all' : normalized.addPolicy === 'all' ? 'all' : 'admins',
        normalized.addPolicy === 'request' ? 1 : 0,
        normalized.editPolicy === 'all' ? 'all' : 'admins',
        normalized.mentionAllPolicy === 'all' ? 'all' : 'admins',
        encField('groups.content_policy', JSON.stringify(normalized.contentPolicy || {})),
        encField('groups.invite_code', normalized.inviteCode),
        customId,
        keysCipher,
        Number.isFinite(normalized.createdAt) ? normalized.createdAt : Date.now()
    ];
    const admins = new Set(normalized.admins || []);
    const moderators = new Set(normalized.moderators || []);
    const memberIds = new Set((normalized.memberIds || []).filter(id => users.has(id)));
    // joined_at real: los miembros que ya estaban conservan su fecha de entrada
    // (ON CONFLICT solo toca el rol); los nuevos la reciben ahora.
    const joinedAt = Date.now();
    /* El grupo entero se persiste en UNA transacción: si una sentencia falla
       (disco lleno, índice único…), la base no queda a medias. */
    const persist = db.transaction(() => {
        if (Stmt.getGroup.get(normalized.id)) Stmt.updateGroup.run(...columns, normalized.id);
        else Stmt.insertGroup.run(normalized.id, ...columns);
        for (const row of Stmt.listGroupMembers.all(normalized.id))
            if (!memberIds.has(row.user_id)) Stmt.deleteGroupMember.run(normalized.id, row.user_id);
        for (const id of memberIds) {
            const name = users.get(id).username;
            const role = admins.has(name) || id === ownerId ? 'admin' : moderators.has(name) ? 'moderator' : 'member';
            const perms = role === 'moderator'
                ? JSON.stringify((normalized.modPerms[id] || []).filter(p => MOD_PERMS.includes(p)))
                : '[]';
            Stmt.insertGroupMember.run(normalized.id, id, role, joinedAt, perms);
        }
        Stmt.deleteJoinRequestsByGid.run(normalized.id);
        for (const r of normalized.joinRequests || []) {
            if (!r || !users.has(r.userId)) continue;
            // El nombre se resuelve SIEMPRE al actual (BUG-010): r.username era
            // el snapshot de la fila original y el renombrado de la cuenta no
            // se propagaba a la lista de solicitudes.
            Stmt.insertJoinRequest.run(normalized.id, r.userId,
                encField('group_join_requests.username', users.get(r.userId).username), r.ts || Date.now());
        }
        /* Lista negra: la tabla es la fuente de verdad; se reescribe entera. */
        Stmt.deleteGroupBansByGid.run(normalized.id);
        for (const bannedId of normalized.banned || []) {
            if (!users.has(bannedId)) continue;
            Stmt.insertGroupBan.run(normalized.id, bannedId, byName(normalized.bannedBy[bannedId])?.id || null, Date.now());
        }
    });
    try { persist(); }
    catch (error) {
        /* El llamador ya mutó el objeto en RAM: se descarta la copia cacheada
           para que la próxima lectura venga de la base (consistente). */
        groupCache.delete(normalized.id);
        throw error;
    }
    /* La poda toca la otra base: solo tras confirmar la transacción. */
    if (prevRow && prevRow.avatar_ref && prevRow.avatar_ref !== avatarRef)
        pruneBlobHashes([prevRow.avatar_ref]);
    normalized.ownerId = ownerId || '';
    normalized.members = [...memberIds].map(id => users.get(id).username);
    normalized.admins = [...admins].filter(name => byName(name));
    normalized.moderators = [...moderators].filter(name => byName(name) && memberIds.has(byName(name).id));
    for (const id of Object.keys(normalized.modPerms))
        if (!normalized.moderators.includes(users.get(id)?.username || '')) delete normalized.modPerms[id];
    groupCache.set(normalized.id, normalized);
    // El grupo EXISTE ahora: fuera de la caché de inexistencia.
    invalidateGroupNegCache(normalized.id);
    invalidateGroupPubCache(normalized.id);
}

const invalidateGroupPubCache = gid => {
    for (const key of [...groupPubCache.keys()])
        if (key.startsWith(gid + '\0')) groupPubCache.delete(key);
};

const pub = (g, viewerId = '') => {
    const key = g.id + '\0' + viewerId;
    const cached = groupPubCache.get(key);
    if (cached) return { ...cached }; // Copia: los handlers decoran el objeto sin ensuciar la caché
    /* El @usuario de cada integrante (y solicitante) se entrega solo si su
       privacidad 'usuario' lo permite para ESTE visor. Cuando no, el nombre
       NO viaja: se sustituye por el UUID de la cuenta (alias opaco). La
       decisión la toma el SERVIDOR; el cliente solo obedece. hideUsuario
       lleva esos mismos alias, no los nombres ocultos. */
    const viewerAcc = viewerId ? users.get(viewerId) : null;
    const viewerName = viewerAcc ? viewerAcc.username : '';
    const ocultos = new Set();
    const alias = name => {
        if (!viewerName || !name) return name;
        const pub = publicName(name, viewerName);
        if (pub !== name) ocultos.add(pub);
        return pub;
    };
    const members = g.members.map(alias);
    const admins = g.admins.map(alias);
    const joinRequests = (g.joinRequests || []).map(jr => {
        const username = alias(jr.username);
        /* La bandera avisa a los clientes antiguos de que no pinten el @
           (el valor ya no es un nombre, es el alias opaco). */
        return username === jr.username ? { ...jr, username } : { ...jr, username, verUsuario: false };
    });
    const out = {
        hideUsuario: [...ocultos],
        id: g.id, name: g.name, description: g.description, members,
        membersTotal: g.members.length,
        admins, moderators: (g.moderators || []).map(alias), createdAt: g.createdAt, avatar: g.avatar || '',
        /* Nivel del modelador (1-3) derivado de sus permisos: se entrega a
           todos los miembros para pintar «Mod N» sin revelar los permisos
           exactos (eso solo lo ve el admin o el propio modelador). */
        modLevels: Object.fromEntries((g.moderators || []).map(name =>
            [alias(name), modLevelOf(g.modPerms[byName(name)?.id] || [])])),
        visibility: g.visibility, joinPolicy: g.joinPolicy, writePolicy: g.writePolicy,
        addPolicy: g.addPolicy, editPolicy: g.editPolicy, contentPolicy: g.contentPolicy,
        mentionAllPolicy: g.mentionAllPolicy,
        joinRequests: viewerId && canGroup(g, viewerId, 'approve') ? joinRequests : [],
        /* Lista negra: la ve quien puede banear (admin o modelador con ese
           permiso). Los permisos de modelador: el admin, todos; cada modelador,
           los suyos. */
        banned: viewerId && canGroup(g, viewerId, 'ban')
            ? (g.banned || []).map(id => users.get(id)?.username).filter(Boolean)
            : undefined,
        modPerms: viewerId && isGroupAdmin(g, viewerId)
            ? Object.fromEntries((g.moderators || []).map(name => [alias(name), g.modPerms[byName(name)?.id] || []]))
            : viewerId && (g.moderators || []).includes(viewerName)
                ? { [viewerName]: g.modPerms[viewerId] || [] }
                : undefined,
        /* El código de invitación se entrega a TODO miembro del grupo: la
           opción «Compartir» de los detalles está disponible para cualquiera
           que esté dentro, no solo para los administradores. Sigue siendo una
           credencial de acceso (con joinPolicy 'open' permite entrar
           directamente en un grupo privado), así que fuera del grupo no viaja
           nunca: la lista /groups la borra y pub(g) sin visor no lo lleva. */
        inviteCode: viewerId && g.memberIds.includes(viewerId) ? g.inviteCode : undefined,
        /* El ID personalizado es una dirección pública (como el nombre):
           viaja siempre para que los enlaces cortos se puedan construir. */
        customId: g.customId || '',
        keybox: (viewerId && (g.keyboxes || []).find(b => byName(b.recipient)?.id === viewerId)) || null
    };
    groupPubCache.set(key, out);
    return { ...out }; // Copia defensiva
};

function lastGroupMessage(gid) {
    const row = Stmt.lastMessage.get('group:' + gid);
    const m = rowToMessage(row);
    return m ? decorateForClient(m) : null;
}

function groupBrief(gid, viewerId = '') {
    const rows = Stmt.lastMessages.all('group:' + gid, 12);
    const viewer = viewerId ? users.get(viewerId)?.username : '';
    const nameOf = id => {
        const name = resolveName(id);
        return viewer ? publicName(name, viewer) : name;
    };
    return rows.map(rowToMessage).filter(Boolean).reverse().map(m => ({
        id: m.id, kind: m.kind, from: nameOf(m.fromId), fromId: m.fromId || '',
        ts: m.ts, name: m.name || '',
        text: m.kind === 'text' && !m.once ? String(m.data || '').slice(0, 200) : ''
    }));
}

function groupLastEntry(m, viewerId = '') {
    if (!m) return null;
    const viewer = viewerId ? users.get(viewerId)?.username : '';
    const from = resolveName(m.fromId);
    return {
        id: m.id, from: viewer ? publicName(from, viewer) : from, fromId: m.fromId || '',
        kind: m.kind,
        text: m.kind === 'text' && !m.once ? String(m.data || '').slice(0, 200) : '',
        name: m.name || '', ts: m.ts
    };
}

/* Un mensaje de grupo tal como lo ve cada miembro: el remitente, el autor
   citado y los usuarios mencionados se sustituyen por su alias público si
   ocultan el @usuario a ese visor. El resto del mensaje no cambia. */
function groupMessageForViewer(message, viewer) {
    if (!message || !viewer) return message;
    const out = { ...message };
    if (out.from) out.from = publicName(out.from, viewer);
    if (out.reply && out.reply.from) out.reply = { ...out.reply, from: publicName(out.reply.from, viewer) };
    if (Array.isArray(out.mentionUsers))
        out.mentionUsers = out.mentionUsers.map(u => (u && u.username ? { ...u, username: publicName(u.username, viewer) } : u));
    if (out.kind === 'contact' && typeof out.data === 'string' && out.data) {
        try {
            const card = JSON.parse(out.data);
            if (card && typeof card.username === 'string') {
                card.username = publicName(card.username, viewer);
                out.data = JSON.stringify(card);
            }
        } catch { }
    }
    return out;
}

/* ¿Dos cuentas comparten algún grupo? Lo usa /profile para aceptar el alias
   opaco (UUID) de un miembro a quien no se le puede mostrar el @usuario. */
function sharesGroup(firstId, secondId) {
    if (!firstId || !secondId) return false;
    for (const row of Stmt.listUserGroups.all(firstId)) {
        const g = readGroup(row.gid);
        if (g && g.memberIds.includes(secondId)) return true;
    }
    return false;
}

// Resúmenes de grupo
function readGroupSummary(owner, gid) {
    const row = Stmt.getGroupSummary.get(owner, gid);
    if (!row) return null;
    let last = null;
    try {
        // M1: la copia cifrada va atada a este grupo y a este miembro.
        const raw = require('../chat/summaries.js').decryptSummaryCached(owner, row.last_data, ctxGroupSummary(owner, gid));
        last = raw ? JSON.parse(raw) : null;
    } catch { }
    return { gid, unread: row.unread, last };
}
function writeGroupSummary(owner, gid, entry) {
    Stmt.upsertGroupSummary.run(owner, gid, entry.unread || 0,
        encryptForUser(owner, JSON.stringify(entry.last || null), ctxGroupSummary(owner, gid)));
}

/* Igual que los DMs: si la copia cifrada del resumen quedó ilegible, se
   reconstruye desde el último mensaje del grupo (que sí se descifra) y se
   reescribe. Devuelve el arreglo { gid, unread, last }. */
function healGroupSummary(owner, gid) {
    const row = Stmt.lastMessage.get('group:' + gid);
    const m = row ? rowToMessage(row) : null;
    if (!m) return null;
    const existing = readGroupSummary(owner, gid);
    const entry = { gid, unread: (existing && existing.unread) || 0, last: groupLastEntry(m, owner) };
    writeGroupSummary(owner, gid, entry);
    return entry;
}

function groupSummaryFor(owner, gid) {
    const existing = readGroupSummary(owner, gid);
    if (existing) return existing;
    const entry = { gid, unread: 0, last: groupLastEntry(lastGroupMessage(gid), owner) };
    writeGroupSummary(owner, gid, entry);
    return entry;
}

function updateGroupMessageSummaries(group, msg, senderId) {
    const lastMessage = lastGroupMessage(group.id);
    // Require perezoso una vez (evita ciclo con prefs): sin él, cada mensaje
    // de grupo repetía el require dentro del bucle de miembros (PERF-P05).
    const { setUnreadFlag } = require('../chat/prefs.js');
    // Todo el barrido de miembros en UNA transacción (PERF-P05): antes eran
    // tres bucles auto-commit por mensaje (~5 escrituras atómicas cada
    // una); ahora un solo fsync y un solo savepoint por pendiente de lectura.
    const apply = db.transaction(() => {
        // Un solo upsert por miembro: el resumen de cada uno se actualiza con
        // una única sentencia, en vez de un SELECT seguido de INSERT o UPDATE.
        for (const uuid of group.memberIds) {
            // El resumen es POR MIEMBRO: el remitente del preview puede tener
            // el @usuario oculto para unos y no para otros, así que la entrada
            // se compone con el alias que corresponde a cada visor.
            const lastData = JSON.stringify(groupLastEntry(lastMessage, uuid));
            // Cifrado con la clave de cada miembro, como writeGroupSummary: el
            // resumen llevaba el preview del último mensaje en claro. M1: con
            // el contexto de este grupo para este miembro.
            Stmt.bumpGroupSummary.run(uuid, group.id, uuid === senderId ? 0 : 1,
                encryptForUser(uuid, lastData, ctxGroupSummary(uuid, group.id)));
        }
        // Un mensaje nuevo vuelve a abrir el grupo ocultado manualmente para la
        // lista (BUG-013), igual que en los DMs con chat_deletions.
        for (const uuid of group.memberIds)
            Stmt.deleteChatDeletion.run('group:' + group.id, uuid);
        // Un mensaje nuevo deja de estar marcado a mano como "no leído".
        for (const uuid of group.memberIds) {
            if (uuid === senderId) continue;
            try {
                setUnreadFlag(uuid, 'group:' + group.id, false);
            } catch { }
        }
    });
    apply();
}

function initializeGroupSummary(uuid, gid) {
    // Require perezoso: evita un ciclo entre módulos.
    const { saveUserToDb } = require('../users/store.js');
    const last = groupLastEntry(lastGroupMessage(gid), uuid);
    const account = users.get(uuid);
    if (account && last) {
        account.groupSeen = account.groupSeen || {};
        if (last.ts > (account.groupSeen[gid] || 0)) {
            account.groupSeen[gid] = last.ts;
            saveUserToDb(account);
        }
    }
    writeGroupSummary(uuid, gid, { gid, unread: 0, last });
}

module.exports = {
    groupPolicies,
    MOD_PERMS,
    isGroupAdmin,
    canGroup,
    normalizeGroup,
    readGroup,
    resolveGroup,
    decryptGroupKeys,
    writeGroupMeta,
    invalidateGroupPubCache,
    pub,
    lastGroupMessage,
    groupBrief,
    groupLastEntry,
    groupMessageForViewer,
    sharesGroup,
    readGroupSummary,
    writeGroupSummary,
    healGroupSummary,
    deleteGroupSummary,
    groupSummaryFor,
    updateGroupMessageSummaries,
    initializeGroupSummary,
};
