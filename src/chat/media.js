/**
 * Adjuntos.
 *
 * Guarda los blobs cifrados en reposo y verifica el hash SHA-256 del
 * contenido, de modo que un adjunto referenciado por hash no pueda cambiar
 * por el camino. El acceso se decide por conversación, grupo o historia:
 * conocer el hash no da acceso al archivo.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { decryptAtRest, encryptAtRest } = require('../crypto/setup.js');
const { aadBlob } = require('../crypto/aad.js');
const { Stmt } = require('../db/statements.js');
const { profiles, users, blobBytesCache } = require('../state.js');
const { permite } = require('../users/privacy.js');
const { makeCache } = require('../shared/cache.js');

const MEDIA_FALLBACK_BYTES = fs.readFileSync(path.resolve(__dirname, '../../public/image/icon-512-full.webp'));
if (MEDIA_FALLBACK_BYTES.toString('ascii', 0, 4) !== 'RIFF' ||
    MEDIA_FALLBACK_BYTES.toString('ascii', 8, 12) !== 'WEBP')
    throw new Error('La imagen de respaldo de adjuntos no es un WebP válido.');
const MEDIA_FALLBACK_HASH = crypto.createHash('sha256').update(MEDIA_FALLBACK_BYTES).digest('hex');
const MEDIA_FALLBACK_DATA_URL = `data:image/webp;base64,${MEDIA_FALLBACK_BYTES.toString('base64')}`;

function seedMediaFallback() {
    if (!storeBlob(MEDIA_FALLBACK_HASH, MEDIA_FALLBACK_DATA_URL))
        throw new Error('No se pudo guardar la imagen de respaldo en la base de datos de blobs.');
    Stmt.setMeta.run('media_fallback_hash', MEDIA_FALLBACK_HASH);
    return MEDIA_FALLBACK_HASH;
}

// Blobs (adjuntos)
const blobHashOk = h => typeof h === 'string' && /^[a-f0-9]{64}$/i.test(h);
/* Contenido ACTIVO en blobs: prohibido. /blob/:hash se sirve como text/plain
   con nosniff, así que hoy es inerte; si un día sirviera con su MIME real o
   otro cliente lo renderizara sin sanear, HTML/SVG/JS en un blob serían XSS.
   Se rechazan en la puerta (allowlist de tipos ejecutables), sin romper los
   ficheros binarios genéricos (zip, pdf, octet-stream…). */
const BLOB_ACTIVE_MIME_RE = /^(?:text\/(?:html|javascript|ecmascript)|application\/(?:xhtml\+xml|javascript|ecmascript)|image\/svg\+xml|text\/xml|application\/xml)$/i;

/* Cuota de almacenamiento por cuenta y global, en bytes ya descifrados.
   Sin ella, una sesión válida puede llenar el disco del servidor (cada
   petición admite ~18 MB de galería) y tumbar el servicio para todos. */
const BLOB_QUOTA_PER_USER_BYTES = 512 * 1024 * 1024;   // 512 MB por cuenta
const BLOB_QUOTA_GLOBAL_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB en total

/* Caché por cuenta del espacio ocupado por sus adjuntos (los que
   referencia desde sus conversaciones, grupos o historias) MÁS el medio
   inline de sus historias, que no tiene blob propio (A5). La suma real es
   algo costosa (un hash por adjunto), así que se memoriza 15 s: la cuota se
   comprueba en cada envío con adjunto y no hace falta recalcularla en cada
   petición. Memoria acotada por uso y vida (shared/cache, "Redis sin
   Redis"). */
const CUOTA_CACHE_MS = 15 * 1000;
const cuotaCache = makeCache({ max: 50000, ttl: CUOTA_CACHE_MS });
function blobBytesOfUser(userId) {
    const cached = cuotaCache.get(userId);
    // El total puede ser 0: `cached === undefined` distingue el hueco del cero.
    if (cached !== undefined) return cached;
    const inlineStories = Stmt.storyInlineBytes.get(userId);
    let bytes = 0;
    /* La cuenta usa: adjuntos de chat, adjuntos de grupo, historias, stickers
       propios y sus imágenes (avatar y fondo), que también consumen cuota. */
    for (const { hash } of Stmt.userBlobHashes.all(userId, userId, userId, userId, userId, userId, userId, userId)) {
        const row = Stmt.blobSize.get(hash);
        if (row) bytes += Number(row.bytes || 0);
    }
    bytes += Number(inlineStories.bytes || 0);
    /* Contenido en línea dentro de los mensajes (galerías con `data`, medios
       sin hash): vive en messages.data y antes NO se contaba, así que
       reenviar la misma galería deduplicada hacía crecer la base sin tocar
       la cuota. */
    const inlineMessages = Stmt.messageBytesOfUser.get(userId);
    bytes += Number(inlineMessages.bytes || 0);
    cuotaCache.set(userId, bytes);
    return bytes;
}
/* Fuera de la caché cuando cambian los adjuntos de esa cuenta (envío o
   borrado), para que la cuota no dé un número obsoleto. */
function invalidateBlobQuota(userId) { if (userId) cuotaCache.delete(userId); }
/* Espacio total de la tabla de blobs, mantenido en RAM (PERF-P02): cada
   subida/borrado ajusta el contador y solo se recalcula con SUM si la cifra
   se pierde (arranque). Antes cada subida recalcaba `SELECT SUM(LENGTH(data))`
   sobre la tabla entera, O(blobs) por petición. */
function blobBytesGlobal() {
    if (blobBytesCache.bytes === null) {
        const row = Stmt.blobBytesGlobal.get();
        blobBytesCache.bytes = row ? Number(row.bytes || 0) : 0;
    }
    return blobBytesCache.bytes;
}
/* Ajusta el contador con el delta de una escritura/borrado real. Si el valor
   aún no se ha cargado se ignora: la primera lectura lo cargará ya puesto
   al día. */
function blobBytesGlobalTrack(deltaBytes) {
    if (deltaBytes === 0 || blobBytesCache.bytes === null) return;
    blobBytesCache.bytes += deltaBytes;
}
/* Bytes de contenido en línea guardados en `messages` (no viven en la tabla
   de blobs, así que el contador de arriba no los ve). Se recalculan como mucho
   una vez por minuto: el SUM recorre la tabla y solo importa para la cuota
   global. La cuota POR CUENTA sí consulta la suma exacta de esa cuenta (con
   índice) en cada comprobación. */
const messagesGlobalCache = { value: null, at: 0 };
const MESSAGES_GLOBAL_TTL_MS = 60 * 1000;
function messagesBytesGlobal() {
    const now = Date.now();
    if (messagesGlobalCache.value === null || now - messagesGlobalCache.at > MESSAGES_GLOBAL_TTL_MS) {
        messagesGlobalCache.value = Number(Stmt.messagesBytesGlobal.get().bytes || 0);
        messagesGlobalCache.at = now;
    }
    return messagesGlobalCache.value;
}
/* ¿Quepa este adjunto dentro de la cuota? Se comprueba antes de escribir: es
   la última barrera antes de tocar disco. */
function blobQuotaOk(userId, extraBytes) {
    if (!userId || !(extraBytes > 0)) return true;
    if (blobBytesGlobal() + messagesBytesGlobal() + extraBytes > BLOB_QUOTA_GLOBAL_BYTES) return false;
    return blobBytesOfUser(userId) + extraBytes <= BLOB_QUOTA_PER_USER_BYTES;
}

function storeBlob(hash, value) {
    if (!blobHashOk(hash) || typeof value !== 'string') return false;
    const match = value.match(/^data:([^,]*);base64,([a-z0-9+/]*={0,2})$/i);
    if (!match) return false;
    // MIME del data-URL (sin parámetros): los tipos activos no se almacenan.
    const mime = match[1].trim().toLowerCase().split(';')[0].trim();
    if (BLOB_ACTIVE_MIME_RE.test(mime)) return false;
    const bytes = Buffer.from(match[2], 'base64');
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== hash.toLowerCase()) return false;
    /* M7: el contenido va atado a su hash (AAD). El hash ya no es un simple
       indicador de contenido sino parte de la clave del sobre: intercambiar
       dos filas de blobs deja las dos ilegibles. */
    const cipher = encryptAtRest(value, aadBlob(hash.toLowerCase()));
    // INSERT OR IGNORE: changes===0 solo cuando el hash ya estaba guardado;
    // contenido y longitud idénticos, así que el contador no se mueve.
    const info = Stmt.insertBlob.run(hash.toLowerCase(), cipher);
    if (info.changes) blobBytesGlobalTrack(cipher.length);
    return true;
}

function readBlob(hash) {
    const row = Stmt.getBlob.get(hash.toLowerCase());
    if (!row) return null;
    // Con el AAD del hash; si no (blob escrito antes de atarlo), sin él.
    const conAad = decryptAtRest(row.data, aadBlob(hash.toLowerCase()));
    return typeof conAad === 'string' ? conAad : decryptAtRest(row.data);
}

function blobAvailableTo(user, hash) {
    if (!user || !blobHashOk(hash)) return false;
    const h = hash.toLowerCase();
    if (Stmt.getPublicSticker.get(h)) return true;
    if (Stmt.isDefaultStickerHash.get(h)) return true;
    if (Stmt.getUserStickerBlob.get(user.id, h)) return true;
    if (Stmt.getBlobAccessChat.get(h, user.id, user.id)) return true;
    /* Adjuntos de grupo: accede quien estaba en el grupo cuando se publicó.
       Los anteriores a esta regla no tienen foto de miembros, así que para
       ellos se mantiene la pertenencia actual (no se puede perder el acceso a
       lo ya compartido). */
    if (Stmt.blobAccessMemberCount.get(h).c > 0) {
        if (Stmt.getBlobAccessGroup.get(h, user.id)) return true;
    } else if (Stmt.getBlobAccessGroupByCurrentMembership.get(h, user.id)) return true;
    const storyRow = Stmt.getBlobAccessStory.get(h);
    if (storyRow) {
        const owner = users.get(storyRow.story_user);
        if (owner && permite(profiles[owner.username], 'historias', user.username)) return true;
    }
    return false;
}

module.exports = {
    MEDIA_FALLBACK_BYTES,
    MEDIA_FALLBACK_HASH,
    MEDIA_FALLBACK_DATA_URL,
    seedMediaFallback,
    blobHashOk,
    storeBlob,
    readBlob,
    blobAvailableTo,
    blobQuotaOk,
    blobBytesOfUser,
    blobBytesGlobal,
    blobBytesGlobalTrack,
    invalidateBlobQuota,
    BLOB_QUOTA_PER_USER_BYTES,
    BLOB_QUOTA_GLOBAL_BYTES,
};
