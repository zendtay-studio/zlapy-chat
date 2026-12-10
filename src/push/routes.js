/**
 * Rutas de notificaciones push.
 *
 * Alta y baja de suscripciones de dispositivos (con las claves cifradas en
 * reposo) y envío de una notificación de prueba a la cuenta autenticada.
 */
'use strict';

const { decryptForUser, encryptForUser } = require('../crypto/setup.js');
const { ctxPushSub } = require('../crypto/aad.js');
const { encField } = require('../crypto/field-crypto.js');
const { db } = require('../db/database.js');
const { Stmt } = require('../db/statements.js');
const { json } = require('../http/responses.js');
const { findPushSubRow, notifyUser, recentPushLog } = require('./vapid.js');
const { push } = require('../realtime/notify.js');
const { validPushEndpoint } = require('../shared/validation.js');
const { pushSubs } = require('../state.js');
const { parseJsonSafe } = require('../users/helpers.js');

/* Una suscripción se normaliza a sus campos reales: endpoint + las dos claves
   que exige el cifrado de push web (p256dh de 65 bytes y auth de 16 bytes).
   Sin este filtro, el campo `data` aceptaba ~32 MB arbitrarios por petición
   (se cifraban, se escribían, se leían y se descifraban: DoS barato con una
   sola cuenta) y `pushTo` fallaría siempre con claves malformadas. */
function normalizePushSub(sub) {
    if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return null;
    const keys = sub.keys && typeof sub.keys === 'object' && !Array.isArray(sub.keys) ? sub.keys : null;
    if (!keys) return null;
    if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
    const p256dh = Buffer.from(keys.p256dh, 'base64');
    const auth = Buffer.from(keys.auth, 'base64');
    // Clave pública del cliente: punto P-256 sin comprimir; auth: 16 bytes.
    if (p256dh.length !== 65 || auth.length !== 16) return null;
    const endpoint = typeof sub.endpoint === 'string' ? sub.endpoint : '';
    if (!endpoint) return null;
    return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

function postPushSubscribe(req, res, url, data, actor) {
    const id = req.authUser.id;
    // Anti-SSRF: el servidor solo hace POST a servicios de push
    // conocidos, nunca a hosts arbitrarios de la LAN.
    if (data.sub && data.sub.endpoint && !validPushEndpoint(data.sub.endpoint))
        return json(res, 400, { error: 'Endpoint de push no permitido.' });
    if (data.sub && data.sub.endpoint) {
        const sub = normalizePushSub(data.sub);
        if (!sub) return json(res, 400, { error: 'Suscripción de push inválida.' });
        // Las claves de push (p256dh/auth) se guardan cifradas en reposo, y
        // el endpoint también (es una URL con un token dentro).
        // El endpoint va cifrado de forma no determinista, así que una
        // re-suscripción del MISMO endpoint no reemplaza la fila anterior:
        // se borra primero la que hubiera con ese endpoint.
        const previa = findPushSubRow(id, sub.endpoint);
        if (previa) Stmt.deletePushSubByRowid.run(previa.rowid);
        Stmt.insertPushSub.run(id, encField('push_subs.endpoint', sub.endpoint),
            encryptForUser(id, JSON.stringify(sub), ctxPushSub(id)));
        Stmt.trimPushSubs.run(id, id);
        const rows = db.prepare('SELECT data FROM push_subs WHERE user_id = ?').all(id);
        pushSubs.set(id, rows.map(r => parseJsonSafe(decryptForUser(id, r.data, ctxPushSub(id)) || '')).filter(Boolean));
    }
    return json(res, 200, { ok: true });
}

function postPushUnsubscribe(req, res, url, data, actor) {
    const fila = findPushSubRow(req.authUser.id, data.endpoint);
    if (fila) Stmt.deletePushSubByRowid.run(fila.rowid);
    const rows = db.prepare('SELECT data FROM push_subs WHERE user_id = ?').all(req.authUser.id);
    pushSubs.set(req.authUser.id, rows.map(r => parseJsonSafe(decryptForUser(req.authUser.id, r.data, ctxPushSub(req.authUser.id)) || '')).filter(Boolean));
    return json(res, 200, { ok: true });
}

async function postPushTest(req, res, url, data, actor) {
    const results = await notifyUser(actor, { title: 'Prueba push', body: 'Aviso del servidor', tag: 'test-' + Date.now(), renotify: true, url: '/' });
    const sent = results.filter(r => r.status >= 200 && r.status < 300).length;
    /* results SIEMPRE en la respuesta: el cliente leía r.results.map() al no
       llegar nada y el motivo real del rechazo (403/410/429…) nunca se
       mostraba en Ajustes. recent: historial de los últimos envíos (éxitos
       incluidos) para poder depurar en campo el «el servicio lo aceptó pero
       la notificación no llegó». */
    return json(res, 200, { ok: sent > 0, sent, total: results.length, results, recent: recentPushLog(actor) });
}


module.exports = {
    postPushSubscribe,
    postPushUnsubscribe,
    postPushTest,
};
