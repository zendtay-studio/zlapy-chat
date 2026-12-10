/**
 * Llamadas.
 *
 * Mantiene el registro de llamadas de cada cuenta (en memoria y cifrado en
 * la base) junto con el estado de cada llamada. `endUserCalls` cancela las
 * ofertas no aceptadas al irse un usuario; las llamadas activas sobreviven a
 * una desconexión temporal de la señalización.
 */
'use strict';

const crypto = require('crypto');
const { encryptForUser } = require('../crypto/setup.js');
const { encField } = require('../crypto/field-crypto.js');
const { peerHash } = require('../crypto/peer-index.js');
const { Stmt } = require('../db/statements.js');
const { push, pushName } = require('../realtime/notify.js');
const { callFiles, pendingOffers } = require('../state.js');
const { ctxCall } = require('../crypto/aad.js');
const { byName } = require('../users/helpers.js');
const { publicName } = require('../users/privacy.js');

// Llamadas
function addCall(username, entry) {
    const list = callFiles.get(username) || [];
    list.push({ id: entry.id || crypto.randomUUID(), ts: Date.now(), ...entry });
    callFiles.set(username, list.slice(-100));
    const user = byName(username);
    if (user) {
        // El registro de llamadas se guarda cifrado en reposo, y el nombre
        // del par también (va en la columna "peer"), con su hash de índice
        // (peer_hash) para localizarlo sin descifrar.
        Stmt.insertCall.run(list[list.length - 1].id, user.id,
            entry.peer ? encField('calls.peer', entry.peer) : null,
            entry.peer ? peerHash(entry.peer) : null,
            list[list.length - 1].ts,
            encryptForUser(user.id, JSON.stringify(list[list.length - 1]), ctxCall(user.id, list[list.length - 1].id)));
        Stmt.trimCalls.run(user.id, user.id, 100);
    }
    return list[list.length - 1];
}
function updateCall(username, id, patch) {
    const list = callFiles.get(username) || [];
    // La lista ya es de este usuario: updateCall/hasCall filtran por
    // propietario.
    const c = list.find(x => x.id === id);
    if (c) Object.assign(c, patch);
    callFiles.set(username, list);
    const user = byName(username);
    if (user && c) Stmt.updateCallData.run(encryptForUser(user.id, JSON.stringify(c), ctxCall(user.id, id)), id, user.id);
    return c;
}
/* Hay una llamada VIVA entre ambos con ese id: las entradas en estado
   terminal (ended/missed/rejected…) no cuentan. Sin esto, un `callId`
   histórico seguía autorizando `call-accept`/`call-sdp`/`call-end` mucho
   después de colgar, y un rechazo se podía "re-activar". */
const hasCall = (username, peer, id) =>
    typeof id === 'string' && !!(callFiles.get(username) || []).find(c =>
        c.id === id && c.peer === peer && !CALL_TERMINAL_STATES.has(c.state));

/* ¿Ya hay una oferta de llamada VIVA de este usuario hacia ese par? Sin
   deduplicación, un frame `call-offer` repetido (con callId aleatorios)
   insertaba llamadas, reescribía el registro y lanzaba pushes sin cota:
   saturación de SQLite y amplificación hacia el servicio de push. */
const hasPendingCall = (username, peer) =>
    !!username && !!peer && !!(callFiles.get(username) || []).find(c => c && c.state === 'calling' && c.peer === peer);

/* Al cerrarse la ÚLTIMA conexión se cancelan las ofertas que aún no fueron
   aceptadas. Una llamada ACTIVE se conserva: WebSocket solo señaliza y el
   navegador puede suspenderlo en segundo plano mientras WebRTC sigue llevando
   el audio. Al reconectar, call-sync comprueba si hubo un cierre explícito. */
const CALL_TERMINAL_STATES = new Set(['ended', 'missed', 'rejected', 'cancelled', 'busy', 'blocked', 'denied']);
function endUserCalls(username) {
    // Ofertas pendientes ENVIADAS por él: en su lado no queda nadie que las
    // conteste.
    for (const [key, o] of [...pendingOffers]) if (o.from === username) pendingOffers.delete(key);
    for (const c of (callFiles.get(username) || [])) {
        if (!c || CALL_TERMINAL_STATES.has(c.state) || c.state === 'active') continue;
        updateCall(username, c.id, { state: 'ended' });
        if (c.peer) {
            updateCall(c.peer, c.id, { state: 'ended' });
            pushName(c.peer, { type: 'call-ended', from: publicName(username, c.peer), callId: c.id });
        }
    }
}


module.exports = {
    addCall,
    updateCall,
    hasCall,
    hasPendingCall,
    CALL_TERMINAL_STATES,
    endUserCalls,
};
