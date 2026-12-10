/**
 * Validación de entradas.
 *
 * Centraliza las comprobaciones de los datos que llegan del cliente: nombres
 * de usuario, avatares y medios, stickers, MIME, identificadores de mensaje
 * y endpoints de push (con allowlist de hosts, contra SSRF).
 */
'use strict';

const https = require('https');
const net = require('net');
const { CONFIG } = require('../config.js');

const USERNAME_RE = /^[a-z0-9_.-]{3,24}$/;
// Nombres reservados: registrar "__proto__" permitiría contaminar los mapas
// profiles/notesMap y leer o pisar datos de otras cuentas.
const RESERVED_USERNAMES = new Set(['__proto__', 'constructor', 'prototype']);
const validUsername = v => typeof v === 'string' && USERNAME_RE.test(v) && !RESERVED_USERNAMES.has(v);
/* ID personalizado de grupo (dirección pública de enlaces cortos): 3-32
   [a-z0-9_-], sin el prefijo «g_» reservado a las ids internas. */
const GROUP_CUSTOM_ID_RE = /^[a-z0-9_-]{3,32}$/;
const validGroupCustomId = v => typeof v === 'string' && GROUP_CUSTOM_ID_RE.test(v) && !v.startsWith('g_');

/* ---- Validación de contenido multimedia ----
 * Avatares, historias y stickers terminan interpolados en el HTML del cliente,
 * así que el servidor solo acepta lo que sabe renderizar: data-URLs de medios
 * base64, el SVG propio (/avatar/...) y URLs https de sticker con charset
 * restringido. Nada de HTML/JS crudo.
 */
const DATA_URL_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/;
const DATA_URL_MEDIA_RE = /^data:(image\/(png|jpe?g|gif|webp|avif)|video\/(mp4|webm|ogg)|audio\/(mpeg|mp3|mp4|ogg|wav|webm));base64,[A-Za-z0-9+/=]+$/;
const validAvatar = v => typeof v === 'string' && v.length <= 2_000_000 &&
    (v === '' || DATA_URL_IMAGE_RE.test(v) || /^\/avatar\/[a-z0-9_.-]{3,36}\.svg$/i.test(v));
const validStoryMedia = v => typeof v === 'string' && v.length <= CONFIG.maxGalleryEncodedChars && (v === '' || DATA_URL_MEDIA_RE.test(v));
/* ---- Stickers: allowlist de hosts ----
   Un sticker remoto lo elige el remitente: sin lista de hosts, el navegador de
   la víctima haría una petición a un host arbitrario (fuga de IP/UA y
   confirmación de que estaba en línea). Solo se admiten los CDN de GIPHY. */
const STICKER_ALLOWED_HOSTS = /^(?:media\d*\.giphy\.com|i\.giphy\.com)$/i;
const DEFAULT_BBOT_STICKER_RE = /^\/stickers\/bbot-v3\/(?:idle|content|relieved|happy|joy|excited|love|pleading|shy|surprised|scared|curious|confused|dizzy|thinking|focus|suspicious|unimpressed|smug|sly|bored|exasperated|worried|guilty|sad|disgusted|annoyed|angry|sleepy|sleep)\.webp$/;
const localStickerHash = value => {
    if (typeof value !== 'string') return '';
    const match = value.match(/^\/stickers\/blob\/([a-f0-9]{64})$/i);
    return match ? match[1].toLowerCase() : '';
};
const validStickerData = v => {
    if (typeof v !== 'string' || v.length > 2048) return false;
    if (localStickerHash(v)) return true;
    if (DEFAULT_BBOT_STICKER_RE.test(v)) return true;
    if (!/^https:\/\/[a-zA-Z0-9.-]+\/[^\s"'<>\\]*$/i.test(v)) return false;
    let url;
    try { url = new URL(v); } catch { return false; }
    return STICKER_ALLOWED_HOSTS.test(url.hostname);
};
// Tipos MIME con parámetros (audio/webm;codecs=opus) pero sin comillas
// ni ángulos; los sinks del cliente ya escapan, esto es higiene de servidor.
const MIME_RE = /^[a-z]+\/[a-z0-9.+-]+(;\s*[a-z0-9.=-]+\s*)?$/i;
const validMime = v => typeof v === 'string' && v.length <= 120 && MIME_RE.test(v);
const validMessageId = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const clampStr = (v, max) => typeof v === 'string' ? v.slice(0, max) : '';

/* ---- Allowlist de endpoints push (anti-SSRF) ---- */
const PUSH_ALLOWED_HOSTS = new Set([
    'fcm.googleapis.com',                    // Chrome/Android
    'updates.push.services.mozilla.com',    // Firefox
    'web.push.apple.com',                   // Safari
    'push.samsungmax.com'                    // Samsung
]);
const validPushEndpoint = raw => {
    if (typeof raw !== 'string' || !raw || raw.length > 2048) return false;
    let endpoint;
    try { endpoint = new URL(raw); } catch { return false; }
    if (endpoint.protocol !== 'https:') return false;
    // Normalizar el punto final (FQDN absoluta) antes de comparar.
    const host = endpoint.hostname.toLowerCase().replace(/\.$/, '');
    return PUSH_ALLOWED_HOSTS.has(host) ||
        host.endsWith('.notify.windows.com') ||  // Windows/Edge
        host.endsWith('.push.apple.com');
};

/* IP del cliente para los límites de frecuencia.
 *
 * La base es SIEMPRE la dirección del socket, que no se puede falsificar. La
 * única excepción es que el par inmediato sea loopback: es el despliegue del
 * túnel/proxy local documentado, donde todo el tráfico externo llega desde
 * 127.0.0.1. En ese caso se acepta la cabecera del proxy (CF-Connecting-IP o
 * el primer X-Forwarded-For): un cliente de la LAN no llega como loopback y
 * no puede falsificarla. Sin esta excepción, un solo atacante agotaba el cubo
 * compartido y bloqueaba el login de TODOS los usuarios del túnel. */
const clientIp = req => {
    const remote = req && req.socket && req.socket.remoteAddress;
    const loopback = typeof remote === 'string' &&
        (remote === '127.0.0.1' || remote === '::1' || remote.startsWith('::ffff:127.'));
    if (loopback) {
        const forwarded = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
        const first = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
        if (net.isIP(first)) return first;
    }
    return typeof remote === 'string' && remote ? remote : 'unknown';
};
const NOTE_TTL = CONFIG.noteTtlMs;

module.exports = {
    USERNAME_RE,
    RESERVED_USERNAMES,
    validUsername,
    validGroupCustomId,
    DATA_URL_IMAGE_RE,
    DATA_URL_MEDIA_RE,
    validAvatar,
    validStoryMedia,
    STICKER_ALLOWED_HOSTS,
    localStickerHash,
    validStickerData,
    MIME_RE,
    validMime,
    validMessageId,
    clampStr,
    PUSH_ALLOWED_HOSTS,
    validPushEndpoint,
    clientIp,
    NOTE_TTL,
};
