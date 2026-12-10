/**
 * Rutas de perfil y cuenta.
 *
 * Sirven el perfil de una cuenta con la privacidad aplicada, la edición del
 * propio perfil y de sus ajustes, la regeneración de la clave de cifrado y
 * el borrado de la cuenta.
 */
'use strict';

const crypto = require('crypto');
const { accountCookieName, clearCookie, clearSessionCookie, createSession, rotateRid } = require('../auth/sessions.js');
const { hashPassword, verifyPassword } = require('../auth/password.js');
const { propagateUsernameChange } = require('../chat/mentions.js');
const { authKeys, decryptForUser, messageCrypto } = require('../crypto/setup.js');
const { ctxProfile } = require('../crypto/aad.js');
const { Stmt } = require('../db/statements.js');
const { pruneBlobHashes, tx } = require('../db/transactions.js');
const { groupLastEntry, invalidateGroupPubCache, lastGroupMessage, pub, readGroup, readGroupSummary, writeGroupSummary } = require('../groups/store.js');
const { rejectRateLimited } = require('../http/helpers.js');
const { passwordCheckLimiter, keyRegenLimiter, profileLimiter } = require('../http/rate-limit.js');
const { json } = require('../http/responses.js');
const { broadcastUsers, push, pushName, pushStories } = require('../realtime/notify.js');
const { normalizeChatAppearanceSettings } = require('../shared/appearance.js');
const { MESSAGE_LIMITS, characterCount } = require('../shared/limits.js');
const { NOTE_TTL, validAvatar, validUsername } = require('../shared/validation.js');
const { blockedSet, callFiles, groupCache, notesMap, profiles, usernameIndex, users } = require('../state.js');
const { accountId, byName, freshNote, resolveAccount, usernameTakenInDb } = require('../users/helpers.js');
const { accountsBlocked, isBlockedBy, isContact, normPriv, permite, permiteDescripcion, privacyCacheBust, privacyFor, publicName } = require('../users/privacy.js');
const { accountByName, purgeUserFromMemory, regenerateAuthKey, saveChatSettings, saveUserToDb } = require('../users/store.js');

function getAccountChatSettings(req, res, url, data, actor) {
    return json(res, 200, {
        settings: profiles[req.authUser.username]?.chatAppearance || null,
        keepArchived: profiles[req.authUser.username]?.keepArchived === true,
        alwaysPush: profiles[req.authUser.username]?.alwaysPush === true
    });
}

function getProfile(req, res, url, data, actor) {
    const requested = url.searchParams.get('username') || '';
    const meQ = req.authUser.username;
    // Resolver por nombre sin distinguir capitalización (igual que el resto de
    // las rutas) y caer al índice directo para los perfiles sin cuenta.
    /* El alias opaco (UUID) de un integrante con el @usuario oculto se
       acepta SOLO si quien pregunta tiene relación autorizada (contacto,
       solicitud pendiente o grupo en común): sin esa comprobación la ruta
       sería un oráculo de cuentas por identificador interno. */
    const viaAlias = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requested);
    const acc = resolveAccount(requested, req.authUser);
    const p = (acc ? profiles[acc.username] : undefined) || profiles[requested];
    if (!p) return json(res, 200, { username: requested });
    const owner = profiles[p.username];
    const blockedByOwner = isBlockedBy(owner, meQ);
    const profileId = accountId(p.username);
    /* Sin permiso para ver el @usuario, la respuesta usa el alias opaco: así
       el cliente puede cachear el perfil (nombre visible, foto, permisos) sin
       recibir jamás el nombre de cuenta. */
    const oculto = !!acc && (viaAlias || !permite(owner, 'usuario', meQ));
    const out = {
    username: oculto ? profileId : p.username,
    signingPublicKey: messageCrypto.getSigningPublicKey(profileId)
    };
    // Identificador de la clave de cifrado del usuario (key_id, SHA-256
    // truncado): dos dispositivos pueden compararlo para saber que
    // comparten la misma clave de nube.
    const authRow = Stmt.getAuthKey.get(profileId);
    out.encryptionKeyId = authRow ? authRow.key_id : null;
    // El identificador interno (UUID) solo se entrega a la propia cuenta y
    // a los contactos: publicarlo a cualquier sesión autenticada
    // convertiría la ruta en un oráculo de enumeración de cuentas.
    if (meQ === p.username || (isContact(owner, meQ) && !accountsBlocked(meQ, p.username)))
    out.id = profileId;
    if (!blockedByOwner || meQ === p.username) out.name = p.name;
    const perms = {
    verFoto: !!permite(owner, 'foto', meQ),
    verNota: !!permite(owner, 'nota', meQ),
    verDescripcion: !!permiteDescripcion(owner, meQ),
    verHistorias: !!permite(owner, 'historias', meQ),
    llamar: !!permite(owner, 'llamadas', meQ),
    escribir: !!permite(owner, 'mensajes', meQ),
    compartir: !!permite(owner, 'compartir', meQ),
    verUsuario: !oculto && !!permite(owner, 'usuario', meQ)
    };
    out.permisos = perms;
    /* La presencia («en línea» / última vez visto) respeta SU propia regla
       de privacidad ('online'), igual que la foto: se entrega solo a quien
       el ajuste autorice (incluye no-contactos si el modo es «Todos», y
       nunca a quien la cuenta tenga bloqueado). Si no, el campo no viaja y
       el cliente muestra «Presencia no disponible». */
    const presence = byName(p.username);
    if (presence && permite(owner || p, 'online', meQ)) {
        out.online = !!presence.online; out.lastSeen = presence.lastSeen || null;
    }
    if (perms.verNota) {
    out.note = freshNote(p.username);
    if (p.noteTs && out.note) out.noteTs = p.noteTs;
    }
    if (meQ === p.username) {
    out.blocked = p.blocked || [];
    // Clon superficial: el objeto devuelto se toca (agregarme) y la copia de
    // privacyFor está memoizada (PERF-P06) — tocarla envenenaría la caché.
    out.privacy = { ...privacyFor(p) };
    out.privacy.agregarme = { mode: req.authUser.addPolicy || 'request', users: [] };
    if (!out.note) { out.note = p.note || ''; out.noteTs = p.noteTs || 0; }
    }
    // La ruta de LECTURA también sanea el avatar: un valor con HTML no
    // debe llegar crudo al cliente.
    if (perms.verFoto) out.avatar = validAvatar(p.avatar) ? p.avatar : '';
    if (perms.verDescripcion) out.desc = p.desc;
    if (blockedByOwner && meQ !== p.username) out.blockedBy = true;
    return json(res, 200, out);
}

function getNotes(req, res, url, data, actor) {
    const n = notesMap[req.authUser.username];
    if (n && n.ts && Date.now() - n.ts >= NOTE_TTL) return json(res, 200, { data: null, expired: true });
    return json(res, 200, { data: n || null });
}

async function postAccountProfile(req, res, url, data, actor) {
    // Cada intento ejecuta un hash de contraseña (bcrypt, ~100 ms de CPU, en
    // un worker aparte): sin cota, una sesión válida martilleando el
    // endpoint era un DoS de proceso barato.
    // La contraseña actual se exige SIEMPRE para cambiar identidad o
    // contraseña: una sesión viva —dispositivo prestado o pestaña abierta—
    // no basta para renombrar la cuenta.
    if (rejectRateLimited(res, passwordCheckLimiter, req.authUser.id, 5, 'verificaciones de contraseña por minuto')) return;
    if (typeof data.currentPassword !== 'string' || data.currentPassword.length > 128)
        return json(res, 400, { error: 'Contraseña actual requerida.' });
    if (!await verifyPassword(data.currentPassword, req.authUser.passwordHash, req.authUser.passwordSalt))
        return json(res, 403, { error: 'Contraseña incorrecta.' });
    if (typeof data.username === 'string' && data.username !== actor && !validUsername(data.username))
        return json(res, 400, { error: 'Usuario inválido.' });
    if (typeof data.password === 'string' && (data.password.length < 8 || data.password.length > 128))
        return json(res, 400, { error: 'Contraseña 8-128.' });
    /* bcrypt lleva la sal dentro del hash: la columna de sal queda vacía. */
    let nextPasswordSalt = '', nextPasswordHash = '';
    if (typeof data.password === 'string')
        nextPasswordHash = await hashPassword(data.password);
    if (typeof data.username === 'string' && data.username !== actor) {
        const existing = byName(data.username);
        if ((existing && existing.id !== req.authUser.id) || usernameTakenInDb(data.username, req.authUser.id))
            return json(res, 409, { error: 'Usuario ocupado.' });
    }
    if (nextPasswordHash) {
        req.authUser.passwordSalt = nextPasswordSalt;
        req.authUser.passwordHash = nextPasswordHash;
        /* Rotación del rid: TODOS los tokens de la cuenta dejan de validar
           (los de este navegador y cualquier copia en otro dispositivo) y los
           sockets se cortan. A continuación se emiten cookies nuevas con el
           checksum del rid ya rotado, así que quien cambió la clave sigue
           dentro. Aunque la rotación fallase, el hash nuevo descuadra por sí
           solo el checksum de los tokens anteriores. */
        rotateRid(req.authUser);
        for (const sk of [...req.authUser.sockets]) { try { sk.destroy(); } catch { } }
        createSession(req.authUser, req, res);
    }
    let renamedFrom = '';
    let renameSnapshot = null;
    try {
        if (typeof data.username === 'string' && data.username !== actor) {
            renamedFrom = actor;
            // Snapshot del estado previo para restaurar RAM y BD si
            // la mutación falla a medias (un rollback inverso
            // podría fallar y dejar ambos con nombres distintos).
            renameSnapshot = {
                username: actor,
                profile: profiles[actor],
                note: notesMap[actor],
                blocked: blockedSet.get(actor),
                calls: callFiles.get(actor)
            };
            propagateUsernameChange(actor, data.username); // ya persiste la cuenta
        } else {
            saveUserToDb(req.authUser);
        }
    } catch (error) {
        // Si la persistencia falla, se restaura el nombre anterior
        // en RAM y en la base desde el snapshot.
        if (renamedFrom && renameSnapshot) {
            try {
                const acc = req.authUser;
                const snap = renameSnapshot;
                usernameIndex.delete(acc.username);
                usernameIndex.set(snap.username, acc.id);
                delete profiles[acc.username];
                delete notesMap[acc.username];
                profiles[snap.username] = snap.profile || { username: snap.username, name: snap.username };
                if (snap.note) notesMap[snap.username] = snap.note;
                if (snap.blocked) { blockedSet.delete(acc.username); blockedSet.set(snap.username, snap.blocked); }
                if (snap.calls) { callFiles.delete(acc.username); callFiles.set(snap.username, snap.calls); }
                acc.username = snap.username;
                Stmt.updateUser.run(snap.username, acc.passwordHash || '', acc.passwordSalt || '',
                    ['all', 'request', 'nobody'].includes(acc.addPolicy) ? acc.addPolicy : 'request',
                    acc.lastSeen || null, acc.id);
            } catch (rollbackError) { console.error('[rename] rollback fallido:', rollbackError); }
        }
        console.error('[profile] No se pudo guardar el perfil:', error);
        return json(res, 409, { error: 'No se pudo guardar el perfil. Elige otro nombre de usuario.' });
    }
    /* v10: el checksum del token lleva el NOMBRE de la cuenta, así que un
       renombre lo descuadra y cerraría la sesión de quien renombra (y de
       todos sus dispositivos). Como en el cambio de contraseña: cookie
       nueva con el checksum del estado ya actualizado, para que quien lo
       hizo no salga disparado. (Las cookies de cuenta de OTROS navegadores
       quedan bloqueadas y pedirán contraseña al cambiarse a esta cuenta:
       cambio de identidad, revocación razonable.) */
    if (renamedFrom) createSession(req.authUser, req, res);
    broadcastUsers();
    return json(res, 200, { ok: true, user: { id: req.authUser.id, username: req.authUser.username } });
}

function postAccountChatSettings(req, res, url, data, actor) {
    /* Defensiva (BUG-011): si el perfil no está en RAM (purga o desincronía),
       profiles[actor].chatAppearance estallaba con TypeError → 500. */
    const profile = profiles[actor] || (profiles[actor] = { username: actor });
    const hasAppearance = Object.prototype.hasOwnProperty.call(data, 'settings');
    const hasKeepArchived = Object.prototype.hasOwnProperty.call(data, 'keepArchived');
    const hasAlwaysPush = Object.prototype.hasOwnProperty.call(data, 'alwaysPush');
    if (!hasAppearance && !hasKeepArchived && !hasAlwaysPush) return json(res, 400, { error: 'Ajustes inválidos.' });
    if (hasKeepArchived && typeof data.keepArchived !== 'boolean')
        return json(res, 400, { error: 'Ajuste inválido.' });
    if (hasAlwaysPush && typeof data.alwaysPush !== 'boolean')
        return json(res, 400, { error: 'Ajuste inválido.' });
    if (hasAppearance) {
        const appearance = normalizeChatAppearanceSettings(data.settings, profile.chatAppearance || {});
        if (!appearance) return json(res, 400, { error: 'Ajustes inválidos o foto de fondo no válida.' });
        profile.chatAppearance = appearance;
    }
    if (hasKeepArchived) profile.keepArchived = data.keepArchived;
    if (hasAlwaysPush) profile.alwaysPush = data.alwaysPush;
    try {
        saveChatSettings(req.authUser);
    } catch (error) {
        console.error('[appearance] No se pudo guardar el ajuste:', error);
        return json(res, 409, { error: 'No se pudieron guardar los ajustes.' });
    }
    return json(res, 200, { ok: true });
}

/* Empuja `keychange` a los contactos de la cuenta que acaba de regenerar su
   clave de cifrado. La columna `contact` guarda la ID del contacto (no el
   nombre): se resuelve contra la tabla de conectados y se avisa solo a los
   que están en línea. Solo un aviso: el cliente lo pinta como mensaje del
   sistema en la conversación. */
function notificarCambioDeClave(usuario) {
    for (const fila of Stmt.listContacts.iterate(usuario.id)) {
        const contacto = users.get(fila.contact);
        if (!contacto) continue; // sin conexión: nada que avisar
        push(contacto, { type: 'keychange', from: usuario.username, ts: Date.now() });
    }
}

async function postAccountRegenerateKey(req, res, url, data, actor) {
    // Regenerar la clave de cifrado de contenido del usuario. El contenido
    // se re-cifra con la clave nueva para no perder el historial, y
    // la clave de firma también se rehace.
    // EXIGE CONTRASEÑA: con solo la cookie de sesión, un XSS o una cookie
    // robada bastaban para dejar el historial de la víctima inaccesible. Es la
    // misma regla que borrar la cuenta o cambiar el nombre.
    // Tope propio: la regeneración re-cifra TODO el contenido de la cuenta
    // (BUG-012): compartía limiter con el perfil (10/min) y el mensaje
    // prometía 5.
    if (rejectRateLimited(res, keyRegenLimiter, req.authUser.id, 5, 'regeneraciones de clave por minuto')) return;
    if (typeof data.password !== 'string' || !data.password || data.password.length > 128)
        return json(res, 400, { error: 'Confirma tu contraseña para regenerar la clave.' });
    const account = accountByName(req.authUser.username);
    if (!account || !await verifyPassword(data.password, account.passwordHash, account.passwordSalt))
        return json(res, 401, { error: 'Contraseña incorrecta.' });
    let result;
    try {
        result = regenerateAuthKey(req.authUser.id);
    } catch (error) {
        console.error('[regenerate-key] Fallo al re-cifrar el contenido:', error);
        return json(res, 500, { error: 'No se pudo regenerar la clave. Inténtalo de nuevo.' });
    }
    /* Aviso a los contactos: el hilo sigue existiendo pero lo anterior ya no
       se lee con la clave vieja, así que cada cliente pinta un mensaje del
       sistema informativo («el código de seguridad cambió»). Es un aviso de
       sesión: no se guarda nada en sus filas ni en su conversación. A quien
       no esté conectado ahora no le queda pendiente: la información no
       cambia el contenido de los mensajes. */
    notificarCambioDeClave(req.authUser);
    return json(res, 200, { ok: true, keyId: result.keyId, reencrypted: result.reencrypted });
}

async function postAccountDelete(req, res, url, data, actor) {
    const who = req.authUser.username;
    const deletedId = req.authUser.id;
    if (!who) return json(res, 400, { error: 'Cuenta no valida.' });
    // Cada verificación ejecuta un hash de contraseña: mismo freno que el
    // resto de operaciones que exigen contraseña.
    if (rejectRateLimited(res, passwordCheckLimiter, req.authUser.id, 5, 'verificaciones de contraseña por minuto')) return;
    // Borrar la cuenta es IRREVERSIBLE (mensajes, grupos e
    // historiales compartidos): se exige la contraseña actual, de
    // modo que ni un XSS en la sesión de la víctima (ni una cookie
    // robada) basten para borrar su cuenta.
    if (typeof data.password !== 'string' || !data.password || data.password.length > 128)
        return json(res, 400, { error: 'Indica tu contraseña para confirmar.' });
    const account = accountByName(who);
    if (!account || !await verifyPassword(data.password, account.passwordHash, account.passwordSalt))
        return json(res, 401, { error: 'Contraseña incorrecta.' });
    // 1) Sesiones y cookies: la cuenta deja de estar disponible al instante.
    //    (No hace falta rotar la versión: al borrar la cuenta, los tokens ya
    //    no resuelven a ninguna cuenta válida.)
    for (const sk of [...req.authUser.sockets]) { try { sk.destroy(); } catch { } }
    clearSessionCookie(res, req);
    clearCookie(res, req, accountCookieName(deletedId));
    // 2) La pertenencia a grupos se resuelve en la transacción (removed).
    // 3) Borrado en cascada: una sola transacción, todo o nada. Se conserva
    //    la clave anterior para podar su sesión SOLO después del commit; si
    //    hay rollback, la cuenta y sus contadores siguen intactos.
    const deletedAuthKey = authKeys.authKeyRecord(deletedId);
    const removed = tx.deleteAccount(deletedId, who);
    authKeys.forgetAuthKey(deletedId, deletedAuthKey);
    pruneBlobHashes(removed.hashes || []);
    for (const gid of [...(removed.groupsRemoved || []), ...(removed.groupsTouched || [])]) { groupCache.delete(gid); invalidateGroupPubCache(gid); }
    // 4) Fuera de la RAM (usuarios, perfiles, resúmenes, colas…).
    purgeUserFromMemory(deletedId, who, removed.groupsRemoved || []);
    // 5) Grupos supervivientes: se releen de la base (miembros y
    //    administradores ya actualizados) y se avisa a cada miembro.
    for (const gid of removed.groupsTouched || []) {
        const g = readGroup(gid);
        if (!g) continue;
        const ultimo = lastGroupMessage(gid);
        for (const id2 of g.memberIds || []) {
            const summary = readGroupSummary(id2, gid);
            if (summary) writeGroupSummary(id2, gid, { gid, unread: summary.unread, last: groupLastEntry(ultimo, id2) || summary.last });
        }
        for (const member of g.members || []) pushName(member, { type: 'group', group: pub(g, byName(member)?.id || '') });
    }
    // 6) Los demás ven desaparecer la conversación y los contactos.
    for (const u of users.values()) {
        u.contacts.delete(deletedId);
        push(u, { type: 'chatDelete', peer: who });
    }
    broadcastUsers(); pushStories();
    return json(res, 200, { ok: true, deleted: who });
}

function postProfile(req, res, url, data, actor) {
    if (data.username !== actor) return json(res, 403, { error: 'Solo puedes editar tu propio perfil.' });
    // Escribir el perfil tiene los mismos límites que enviar
    // mensajes: sin cota, un nombre o una nota de varios MB se
    // guardarían en la base y se devolverían en cada visita.
    if (rejectRateLimited(res, profileLimiter, req.authUser.id, 10, 'guardados de perfil por minuto')) return;
    /* Guarda contra el doble cifrado: si el cliente nos devuelve un texto que
       YA viene cifrado (porque el servidor se lo pintó así), volverlo a
       cifrar destruiría el texto original para siempre. En ese caso se
       conserva el valor real que ya tenía el perfil.
       Se comprueba ANTES que los límites de longitud: el texto cifrado es
       más largo que el original, así que si se validara primero el servidor
       lo rechazaría con un 400 y el cliente no podría guardar su perfil. */
    const cifradoDeVuelta = (value, campo) => {
        if (typeof value !== 'string' || !value.startsWith('PCE')) return false;
        try {
            /* M1: name/note/desc llevan el contexto de su columna (PCE3A). Sin
               él, el valor ya cifrado no se reconocería como tal y el servidor
               lo volvería a cifrar, destruyendo el original. */
            const plain = decryptForUser(req.authUser.id, value, campo ? ctxProfile(req.authUser.id, campo) : null);
            return typeof plain === 'string' && plain.length > 0;
        } catch (error) { return false; }
    };
    const yaCifrado = {};
    for (const key of ['name', 'note', 'desc'])
        if (Object.prototype.hasOwnProperty.call(data, key) && cifradoDeVuelta(data[key], key)) yaCifrado[key] = true;
    if (!yaCifrado.desc && Object.prototype.hasOwnProperty.call(data, 'desc') &&
        (typeof data.desc !== 'string' || characterCount(data.desc, MESSAGE_LIMITS.profileDescriptionCharacters) > MESSAGE_LIMITS.profileDescriptionCharacters))
        return json(res, 400, { error: `La descripción admite hasta ${MESSAGE_LIMITS.profileDescriptionCharacters} caracteres.` });
    if (!yaCifrado.name && Object.prototype.hasOwnProperty.call(data, 'name') &&
        (typeof data.name !== 'string' || characterCount(data.name, 64) > 64))
        return json(res, 400, { error: 'El nombre admite hasta 64 caracteres.' });
    if (!yaCifrado.note && Object.prototype.hasOwnProperty.call(data, 'note') &&
        (typeof data.note !== 'string' || characterCount(data.note, 500) > 500))
        return json(res, 400, { error: 'La nota admite hasta 500 caracteres.' });
    if (Object.prototype.hasOwnProperty.call(data, 'avatar') && data.avatar !== '' && !validAvatar(data.avatar))
        return json(res, 400, { error: 'Avatar inválido: debe ser una imagen (data:image/... o el SVG propio).' });
    // La apariencia del chat se normaliza igual que en la pantalla
    // de ajustes: se descarta lo que no pase la validación de la
    // aplicación.
    let appearance = null;
    if (Object.prototype.hasOwnProperty.call(data, 'chatAppearance')) {
        const prevAppearance = (profiles[data.username] || {}).chatAppearance || {};
        appearance = normalizeChatAppearanceSettings(data.chatAppearance, prevAppearance);
        if (!appearance) return json(res, 400, { error: 'Apariencia inválida.' });
    }
    const privacyInput = data.privacy && typeof data.privacy === 'object' ? { ...data.privacy } : null;
    if (privacyInput && Object.prototype.hasOwnProperty.call(privacyInput, 'agregarme')) {
        const mode = privacyInput.agregarme && privacyInput.agregarme.mode;
        if (!['all', 'request', 'nobody'].includes(mode)) return json(res, 400, { error: 'Opción inválida.' });
        req.authUser.addPolicy = mode;
        delete privacyInput.agregarme;
    }
    /* Tope de listas: con millones de entradas (cuerpo de 32 MB) cada
       comprobación de permiso pasaba a ser O(n) para siempre y el guardado
       escribía una fila por entrada. */
    if (privacyInput) {
        for (const rule of Object.values(privacyInput)) {
            if (rule && Array.isArray(rule.users) && rule.users.length > 500)
                return json(res, 400, { error: 'Demasiados usuarios en una regla de privacidad (máximo 500).' });
        }
    }
    const prev = profiles[data.username] || {};
    // Solo se guardan los campos conocidos: el resto de lo que
    // envíe el cliente (id, rol, políticas internas…) se ignora.
    const patch = {};
    for (const key of ['name', 'note', 'desc', 'avatar', 'chatAppearance'])
        if (Object.prototype.hasOwnProperty.call(data, key)) patch[key] = data[key];
    /* Guarda contra el doble cifrado: si el cliente nos devuelve un texto que
       YA viene cifrado (porque el servidor se lo pintó así), volverlo a
       cifrar destruiría el texto original para siempre. En ese caso se
       conserva el valor real que ya tenía el perfil. */
    for (const key of ['name', 'note', 'desc']) {
        if (yaCifrado[key]) {
            console.error(`[perfil] Se ignoró ${key}: el cliente devolvió texto cifrado.`);
            delete patch[key];
        }
    }
    if (appearance) patch.chatAppearance = appearance;
    if (privacyInput) patch.privacy = privacyInput;
    // avatar: "" QUITA la foto del perfil (vuelve al identicon); antes se
    // interpretaba como "no tocar" y el avatar era imposible de borrar (BUG-009).

    profiles[data.username] = { ...prev, ...patch };
    if (data.privacy) {
        profiles[data.username].privacy = normPriv(data.privacy);
        privacyCacheBust(profiles[data.username]);
        /* El payload de cada grupo cachea los alias públicos por visor: al
           cambiar quién ve el @usuario, esa copia queda obsoleta y seguiría
           mostrando (o sustituyendo) el nombre anterior. */
        for (const row of Stmt.listUserGroups.all(req.authUser.id)) invalidateGroupPubCache(row.gid);
    }
    if (typeof patch.note === 'string') {
        if (patch.note.trim() === '') profiles[data.username].noteTs = 0;
        else if (patch.note !== prev.note) profiles[data.username].noteTs = Date.now();
        else if (!prev.noteTs) profiles[data.username].noteTs = Date.now();
        // Una sola fuente de verdad: la nota se guarda también en
        // notesMap para que el perfil y /notes no se desincronicen.
        notesMap[data.username] = {
            ...(notesMap[data.username] || {}),
            text: patch.note,
            bg: (notesMap[data.username] && notesMap[data.username].bg) || '',
            ts: profiles[data.username].noteTs || Date.now()
        };
    }
    saveUserToDb(req.authUser);
    for (const u of users.values()) push(u, { type: 'profile', username: publicName(data.username, u.username) });
    return json(res, 200, { ok: true });
}

function postNotes(req, res, url, data, actor) {
    // La nota es siempre la de la propia cuenta (nunca la de otro).
    const account = req.authUser;
    if (data.data === undefined || data.data === null || data.data === '') {
        delete notesMap[account.username];
        const p = profiles[account.username];
        if (p) { p.note = ''; p.noteTs = 0; }
    } else {
        if (typeof data.data !== 'object' || Array.isArray(data.data))
            return json(res, 400, { error: 'Nota inválida.' });
        const note = { ...data.data, ts: Date.now() };
        if (typeof note.text === 'string') note.text = note.text.slice(0, 500);
        // Mismo color CSS que en /story: `url(...)` o algo más raro dentro de
        // bg se interpola en un style del cliente; el fondo es hexadecimal.
        if (note.bg !== undefined && note.bg !== '' && (typeof note.bg !== 'string' || !/^#[0-9a-f]{6}$/i.test(note.bg)))
            return json(res, 400, { error: 'Color inválido.' });
        if (JSON.stringify(note).length > 4096)
            return json(res, 400, { error: 'Nota demasiado grande.' });
        notesMap[account.username] = note;
        // El perfil y la nota son la misma fuente de verdad.
        const p = profiles[account.username];
        if (p) { p.note = typeof note.text === 'string' ? note.text : (p.note || ''); p.noteTs = note.ts; }
    }
    saveUserToDb(account);
    return json(res, 200, { ok: true });
}

/* ---- Miniatura pública de la foto, para el icono de las push ----
   La foto real viaja cifrada E2E: el servidor no puede generar miniaturas.
   El cliente sube aparte un recorte de 128px EN CLARO (datos pequeños, con
   sesión) y el servidor lo expone sin autenticación en una URL con token
   no adivinable: el servicio de push la descarga sin cookies y sin token
   no hay forma de enumerar ni adivinar las fotos. El token ROTA en cada
   subida (y el borrado quita la fila), así que las copias cacheadas de la
   foto anterior mueren solas. */
const PUSH_AVATAR_TOPE = 32_000; // data URL en claro (≈ 24 KB de imagen)
const PUSH_AVATAR_RE = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/;

function postPushAvatar(req, res, url, data, actor) {
    if (data.username !== actor) return json(res, 403, { error: 'Solo puedes editar tu propio perfil.' });
    if (rejectRateLimited(res, profileLimiter, req.authUser.id, 10, 'guardados de perfil por minuto')) return;
    const valor = typeof data.data === 'string' ? data.data : '';
    if (valor === '') {
        // Sin foto (o foto retirada): la fila muere y la URL anterior da 404.
        Stmt.deletePushAvatar.run(req.authUser.id);
        return json(res, 200, { ok: true });
    }
    const match = PUSH_AVATAR_RE.exec(valor);
    const bytes = match ? Buffer.from(match[2], 'base64') : null;
    if (!match || !bytes.length || valor.length > PUSH_AVATAR_TOPE || bytes.length > PUSH_AVATAR_TOPE)
        return json(res, 400, { error: 'Miniatura no válida (se admite un recorte JPEG/PNG/WebP pequeño en claro).' });
    const mime = match[1] === 'jpg' ? 'image/jpeg' : 'image/' + match[1];
    const token = crypto.randomBytes(24).toString('base64url');
    Stmt.upsertPushAvatar.run(req.authUser.id, token, mime, bytes, Date.now());
    return json(res, 200, { ok: true, url: '/avatar/push/t/' + token + '.jpg' });
}


module.exports = {
    getAccountChatSettings,
    getProfile,
    getNotes,
    postAccountProfile,
    postAccountChatSettings,
    postAccountRegenerateKey,
    postAccountDelete,
    postProfile,
    postPushAvatar,
    postNotes,
};
