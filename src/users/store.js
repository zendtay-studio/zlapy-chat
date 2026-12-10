/**
 * Almacén de cuentas.
 *
 * Mantiene las cuentas en RAM y las persiste en SQLite: perfil, contactos,
 * stickers, grupos vistos, silencios, privacidad, apariencia y ajustes.
 * También hidrata una cuenta al vuelo y regenera la clave de cifrado
 * re-cifrando con ella todo el contenido del usuario.
 */
'use strict';

const mtproto = require('../crypto/mtproto.js');

const { prepareStoredMessage } = require('../chat/messages.js');
const { CONFIG } = require('../config.js');
const { authKeyRecord, authKeys, decryptAtRest, decryptForUser, encryptAtRest, encryptForUser, messageContextBytes, messageCrypto } = require('../crypto/setup.js');
const { decField, encField } = require('../crypto/field-crypto.js');
const { db } = require('../db/database.js');
const { SCHEMA_VERSION } = require('../db/schema.js');
const { Stmt } = require('../db/statements.js');
const { pruneBlobHashes, tx } = require('../db/transactions.js');
const { invalidateBlobQuota } = require('../chat/media.js');
const { messageRateLimiter } = require('../http/rate-limit.js');
const { readImage, storeImage } = require('../profile/images.js');
const { push } = require('../realtime/notify.js');
const { blockedSet, callFiles, chatPageCache, groupCache, notesMap, pendingOffers, profiles, pushSubs, stories, usernameIndex, users, setStories } = require('../state.js');
const { generateRid } = require('../auth/rid.js');
const { byId, byName, mutedChatPeers, parseJsonSafe } = require('./helpers.js');
const { aadAuthKey, ctxCall, ctxGroupSummary, ctxProfile, ctxPushSub, ctxStory, ctxSummary, ctxUserKey, ctxUserNote } = require('../crypto/aad.js');

const LOCAL_STICKER_RE = /^\/stickers\/blob\/([a-f0-9]{64})$/i;
/* Prefijo del sobre de contenido con contexto (PCE3 + AAD): lo emite
   encryptForUser cuando se pasa contexto y lo exige al descifrar. */
const PCE3A_PREFIX = 'PCE3A:';

function persistStickers(user) {
    const stickers = (Array.isArray(user.stickers) ? user.stickers : []).slice(-30);
    const stickerHashes = new Set(stickers.map(sticker => {
        const match = typeof sticker === 'string' ? sticker.match(LOCAL_STICKER_RE) : null;
        if (!match) return '';
        const hash = match[1].toLowerCase();
        return Stmt.getPublicSticker.get(hash) || Stmt.isDefaultStickerHash.get(hash) ? '' : hash;
    }).filter(Boolean));

    Stmt.deleteStickers.run(user.id);
    stickers.forEach((sticker, index) => {
        if (typeof sticker === 'string')
            Stmt.insertSticker.run(user.id, index, encField('user_stickers.sticker', sticker));
    });
    // Esta tabla conserva la propiedad del blob, no solo el favorito. Quitar
    // una cara de Favoritos no debe romper mensajes ni caras guardadas.
    for (const hash of stickerHashes) Stmt.insertUserStickerBlob.run(user.id, hash);

    invalidateBlobQuota(user.id);
}

function hydrateUserFromDb(acc) {
    // Revocación de sesiones (v10): el rid y las marcas de tiempo con las que
    // se validan los tokens (checksum + iat). Sin rid la cuenta no acepta
    // ningún token: se crea al vuelo si falta (cuenta anterior a la migración
    // cuya fila no se llegó a escribir).
    const ridRow = Stmt.getRid.get(acc.id);
    if (ridRow) {
        acc.rid = ridRow.rid;
        acc.passwordChangedAt = ridRow.password_changed_at || 0;
        acc.loggedOutAt = ridRow.logged_out_at || 0;
    } else if (!acc.rid) {
        acc.rid = generateRid(acc.id);
        acc.passwordChangedAt = 0;
        acc.loggedOutAt = 0;
        Stmt.upsertRid.run(acc.id, acc.rid, 0, 0);
    }
    // Perfil público (reutiliza la entrada existente y la refresca)
    const row = Stmt.getProfile.get(acc.id);
    // Los campos de texto del perfil (nombre, bio y nota) se guardan cifrados
    // en reposo con la CLAVE DEL USUARIO (PCE3); los datos anteriores usan la
    // llave maestra (PCE1/PCE1v2). decryptForUser entiende los dos formatos.
    // Ojo: con decryptAtRest (que sólo descifra sobres del cifrado en
    // reposo) un PCE3 se devolvía TAL CUAL, así que al reiniciar el
    // servidor el perfil se pintaba con el texto cifrado en crudo
    // ("PCE3:...") en lugar del nombre real.
    // M1: cada columna de texto lleva SU contexto: el nombre del perfil no se
    // puede abrir como descripción ni la nota del perfil como la de estado.
    const dec = (value, field) => {
        if (typeof value !== 'string' || value === '') return '';
        const out = decryptForUser(acc.id, value, field ? ctxProfile(acc.id, field) : null);
        return typeof out === 'string' ? out : '';
    };
    const profile = profiles[acc.username] || {
        username: acc.username,
        name: (row && dec(row.display_name, 'name')) || acc.username,
        avatar: (row && readImage(row.avatar_ref)) || '',
        desc: (row && dec(row.bio, 'desc')) || '',
        note: (row && dec(row.note, 'note')) || '',
        noteTs: (row && row.note_ts) || 0
    };
    if (row) {
        profile.name = dec(row.display_name, 'name') || profile.name;
        profile.avatar = readImage(row.avatar_ref) || '';
        profile.desc = dec(row.bio, 'desc') || '';
        profile.note = dec(row.note, 'note') || '';
        profile.noteTs = row.note_ts || 0;
    }
    profiles[acc.username] = profile;

    // Contactos: se cargan de la base porque la lista no debe depender solo
    // de la RAM (la privacidad por defecto "solo contactos" denegaría los DMs
    // en silencio si la lista llegara vacía).
    acc.contacts = new Set(Stmt.listContacts.all(acc.id).map(r => r.contact));

    // Stickers favoritos
    acc.stickers = Stmt.listStickers.all(acc.id)
        .map(r => decField('user_stickers.sticker', r.sticker))
        .filter(Boolean)
        .slice(-30);

    // Grupos vistos
    const seen = {};
    for (const r of Stmt.listGroupSeen.all(acc.id)) seen[r.gid] = r.ts;
    acc.groupSeen = seen;

    // Clave del dispositivo (cifrada en reposo, atada a su cuenta)
    try {
        const keyRow = Stmt.getKey.get(acc.id);
        if (keyRow && keyRow.key_cipher) {
            const key = JSON.parse(decryptForUser(acc.id, keyRow.key_cipher, ctxUserKey(acc.id)) || 'null');
            if (key && typeof key === 'object') acc.publicKey = key;
        }
    } catch { }

    // Nota personal (la de "estados": texto + fondo), con su contexto
    const noteRow = Stmt.getUserNote.get(acc.id);
    if (noteRow && noteRow.data) {
        const data = parseJsonSafe(decryptForUser(acc.id, noteRow.data, ctxUserNote(acc.id)) || '');
        if (data && typeof data === 'object') {
            const note = { ...data, ts: noteRow.ts || data.ts || 0 };
            notesMap[acc.username] = note;
            if (typeof note.text === 'string' && note.text) {
                profile.note = note.text;
                profile.noteTs = note.ts || profile.noteTs;
            }
        }
    }

    // Privacidad por función
    const privacyRows = Stmt.listPrivacy.all(acc.id);
    if (privacyRows.length) {
        const lists = Stmt.listPrivacyUsers.all(acc.id);
        const privacy = {};
        for (const r of privacyRows) {
            const names = lists
                .filter(entry => entry.feature === r.feature)
                .map(entry => (entry.target_id && byId(entry.target_id)?.username)
                    || decField('user_privacy_users.target_name', entry.target_name))
                .filter(Boolean);
            privacy[r.feature] = { mode: r.mode, users: names };
        }
        profile.privacy = privacy;
    }

    // Apariencia del chat
    const chat = Stmt.getChatSettings.get(acc.id);
    if (chat) {
        profile.keepArchived = !!chat.keep_archived;
        profile.alwaysPush = !!chat.always_push;
        const wallpaper = readImage(chat.wallpaper_ref);
        /* Una fila puede existir solo por el ajuste de archivados (sin
           apariencia guardada todavía): en ese caso no se inventa una
           apariencia por defecto que pise la copia local/heredada. */
        if (chat.wall || chat.sender || chat.receiver || chat.accent || wallpaper) {
            profile.chatAppearance = {
                wall: decField('user_chat_settings.wall', chat.wall) || '',
                opacity: chat.opacity, blur: chat.blur,
                sender: decField('user_chat_settings.sender', chat.sender) || '',
                receiver: decField('user_chat_settings.receiver', chat.receiver) || '',
                senderText: decField('user_chat_settings.sender_text', chat.sender_text) || '',
                receiverText: decField('user_chat_settings.receiver_text', chat.receiver_text) || '',
                accent: decField('user_chat_settings.accent', chat.accent) || '',
                fontSize: chat.font_size, autoText: !!chat.auto_text, image: wallpaper
            };
        }
    }

    // Chats silenciados
    profile.mutedChatPeers = Stmt.listMutedPeers.all(acc.id)
        .map(r => (r.peer_id && byId(r.peer_id)?.username) || decField('user_muted_peers.peer_name', r.peer_name))
        .filter(Boolean);

    // Bloqueados
    const set = new Set();
    for (const r of Stmt.listBlocked.all(acc.id)) {
        const target = users.get(r.target);
        if (target) set.add(target.username);
    }
    blockedSet.set(acc.username, set);
    profile.blocked = [...set];
}

// Carga inicial desde SQLite
function loadFromDb() {
    // Require perezoso: evita un ciclo entre modulos.
    const { readGroup } = require('../groups/store.js');
    // Cuentas: cada fila trae id, username, hash, salt y política…
    for (const row of Stmt.listAllUsers.all()) {
        try {
            const acc = userFromRow(row);
            users.set(acc.id, acc);
            usernameIndex.set(acc.username, acc.id);
        } catch (e) { console.error('[load] user', row.id, e.message); }
    }
    // TODO: hidratar todo lo que pertenece a cada cuenta en una sola pasada
    // (contactos incluidos: ver hydrateUserFromDb).
    for (const acc of users.values()) {
        try { hydrateUserFromDb(acc); }
        catch (e) { console.error('[load] hydrate', acc.username, e.message); }
    }
    // Sesiones: no hay tabla (v9/v10). Los tokens van firmados en las cookies
    // y se validan con el checksum de `src/auth/rid.js` contra el rid de
    // `user_rid`, que hidrata `hydrateUserFromDb` cuenta por cuenta.
    const now = Date.now();
    // Push
    for (const row of Stmt.listPushSubs.all()) {
        if (!pushSubs.has(row.user_id)) pushSubs.set(row.user_id, []);
        try { const sub = parseJsonSafe(decryptForUser(row.user_id, row.data, ctxPushSub(row.user_id)) || ''); if (sub) pushSubs.get(row.user_id).push(sub); } catch { }
    }
    // Llamadas (en RAM, son pocas)
    for (const acc of users.values()) {
        const list = [];
        for (const row of Stmt.listCalls.all(acc.id, 100)) {
            try { const call = parseJsonSafe(decryptForUser(acc.id, row.data, ctxCall(acc.id, row.id)) || ''); if (call) list.push(call); } catch { }
        }
        callFiles.set(acc.username, list.reverse());
    }
    // Historias en RAM (solo las vivas)
    const cutoff = now - CONFIG.storyTtlMs;
    for (const row of Stmt.listLiveStories.all(cutoff)) {
        try {
            const s = JSON.parse(decryptForUser(row.from_id, row.data, ctxStory(row.from_id, row.ts)) || 'null');
            const owner = users.get(row.from_id);
            if (s && owner) { s.ts = row.ts; s.from = owner.username; s.hash = row.hash || ''; stories.push(s); }
        } catch { }
    }
    // Grupos
    for (const gRow of db.prepare('SELECT id FROM groups').all()) {
        readGroup(gRow.id);
    }
    console.log(`[load] esquema v${SCHEMA_VERSION}: ${users.size} usuarios, ${groupCache.size} grupos, ${stories.length} historias`);
}

// Regeneracion de la auth_key de cifrado de contenido.
// El enfoque "en la nube" de telegram regenera la clave perdiendo los
// mensajes viejos (solo queda la copia del otro extremo). Aqui, para no
// perder el historial, el contenido del usuario se RE-CIFRA con la clave
// nueva y solo despues se sustituye la anterior.
function regenerateAuthKey(userId) {
    /* La transacción y la caché comparten el mismo resultado: la clave vieja
       solo se olvida DESPUÉS del commit. Si algo falla, SQLite y la caché
       vuelven a la clave anterior y se poda cualquier contador de la nueva. */
    const previous = authKeyRecord(userId);
    const newKey = mtproto.generateAuthKey();
    let result;
    try {
        result = db.transaction(() => regenerateAuthKeyInner(userId, previous, newKey))();
    } catch (error) {
        // Este catch es SOLO para rollback de la transacción. La limpieza de la
        // clave nueva es best-effort y no puede enmascarar el error original.
        if (previous) authKeys.cacheAuthKey(userId, previous);
        else authKeys.authKeyCache.delete(userId);
        mtproto.forgetSession(newKey);
        messageCrypto.forgetSigningKey(userId);
        throw error;
    }
    // Después del commit jamás se restaura previous: SQLite y RAM conservan la
    // nueva aunque la poda del volcado falle.
    if (previous) mtproto.forgetSession(previous.key);
    return result;
}

function regenerateAuthKeyInner(userId, oldRec, newKey) {
    const newKeyId = mtproto.authKeyId(newKey);
    const now = Date.now();
    let reencrypted = 0;

    // La clave nueva se instala ANTES de re-cifrar: asi las firmas se rehacen
    // con la clave nueva (si se re-cifrara antes, los mensajes quedarian
    // firmados con la clave vieja y dejarian de verificarse).
    // UPSERT: una reparación pudo eliminar la fila ilegible. UPDATE a secas
    // dejaría una clave solo en RAM que dejaría de existir al reiniciar.
    Stmt.upsertAuthKey.run(userId, encryptAtRest(newKey.toString('hex'), aadAuthKey(userId)), newKeyId, now, now);
    // Las firmas y lecturas durante la rotación usan la nueva clave; la sesión
    // de la anterior sigue disponible hasta que el wrapper confirme el commit.
    authKeys.cacheAuthKey(userId, { key: newKey, keyId: newKeyId });
    messageCrypto.forgetSigningKey(userId);

    /* M1: el re-cifrado conserva (y añade) el contexto de cada pieza, así que
       `encryptWithNew` emite PCE3A y `decryptWithOld` abre los dos formatos.
       Una tabla sin contexto seguiría funcionando igual (compatibilidad). */
    const encryptWithNew = (plain, context = null) => {
        if (typeof plain !== 'string' || plain === '') return plain;
        const blob = mtproto.encrypt(newKey, plain, context).blob;
        return context ? PCE3A_PREFIX + blob.slice('PCE3:'.length) : blob;
    };
    /* Descifra con la clave ANTERIOR. El upsert ya instaló la nueva,
       así que `decryptForUser` solo conocería la nueva: las tablas que la
       usaran quedarían cifradas con la clave vieja PARA SIEMPRE. Ese fue el
       fallo que dejaba los resúmenes (y notas, perfil, llamadas, push e
       historias) ilegibles tras regenerar la clave: sin vista previa en la
       lista y el chat al fondo. Los mensajes ya se descifraban con `oldRec`
       a mano. */
    const decryptWithOld = (blob, context = null) => {
        if (typeof blob !== 'string' || blob === '') return blob === '' ? '' : blob;
        if (blob.startsWith(PCE3A_PREFIX)) {
            if (!oldRec || !context) return null;
            const out = mtproto.decrypt(oldRec.key, 'PCE3:' + blob.slice(PCE3A_PREFIX.length), context);
            return out ? out.body.toString('utf8') : null;
        }
        if (blob.startsWith('PCE3:')) {
            if (!oldRec) return null;
            const sinContexto = mtproto.decrypt(oldRec.key, blob);
            if (sinContexto) return sinContexto.body.toString('utf8');
            if (!context) return null;
            const conContexto = mtproto.decrypt(oldRec.key, blob, context);
            return conContexto ? conContexto.body.toString('utf8') : null;
        }
        return decryptAtRest(blob);
    };

    // 1) Mensajes del usuario: se descifran con la clave previa y se
    //    re-cifran con la nueva.
    const messages = db.prepare(`SELECT id, chat, ts, from_id, to_id, kind, data, hash, once, edited,
        crypto_version, crypto_group_id FROM messages WHERE from_id = ?`).all(userId);
    for (const row of messages) {
        if (!oldRec) continue;
        let plain = null;
        if (typeof row.data === 'string' && row.data.startsWith('PCE3:')) {
            const out = mtproto.decrypt(oldRec.key, row.data, messageContextBytes(row));
            if (!out) continue;
            plain = out.body.toString('utf8');
        } else continue; // solo existe un formato (PCE3)
        if (plain === null) continue;
        let body;
        try { body = JSON.parse(plain); } catch { continue; }
        const msg = {
            id: row.id, fromId: row.from_id, toId: row.to_id || '', kind: row.kind, ts: row.ts,
            name: body.name || '', mime: body.mime || '', caption: body.caption || '',
            data: body.data || '', gallery: body.gallery || [], reply: body.reply || null,
            status: body.status || 'sent', enc: body.enc || '', mentions: body.mentions || [],
            mentionLabels: body.mentionLabels || {}, invite: body.invite || null, readAt: body.readAt || 0,
            hash: row.hash || '', once: !!row.once, edited: !!row.edited
        };
        const stored = prepareStoredMessage(msg, row.chat, row.crypto_group_id);
        Stmt.updateMessage.run(msg.kind, stored.data, msg.hash || null, msg.once ? 1 : 0,
            msg.edited ? 1 : 0, stored.cryptoVersion, stored.cryptoGroupId,
            stored.signature, stored.signingPublicKey, msg.id);
        reencrypted++;
    }

    // 2) El resto de contenido del usuario (cada fila con SU contexto, M1).
    for (const row of db.prepare('SELECT owner, peer, unread, last_data FROM summaries WHERE owner = ?').all(userId)) {
        const contexto = ctxSummary(row.owner, row.peer);
        const plain = decryptWithOld(row.last_data, contexto);
        if (plain === null) continue;
        Stmt.upsertSummary.run(row.owner, row.peer, row.unread, encryptWithNew(plain, contexto));
        reencrypted++;
    }
    for (const row of db.prepare('SELECT owner, gid, unread, last_data FROM group_summaries WHERE owner = ?').all(userId)) {
        const contexto = ctxGroupSummary(row.owner, row.gid);
        const plain = decryptWithOld(row.last_data, contexto);
        if (plain === null) continue;
        Stmt.upsertGroupSummary.run(row.owner, row.gid, row.unread, encryptWithNew(plain, contexto));
        reencrypted++;
    }
    for (const row of db.prepare('SELECT user_id, data FROM user_notes WHERE user_id = ?').all(userId)) {
        const contexto = ctxUserNote(row.user_id);
        const plain = decryptWithOld(row.data, contexto);
        if (plain === null) continue;
        db.prepare('UPDATE user_notes SET data = ? WHERE user_id = ?').run(encryptWithNew(plain, contexto), userId);
        reencrypted++;
    }
    for (const row of db.prepare('SELECT user_id, display_name, bio, note FROM user_profiles WHERE user_id = ?').all(userId)) {
        const ctxName = ctxProfile(row.user_id, 'name'), ctxBio = ctxProfile(row.user_id, 'desc'), ctxNote = ctxProfile(row.user_id, 'note');
        const name = decryptWithOld(row.display_name, ctxName);
        const bio = decryptWithOld(row.bio, ctxBio);
        const note = decryptWithOld(row.note, ctxNote);
        if (name === null || bio === null || note === null) continue;
        db.prepare('UPDATE user_profiles SET display_name = ?, bio = ?, note = ? WHERE user_id = ?')
            .run(encryptWithNew(name, ctxName), encryptWithNew(bio, ctxBio), encryptWithNew(note, ctxNote), userId);
        reencrypted++;
    }
    for (const row of db.prepare('SELECT id, owner, peer, ts, data FROM calls WHERE owner = ?').all(userId)) {
        const contexto = ctxCall(row.owner, row.id);
        const plain = decryptWithOld(row.data, contexto);
        if (plain === null) continue;
        db.prepare('UPDATE calls SET data = ? WHERE id = ? AND owner = ?').run(encryptWithNew(plain, contexto), row.id, userId);
        reencrypted++;
    }
    for (const row of db.prepare('SELECT user_id, endpoint, data FROM push_subs WHERE user_id = ?').all(userId)) {
        const contexto = ctxPushSub(row.user_id);
        const plain = decryptWithOld(row.data, contexto);
        if (plain === null) continue;
        db.prepare('UPDATE push_subs SET data = ? WHERE user_id = ? AND endpoint = ?').run(encryptWithNew(plain, contexto), userId, row.endpoint);
        reencrypted++;
    }
    for (const row of db.prepare('SELECT from_id, ts, data FROM stories WHERE from_id = ?').all(userId)) {
        const contexto = ctxStory(row.from_id, row.ts);
        const plain = decryptWithOld(row.data, contexto);
        if (plain === null) continue;
        db.prepare('UPDATE stories SET data = ? WHERE from_id = ? AND ts = ?').run(encryptWithNew(plain, contexto), userId, row.ts);
        reencrypted++;
    }
    /* La clave del dispositivo (user_keys) con su propio contexto. */
    for (const row of db.prepare('SELECT user_id, key_cipher FROM user_keys WHERE user_id = ?').all(userId)) {
        const contexto = ctxUserKey(row.user_id);
        const plain = decryptWithOld(row.key_cipher, contexto);
        if (plain === null) continue;
        db.prepare('UPDATE user_keys SET key_cipher = ? WHERE user_id = ?').run(encryptWithNew(plain, contexto), userId);
        reencrypted++;
    }

    return { keyId: newKeyId, reencrypted };
}



/* Construye el objeto de cuenta en RAM a partir de una fila de `users`. */
function userFromRow(row) {
    return {
        id: row.id,
        username: row.username,
        passwordHash: row.password_hash,
        passwordSalt: row.password_salt,
        publicKey: null,
        groupSeen: {},
        stickers: [],
        contacts: new Set(),
        addPolicy: ['all', 'request', 'nobody'].includes(row.add_policy) ? row.add_policy : 'request',
        rid: '', passwordChangedAt: 0, loggedOutAt: 0,
        createdAt: row.created_at || 0,
        sockets: new Set(), online: false, lastSeen: row.last_seen || null
    };
}

/* Recupera una cuenta que existe en la base pero no estaba en RAM (por ejemplo
   tras un borrado a medias o si el proceso quedó desincronizado). La deja
   HIDRATADA COMPLETA, igual que en el arranque: un guardado posterior
   sobrescribiría en la base la privacidad y los silenciados si faltaran. */
function loadUserFromRow(row) {
    const acc = userFromRow(row);
    users.set(acc.id, acc);
    usernameIndex.set(acc.username, acc.id);
    hydrateUserFromDb(acc);
    return acc;
}

/* Busca una cuenta por nombre con la base como fuente de verdad y repara la
   caché en RAM si estaba sucia (esto es lo que permite borrar una cuenta y
   volver a registrarla con el mismo nombre sin reiniciar el servidor). */
function accountByName(name) {
    if (typeof name !== 'string' || !name) return undefined;
    const clean = name.trim().toLowerCase();
    const row = Stmt.getUserByName.get(clean);
    if (!row) {
        // Nombre libre: si el índice en RAM apuntaba a algo, está obsoleto.
        usernameIndex.delete(clean);
        return undefined;
    }
    let acc = users.get(row.id);
    if (!acc) acc = loadUserFromRow(row);
    if (usernameIndex.get(clean) !== row.id) {
        usernameIndex.delete(clean);
        usernameIndex.set(clean, row.id);
    }
    return acc;
}

/* Elimina de la RAM todo rastro de una cuenta (usada al borrar y al reparar).
   `removedGroups` son los grupos que desaparecieron con la cuenta: sus claves
   'group:<gid>' también se quitan de los silenciados de los demás. */
function purgeUserFromMemory(id, username, removedGroups = []) {
    // La auth_key y sus contadores MTProto no sobreviven a la cuenta en RAM.
    authKeys.forgetAuthKey(id);
    /* La semilla de firma derivada también se olvida: sin esto sobrevive en
       la caché FIFO aunque la cuenta ya no exista. */
    try { messageCrypto.forgetSigningKey(id); } catch { }
    const acc = users.get(id);
    if (acc) for (const s of [...(acc.sockets || [])]) { try { s.destroy(); } catch { } }
    users.delete(id);
    if (usernameIndex.get(username) === id) usernameIndex.delete(username);
    for (const [name, uuid] of [...usernameIndex]) if (uuid === id) usernameIndex.delete(name);
    delete profiles[username];
    delete notesMap[username];
    blockedSet.delete(username);
    callFiles.delete(username);
    pushSubs.delete(id);
    messageRateLimiter.delete(id);
    setStories(stories.filter(s => s.from !== username && s.fromId !== id));
    /* Las cachés con contenido descifrado de la cuenta se vacían: la de
       páginas de chat ajustando su contador de bytes (no con un delete seco)
       y la de previews de resumen, que no tiene TTL. */
    try {
        const { invalidateChatPage } = require('../chat/messages.js');
        for (const pk of [...chatPageCache.keys()]) if (pk.includes(id)) invalidateChatPage(pk);
    } catch { }
    try { require('../chat/summaries.js').clearSummaryCache(); } catch { }
    for (const [key, o] of pendingOffers) if (o.to === username || o.from === username || o.toId === id || o.fromId === id) pendingOffers.delete(key);
    const usernameKey = String(username || '').trim().toLowerCase();
    const sameUsername = value => typeof value === 'string' && value.trim().toLowerCase() === usernameKey;
    const removedGroupKeys = new Set((Array.isArray(removedGroups) ? removedGroups : []).map(gid => 'group:' + gid));
    // Quitar al usuario de los contactos/bloqueos/silencios/privacidad de los
    // demás (en RAM). Sin esto, el siguiente guardado de perfil resucitaría en
    // la base filas que la transacción de borrado acababa de limpiar.
    for (const other of users.values()) {
        other.contacts.delete(id);
        const set = blockedSet.get(other.username);
        if (set && set.delete(username)) profiles[other.username] && (profiles[other.username].blocked = [...set]);
        const profile = profiles[other.username];
        if (!profile) continue;
        if (Array.isArray(profile.mutedChatPeers)) {
            const next = profile.mutedChatPeers.filter(peer => !sameUsername(peer) && !removedGroupKeys.has(peer));
            if (next.length !== profile.mutedChatPeers.length) profile.mutedChatPeers = next;
        }
        if (profile.privacy && typeof profile.privacy === 'object') {
            for (const rule of Object.values(profile.privacy)) {
                if (!rule || !Array.isArray(rule.users)) continue;
                const next = rule.users.filter(name => !sameUsername(name));
                if (next.length !== rule.users.length) rule.users = next;
            }
        }
    }
    // El historial de llamadas de los demás también vive en caché: la base ya
    // borró las filas del par, pero sin esto seguirían en /calls hasta reiniciar.
    for (const [owner, list] of [...callFiles]) {
        if (!Array.isArray(list)) continue;
        const next = list.filter(call => !call || !sameUsername(call.peer));
        if (next.length !== list.length) callFiles.set(owner, next);
    }
}

// Users — persistencia
function writeUserRows(user) {
    const profile = profiles[user.username] || {};
    const note = notesMap[user.username] || null;
    const exists = Stmt.getUserById.get(user.id);
    if (exists) Stmt.updateUser.run(
        user.username, user.passwordHash || '', user.passwordSalt || '',
        ['all', 'request', 'nobody'].includes(user.addPolicy) ? user.addPolicy : 'request',
        user.lastSeen || null, user.id
    );
    else Stmt.insertUser.run(
        user.id, user.username, user.passwordHash || '', user.passwordSalt || '',
        ['all', 'request', 'nobody'].includes(user.addPolicy) ? user.addPolicy : 'request',
        user.createdAt || Date.now(), user.lastSeen || null
    );
    /* Revocación (v10): una cuenta nueva nace con su rid ya puesto; las
       cuentas existentes NUNCA lo regeneran aquí (un guardado de perfil
       corriente no debe cerrar las sesiones abiertas). */
    if (!Stmt.getRid.get(user.id)) {
        const rid = user.rid || generateRid(user.id);
        const changedAt = user.createdAt || Date.now();
        Stmt.upsertRid.run(user.id, rid, changedAt, 0);
        user.rid = rid;
        user.passwordChangedAt = changedAt;
        user.loggedOutAt = 0;
    }
    const now = Date.now();
    /* La foto de perfil y el fondo del chat van al almacén de blobs (cifrados
       en reposo); en la fila solo queda su hash. Se guardan los valores
       anteriores para liberar los blobs que queden sin referencia. */
    const prevProfile = Stmt.getProfile.get(user.id);
    const prevChat = Stmt.getChatSettings.get(user.id);
    const chat = profile.chatAppearance;
    const apariencia = chat && typeof chat === 'object' && !Array.isArray(chat) ? chat : {};
    /* Si la imagen NO se puede guardar (cuota, tipo no válido), se conserva la
       anterior en vez de dejar la cuenta sin foto: perderla por un rechazo
       silencioso sería peor que quedarse con la vieja. */
    const avatarRef = storeImage(typeof profile.avatar === 'string' ? profile.avatar : '', { userId: user.id })
        || (prevProfile ? prevProfile.avatar_ref : '');
    const wallpaperRef = apariencia.image === ''
        ? ''
        : storeImage(typeof apariencia.image === 'string' ? apariencia.image : '', { userId: user.id })
            || (prevChat ? prevChat.wallpaper_ref : '');
    Stmt.upsertProfile.run(
        user.id,
        // M1: nombre, bio y nota cifrados en reposo (PCE3A: PCE3 con el
        // contexto de cada columna). El avatar va en el almacén de blobs.
        encryptForUser(user.id, typeof profile.name === 'string' && profile.name ? profile.name : user.username, ctxProfile(user.id, 'name')),
        avatarRef,
        encryptForUser(user.id, typeof profile.desc === 'string' ? profile.desc : '', ctxProfile(user.id, 'desc')),
        encryptForUser(user.id, typeof profile.note === 'string' ? profile.note : '', ctxProfile(user.id, 'note')),
        Number.isFinite(profile.noteTs) ? profile.noteTs : 0,
        now
    );
    if (user.publicKey && typeof user.publicKey === 'object')
        Stmt.upsertKey.run(user.id, encryptForUser(user.id, JSON.stringify(user.publicKey), ctxUserKey(user.id)), now);
    // Privacidad: se reemplaza el conjunto completo de reglas.
    Stmt.deletePrivacy.run(user.id);
    Stmt.deletePrivacyUsers.run(user.id);
    const privacy = profile.privacy;
    if (privacy && typeof privacy === 'object') {
        for (const [feature, rule] of Object.entries(privacy)) {
            if (!rule || typeof rule !== 'object') continue;
            const mode = rule.mode === 'all' ? 'server' : rule.mode;
            if (!['server', 'contacts', 'nobody', 'except', 'only'].includes(mode)) continue;
            Stmt.upsertPrivacy.run(user.id, feature, mode);
            const list = Array.isArray(rule.users) ? rule.users : [];
            list.forEach((name, index) => {
                if (typeof name !== 'string') return;
                Stmt.upsertPrivacyUser.run(user.id, feature, index, byName(name)?.id || null,
                    encField('user_privacy_users.target_name', name));
            });
        }
    }
    // Apariencia del chat
    if (chat && typeof chat === 'object' && !Array.isArray(chat)) {
        Stmt.upsertChatSettings.run(
            user.id, encField('user_chat_settings.wall', chat.wall || null),
            Number.isFinite(chat.opacity) ? chat.opacity : 30,
            Number.isFinite(chat.blur) ? chat.blur : 0,
            encField('user_chat_settings.sender', chat.sender || null),
            encField('user_chat_settings.receiver', chat.receiver || null),
            encField('user_chat_settings.sender_text', chat.senderText || null),
            encField('user_chat_settings.receiver_text', chat.receiverText || null),
            encField('user_chat_settings.accent', chat.accent || null),
            Number.isFinite(chat.fontSize) ? chat.fontSize : 14,
            chat.autoText === false ? 0 : 1,
            wallpaperRef,
            profile.keepArchived === true ? 1 : 0,
            profile.alwaysPush === true ? 1 : 0, now
        );
    }
    // Chats silenciados: mismo guardado que la vía quirúrgica, sin duplicar el
    // filtrado/cifrado en dos bucles que podían divergir.
    saveMutedPeers(user, profile);
    // Nota personal (estado)
    // La nota personal se cifra en reposo.
    if (note && typeof note === 'object') Stmt.upsertUserNote.run(user.id, encryptForUser(user.id, JSON.stringify(note), ctxUserNote(user.id)), note.ts || 0);
    else Stmt.deleteUserNote.run(user.id);
    persistStickers(user);
    // Grupos vistos
    Stmt.deleteGroupSeenByUser.run(user.id);
    const groupSeen = user.groupSeen && typeof user.groupSeen === 'object' ? user.groupSeen : {};
    for (const [gid, ts] of Object.entries(groupSeen)) {
        if (!Number.isFinite(ts)) continue;
        if (Stmt.groupExists.get(gid)) Stmt.upsertGroupSeen.run(user.id, gid, ts);
    }
    // Blobs que han quedado sin referencia (avatar o fondo sustituidos): se
    // liberan DESPUÉS de actualizar las filas, para que la comprobación de
    // referencias vea el estado nuevo.
    const liberar = [];
    if (prevProfile && prevProfile.avatar_ref && prevProfile.avatar_ref !== avatarRef)
        liberar.push(prevProfile.avatar_ref);
    if (prevChat && prevChat.wallpaper_ref && prevChat.wallpaper_ref !== wallpaperRef)
        liberar.push(prevChat.wallpaper_ref);
    /* La poda la hace quien confirma: devolverla evita borrar blobs de la otra
       base dentro de una transacción que aún puede revertir. */
    return liberar;
}

/* Guardados quirúrgicos: los eventos triviales (visto de grupo, stickers,
 * mute, apariencia) escriben solo su tabla en lugar de reescribir las ~8
 * tablas de la cuenta. */
function saveStickers(user) {
    if (!user || !user.id) return;
    const save = () => persistStickers(user);
    if (db.inTransaction) save();
    else db.transaction(save)();
}
function saveMutedPeers(user, profile) {
    Stmt.deleteMutedPeers.run(user.id);
    for (const peer of Array.isArray(profile.mutedChatPeers) ? profile.mutedChatPeers : []) {
        if (typeof peer === 'string' && peer) Stmt.insertMutedPeer.run(user.id, byName(peer)?.id || null,
            encField('user_muted_peers.peer_name', peer));
    }
}
function saveChatSettings(user) {
    const profile = profiles[user.username] || {};
    const chat = profile.chatAppearance;
    const appearance = chat && typeof chat === 'object' && !Array.isArray(chat) ? chat : {};
    const prevChat = Stmt.getChatSettings.get(user.id);
    const wallpaperRef = appearance.image === ''
        ? ''
        : storeImage(typeof appearance.image === 'string' ? appearance.image : '', { userId: user.id })
            || (prevChat ? prevChat.wallpaper_ref : '');
    Stmt.upsertChatSettings.run(
        user.id, encField('user_chat_settings.wall', appearance.wall || null),
        Number.isFinite(appearance.opacity) ? appearance.opacity : 30,
        Number.isFinite(appearance.blur) ? appearance.blur : 0,
        encField('user_chat_settings.sender', appearance.sender || null),
        encField('user_chat_settings.receiver', appearance.receiver || null),
        encField('user_chat_settings.sender_text', appearance.senderText || null),
        encField('user_chat_settings.receiver_text', appearance.receiverText || null),
        encField('user_chat_settings.accent', appearance.accent || null),
        Number.isFinite(appearance.fontSize) ? appearance.fontSize : 14,
        appearance.autoText === false ? 0 : 1,
        wallpaperRef,
        profile.keepArchived === true ? 1 : 0,
        profile.alwaysPush === true ? 1 : 0, Date.now()
    );
    if (prevChat && prevChat.wallpaper_ref && prevChat.wallpaper_ref !== wallpaperRef)
        pruneBlobHashes([prevChat.wallpaper_ref]);
}

function saveUserToDb(user) {
    if (!user || !user.id || !user.username) return;
    /* Dentro de una transacción ajena no se poda la otra base: un rollback
       dejaría adjuntos borrados sin vuelta. Fuera, se poda SOLO tras el
       commit (el barrido de huérfanos cubre el caso diferido). */
    if (db.inTransaction) { writeUserRows(user); return; }
    const liberar = tx.saveUser(user);
    if (liberar && liberar.length) pruneBlobHashes(liberar);
}

module.exports = {
    hydrateUserFromDb,
    loadFromDb,
    regenerateAuthKey,
    userFromRow,
    loadUserFromRow,
    accountByName,
    purgeUserFromMemory,
    writeUserRows,
    saveStickers,
    saveMutedPeers,
    saveChatSettings,
    saveUserToDb,
};
