/**
 * Rutas HTTP de stickers.
 *
 * Proxy de búsqueda de stickers en Giphy y gestión de los stickers favoritos
 * de la cuenta. El proxy consume la clave del operador, así que exige sesión
 * y tiene límite por cuenta; los favoritos se validan antes de guardarse.
 */
'use strict';

const crypto = require('crypto');
const https = require('https');
const { sessionUser } = require('../auth/sessions.js');
const { GIPHY_API_KEY } = require('../config.js');
const {
    MEDIA_FALLBACK_DATA_URL,
    MEDIA_FALLBACK_HASH,
    blobAvailableTo,
    blobQuotaOk,
    invalidateBlobQuota,
    readBlob,
    storeBlob
} = require('../chat/media.js');
const { rejectRateLimited } = require('../http/helpers.js');
const { giphyLimiter, stickerCreateLimiter } = require('../http/rate-limit.js');
const { json, securityHeaders } = require('../http/responses.js');
const { localStickerHash, validStickerData } = require('../shared/validation.js');
const { uniq } = require('../users/helpers.js');
const { saveStickers } = require('../users/store.js');
const { Stmt } = require('../db/statements.js');

const MAX_STICKER_BYTES = 8 * 1024 * 1024;
const STICKER_DATA_RE = /^data:(image\/(?:webp|gif));base64,([a-z0-9+/]+={0,2})$/i;
const GIPHY_FETCH_TIMEOUT_MS = 8000;

/* Una conexión upstream colgada no puede dejar la respuesta del proxy abierta
 * para siempre. La MISMA señal cubre fetch y la lectura posterior del cuerpo. */
async function fetchGiphy(endpoint, params) {
    const upstream = await fetch(`${endpoint}?${params}`, {
        signal: AbortSignal.timeout(GIPHY_FETCH_TIMEOUT_MS)
    });
    const body = await upstream.text();
    return { upstream, body };
}

function stickerDimensions(mime, bytes) {
    if (mime === 'image/gif') {
        if (bytes.length < 20 || !/^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) ||
            bytes[bytes.length - 1] !== 0x3b || bytes.indexOf(0x2c, 10) < 0) return null;
        return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
        bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii', 8, 12) !== 'WEBP') return null;
    for (let offset = 12; offset + 8 <= bytes.length;) {
        const type = bytes.toString('ascii', offset, offset + 4);
        const size = bytes.readUInt32LE(offset + 4);
        const start = offset + 8;
        if (size > bytes.length - start) return null;
        if (type === 'VP8X' && size >= 10) {
            return {
                width: 1 + bytes[start + 4] + (bytes[start + 5] << 8) + (bytes[start + 6] << 16),
                height: 1 + bytes[start + 7] + (bytes[start + 8] << 8) + (bytes[start + 9] << 16)
            };
        }
        if (type === 'VP8 ' && size >= 10 && bytes[start + 3] === 0x9d &&
            bytes[start + 4] === 0x01 && bytes[start + 5] === 0x2a) {
            return {
                width: bytes.readUInt16LE(start + 6) & 0x3fff,
                height: bytes.readUInt16LE(start + 8) & 0x3fff
            };
        }
        if (type === 'VP8L' && size >= 5 && bytes[start] === 0x2f) {
            return {
                width: 1 + (((bytes[start + 2] & 0x3f) << 8) | bytes[start + 1]),
                height: 1 + (((bytes[start + 4] & 0x0f) << 10) |
                    (bytes[start + 3] << 2) | ((bytes[start + 2] & 0xc0) >> 6))
            };
        }
        offset = start + size + (size & 1);
    }
    return null;
}

function parseStickerUpload(dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.length > (MAX_STICKER_BYTES * 4 / 3) + 64) return null;
    const match = STICKER_DATA_RE.exec(dataUrl);
    if (!match) return null;
    const mime = match[1].toLowerCase();
    const bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length || bytes.length > MAX_STICKER_BYTES || bytes.toString('base64') !== match[2]) return null;
    const dimensions = stickerDimensions(mime, bytes);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1 ||
        dimensions.width !== dimensions.height || dimensions.width > 512) return null;
    return { mime, bytes };
}

/* Etiquetas en TEXTO PLANO: se pliegan los acentos (NFD elimina el
   acento combinado, incluida la tilde de la ñ) y luego sólo se admiten
   letras/números ASCII, guion y guion bajo. Así "cámara" y "camara"
   son la misma etiqueta y la búsqueda es predecible. */
function foldTag(value) {
    return String(value == null ? '' : value).trim().normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/^#/, '')
        .toLowerCase()
        .normalize('NFC');
}

function stickerTags(value) {
    if (!Array.isArray(value) || value.length > 8) return null;
    const tags = [];
    for (const item of value) {
        if (typeof item !== 'string') return null;
        const tag = foldTag(item);
        if (!/^[a-z0-9_-]{1,24}$/.test(tag)) return null;
        if (!tags.includes(tag)) tags.push(tag);
    }
    return tags;
}

function getStickerDiscover(req, res, url) {
    if (rejectRateLimited(res, giphyLimiter, req.authUser.id, 30, 'búsquedas de strickers por minuto')) return;
    const limitParam = url.searchParams.get('limit') || '24';
    const offsetParam = url.searchParams.get('offset') || '0';
    if (!/^\d{1,3}$/.test(limitParam) || !/^\d{1,6}$/.test(offsetParam))
        return json(res, 400, { error: 'Paginación inválida.' });
    const limit = Math.min(48, Math.max(1, Number(limitParam)));
    const offset = Number(offsetParam);
    if (offset > 100000) return json(res, 400, { error: 'Paginación inválida.' });
    const rawTags = url.searchParams.get('tags');
    const rawPrefix = url.searchParams.get('prefix');
    const rawQuery = url.searchParams.get('q');
    let tags = [];
    let prefix = '';
    let query = '';
    let queryTerms = [];
    if (rawTags) {
        tags = stickerTags(rawTags.split(','));
        if (!tags || !tags.length) return json(res, 400, { error: 'Etiquetas inválidas.' });
    }
    if (rawPrefix !== null) {
        const parsedPrefix = stickerTags([rawPrefix]);
        if (!parsedPrefix || parsedPrefix.length !== 1)
            return json(res, 400, { error: 'Prefijo de etiqueta inválido.' });
        prefix = parsedPrefix[0];
    }
    if (rawQuery !== null) {
        query = foldTag(rawQuery);
        queryTerms = [...new Set(query.split(/\s+/).filter(Boolean).map(term => foldTag(term)))];
        if (rawQuery.length > 64 || rawTags !== null || rawPrefix !== null ||
            queryTerms.length > 8 || queryTerms.some(term => !/^[a-z0-9_-]{1,24}$/.test(term)))
            return json(res, 400, { error: 'Búsqueda inválida.' });
    }
    const defaultStickers = Stmt.listDefaultStickers.all()
        .map(row => ({ ...row, tags: row.tags.split(',') }))
        .filter(row =>
            tags.every(tag => row.tags.includes(tag)) &&
            (!prefix || row.tags.some(tag => tag.startsWith(prefix))) &&
            queryTerms.every(term => row.tags.some(tag => tag.includes(term))));
    const publicFirst = queryTerms.length > 0 || (!tags.length && !prefix);
    let publicCount = 0;
    if (publicFirst) {
        if (queryTerms.length) {
            publicCount = Stmt.countPublicStickersByTagQuery.get(
                JSON.stringify(queryTerms), queryTerms.length
            ).count;
        } else {
            publicCount = Stmt.countPublicStickers.get().count;
        }
    }
    const publicOffset = publicFirst
        ? Math.min(offset, publicCount)
        : Math.max(0, offset - defaultStickers.length);
    const publicLimit = publicFirst
        ? Math.min(limit + 1, Math.max(0, publicCount - publicOffset))
        : Math.max(0, limit + 1 - defaultStickers.slice(offset, offset + limit + 1).length);
    let publicRows = [];
    if (publicLimit > 0) {
        if (queryTerms.length) {
            publicRows = Stmt.searchPublicStickersByTagQuery.all(
                JSON.stringify(queryTerms), queryTerms.length, publicLimit, publicOffset
            );
        } else if (prefix) {
            publicRows = Stmt.searchPublicStickersByTagPrefix.all(
                JSON.stringify(tags), prefix, prefix, tags.length, prefix, prefix,
                publicLimit, publicOffset
            );
        } else if (tags.length) {
            publicRows = Stmt.searchPublicStickersByTags.all(JSON.stringify(tags), tags.length, publicLimit, publicOffset);
        } else {
            publicRows = Stmt.listPublicStickers.all(publicLimit, publicOffset);
        }
    }
    const defaultOffset = publicFirst ? Math.max(0, offset - publicCount) : offset;
    const defaultPage = defaultStickers.slice(defaultOffset, defaultOffset + Math.max(0, limit + 1 - publicRows.length));
    const rows = publicFirst ? [...publicRows, ...defaultPage] : [...defaultPage, ...publicRows];
    const hasMore = publicFirst
        ? offset + rows.length < publicCount + defaultStickers.length
        : rows.length > limit;
    const stickers = rows.slice(0, limit).map(row => ({
        sticker: row.sticker || `/stickers/blob/${row.hash}`,
        tags: Array.isArray(row.tags) ? row.tags : row.tags ? row.tags.split(',') : [],
        createdAt: row.created_at || 0,
        ...(row.expression ? { expression: row.expression, label: row.label } : {})
    }));
    return json(res, 200, { stickers, hasMore });
}

async function getGiphySearch(req, res, url, data, actor) {
    // Este proxy usa la GIPHY_API_KEY del operador: exige sesión y tiene
    // límite por cuenta, para que cualquiera en la red no consuma la
    // cuota del operador.
    const giphyUser = sessionUser(req);
    if (!giphyUser) return json(res, 401, { error: 'authentication required' });
    if (rejectRateLimited(res, giphyLimiter, giphyUser.id, 30, 'búsquedas de strickers por minuto')) return;
    if (!GIPHY_API_KEY) return json(res, 503, { error: 'Strickers de Giphy no configurados.' });
    const offset = url.searchParams.get('offset');
    const limit = url.searchParams.get('limit');
    const query = url.searchParams.get('q');
    if (query !== null && query.length > 100) return json(res, 400, { error: 'Búsqueda demasiado larga.' });
    const params = new URLSearchParams({ api_key: GIPHY_API_KEY, rating: 'pg' });
    if (offset !== null && /^\d{1,4}$/.test(offset)) params.set('offset', offset);
    if (limit !== null && /^\d{1,3}$/.test(limit)) params.set('limit', limit);
    if (query) params.set('q', query);
    const endpoint = query ? 'https://api.giphy.com/v1/gifs/search' : 'https://api.giphy.com/v1/gifs/trending';
    try {
        const { upstream, body } = await fetchGiphy(endpoint, params);
        res.writeHead(upstream.ok ? 200 : 502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders });
        res.end(body);
    } catch { json(res, 502, { error: 'Giphy no disponible.' }); }
}

function getStickers(req, res, url, data, actor) {
    return json(res, 200, { stickers: req.authUser.stickers || [] });
}

function getStickerBlob(req, res, url) {
    const match = url.pathname.match(/^\/stickers\/blob\/([a-f0-9]{64})$/i);
    if (!match) return json(res, 404, {});
    const hash = match[1].toLowerCase();
    if (!blobAvailableTo(req.authUser, hash)) return json(res, 404, {});
    const stored = readBlob(hash);
    const missing = stored === null || stored === '';
    const dataUrl = missing ? MEDIA_FALLBACK_DATA_URL : stored;
    const parsed = parseStickerUpload(dataUrl);
    if (!parsed) return json(res, 404, {});
    res.writeHead(200, {
        'Content-Type': parsed.mime,
        'Content-Length': parsed.bytes.length,
        'Cache-Control': 'private, no-store',
        'ETag': '"' + (missing ? MEDIA_FALLBACK_HASH : hash) + '"',
        ...securityHeaders
    });
    return res.end(parsed.bytes);
}

function getLegacyDefaultSticker(req, res, url) {
    const match = url.pathname.match(/^\/stickers\/bbot-v3\/([a-z]+)\.webp$/i);
    if (!match) return json(res, 404, {});
    const row = Stmt.getDefaultStickerByExpression.get(match[1].toLowerCase());
    if (!row) return json(res, 404, {});
    const stored = readBlob(row.hash);
    const missing = stored === null || stored === '';
    const parsed = parseStickerUpload(missing ? MEDIA_FALLBACK_DATA_URL : stored);
    if (!parsed) return json(res, 404, {});
    res.writeHead(200, {
        'Content-Type': parsed.mime,
        'Content-Length': parsed.bytes.length,
        'Cache-Control': 'no-store',
        'ETag': '"' + (missing ? MEDIA_FALLBACK_HASH : row.hash) + '"',
        ...securityHeaders
    });
    return res.end(parsed.bytes);
}

function postCreateSticker(req, res, url, data) {
    if (rejectRateLimited(res, stickerCreateLimiter, req.authUser.id, 10, 'strickers creados por minuto')) return;
    const parsed = parseStickerUpload(data.data);
    if (!parsed) return json(res, 400, { error: 'El stricker debe ser WebP o GIF, cuadrado de hasta 512 × 512 y no superar 8 MB.' });
    const hash = crypto.createHash('sha256').update(parsed.bytes).digest('hex');
    if (typeof data.hash === 'string' && data.hash.toLowerCase() !== hash)
        return json(res, 400, { error: 'El hash del stricker no coincide con su contenido.' });
    const publish = data.publish === true;
    const tags = publish ? stickerTags(data.tags) : [];
    if (publish && (!tags || !tags.length))
        return json(res, 400, { error: 'Añade al menos una etiqueta para publicar en Zlapy.' });
    /* A3: publicar expone el archivo a cualquier cuenta. Solo se permite si
       el blob es propio (subida directa, mensaje propio, sticker propio o
       avatar/fondo propios); si llegó de otra cuenta —chat, grupo, historia
       ajena, avatar/fondo ajenos— se rechaza para no convertir el catálogo
       público en una vía de fuga de contenido privado. */
    if (publish && Stmt.blobForeignProvenance.get(
        hash, req.authUser.id, hash, req.authUser.id, hash, req.authUser.id,
        hash, req.authUser.id, hash, req.authUser.id, hash
    ).is_foreign)
        return json(res, 403, { error: 'No puedes publicar un archivo que pertenece a otra cuenta.' });
    const exists = !!Stmt.hasBlob.get(hash);
    const alreadyCounted = blobAvailableTo(req.authUser, hash);
    if (!alreadyCounted && !blobQuotaOk(req.authUser.id, Buffer.byteLength(data.data)))
        return json(res, 413, { error: 'Has alcanzado el límite de almacenamiento de adjuntos.' });
    if (!storeBlob(hash, data.data)) return json(res, 400, { error: 'No se pudo validar el stricker.' });
    if (!exists) invalidateBlobQuota(req.authUser.id);

    const sticker = `/stickers/blob/${hash}`;
    req.authUser.stickers = uniq([...(req.authUser.stickers || []), sticker]).slice(-30);
    saveStickers(req.authUser);
    let published = false;
    if (publish) {
        const inserted = Stmt.insertPublicSticker.run(hash, req.authUser.id, Date.now()).changes > 0;
        for (const tag of tags) Stmt.insertPublicStickerTag.run(hash, tag);
        published = inserted || !!Stmt.getPublicSticker.get(hash);
    }
    return json(res, 201, { ok: true, hash, sticker, stickers: req.authUser.stickers, published });
}

function postStickers(req, res, url, data, actor) {
    if (!Array.isArray(data.stickers)) return json(res, 400, { error: 'stickers must be an array' });
    // Un solo validador: evita guardar valores con comillas que
    // cualquier sink futuro sin escapar podría inyectar.
    const favorites = uniq(data.stickers.filter(v => validStickerData(v) &&
        (!localStickerHash(v) || blobAvailableTo(req.authUser, localStickerHash(v))))).slice(-30);
    req.authUser.stickers = favorites; saveStickers(req.authUser);
    return json(res, 200, { ok: true, stickers: favorites });
}


module.exports = {
    fetchGiphy,
    getGiphySearch,
    getStickerDiscover,
    getStickers,
    getStickerBlob,
    getLegacyDefaultSticker,
    postCreateSticker,
    postStickers,
};
