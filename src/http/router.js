/**
 * Enrutador HTTP.
 *
 * Resuelve cada petición a la ruta que le corresponde y mantiene el orden de
 * comprobaciones: primero las rutas públicas, después la sesión, y por último
 * las mutaciones, que exigen origen válido.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { getAuthSession, getKey, postAuthAccountRemove, postAuthAddAccount, postAuthLogin, postAuthLogout, postAuthRegister, postAuthSwitch, postKey } = require('../auth/routes.js');
    const { originAllowed, isLoopbackPeer, requestEncrypted, sessionUser } = require('../auth/sessions.js');
const { getCalls, postCallLog } = require('../calls/routes.js');
const { blobAvailableTo, blobHashOk, blobQuotaOk, invalidateBlobQuota, storeBlob } = require('../chat/media.js');
const { rejectRateLimited } = require('../http/helpers.js');
const { groupCreateLimiter, apiLimiter, publicApiLimiter, authLimiter } = require('../http/rate-limit.js');
const { withMentions } = require('../chat/mentions.js');
const { unarchiveForIncoming } = require('../chat/prefs.js');
const { deleteMessageById, filterForViewer, readMessagePage, resolveReply, rowToMessage, updateStoredMessage } = require('../chat/messages.js');
const { getChatsSummary, getChatPreferences, getHave, getRoute2197, postChatDelete, postChatPreferences, postMessageReaction, postMessages, postMsgDelete, postMsgEdit, postPollVote, postReceipt, postSeen, postSend, withMessageReactions } = require('../chat/routes.js');
const { decorateForClient } = require('../chat/summaries.js');
const { CONFIG, PUBLIC, tlsState } = require('../config.js');
const { getContactsRequests, getContactsRequestsSent, postBlock, postContacts, postContactsCancel, postContactsRemove, postContactsRespond } = require('../contacts/routes.js');
const { Stmt } = require('../db/statements.js');
const { pruneBlobHashes, removeBlobAccess, tx } = require('../db/transactions.js');
const { getGroups, getGroupsDiscover, getGroupsRequests, postGroups } = require('../groups/routes.js');
const { AuthKeyUnreadableError } = require('../crypto/user-auth-keys.js');
const { masterKey } = require('../crypto/setup.js');
const { deleteGroupSummary, groupBrief, groupLastEntry, groupMessageForViewer, groupPolicies, groupSummaryFor, initializeGroupSummary, invalidateGroupPubCache, lastGroupMessage, pub, readGroup, resolveGroup, sharesGroup, updateGroupMessageSummaries, writeGroupMeta, writeGroupSummary, canGroup, isGroupAdmin, MOD_PERMS } = require('../groups/store.js');
const { mimeMap, rejectRateLimitedMessage, safeDecodeSegment } = require('./helpers.js');
const { cspFor, json, securityHeaders } = require('./responses.js');
const { isEncrypted, openRequest, sealResponse } = require('./transport.js');
const { getConfig, getHealthz } = require('../meta/routes.js');
const { hostAllowed } = require('../shared/hosts.js');
const { getAccountChatSettings, getNotes, getProfile, postAccountChatSettings, postAccountDelete, postAccountProfile, postAccountRegenerateKey, postNotes, postProfile, postPushAvatar } = require('../profile/routes.js');
const { postPushSubscribe, postPushTest, postPushUnsubscribe } = require('../push/routes.js');
const { VAPID, notifyUser, avatarPushGroupUrl, avatarPushUrl, pushBody, pushNameOf } = require('../push/vapid.js');
const { push, pushName, pushRawName, userList, userListPage, USER_LIST_PAGE, USER_LIST_PAGE_MAX } = require('../realtime/notify.js');
const { createDefaultAvatarSvg, createDefaultGroupAvatarSvg, opaquePublicId } = require('../shared/avatar.js');
const { storeGallery, validateGallery } = require('../shared/gallery.js');
const { MESSAGE_LIMITS, characterCount } = require('../shared/limits.js');
const { resolvePublicFile, PUBLIC_EXTENSIONS } = require('../shared/static-path.js');
const { normalizeContactData, normalizePollData } = require('../shared/types.js');
const { clampStr, clientIp, localStickerHash, validAvatar, validGroupCustomId, validMessageId, validMime, validStickerData } = require('../shared/validation.js');
const { blockedSet, groupCache, profiles, stories, users } = require('../state.js');
const { getGiphySearch, getLegacyDefaultSticker, getStickerBlob, getStickerDiscover, getStickers, postCreateSticker, postStickers } = require('../stickers/routes.js');
const { getStories, postStory, postStoryLike } = require('../stories/routes.js');
const { byName, resolveAccount, wantsAlwaysPush } = require('../users/helpers.js');
const { isBlockedBy, isContact, permite, privacyFor, publicName } = require('../users/privacy.js');

/* Resuelve una cuenta por @usuario o por su alias opaco (UUID). Los
   integrantes que ocultan el @usuario llegan al cliente como UUID, así que
   las acciones de administración (expulsar, ascender, aprobar) aceptan los
   dos formatos sin que el nombre real tenga que viajar. */
const accountFromValue = (value, viewer) => {
    if (typeof value !== 'string' || !value) return null;
    /* Acepta el alias opaco solo si la relación con el actor lo autoriza
       (miembro del mismo grupo, contacto o solicitud pendiente). */
    return resolveAccount(value, viewer) || null;
};

/* Herencia de un grupo cuando su dueño lo abandona. Prioridad por RANGO
   (de mayor a menor) y, dentro de cada rango, primero quien estuvo activo el
   último mes; si nadie está activo se elige igualmente para no dejar el grupo
   huérfano. La lista de rangos es ampliable: al añadir un rol nuevo basta
   con incluirlo aquí. */
const HEREDERO_ACTIVO_MS = 30 * 24 * 60 * 60 * 1000;
const GROUP_RANK_PRIORITY = ['admin', 'moderator', 'member'];
const cuentaActiva = name => {
    const acc = byName(name);
    if (!acc) return false;
    if (acc.online) return true;
    return Number.isFinite(acc.lastSeen) && Date.now() - acc.lastSeen < HEREDERO_ACTIVO_MS;
};
const pickGroupHeir = (g, excludeId) => {
    const excluir = name => byName(name)?.id === excludeId;
    const listOfRank = rank => {
        if (rank === 'admin') return g.admins || [];
        if (rank === 'moderator') return g.moderators || [];
        return (g.members || []).filter(name =>
            !(g.admins || []).includes(name) && !(g.moderators || []).includes(name));
    };
    const porRango = GROUP_RANK_PRIORITY
        .map(rank => listOfRank(rank).filter(name => !excluir(name)));
    return porRango.map(list => list.find(cuentaActiva)).find(Boolean)
        || porRango.map(list => list[0]).find(Boolean)
        || '';
};

const ROUTE_NOT_HANDLED = Symbol('routeNotHandled');

/* Presupuesto de bytes de cuerpo EN VUELO: el tope por petición no impide N
   peticiones concurrentes de 32 MiB (el rate limit es por minuto, no por
   concurrencia), que juntas agotan el heap. Al superarlo se responde 503 y se
   deja de aceptar datos de esa petición. */
const MAX_BODY_BYTES_IN_FLIGHT = CONFIG.maxHttpBodyBytesInFlight;
let bodyBytesInFlight = 0;

const handlePublicRoutes = (req, res, url, data, actor) => {
    if (req.method === 'GET' && url.pathname === '/config')
        return getConfig(req, res, url, data, actor);

    // Health check público y sin datos: comprueba que ambas bases respondan.
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/healthz') return getHealthz(req, res, url, data, actor);

    /* Avatar para las notificaciones push: el servicio de push descarga la
       imagen SIN cookies de sesión, así que esta variante es PÚBLICA.
       Devuelve el identicon por usuario (iniciales + color derivado, igual
       que /avatar) pero sin presencia ni datos, con caché corta. Quien
       tenga foto personalizada seguirá viéndola en la app; aquí va el
       identicon. */
    const avatarPushMatch = req.method === 'GET' && url.pathname.match(/^\/avatar\/push\/([a-z0-9_.-]{3,36})\.svg$/i);
    if (avatarPushMatch) {
        const pushUser = safeDecodeSegment(avatarPushMatch[1]);
        const cuenta = pushUser ? byName(pushUser.toLowerCase()) : null;
        /* Grupo (id g_…): MISMA ruta pública con su identicon geométrico.
           La foto de grupo viaja cifrada igual que la de persona, así que
           aquí también va el identicon. */
        const esGrupo = !!pushUser && pushUser.startsWith('g_');
        const grupo = !cuenta && esGrupo ? readGroup(pushUser) : null;
        /* Ni el estado ni el contenido dicen si la cuenta existe: siempre hay
           un identicon. Para una inexistente se deriva uno con HMAC de la
           llave maestra, con la misma forma y también determinista. El
           prefijo g_ decide el diseño (escudo de grupo o pixeles de persona)
           tanto si el grupo existe como si no. */
        const idPublico = grupo ? grupo.id : (cuenta ? cuenta.id : opaquePublicId(pushUser, masterKey.export()));
        res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
            'X-Content-Type-Options': 'nosniff',
            ...securityHeaders
        });
        return res.end(esGrupo ? createDefaultGroupAvatarSvg(idPublico) : createDefaultAvatarSvg(idPublico));
    }
    /* Miniatura PÚBLICA de la foto de perfil (icono de las push): la URL
       lleva un token de 24 bytes no adivinable — sin él no se puede
       enumerar ni adivinar; con la foto cambiada el token rota y esta
       copia cacheada muere (caché corta para que el borrado llegue). */
    const avatarPushThumbMatch = req.method === 'GET' && url.pathname.match(/^\/avatar\/push\/t\/([A-Za-z0-9_-]{20,80})\.jpg$/);
    if (avatarPushThumbMatch) {
        const thumb = Stmt.getPushAvatarByToken.get(avatarPushThumbMatch[1]);
        if (!thumb) return json(res, 404, { error: 'avatar not found' });
        res.writeHead(200, {
            'Content-Type': thumb.mime,
            'Cache-Control': 'public, max-age=600',
            'X-Content-Type-Options': 'nosniff',
            ...securityHeaders
        });
        return res.end(thumb.data);
    }
    const avatarMatch = req.method === 'GET' && url.pathname.match(/^\/avatar\/([a-z0-9_.-]{3,36})\.svg$/i);
    if (avatarMatch) {
        const identifier = safeDecodeSegment(avatarMatch[1]);
        if (!identifier) return json(res, 404, { error: 'avatar not found' });
        // El avatar exige sesión: sin ella no se pueden enumerar usuarios.
        const viewer = sessionUser(req);
        if (!viewer) return json(res, 401, { error: 'authentication required' });
        /* El identificador opaco (UUID) solo resuelve con relación autorizada
           con quien mira; el @usuario sigue resolviendo por nombre. */
        const byId = /^[0-9a-f-]{36}$/i.test(identifier);
        let user = byId ? resolveAccount(identifier, viewer) : byName(identifier.toLowerCase());
        /* Una historia visible ya revela al autor: su alias opaco puede
           resolver el identicon aunque no exista relación de contacto. */
        if (!user && byId) {
            const account = users.get(identifier);
            if (account && permite(profiles[account.username], 'historias', viewer)) user = account;
        }
        // Un grupo sin foto usa su identificador interno para generar un
        // avatar propio (con otro diseño que el de las personas).
        if (!user && identifier.startsWith('g_')) {
            const group = readGroup(identifier);
            if (!group) return json(res, 404, { error: 'avatar not found' });
            res.writeHead(200, {
                'Content-Type': 'image/svg+xml; charset=utf-8',
                'Cache-Control': 'private, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
                ...securityHeaders
            });
            return res.end(createDefaultGroupAvatarSvg(group.id));
        }
        if (!user) return json(res, 404, { error: 'avatar not found' });
        res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': byId ? 'private, max-age=31536000, immutable' : 'private, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
            ...securityHeaders
        });
        return res.end(createDefaultAvatarSvg(user.id));
    }

    if (req.method === 'GET' && url.pathname === '/auth/session') return getAuthSession(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/push/vapid') return json(res, 200, { publicKey: VAPID.publicKey });

    return ROUTE_NOT_HANDLED;
};

const handleGetRoutes = (req, res, url, data, actor) => {
    // GET
    // Proxy de stickers: la clave de GIPHY se queda en el servidor.
    if (req.method === 'GET' && url.pathname === '/giphy/search') return getGiphySearch(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname.startsWith('/stickers/blob/')) return getStickerBlob(req, res, url);
    if (req.method === 'GET' && url.pathname.startsWith('/stickers/bbot-v3/')) return getLegacyDefaultSticker(req, res, url);
    if (req.method === 'GET' && url.pathname === '/stickers/discover') return getStickerDiscover(req, res, url);
    if (req.method === 'GET' && url.pathname.startsWith('/blob/')) return getRoute2197(req, res, url, data, actor);
    /* Contactos paginados: ?limit=&offset=&q=. Sin parámetros sigue
       devolviendo todo (compatibilidad); con ellos, una página + more +
       total para que el cliente cargue más al deslizar. */
    if (req.method === 'GET' && (url.pathname === '/users' || url.pathname === '/contacts')) {
        const rawLimit = url.searchParams.get('limit');
        const rawOffset = url.searchParams.get('offset');
        const q = (url.searchParams.get('q') || '').slice(0, 64);
        if (rawLimit === null && rawOffset === null && !q) {
            const allUsers = userList(req.authUser.id);
            return json(res, 200, { users: allUsers, more: false, total: allUsers.length });
        }
        if (rawLimit !== null && !/^\d{1,6}$/.test(rawLimit)) return json(res, 400, { error: 'limit inválido' });
        if (rawOffset !== null && !/^\d{1,7}$/.test(rawOffset)) return json(res, 400, { error: 'offset inválido' });
        const limit = Math.min(USER_LIST_PAGE_MAX, Math.max(1, Number(rawLimit || USER_LIST_PAGE)));
        const offset = Math.max(0, Number(rawOffset || 0));
        return json(res, 200, userListPage(req.authUser.id, { limit, offset, q }));
    }

    if (req.method === 'GET' && url.pathname === '/contacts/requests') return getContactsRequests(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/contacts/requests/sent') return getContactsRequestsSent(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/groups/requests') return getGroupsRequests(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/have') return getHave(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/chats/summary') return getChatsSummary(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/stories') return getStories(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/key') return getKey(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/groups') return getGroups(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/groups/discover') return getGroupsDiscover(req, res, url, data, actor);
    let gmGet = url.pathname.match(/^\/groups\/([^/]+)$/);
    if (gmGet && req.method === 'GET') {
        const gid = safeDecodeSegment(gmGet[1]);
        if (gid === null) return json(res, 400, { error: 'id inválido' });
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(gid)) return json(res, 400, { error: 'id inválido' });
        const g = resolveGroup(gid);
        if (!g || !g.memberIds.includes(req.authUser.id)) return json(res, 404, { error: 'no existe' });
        const full = pub(g, req.authUser.id);
        /* Recorte opcional de integrantes: quien pide membersLimit sólo
           recibe esa primera página y pagina el resto con /members. Sin el
           parámetro sigue yendo la lista completa (compatibilidad). */
        const rawMembersLimit = url.searchParams.get('membersLimit');
        if (rawMembersLimit !== null) {
            if (!/^\d{1,6}$/.test(rawMembersLimit)) return json(res, 400, { error: 'membersLimit inválido' });
            full.members = full.members.slice(0, Math.min(100, Math.max(1, Number(rawMembersLimit))));
        }
        if (url.searchParams.get('light') === '1') {
            full.brief = groupBrief(g.id, req.authUser.id);
            full.seenTs = (req.authUser.groupSeen || {})[g.id] || 0;
            full.unread = groupSummaryFor(req.authUser.id, g.id).unread;
        } else {
            const page = readMessagePage('group:' + g.id, { limit: 100 });
            full.messages = withMessageReactions(filterForViewer(page.messages, req.authUser.id, 'group:' + g.id), req.authUser.id)
                .map(m => groupMessageForViewer(withMentions(decorateForClient(m)), req.authUser.username));
            full.more = page.more;
        }
        return json(res, 200, full);
    }
    let gmMsgs = url.pathname.match(/^\/groups\/([^/]+)\/messages$/);
    if (gmMsgs && req.method === 'GET') {
        const gid = safeDecodeSegment(gmMsgs[1]);
        if (gid === null) return json(res, 400, { messages: [], more: false });
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(gid)) return json(res, 400, { messages: [], more: false });
        const g = resolveGroup(gid);
        if (!g || !g.memberIds.includes(req.authUser.id)) return json(res, 404, { messages: [], more: false });
        const page = readMessagePage('group:' + g.id, {
            beforeId: url.searchParams.get('beforeId') || undefined,
            limit: Number(url.searchParams.get('limit')) || 30
        });
        const visible = filterForViewer(page.messages, req.authUser.id, 'group:' + g.id);
        return json(res, 200, {
            messages: withMessageReactions(visible, req.authUser.id)
                .map(m => groupMessageForViewer(withMentions(decorateForClient(m)), req.authUser.username)),
            more: page.more
        });
    }
    /* Miembros del grupo paginados (mismo criterio que /users): la pantalla
       de detalles pide la primera página y el resto al deslizar. */
    let gmMembers = url.pathname.match(/^\/groups\/([^/]+)\/members$/);
    if (gmMembers && req.method === 'GET') {
        const gid = safeDecodeSegment(gmMembers[1]);
        if (gid === null) return json(res, 400, { members: [], more: false, total: 0 });
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(gid)) return json(res, 400, { members: [], more: false, total: 0 });
        const g = resolveGroup(gid);
        if (!g || !g.memberIds.includes(req.authUser.id)) return json(res, 404, { members: [], more: false, total: 0 });
        const rawLimit = url.searchParams.get('limit');
        const rawOffset = url.searchParams.get('offset');
        if (rawLimit !== null && !/^\d{1,6}$/.test(rawLimit)) return json(res, 400, { members: [], more: false, total: 0 });
        if (rawOffset !== null && !/^\d{1,7}$/.test(rawOffset)) return json(res, 400, { members: [], more: false, total: 0 });
        const limit = Math.min(100, Math.max(1, Number(rawLimit || 20)));
        const offset = Math.max(0, Number(rawOffset || 0));
        /* Orden estable sobre el NOMBRE PÚBLICO para que las páginas no se
           descoloquen al entrar o salir gente. Los @usuario ocultos van con
           su alias opaco (UUID), así que el orden tampoco revela sus nombres. */
        const sorted = g.members.map(name => publicName(name, req.authUser.username))
            .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        const members = sorted.slice(offset, offset + limit);
        return json(res, 200, { members, total: sorted.length, offset, more: offset + members.length < sorted.length });
    }
    if (req.method === 'GET' && url.pathname === '/calls') return getCalls(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/stickers')
        return getStickers(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/chat/preferences')
        return getChatPreferences(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/account/chat-settings')
        return getAccountChatSettings(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/profile') return getProfile(req, res, url, data, actor);
    if (req.method === 'GET' && url.pathname === '/notes') return getNotes(req, res, url, data, actor);

    return ROUTE_NOT_HANDLED;
};

const handleGroupMessage = (req, res, g, id, isAdmin, actor, data) => {
    if (data.message) {
        if (typeof data.message !== 'object' || Array.isArray(data.message)) return json(res, 400, { error: 'Mensaje inválido.' });
        const source = data.message;
        const kind = typeof source.kind === 'string' ? source.kind : '';
        if (!Object.prototype.hasOwnProperty.call(groupPolicies, kind)) return json(res, 400, { error: 'Tipo inválido.' });
        const policy = kind === 'text' ? g.writePolicy : g.contentPolicy[kind];
        if (policy === 'off') return json(res, 403, { error: 'Desactivado.' });
        if (!isAdmin && (g.writePolicy === 'admins' || policy === 'admins')) return json(res, 403, { error: 'Solo admins.' });
        if (typeof source.data !== 'string' || source.data.length > CONFIG.maxMessageDataChars) return json(res, 400, { error: 'Contenido inválido.' });
        if (kind === 'text' && characterCount(source.data, MESSAGE_LIMITS.groupMessageCharacters) > MESSAGE_LIMITS.groupMessageCharacters)
            return json(res, 400, { error: `Los mensajes de grupo admiten hasta ${MESSAGE_LIMITS.groupMessageCharacters} caracteres.` });
        if (rejectRateLimitedMessage(res, req.authUser.id)) return;
        /* Validar sin escribir: los blobs se guardan al final, cuando
           el mensaje ya está aceptado (antes una galería rechazada
           dejaba adjuntos huérfanos ocupando disco). */
        const gallery = source.gallery === undefined ? [] : validateGallery(req.authUser, source.gallery, blobAvailableTo);
        if (source.gallery !== undefined && (!gallery || kind !== 'image')) return json(res, 400, { error: 'Galería inválida.' });
        if (['image', 'video', 'audio', 'file'].includes(kind) && !source.hash && !gallery.length) return json(res, 400, { error: 'Falta hash.' });
        if (kind === 'sticker' && !validStickerData(source.data)) return json(res, 400, { error: 'Stricker inválido.' });
        const stickerBlobHash = kind === 'sticker' ? localStickerHash(source.data) : '';
        if (stickerBlobHash &&
            ((typeof source.hash === 'string' && source.hash.toLowerCase() !== stickerBlobHash) ||
                !blobAvailableTo(req.authUser, stickerBlobHash)))
            return json(res, 400, { error: 'Stricker no disponible.' });
        if (kind === 'contact') {
            const contact = normalizeContactData(source.data, name => resolveAccount(name, req.authUser));
            if (!contact) return json(res, 400, { error: 'Contacto inválido.' });
            source.data = JSON.stringify(contact);
        } else if (kind === 'poll') {
            const poll = normalizePollData(source.data);
            if (!poll) return json(res, 400, { error: 'Encuesta inválida.' });
            source.data = JSON.stringify(poll);
        }
        let mentions = [], mentionLabels = {};
        if (kind === 'text') {
            const mentioned = new Set();
            const allMatch = /(^|\s)@(all|todos)\b/i.test(source.data);
            if (allMatch) {
                if (g.mentionAllPolicy === 'admins' && !isAdmin) return json(res, 403, { error: 'Solo admins.' });
                for (const u of g.members) {
                    if (u === actor) continue;
                    const id2 = byName(u)?.id;
                    if (id2) { mentioned.add(id2); mentionLabels[id2] = u; }
                }
            } else {
                for (const match of source.data.matchAll(/@([a-zA-Z0-9_.-]{3,24})/g)) {
                    const u = match[1].toLowerCase();
                    const member = g.members.find(c => c.toLowerCase() === u);
                    const id2 = member && byName(member)?.id;
                    if (id2) { mentioned.add(id2); mentionLabels[id2] = member; }
                }
            }
            mentioned.delete(req.authUser.id);
            mentions = [...mentioned];
        }
        let messageData = gallery.length ? '' : source.data;
        let pendingHash = typeof source.hash === 'string' ? source.hash.toLowerCase() : stickerBlobHash;
        if (pendingHash) {
            if (!blobHashOk(pendingHash)) return json(res, 400, { error: 'Hash inválido.' });
            // Referenciar un adjunto ya existente exige tener acceso a él.
            if (!messageData && !blobAvailableTo(req.authUser, pendingHash)) return json(res, 400, { error: 'Archivo no disponible.' });
        }
        /* Cuota de almacenamiento y, solo entonces, la escritura. */
        const bytesNuevos = (messageData && pendingHash && !stickerBlobHash ? Buffer.byteLength(messageData) : 0) +
            gallery.reduce((total, item) => total + (item.data ? Buffer.byteLength(item.data) : 0), 0);
        if (bytesNuevos > 0 && !blobQuotaOk(req.authUser.id, bytesNuevos))
            return json(res, 413, { error: 'Has alcanzado el límite de almacenamiento de adjuntos.' });
        if (pendingHash && messageData && !stickerBlobHash && !storeBlob(pendingHash, messageData))
            return json(res, 400, { error: 'Archivo inválido.' });
        if (gallery.length && !storeGallery(gallery, storeBlob))
            return json(res, 400, { error: 'Galería inválida.' });
        // El espacio acaba de crecer: fuera de la caché de cuota.
        invalidateBlobQuota(req.authUser.id);
        if (pendingHash) {
            source.hash = pendingHash;
            if (!stickerBlobHash) messageData = '';
        }
        const msg = {
            id: validMessageId(source.id) ? source.id : crypto.randomUUID(),
            fromId: req.authUser.id,
            kind, data: messageData, hash: typeof source.hash === 'string' ? source.hash.toLowerCase() : '', gallery,
            once: !!source.once,
            name: kind === 'image' ? '' : clampStr(source.name, 180),
            mime: validMime(source.mime) ? source.mime.slice(0, 120) : '',
            caption: typeof source.caption === 'string' ? source.caption.slice(0, 2000) : '',
            reply: resolveReply(source.reply, 'group:' + id, req.authUser),
            ts: Date.now(), mentions, mentionLabels,
            enc: typeof source.enc === 'string' && (source.enc === 'e2' || source.enc === 'g2') ? source.enc : ''
        };
        tx.sendMessage(msg, 'group:' + id, g.cryptoId);
        // Mensaje nuevo = la conversación reaparece.
        Stmt.deleteChatDeletion.run('group:' + id, req.authUser.id);
        updateGroupMessageSummaries(g, msg, req.authUser.id);
        const decorated = withMentions(decorateForClient(msg));
        /* El @usuario oculto tampoco viaja en el mensaje: si el
           remitente, el autor citado o algún mencionado lo oculta
           para alguien, el payload se personaliza con su alias
           opaco. Sin nadie oculto se serializa UNA vez, como
           antes; el push web solo se envía a los desconectados. */
        const nombres = [
            decorated.from,
            decorated.reply && decorated.reply.from,
            ...(decorated.mentionUsers || []).map(u => u && u.username)
        ].filter(Boolean);
        const personalizar = nombres.some(name => {
            const owner = profiles[name];
            if (!owner) return true;
            if (privacyFor(owner).usuario.mode !== 'server') return true;
            /* Quien bloqueó a alguien tampoco le muestra su @. */
            const bloqueados = blockedSet.get(name);
            return !!(bloqueados && bloqueados.size);
        });
        const rawGroupMessage = personalizar ? '' :
            JSON.stringify({ type: 'group-message', groupId: id, message: decorated });
        const payloadFor = name => personalizar
            ? JSON.stringify({ type: 'group-message', groupId: id, message: groupMessageForViewer(decorated, name) })
            : rawGroupMessage;
        for (const m of g.members) {
            pushRawName(m, payloadFor(m));
            if (m !== actor) {
                const memberAcc = byName(m);
                // Mensaje nuevo = el chat vuelve a la lista, salvo
                // que el miembro conserve archivados sus chats.
                if (memberAcc) unarchiveForIncoming(m, memberAcc.id, 'group:' + id);
                if (memberAcc && (!memberAcc.online || wantsAlwaysPush(m)))
                    /* Título = nombre del grupo; cuerpo = «Remitente: texto» (o el tipo de
                   adjunto); icono = el avatar del grupo (su ruta
                   ya es pública); al tocar, abre el grupo. */
                    void notifyUser(m, {
                        title: g.name,
                        body: `${pushNameOf(actor)}: ${pushBody(kind, msg.data, msg.caption)}`,
                        tag: 'grp-' + id,
                        icon: avatarPushGroupUrl(g.id),
                        url: '/?open=' + encodeURIComponent('group:' + g.id)
                    });
            }
        }
        return json(res, 200, { ok: true, message: groupMessageForViewer(decorated, actor) });
    }
    return ROUTE_NOT_HANDLED;
};

const handleGroupSettings = (req, res, g, isAdmin, data, notifyGroup) => {
    const settingsKeys = ['rename', 'description', 'avatar', 'customId', 'visibility', 'joinPolicy', 'writePolicy', 'addPolicy', 'editPolicy', 'mentionAllPolicy', 'contentPolicy'];
    /* Ajustes que deciden QUIÉN entra, QUIÉN edita, QUIÉN escribe
       o QUIÉN ve el grupo: reservados a admins aunque editPolicy
       sea 'all'. Con el guard antiguo, cualquier miembro con
       editPolicy=all ponía el grupo en público + joinPolicy=open
       (SECOA-A-002); sin writePolicy/contentPolicy aquí, el mismo
       miembro podía SILENCIAR a los no-admins (writePolicy='admins')
       o desactivar los medios sin ser admin (SECOA-N-02). */
    const adminOnlySettings = ['visibility', 'joinPolicy', 'addPolicy', 'customId', 'editPolicy', 'mentionAllPolicy', 'writePolicy', 'contentPolicy'];
    if (settingsKeys.some(k => Object.prototype.hasOwnProperty.call(data, k))) {
        if (!isAdmin && g.editPolicy !== 'all') return json(res, 403, { error: 'Solo admins.' });
        if (!isAdmin && adminOnlySettings.some(k => Object.prototype.hasOwnProperty.call(data, k)))
            return json(res, 403, { error: 'Ese ajuste es solo para admins.' });
        const previousVisibility = g.visibility;
        if (Object.prototype.hasOwnProperty.call(data, 'rename')) {
            if (typeof data.rename !== 'string' || !data.rename.trim() || data.rename.length > 40) return json(res, 400, { error: 'Nombre inválido.' });
            g.name = data.rename.trim();
        }
        /* ID personalizado: la dirección pública de enlaces cortos.
           Se valida aquí (y la unicidad la garante el índice) para
           devolver un 409 con texto en vez de un fallo opaco. Un
           cambio de ID se comunica a los miembros con el grupo ya
           actualizado (su lista y sus enlaces la re-leen). */
        if (Object.prototype.hasOwnProperty.call(data, 'customId')) {
            const nextId = typeof data.customId === 'string' ? data.customId.trim().toLowerCase() : '';
            if (nextId && !validGroupCustomId(nextId)) return json(res, 400, { error: 'El ID personalizado admite 3-32 letras minúsculas, números, guiones y guiones bajos (sin empezar por g_).' });
            const ocupada = Stmt.getGroupByCustom.get(nextId);
            if (ocupada && ocupada.id !== g.id) return json(res, 409, { error: 'Ese ID personalizado ya está en uso.' });
            if (nextId && readGroup(nextId) && nextId !== g.id) return json(res, 409, { error: 'Ese ID personalizado coincide con el ID interno de otro grupo.' });
            g.customId = nextId;
            /* Marca explícita: sin ella, writeGroupMeta no podría
               distinguir «no la toco» de «la quito a propósito». */
            g.customIdSet = true;
        }
        if (Object.prototype.hasOwnProperty.call(data, 'description')) {
            if (typeof data.description !== 'string' || data.description.length > 500) return json(res, 400, { error: 'Descripción inválida.' });
            g.description = data.description.trim();
        }
        if (Object.prototype.hasOwnProperty.call(data, 'avatar')) {
            if (!validAvatar(data.avatar)) return json(res, 400, { error: 'Avatar inválido.' });
            g.avatar = data.avatar;
        }
        for (const [key, values] of Object.entries({
            visibility: ['public', 'private'], joinPolicy: ['open', 'request', 'closed'],
            writePolicy: ['all', 'admins'], addPolicy: ['all', 'admins', 'request'],
            editPolicy: ['all', 'admins'], mentionAllPolicy: ['all', 'admins']
        })) {
            if (Object.prototype.hasOwnProperty.call(data, key)) {
                if (!values.includes(data[key])) return json(res, 400, { error: key + ' inválido.' });
                g[key] = data[key];
            }
        }
        if (Object.prototype.hasOwnProperty.call(data, 'contentPolicy')) {
            if (!data.contentPolicy || typeof data.contentPolicy !== 'object' || Array.isArray(data.contentPolicy) ||
                Object.entries(data.contentPolicy).some(([kind, policy]) => !groupPolicies[kind] || !groupPolicies[kind].includes(policy)))
                return json(res, 400, { error: 'contentPolicy inválido.' });
            g.contentPolicy = { ...g.contentPolicy, ...data.contentPolicy };
        }
        /* El inviteCode es una credencial y los mensajes
           group-invite la CONGELAN en su texto (chat/routes.js):
           si el grupo pasa de público a privado sin rotarla, una
           invitación antigua seguía entrando por el código tras
           la privatización (SECOA-N-03). */
        if (previousVisibility === 'public' && g.visibility === 'private')
            g.inviteCode = crypto.randomBytes(18).toString('base64url');
        writeGroupMeta(g); notifyGroup('group');
        return json(res, 200, pub(g, req.authUser.id));
    }
    return ROUTE_NOT_HANDLED;
};

const handleGroupRoutes = (req, res, url, data, actor) => {
    // ---- Groups: create ----
    if (url.pathname === '/groups' && req.method === 'POST') {
        if (rejectRateLimited(res, groupCreateLimiter, req.authUser.id, 10, 'grupos creados por minuto')) return;
        return postGroups(req, res, url, data, actor);
    }

    // ---- Groups: actions ----
            let gm = url.pathname.match(/^\/groups\/([^/]+)$/);
            if (gm && req.method === 'POST') {
                const id = safeDecodeSegment(gm[1]);
                if (id === null) return json(res, 400, { error: 'id inválido' });
                if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) return json(res, 400, { error: 'id inválido' });
                const g = resolveGroup(id);
                if (!g) return json(res, 404, { error: 'no existe' });
                const isAdmin = g.admins.some(name => byName(name)?.id === req.authUser.id);
                const isMember = g.memberIds.includes(req.authUser.id);
                const notifyGroup = type => { for (const username of g.members) pushName(username, { type, group: pub(g, byName(username)?.id || '') }); };

                if (data.join === true) {
                    /* Quien ya está dentro puede abrir el enlace de invitación
                       sin recibir un error: el enlace es también la forma de
                       volver al grupo desde fuera de la app. */
                    if (isMember) return json(res, 200, { ...pub(g, req.authUser.id), alreadyMember: true });
                    /* Lista negra: ni enlace ni solicitud. Solo un admin puede
                       readmitir (desbaneo explícito o addMember). */
                    if (g.banned.includes(req.authUser.id) && !isAdmin)
                        return json(res, 404, { error: 'No disponible.' });
                    const invited = !!g.inviteCode && typeof data.inviteCode === 'string' && data.inviteCode === g.inviteCode;
                    if (g.visibility !== 'public' && !invited) return json(res, 404, { error: 'No disponible.' });
                    if (g.joinPolicy === 'closed') return json(res, 403, { error: 'Cerrado.' });
                    /* Un bloqueo en cualquiera de los dos sentidos con
                       cualquier admin cierra la puerta (BUG-006): antes se
                       podía entrar por open o dejar pendiente una solicitud
                       que otro admin aprobaría sin conocer el bloqueo. */
                    for (const name of g.admins) {
                        const admin = profiles[name];
                        if (admin && (isBlockedBy(admin, actor) || isBlockedBy(profiles[actor], name)))
                            return json(res, 403, { error: 'Bloqueo activo.' });
                    }
                    /* El coste por mensaje crece con el número de miembros:
                       sin tope, un grupo popular era un fan-out sin techo. */
                    if (g.members.length >= CONFIG.maxGroupMembers)
                        return json(res, 403, { error: 'El grupo está lleno.' });
                    if (g.joinPolicy === 'request') {
                        if (g.joinRequests.length >= 1000) return json(res, 403, { error: 'El grupo tiene demasiadas solicitudes pendientes.' });
                        if (!g.joinRequests.some(r => r.userId === req.authUser.id)) {
                            g.joinRequests.push({ userId: req.authUser.id, username: actor, ts: Date.now() });
                            writeGroupMeta(g);
                        }
                        for (const admin of g.admins) {
                            pushName(admin, { type: 'group-request', groupId: id });
                            void notifyUser(admin, { title: 'Solicitud para unirse a ' + g.name, body: 'Alguien quiere unirse', tag: 'greq-' + id, renotify: true, icon: avatarPushGroupUrl(g.id), url: '/?open=' + encodeURIComponent('group:' + g.id) });
                        }
                        return json(res, 200, { ok: true, requested: true });
                    }
                    g.members.push(actor); g.memberIds.push(req.authUser.id);
                    writeGroupMeta(g);
                    initializeGroupSummary(req.authUser.id, id);
                    notifyGroup('group');
                    return json(res, 200, pub(g, req.authUser.id));
                }
                if (data.cancelJoin === true && !isMember) {
                    if (!g.joinRequests.some(r => r.userId === req.authUser.id)) return json(res, 404, { error: 'No disponible.' });
                    g.joinRequests = g.joinRequests.filter(r => r.userId !== req.authUser.id);
                    writeGroupMeta(g);
                    return json(res, 200, { ok: true });
                }
                if (!isMember) return json(res, 404, { error: 'no existe' });

                if (typeof data.seenMessage === 'string') {
                    const row = Stmt.getMessage.get(data.seenMessage);
                    if (!row || row.chat !== 'group:' + id) return json(res, 404, { error: 'No existe.' });
                    const m = rowToMessage(row);
                    if (!m || !m.once || m.fromId === req.authUser.id) return json(res, 403, { error: 'No abrible.' });
                    m.kind = 'seen'; m.data = ''; m.hash = ''; m.gallery = [];
                    m.once = false;
                    updateStoredMessage(m, row);
                    pruneBlobHashes(removeBlobAccess('message_id = ?', m.id)); invalidateBlobQuota(req.authUser.id);
                    for (const username of g.members) pushName(username, {
                        type: 'group-message-seen', groupId: id, messageId: data.seenMessage,
                        signature: m.signature, signingPublicKey: m.signingPublicKey,
                        signatureValid: m.signatureValid
                    });
                    return json(res, 200, { ok: true });
                }

                const messageResult = handleGroupMessage(req, res, g, id, isAdmin, actor, data);
                if (messageResult !== ROUTE_NOT_HANDLED) return messageResult;
                if (data.addMember) {
                    if (g.addPolicy === 'admins' && !isAdmin) return json(res, 403, { error: 'Solo admins.' });
                    const newMember = accountFromValue(data.addMember, req.authUser);
                    if (!newMember) return json(res, 404, { error: 'No existe.' });
                    if (!isContact(profiles[req.authUser.username], newMember.username)) return json(res, 403, { error: 'Solo contactos.' });
                    /* Privacidad de la cuenta destino: «quién puede añadirme a grupos». */
                    if (!permite(profiles[newMember.username], 'grupos', actor))
                        return json(res, 403, { error: 'Su privacidad no permite ser añadido a grupos.' });
                    if (g.members.length >= CONFIG.maxGroupMembers) return json(res, 403, { error: 'El grupo está lleno.' });
                    if (!g.members.includes(newMember.username)) {
                        if (g.banned.includes(newMember.id) && !isAdmin)
                            return json(res, 403, { error: 'Está en la lista negra del grupo.' });
                        /* addPolicy 'request': el no-admin PROPONE y un admin (o
                           modelador con permiso de aprobación) decide. */
                        if (!isAdmin && g.addPolicy === 'request') {
                            if (!g.joinRequests.some(r => r.userId === newMember.id)) {
                                g.joinRequests.push({ userId: newMember.id, username: newMember.username, ts: Date.now() });
                                writeGroupMeta(g);
                                for (const admin of g.admins) {
                                    pushName(admin, { type: 'group-request', groupId: id });
                                    void notifyUser(admin, {
                                        title: 'Solicitud para unirse a ' + g.name,
                                        body: pushNameOf(actor) + ' quiere añadir a ' + pushNameOf(newMember.username),
                                        tag: 'greq-' + id, renotify: true,
                                        icon: avatarPushGroupUrl(g.id),
                                        url: '/?open=' + encodeURIComponent('group:' + g.id)
                                    });
                                }
                            }
                            return json(res, 200, { ...pub(g, req.authUser.id), requested: true });
                        }
                        g.members.push(newMember.username); g.memberIds.push(newMember.id);
                        // La solicitud pendiente del añadido (si la había) muere
                        // aquí: dejarla viva permitía duplicar la admisión con
                        // approveJoin (BUG-005, BUG-004).
                        g.joinRequests = g.joinRequests.filter(r => r.userId !== newMember.id);
                        writeGroupMeta(g);
                        initializeGroupSummary(newMember.id, id);
                        notifyGroup('group');
                    } else if (g.joinRequests.some(r => r.userId === newMember.id)) {
                        g.joinRequests = g.joinRequests.filter(r => r.userId !== newMember.id);
                        writeGroupMeta(g);
                    }
                    return json(res, 200, pub(g, req.authUser.id));
                }
                const removeMember = data.removeMember || data.removed;
                if (removeMember) {
                    if (!canGroup(g, req.authUser.id, 'kick')) return json(res, 403, { error: 'Sin permiso para expulsar.' });
                    const removed = accountFromValue(removeMember, req.authUser);
                    if (!removed || !g.memberIds.includes(removed.id) || removed.id === req.authUser.id)
                        return json(res, 400, { error: 'Usa salir.' });
                    /* El propietario no es expulsable por otro admin: si lo
                       fuera, cualquier admin robaba el grupo completo
                       (SECOA-A-003, comprobado empíricamente en la auditoría).
                       El dueño conserva TODA la autoridad; si quiere irse, usa
                       "salir él mismo" (/leave), que transfiere sin robo. */
                    if (removed.id === g.ownerId) return json(res, 403, { error: 'No se puede expulsar al propietario del grupo.' });
                    /* Un modelador no puede tocar a un admin. */
                    if (!isAdmin && g.admins.includes(removed.username))
                        return json(res, 403, { error: 'Solo un admin puede expulsar a otro admin.' });
                    g.members = g.members.filter(x => x !== removed.username);
                    g.admins = g.admins.filter(x => x !== removed.username);
                    g.moderators = (g.moderators || []).filter(x => x !== removed.username);
                    delete g.modPerms[removed.id];
                    g.memberIds = g.memberIds.filter(id2 => id2 !== removed.id);
                    /* Lista negra automática: la expulsión dura hasta que un
                       admin la levante explícitamente. */
                    if (!g.banned.includes(removed.id)) g.banned.push(removed.id);
                    g.bannedBy[removed.id] = actor;
                    g.keyboxes = (g.keyboxes || []).filter(box => box.recipient !== removed.username);
                    /* El expulsado conserva el código de invitación que vio
                       mientras era miembro: sin rotarlo podía volver a entrar
                       (joinPolicy open) o reabrir una solicitud. Expulsar
                       tiene que durar. */
                    g.inviteCode = crypto.randomBytes(18).toString('base64url');
                    // El expulsado nunca es el propietario (guard de arriba),
                    // así que la propiedad no se mueve aquí: el dueño solo se
                    // va voluntariamente con "salir", que transfiere mando.
                    writeGroupMeta(g);
                    deleteGroupSummary(removed.id, id);
                    notifyGroup('group');
                    pushName(removed.username, { type: 'group-left', groupId: id });
                    return json(res, 200, pub(g, req.authUser.id));
                }
                /* Ban/desban manual: misma puerta que la expulsión (permiso
                   'ban'), gestionable por admins y modeladores autorizados. */
                if (data.banMember !== undefined || data.unbanMember !== undefined) {
                    if (!canGroup(g, req.authUser.id, 'ban')) return json(res, 403, { error: 'Sin permiso para gestionar la lista negra.' });
                    const target = accountFromValue(data.banMember !== undefined ? data.banMember : data.unbanMember, req.authUser);
                    if (!target || target.id === req.authUser.id) return json(res, 404, { error: 'No disponible.' });
                    if (data.banMember !== undefined) {
                        if (target.id === g.ownerId) return json(res, 403, { error: 'No se puede banear al propietario.' });
                        if (!isAdmin && g.admins.includes(target.username))
                            return json(res, 403, { error: 'Solo un admin puede banear a otro admin.' });
                        if (!g.banned.includes(target.id)) g.banned.push(target.id);
                        g.bannedBy[target.id] = actor;
                        g.members = g.members.filter(x => x !== target.username);
                        g.admins = g.admins.filter(x => x !== target.username);
                        g.moderators = (g.moderators || []).filter(x => x !== target.username);
                        delete g.modPerms[target.id];
                        g.memberIds = g.memberIds.filter(id2 => id2 !== target.id);
                        g.joinRequests = (g.joinRequests || []).filter(r => r.userId !== target.id);
                        g.keyboxes = (g.keyboxes || []).filter(box => box.recipient !== target.username);
                        g.inviteCode = crypto.randomBytes(18).toString('base64url');
                        deleteGroupSummary(target.id, id);
                        Stmt.deleteGroupSeen.run(target.id, id);
                        pushName(target.username, { type: 'group-left', groupId: id });
                    } else {
                        g.banned = g.banned.filter(id2 => id2 !== target.id);
                        delete g.bannedBy[target.id];
                    }
                    writeGroupMeta(g);
                    notifyGroup('group');
                    return json(res, 200, pub(g, req.authUser.id));
                }
                if (data.leave === true) {
                    g.members = g.members.filter(u => u !== actor);
                    g.admins = g.admins.filter(u => u !== actor);
                    g.moderators = (g.moderators || []).filter(u => u !== actor);
                    delete g.modPerms[req.authUser.id];
                    g.memberIds = g.memberIds.filter(id2 => id2 !== req.authUser.id);
                    /* El owner que sale transfiere la propiedad DE VERDAD
                       (BUG-002): si owner_id quedara apuntando a un ex
                       miembro, readGroup lo devolvía como admin fantasma en
                       cada lectura. Prioridad: admin activo el último mes,
                       luego miembro activo, luego cualquier admin/miembro. */
                    if (g.ownerId === req.authUser.id && g.members.length) {
                        const heir = pickGroupHeir(g, req.authUser.id);
                        const heirAcc = byName(heir);
                        if (heirAcc) {
                            g.ownerId = heirAcc.id;
                            if (!g.admins.includes(heir)) g.admins.push(heir);
                        }
                    }
                    if (!g.admins.length && g.members.length) g.admins = [g.members[0]];
                    if (g.members.length) writeGroupMeta(g);
                    else {
                        pruneBlobHashes(tx.deleteGroup(id));
                        groupCache.delete(id);
                        invalidateGroupPubCache(id);
                    }
                    deleteGroupSummary(req.authUser.id, id);
                    for (const u of g.members) pushName(u, { type: 'group', group: pub(g, byName(u)?.id || '') });
                    push(req.authUser, { type: 'group-left', groupId: id });
                    return json(res, 200, pub(g, req.authUser.id));
                }
                if (typeof data.seenTs === 'number' && isFinite(data.seenTs) && data.seenTs >= 0) {
                    const account = req.authUser;
                    account.groupSeen = account.groupSeen || {};
                    const previous = account.groupSeen[id] || 0;
                    if (data.seenTs > previous) {
                        account.groupSeen[id] = data.seenTs;
                        // Upsert directo del "visto": no reescribe las tablas
                        // de la cuenta entera.
                        if (Stmt.groupExists.get(id)) Stmt.upsertGroupSeen.run(account.id, id, data.seenTs);
                    }
                    const summary = groupSummaryFor(account.id, id);
                    summary.unread = 0;
                    writeGroupSummary(account.id, id, summary);
                    return json(res, 200, { ok: true, seenTs: account.groupSeen[id] || 0 });
                }
                if (data.deleteGroup === true) {
                    if (!isAdmin) return json(res, 403, { error: 'Solo admins.' });
                    /* Borrar el grupo entero (con el historial de todos) es
                       decisión del propietario, no de cualquier admin
                       (BUG-001). Si el owner ya no existe (owner_id vacío),
                       un admin puede cerrar el grupo huérfano. */
                    if (g.ownerId && g.ownerId !== req.authUser.id)
                        return json(res, 403, { error: 'Solo el propietario puede borrar el grupo.' });
                    for (const uuid of g.memberIds) deleteGroupSummary(uuid, id);
                    pruneBlobHashes(tx.deleteGroup(id));
                    groupCache.delete(id);
                    invalidateGroupPubCache(id);
                    for (const member of g.members) {
                        const account = byName(member);
                        if (account && account.groupSeen && account.groupSeen[id] != null) {
                            delete account.groupSeen[id];
                            Stmt.deleteGroupSeen.run(account.id, id); // un solo DELETE
                        }
                    }
                    for (const u of g.members) pushName(u, { type: 'group-left', groupId: id });
                    return json(res, 200, { ok: true, deleted: true });
                }
                if (data.approveJoin || data.rejectJoin) {
                    if (!canGroup(g, req.authUser.id, 'approve')) return json(res, 403, { error: 'Sin permiso para gestionar solicitudes.' });
                    const requested = accountFromValue(data.approveJoin || data.rejectJoin, req.authUser);
                    if (!requested || !g.joinRequests.some(r => r.userId === requested.id)) return json(res, 404, { error: 'No disponible.' });
                    /* Lista negra: no se aprueba; la solicitud se consume. */
                    if (g.banned.includes(requested.id)) {
                        g.joinRequests = g.joinRequests.filter(r => r.userId !== requested.id);
                        writeGroupMeta(g);
                        return json(res, 403, { error: 'Está en la lista negra del grupo.' });
                    }
                    // El tope de miembros vale también aquí (BUG-003): aprobar
                    // era una vía de bypass de maxGroupMembers frente a join y
                    // addMember.
                    if (data.approveJoin && g.members.length >= CONFIG.maxGroupMembers)
                        return json(res, 403, { error: 'El grupo está lleno.' });
                    /* Bloqueo en cualquiera de los dos sentidos entre el
                       solicitante y cualquier admin (BUG-006): la solicitud se
                       consume y se rechaza en vez de quedar clavada. */
                    if (data.approveJoin) {
                        const conBloqueo = g.admins.some(name => {
                            const admin = profiles[name];
                            return !!admin && (isBlockedBy(admin, requested.username) || isBlockedBy(profiles[requested.username], name));
                        });
                        if (conBloqueo) {
                            g.joinRequests = g.joinRequests.filter(r => r.userId !== requested.id);
                            writeGroupMeta(g);
                            pushName(requested.username, { type: 'group-request-rejected', groupId: id });
                            return json(res, 403, { error: 'Bloqueo activo.' });
                        }
                    }
                    // Ya miembro (ventana de addMember con solicitud viva):
                    // no duplicar ni resetear su contador de no leídos (BUG-004).
                    const yaMiembro = g.memberIds.includes(requested.id);
                    g.joinRequests = g.joinRequests.filter(r => r.userId !== requested.id);
                    if (data.approveJoin && !yaMiembro) { g.members.push(requested.username); g.memberIds.push(requested.id); }
                    else if (!data.approveJoin) pushName(requested.username, { type: 'group-request-rejected', groupId: id });
                    writeGroupMeta(g);
                    if (data.approveJoin && !yaMiembro) initializeGroupSummary(requested.id, id);
                    notifyGroup('group');
                    if (data.approveJoin) pushName(requested.username, { type: 'group', group: pub(g, byName(requested.username)?.id || '') });
                    return json(res, 200, pub(g, req.authUser.id));
                }
                if (data.deleteMessage) {
                    const row = Stmt.getMessage.get(data.deleteMessage);
                    if (!row || row.chat !== 'group:' + id) return json(res, 404, { error: 'No existe.' });
                    const m = rowToMessage(row);
                    if (!m) return json(res, 404, { error: 'No existe.' });
                    if (m.fromId !== req.authUser.id && !canGroup(g, req.authUser.id, 'delete')) return json(res, 403, { error: 'Sin permiso.' });
                    deleteMessageById(data.deleteMessage);
                    const ultimo = lastGroupMessage(id);
                    for (const uuid of g.memberIds) {
                        const summary = groupSummaryFor(uuid, id);
                        /* El preview es por miembro: el remitente del último
                           mensaje puede tener el @usuario oculto para unos y
                           no para otros. */
                        if (summary.last && summary.last.id === data.deleteMessage)
                            summary.last = groupLastEntry(ultimo, uuid);
                        writeGroupSummary(uuid, id, summary);
                    }
                    for (const u of g.members) pushName(u, { type: 'group-message-delete', groupId: id, messageId: data.deleteMessage });
                    return json(res, 200, { ok: true });
                }
                /* Modeladores: rol intermedio con permisos elegidos por el
                   admin que los nombra (approve/kick/ban/delete). */
                if (data.approveModerator || data.removeModerator) {
                    if (!isAdmin) return json(res, 403, { error: 'Solo admins.' });
                    const target = accountFromValue(data.approveModerator || data.removeModerator, req.authUser);
                    if (!target || !g.memberIds.includes(target.id)) return json(res, 404, { error: 'No está en el grupo.' });
                    if (g.admins.includes(target.username)) return json(res, 400, { error: 'Un admin ya tiene todos los permisos.' });
                    if (data.approveModerator) {
                        const perms = Array.isArray(data.modPerms)
                            ? data.modPerms.filter(p => MOD_PERMS.includes(p))
                            : [...MOD_PERMS];
                        g.moderators = [...new Set([...(g.moderators || []), target.username])];
                        g.modPerms[target.id] = perms;
                    } else {
                        g.moderators = (g.moderators || []).filter(name => name !== target.username);
                        delete g.modPerms[target.id];
                    }
                    writeGroupMeta(g); notifyGroup('group');
                    return json(res, 200, pub(g, req.authUser.id));
                }
                if (data.approveAdmin || data.removeAdmin) {
                    if (!isAdmin) return json(res, 403, { error: 'Solo admins.' });
                    const target = accountFromValue(data.approveAdmin || data.removeAdmin, req.authUser);
                    if (!target || !g.memberIds.includes(target.id)) return json(res, 404, { error: 'No está en el grupo.' });
                    if (data.approveAdmin && !g.admins.includes(target.username)) g.admins.push(target.username);
                    if (data.removeAdmin) {
                        if (target.id === req.authUser.id) return json(res, 400, { error: 'No puedes quitarte tu propio rol.' });
                        /* Despromocionar al propietario es una no-op silenciosa:
                           el rol se restauraba en writeGroupMeta/readGroup y el
                           200 engañaba a la UI (BUG-007). Mejor decirlo. */
                        if (target.id === g.ownerId) return json(res, 400, { error: 'El propietario no puede perder el rol de admin.' });
                        g.admins = g.admins.filter(u => u !== target.username);
                    }
                    writeGroupMeta(g); notifyGroup('group');
                    return json(res, 200, pub(g, req.authUser.id));
                }
                const settingsResult = handleGroupSettings(req, res, g, isAdmin, data, notifyGroup);
                if (settingsResult !== ROUTE_NOT_HANDLED) return settingsResult;
                return json(res, 400, { error: 'Acción no reconocida.' });
            }

    return ROUTE_NOT_HANDLED;
};

const handleGroupKeyPost = (req, res, url, data) => {
    if (/^\/groups\/[^/]+\/groupkey$/.test(url.pathname)) {
        const gid = safeDecodeSegment(url.pathname.split('/')[2]);
        if (gid === null) return json(res, 400, { error: 'id inválido' });
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(gid)) return json(res, 400, { error: 'id inválido' });
        const g = resolveGroup(gid);
        if (!g) return json(res, 404, { error: 'no existe' });
        if (!g.memberIds.includes(req.authUser.id)) return json(res, 403, { error: 'no eres miembro' });
        const recipients = Array.isArray(data.recipients) ? data.recipients : [];
        if (!g.keyboxes) g.keyboxes = [];
        const actorIsAdmin = g.admins.some(name => byName(name)?.id === req.authUser.id);
        for (const box of recipients) {
            if (!box || typeof box.recipient !== 'string' || !g.members.includes(box.recipient)) continue;
            if (typeof box.iv !== 'string' || box.iv.length > 512 || typeof box.ct !== 'string' || box.ct.length > 16384) continue;
            // El autor del keybox es siempre quien lo sube: un miembro
            // no puede firmar keyboxes a nombre de otro.
            box.by = req.authUser.username;
            /* Un miembro solo puede escribir SU propio slot; los
               admins pueden reescribir cualquiera. La regla vale también si
               el slot aún NO existe: si no, cualquiera creaba el de la
               víctima antes de que ella lo subiera. */
            if (box.recipient !== req.authUser.username && !actorIsAdmin) continue;
            const idx = g.keyboxes.findIndex(b => b.recipient === box.recipient);
            if (idx >= 0 && g.keyboxes[idx].by !== box.by && !actorIsAdmin) continue;
            const entry = { recipient: box.recipient, by: box.by, iv: box.iv, ct: box.ct, ts: Date.now() };
            if (idx >= 0) g.keyboxes[idx] = entry; else g.keyboxes.push(entry);
        }
        writeGroupMeta(g);
        return json(res, 200, { ok: true });
    }

    return ROUTE_NOT_HANDLED;
};

/* Clasificación única para fallos síncronos y rechazos async, tanto en el
   listener POST como en el handler exterior. Nunca devuelve error.message. */
function respondRouteError(res, error) {
    const authKeyUnreadable = error instanceof AuthKeyUnreadableError;
    if (authKeyUnreadable) console.error('[crypto] auth_key ilegible:', error.message);
    else console.error('[http] Error no controlado:', error);
    try {
        if (res.headersSent) { res.end(); return; }
        if (authKeyUnreadable)
            return json(res, 503, { error: 'Cifrado de la cuenta no legible con la llave actual. El operador debe revisar la llave maestra.' });
        const badRequest = error &&
            (error.statusCode === 400 || error.status === 400 || error.code === 'BAD_REQUEST');
        if (badRequest) return json(res, 400, { error: 'bad request' });
        return json(res, 500, { error: 'Error interno del servidor.' });
    } catch { try { res.destroy(); } catch { } }
}

const handlePostRequest = (req, res, url, actor) => {
    if (req.method === 'POST') {
        const chunks = [];
        let bytes = 0;
        let oversized = false;
        let overBudget = false;
        /* Los bytes recibidos se devuelven al presupuesto UNA vez, pase lo que
           pase con la conexión (end, close o error). */
        let received = 0;
        let released = false;
        const releaseBodyBytes = () => {
            if (released) return;
            released = true;
            bodyBytesInFlight -= received;
            received = 0;
        };
        req.on('close', releaseBodyBytes);
        req.on('error', releaseBodyBytes);
        // Límite de cuerpo por ruta: las rutas de autenticación solo llevan
        // usuario y contraseña, así que no tienen por qué aceptar 32 MB (ni
        // pagar el coste de parsearlos).
        const SMALL_BODY_ROUTES = new Set(['/auth/register', '/auth/login', '/auth/add-account', '/auth/switch', '/auth/logout', '/auth/account/remove']);
        /* M3: /key solo lleva una clave pública: 64 KB en vez de los
           megabytes del límite general. Así un cuerpo manipulado no se
           parsea ni se arrastra por el descifrado. */
        const bodyLimit = url.pathname === '/key' ? 64 * 1024
            : SMALL_BODY_ROUTES.has(url.pathname) ? 8 * 1024 : CONFIG.maxHttpBodyBytes;
        if (Number(req.headers['content-length']) > bodyLimit) {
            json(res, 413, { error: 'Contenido demasiado grande.' });
            req.resume();
            return;
        }
        req.on('data', c => {
            received += c.length;
            bodyBytesInFlight += c.length;
            bytes += c.length;
            if (bodyBytesInFlight > MAX_BODY_BYTES_IN_FLIGHT) {
                overBudget = true;
                oversized = true;
                chunks.length = 0;
                return;
            }
            if (bytes > bodyLimit) {
                oversized = true;
                chunks.length = 0;
                return;
            }
            if (!oversized) chunks.push(c);
        });
        req.on('end', async () => {
            releaseBodyBytes();
            try {
            if (oversized) return json(res, overBudget ? 503 : 413,
                { error: overBudget ? 'Servidor ocupado: demasiados cuerpos en memoria. Reintenta.' : 'Contenido demasiado grande.' });
            const rawBody = Buffer.concat(chunks);
            let data;
            if (isEncrypted(req)) {
                // El cuerpo llega cifrado: se descifra antes de interpretarlo y
                // la respuesta se devuelve cifrada con la misma clave.
                const opened = openRequest(req, url, rawBody);
                if (opened.error) return json(res, 400, { error: opened.error });
                data = opened.data;
                sealResponse(res, opened.session);
            } else {
                /* Un POST sin cuerpo es una petición vacía, no un error: se
                   interpreta como {}. Antes el JSON.parse('') devolvía 400 antes
                   de ejecutar la ruta, y un logout sin cuerpo dejaba la sesión
                   abierta con un mensaje que no decía nada. */
                const text = rawBody.toString('utf8');
                if (!text.trim()) data = {};
                else {
                    try { data = JSON.parse(text); } catch { return json(res, 400, { error: 'Cuerpo JSON inválido.' }); }
                    if (!data || typeof data !== 'object') return json(res, 400, { error: 'El cuerpo debe ser un objeto JSON.' });
                }
            }

    if (url.pathname === '/key') return postKey(req, res, url, data, actor);

            const groupKeyResult = handleGroupKeyPost(req, res, url, data);
            if (groupKeyResult !== ROUTE_NOT_HANDLED) return groupKeyResult;

    // ---- Auth ----
    if (url.pathname === '/auth/register') return await postAuthRegister(req, res, url, data, actor);
    if (url.pathname === '/auth/login') return await postAuthLogin(req, res, url, data, actor);
    if (url.pathname === '/auth/add-account') return await postAuthAddAccount(req, res, url, data, actor);
    if (url.pathname === '/auth/switch') return postAuthSwitch(req, res, url, data, actor);
    if (url.pathname === '/auth/account/remove') return postAuthAccountRemove(req, res, url, data, actor);
    if (url.pathname === '/auth/logout') return postAuthLogout(req, res, url, data, actor);

    if (!req.authUser) return json(res, 401, { error: 'authentication required' });
    if (url.pathname === '/account/profile' && typeof data.username === 'string')
        data.username = data.username.trim().toLowerCase();
    if (url.pathname === '/profile' || url.pathname === '/profile/push-avatar' || url.pathname === '/notes' || url.pathname.startsWith('/push/') ||
        url.pathname === '/call/log' || url.pathname === '/account/delete' || url.pathname === '/stickers')
        data.username = actor;
    if (['/send', '/receipt', '/chat/delete', '/block', '/messages'].includes(url.pathname)) data.from = actor;
    if (['/story', '/story/delete', '/story/edit'].includes(url.pathname)) data.from = actor;
    if (url.pathname === '/story/view' || url.pathname === '/story/like') data.viewer = actor;

    // ---- Stickers ----
    if (url.pathname === '/stickers/create') return postCreateSticker(req, res, url, data);
    if (url.pathname === '/stickers') return postStickers(req, res, url, data, actor);

    if (url.pathname === '/chat/preferences') return postChatPreferences(req, res, url, data, actor);

    if (url.pathname === '/poll/vote') return postPollVote(req, res, url, data, actor);

    // ---- Contacts ----
    if (url.pathname === '/contacts') return postContacts(req, res, url, data, actor);
    if (url.pathname === '/contacts/remove') return postContactsRemove(req, res, url, data, actor);
    if (url.pathname === '/contacts/cancel') return postContactsCancel(req, res, url, data, actor);
    if (url.pathname === '/contacts/respond') return postContactsRespond(req, res, url, data, actor);

    // ---- Account ----
    if (url.pathname === '/account/profile') return await postAccountProfile(req, res, url, data, actor);
    if (url.pathname === '/account/chat-settings') return postAccountChatSettings(req, res, url, data, actor);
    if (url.pathname === '/account/regenerate-key') { await postAccountRegenerateKey(req, res, url, data, actor); return; }
    if (url.pathname === '/account/delete') return await postAccountDelete(req, res, url, data, actor);



    // ---- Push ----
    if (url.pathname === '/push/subscribe') return postPushSubscribe(req, res, url, data, actor);
    if (url.pathname === '/push/unsubscribe') return postPushUnsubscribe(req, res, url, data, actor);
    if (url.pathname === '/push/test') return await postPushTest(req, res, url, data, actor);

    // ---- Profile ----
    if (url.pathname === '/profile') return postProfile(req, res, url, data, actor);
    if (url.pathname === '/profile/push-avatar') return postPushAvatar(req, res, url, data, actor);

    // ---- /send (DM) ----
    if (url.pathname === '/send') return postSend(req, res, url, data, actor);

    // ---- Seen ----
    if (url.pathname === '/seen') return postSeen(req, res, url, data, actor);
    if (url.pathname === '/message/reaction') return postMessageReaction(req, res, url, data, actor);

    // ---- Stories ----
    if (url.pathname === '/story') return postStory(req, res, url, data, actor);
    if (url.pathname === '/story/like' || url.pathname === '/story/view' || url.pathname === '/story/edit' || url.pathname === '/story/delete') return postStoryLike(req, res, url, data, actor);
    if (url.pathname === '/notes') return postNotes(req, res, url, data, actor);

    // ---- Receipts ----
    if (url.pathname === '/receipt') return postReceipt(req, res, url, data, actor);
    if (url.pathname === '/msg/delete') return postMsgDelete(req, res, url, data, actor);
    if (url.pathname === '/msg/edit') return postMsgEdit(req, res, url, data, actor);
    if (url.pathname === '/chat/delete') return postChatDelete(req, res, url, data, actor);
    if (url.pathname === '/block') return postBlock(req, res, url, data, actor);

    const groupResult = handleGroupRoutes(req, res, url, data, actor);
    if (groupResult !== ROUTE_NOT_HANDLED) return groupResult;

    // ---- /messages (paginado) ----
    if (url.pathname === '/messages') return postMessages(req, res, url, data, actor);

    // ---- /call/log ----
    if (url.pathname === '/call/log') return postCallLog(req, res, url, data, actor);

            json(res, 404, { error: 'Ruta no encontrada.' });
        } catch (error) { respondRouteError(res, error); }
});
        return;
    }

    return ROUTE_NOT_HANDLED;
};

const handleStaticRequest = (req, res) => {
    // ---- static ----
    const fp = resolvePublicFile(PUBLIC, req.url);
    if (!fp) { res.writeHead(404); return res.end('not found'); }
    const mime = mimeMap[path.extname(fp).toLowerCase()] || 'application/octet-stream';
    const mutableAsset = ['.html', '.js', '.css', '.webmanifest'].includes(path.extname(fp).toLowerCase());
    res.writeHead(200, {
        'Content-Type': mime,
        'X-Content-Type-Options': 'nosniff',
        ...(mutableAsset ? { 'Cache-Control': 'no-store, max-age=0' } : {}),
        ...securityHeaders
    });
    const stream = fs.createReadStream(fp);
    stream.on('error', error => {
        if (error.code !== 'ENOENT') console.error('[static] Failed to read public asset:', error);
        if (!res.headersSent) { res.writeHead(error.code === 'ENOENT' ? 404 : 500); res.end('not found'); }
        else res.destroy();
    });
    stream.pipe(res);
};

const handleRequest = (req, res) => {
    let url;
    let actor = '';
    let data = null;
    try { url = new URL(req.url, 'http://x'); }
    catch { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('bad request'); }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    // Forzado de TLS: con FORCE_TLS activo y certificados disponibles, toda
    // petición en claro se redirige a HTTPS antes de tocar nada (ni siquiera
    // las rutas públicas), de modo que las credenciales y la cookie de sesión
    // nunca viajen sin cifrar. `requestEncrypted` ya cubre el caso del proxy
    // de confianza que termina TLS, así que no se entra en bucle.
    if (tlsState.forceTls && !requestEncrypted(req) && url.pathname !== '/healthz') {
        const host = req.headers.host;
        /* M2: la redirección solo se arma con un Host PROPIO (loopback,
           literal IP o los de TLS_HOSTS). Un Host manipulado convertiría este
           301 en un rebote a un dominio ajeno, con el camino de la sesión
           por delante. `no-store`: una redirección no debe quedar en la
           caché de navegador ni de proxy. */
        if (host && hostAllowed(host)) {
            res.writeHead(301, {
                'Location': `https://${host}${req.url}`,
                'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
                'Cache-Control': 'no-store',
                ...securityHeaders
            });
            return res.end();
        }
        /* Host no reconocido: no se redirige a un destino ajeno, pero tampoco
           se sirve en claro. Antes la petición seguía y /auth/login aceptaba
           la contraseña por HTTP aunque FORCE_TLS estuviera activo. */
        return json(res, 400, { error: 'Host no permitido sobre HTTP: usa HTTPS o un nombre propio del servidor.' });
    }
    // CSP por petición (el host propio forma parte de connect-src) y HSTS
    // siempre que la conexión sea (o vaya a ser) cifrada.
    res.setHeader('Content-Security-Policy', cspFor(req.headers.host));
    if (requestEncrypted(req))
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    /* Cota de frecuencia por ruta:
       - Autenticación: la más estricta (RATE_LIMIT_AUTH_PER_MINUTE, por IP),
         y encima los frenos de fuerza bruta que ya tenía.
       - Resto de la API: base por cuenta autenticada (RATE_LIMIT_API_PER_MINUTE)
         o por IP sin sesión (RATE_LIMIT_PUBLIC_PER_MINUTE).
       Los estáticos de public/ y el paquete de stickers por defecto no se
       limitan aquí: son lecturas baratas con caché, y la pestaña de stickers
       carga decenas de imágenes de golpe. */
    const publicPage = req.method === 'GET' && (url.pathname === '/config' || url.pathname === '/' || PUBLIC_EXTENSIONS.has(path.extname(url.pathname).toLowerCase()));
    const publicAuthPost = req.method === 'POST' && ['/auth/register', '/auth/login', '/auth/logout', '/auth/switch'].includes(url.pathname);
    const authUser = sessionUser(req);
    const esAuth = url.pathname === '/auth/add-account' ||
        (req.method === 'POST' && ['/auth/login', '/auth/register', '/auth/logout', '/auth/switch'].includes(url.pathname));
    if (esAuth) {
        if (rejectRateLimited(res, authLimiter, 'ip:' + clientIp(req), CONFIG.rateLimits.auth, 'intentos de autenticación por minuto')) return;
    } else if (!(url.pathname === '/healthz' && isLoopbackPeer(req))) {
        /* /healthz solo está exento para el supervisor, que es local: si se
           eximiera a cualquiera, un flujo externo de consultas SQLite quedaría
           sin cubo. El resto de rutas llevan su cota. */
        const esEstatico = PUBLIC_EXTENSIONS.has(path.extname(url.pathname).toLowerCase())
            && !/^\/(avatar|blob|stickers)\//.test(url.pathname);
        if (!esEstatico) {
            const limiter = authUser ? apiLimiter : publicApiLimiter;
            const clave = authUser ? 'u:' + authUser.id : 'ip:' + clientIp(req);
            const tope = authUser ? CONFIG.rateLimits.api : CONFIG.rateLimits.public;
            if (rejectRateLimited(res, limiter, clave, tope, 'peticiones por minuto')) return;
        }
    }
    const publicResult = handlePublicRoutes(req, res, url, data, actor);
    if (publicResult !== ROUTE_NOT_HANDLED) return publicResult;

    if (!authUser && !publicPage && !publicAuthPost) return json(res, 401, { error: 'authentication required' });
    /* Modo degradado (FORCE_TLS pedido pero sin cert.pem/key.pem): los inicios
       de sesión, registro y cambio de cuenta SOLO desde el propio equipo.
       A la red local no se le entregan cookies de sesión por HTTP en claro:
       es justo el riesgo que FORCE_TLS quería cerrar (SECOA-B-001) y las
       pruebas del repliegue corren por loopback, así que siguen pasando. */
    if (publicAuthPost && tlsState.degradedNoCert && !isLoopbackPeer(req))
        return json(res, 503, { error: 'HTTPS requerido: instala cert.pem/key.pem o arranca con FORCE_TLS=false para uso HTTP.' });
    if (req.method !== 'GET' && req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    if (req.method === 'POST' && (!originAllowed(req) || req.headers['sec-fetch-site'] === 'cross-site'))
        return json(res, 403, { error: 'cross-origin request rejected' });
    req.authUser = authUser;
    actor = authUser ? authUser.username : '';

    const getResult = handleGetRoutes(req, res, url, data, actor);
    if (getResult !== ROUTE_NOT_HANDLED) return getResult;

    // POST
    const postResult = handlePostRequest(req, res, url, actor);
    if (postResult !== ROUTE_NOT_HANDLED) return postResult;

    return handleStaticRequest(req, res);
};

// Red de seguridad para excepciones síncronas Y promesas devueltas por rutas.
const handler = (req, res) => {
    try {
        return Promise.resolve(handleRequest(req, res))
            .catch(error => { respondRouteError(res, error); });
    } catch (error) {
        respondRouteError(res, error);
        return Promise.resolve();
    }
};

module.exports = {
    handleRequest,
    handler
};
