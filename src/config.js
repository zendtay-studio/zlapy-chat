/**
 * Configuración del servidor.
 *
 * Resuelve los valores de configuración desde el entorno con los valores por
 * defecto, valida los rangos permitidos y expone las rutas que usa el
 * servidor (raíz, `public/`, datos y bases SQLite).
 */

const DEFAULTS = Object.freeze({
    PORT: 1820,
    MESSAGE_DIRECT_CHAR_LIMIT: 10_000,
    MESSAGE_GROUP_CHAR_LIMIT: 15_000,
    STORY_TEXT_CHAR_LIMIT: 140,
    PROFILE_DESCRIPTION_CHAR_LIMIT: 140,
    MESSAGE_RATE_LIMIT: 30,
    MESSAGE_RATE_WINDOW_MS: 60_000,
    MAX_AUDIO_DURATION_MS: 60_000,
    MAX_HTTP_BODY_BYTES: 32 * 1024 * 1024,
    /* Suma de cuerpos HTTP en vuelo (todas las peticiones a la vez). */
    MAX_HTTP_BODY_BYTES_IN_FLIGHT: 256 * 1024 * 1024,
    /* Conexiones TCP simultáneas máximas. */
    MAX_CONNECTIONS: 1024,
    MAX_MESSAGE_DATA_CHARS: 24_000_000,
    MAX_GALLERY_ITEMS: 20,
    MAX_GALLERY_ENCODED_CHARS: 24_000_000,
    NOTE_TTL_MS: 24 * 60 * 60 * 1000,
    CHAT_PAGE_CACHE_TTL_MS: 10_000,
    CHAT_PAGE_CACHE_MAX: 20,
    /* Tope de BYTES por página de mensajes descifrada: el límite de filas no
       protege de 200 mensajes de 24 MB (OOM en una sola lectura). */
    CHAT_PAGE_MAX_BYTES: 32 * 1024 * 1024,
    SQLITE_CACHE_SIZE_KB: 64_000,
    SQLITE_BUSY_TIMEOUT_MS: 15_000,
    STORY_TTL_MS: 24 * 60 * 60 * 1000,
    AUTH_SESSION_TTL_MS: 30 * 24 * 60 * 60 * 1000,
    /* Vida de la sesión emitida por HTTP en claro desde otra máquina:
       en ese canal un tercero puede copiar la cookie, así que el token
       caduca antes (por defecto 8 h) para que el robo valga poco. */
    AUTH_PLAIN_SESSION_TTL_MS: 8 * 60 * 60 * 1000,
    /* Cota del adjunto que viaja en línea (sin hash) en un mensaje de medios:
       el envío normal de medios va por blob+hash; el modo en línea es la vía
       de interop y, sin cota, payloads de 24 MB la convertían en generador de
       discos y lecturas amplificadas. Véase auditoría SECOA-I-001/I-002. */
    MAX_INLINE_MEDIA_CHARS: 262_144,
    /* Tope del medio de una historia que va en línea (data-URL): las historias
       SÍ viven por diseño en línea, pero a 24 MB por historia la RAM y el
       fan-out se iban a por la cuenta. SECOA-A-001. */
    STORY_INLINE_CHAR_LIMIT: 4_000_000,
    /* Tope de miembros por grupo: el coste por mensaje crece con N miembros. */
    MAX_GROUP_MEMBERS: 200,
    /* Cota global de bytes de la caché de páginas de chat (además del tope de
       entradas): sin ella, páginas con adjuntos grandes llenaban la RAM. */
    CHAT_PAGE_CACHE_MAX_BYTES: 64 * 1024 * 1024
});

function integerSetting(env, name, min, max, fallback = DEFAULTS[name]) {
    const raw = env[name] === undefined || env[name] === '' ? fallback : env[name];
    const normalized = String(raw).trim();
    if (!/^\d+$/.test(normalized)) throw new Error(`${name} must be an integer.`);
    const value = Number(normalized);
    if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new Error(`${name} must be between ${min} and ${max}.`);
    return value;
}

/* Límites de frecuencia por defecto (peticiones por minuto). Cada uno se
   puede cambiar desde .env con su variable RATE_LIMIT_<NOMBRE>_PER_MINUTE;
   el nombre se deriva del de aquí (api → RATE_LIMIT_API_PER_MINUTE).
   La cota base cubre TODAS las rutas de API; las de autenticación llevan una
   más estricta (60/min) y encima sus propios frenos de fuerza bruta. */
const RATE_LIMIT_DEFAULTS = Object.freeze({
    api: 600,            // base por cuenta autenticada (10/s)
    public: 300,         // base por IP sin sesión (5/s)
    auth: 60,            // login/registro/cambio/cierre de cuenta, por IP (1/s)
    giphy: 30,
    stickerCreate: 10,
    profile: 10,
    keyRegen: 5,
    story: 15,
    storyView: 60,
    contact: 20,
    groupCreate: 10,
    callOffer: 5,
    chatPrefs: 20,
    passwordCheck: 5,
    receipt: 120,
    reaction: 120,
    keyUpload: 30,
    /* Avisos efímeros (escribiendo/grabando/enviando): un frame se reenvía a
       cada miembro del grupo, así que sin cota una sola cuenta amplificaba su
       tráfico ×200. */
    typing: 30
});

function loadConfig(env = process.env) {
    /* Nombre de la base principal: se calcula primero porque el de los
       adjuntos deriva de él cuando no se fija a mano. */
    const dbName = typeof env.DB_NAME === 'string' && env.DB_NAME.trim()
        ? env.DB_NAME.trim() : 'zlapy';
    const settings = {
        port: integerSetting(env, 'PORT', 1, 65535),
        directMessageCharacters: integerSetting(env, 'MESSAGE_DIRECT_CHAR_LIMIT', 1, 1_000_000),
        groupMessageCharacters: integerSetting(env, 'MESSAGE_GROUP_CHAR_LIMIT', 1, 1_000_000),
        storyCharacters: integerSetting(env, 'STORY_TEXT_CHAR_LIMIT', 1, 100_000),
        profileDescriptionCharacters: integerSetting(env, 'PROFILE_DESCRIPTION_CHAR_LIMIT', 1, 100_000),
        messagesPerMinute: integerSetting(env, 'MESSAGE_RATE_LIMIT', 1, 1_000_000),
        messageWindowMs: integerSetting(env, 'MESSAGE_RATE_WINDOW_MS', 1, 365 * 24 * 60 * 60 * 1000),
        maxAudioDurationMs: integerSetting(env, 'MAX_AUDIO_DURATION_MS', 1_000, 60 * 60 * 1000),
        maxHttpBodyBytes: integerSetting(env, 'MAX_HTTP_BODY_BYTES', 1_024, 1024 * 1024 * 1024),
        maxHttpBodyBytesInFlight: integerSetting(env, 'MAX_HTTP_BODY_BYTES_IN_FLIGHT', 1_024, 4 * 1024 * 1024 * 1024),
        maxConnections: integerSetting(env, 'MAX_CONNECTIONS', 1, 65535),
        maxMessageDataChars: integerSetting(env, 'MAX_MESSAGE_DATA_CHARS', 1, 1024 * 1024 * 1024),
        maxGalleryItems: integerSetting(env, 'MAX_GALLERY_ITEMS', 2, 100),
        maxGalleryEncodedChars: integerSetting(env, 'MAX_GALLERY_ENCODED_CHARS', 1, 1024 * 1024 * 1024),
        noteTtlMs: integerSetting(env, 'NOTE_TTL_MS', 60_000, 30 * 24 * 60 * 60 * 1000),
        chatPageCacheTtlMs: integerSetting(env, 'CHAT_PAGE_CACHE_TTL_MS', 0, 60 * 60 * 1000),
        chatPageCacheMax: integerSetting(env, 'CHAT_PAGE_CACHE_MAX', 0, 100_000),
        chatPageMaxBytes: integerSetting(env, 'CHAT_PAGE_MAX_BYTES', 1024, 1024 * 1024 * 1024),
        sqliteCacheSizeKb: integerSetting(env, 'SQLITE_CACHE_SIZE_KB', 1_024, 1_048_576),
        sqliteBusyTimeoutMs: integerSetting(env, 'SQLITE_BUSY_TIMEOUT_MS', 0, 60_000),
        storyTtlMs: integerSetting(env, 'STORY_TTL_MS', 60_000, 30 * 24 * 60 * 60 * 1000),
        authSessionTtlMs: integerSetting(env, 'AUTH_SESSION_TTL_MS', 60_000, 365 * 24 * 60 * 60 * 1000),
        authPlainSessionTtlMs: integerSetting(env, 'AUTH_PLAIN_SESSION_TTL_MS', 60_000, 365 * 24 * 60 * 60 * 1000),
        maxInlineMediaChars: integerSetting(env, 'MAX_INLINE_MEDIA_CHARS', 1, 1024 * 1024 * 1024),
        storyInlineCharLimit: integerSetting(env, 'STORY_INLINE_CHAR_LIMIT', 1, 1024 * 1024 * 1024),
        maxGroupMembers: integerSetting(env, 'MAX_GROUP_MEMBERS', 1, 10_000),
        chatPageCacheMaxBytes: integerSetting(env, 'CHAT_PAGE_CACHE_MAX_BYTES', 1024, 1_073_741_824),
        dataDir: typeof env.DATA_DIR === 'string' && env.DATA_DIR.trim() ? env.DATA_DIR.trim() : '',
        /* Nombre (o ruta) de la base principal. La extensión ".db" se añade
           sola; un valor con separadores de ruta se toma como ruta. */
        dbName,
        /* Base de adjuntos: si no se fija, sale del nombre de la principal
           (zlapy → zlapy-blob), así dos instalaciones que compartan carpeta
           no pisan sus adjuntos. */
        blobDbName: typeof env.BLOB_DB_NAME === 'string' && env.BLOB_DB_NAME.trim()
            ? env.BLOB_DB_NAME.trim() : `${dbName}-blob`,
        // Forzar TLS: toda petición en claro se redirige a HTTPS y la cookie
        // de sesión se marca como Secure. Solo se apaga a propósito (FORCE_TLS=false),
        // por ejemplo para un uso exclusivo por HTTP en la red local sin
        // certificados: en ese modo el tráfico (y la cookie) viaja sin cifrar.
        forceTls: booleanSetting(env, 'FORCE_TLS', true),
        // Interfaz de escucha. 'auto' (por defecto) mantiene 0.0.0.0; 'loopback'
        // restringe el servicio a la máquina local (útil tras un proxy inverso).
        bindHost: typeof env.BIND_HOST === 'string' && ['auto', 'loopback', '0.0.0.0'].includes(env.BIND_HOST.trim())
            ? env.BIND_HOST.trim() : 'auto'
    };
    if (settings.maxMessageDataChars > settings.maxHttpBodyBytes)
        throw new Error('MAX_MESSAGE_DATA_CHARS cannot exceed MAX_HTTP_BODY_BYTES.');
    if (settings.maxGalleryEncodedChars > settings.maxHttpBodyBytes)
        throw new Error('MAX_GALLERY_ENCODED_CHARS cannot exceed MAX_HTTP_BODY_BYTES.');
    /* La vida corta solo tiene sentido como TOPE del caso abierto: mayor
       que la sesión normal sería un límite que no limita nada. */
    if (settings.authPlainSessionTtlMs > settings.authSessionTtlMs)
        throw new Error('AUTH_PLAIN_SESSION_TTL_MS cannot exceed AUTH_SESSION_TTL_MS.');
    /* Límites de frecuencia: cada valor de RATE_LIMIT_DEFAULTS tiene su
       variable en .env (RATE_LIMIT_<NOMBRE>_PER_MINUTE). La base de API y la
       de auth son las que luego aplican http/router.js y rate-limit.js. */
    settings.rateLimits = Object.freeze(Object.fromEntries(Object.entries(RATE_LIMIT_DEFAULTS).map(([name, fallback]) => {
        const envName = 'RATE_LIMIT_' + name.replace(/[A-Z]/g, c => '_' + c).toUpperCase() + '_PER_MINUTE';
        return [name, integerSetting(env, envName, 1, 1_000_000, fallback)];
    })));
    return Object.freeze(settings);
}

/* Ajustes booleanos: FORCE_TLS=0/false/no/off desactiva. */
function booleanSetting(env, name, fallback) {
    const raw = env[name];
    if (typeof raw !== 'string' || !raw.trim()) return fallback;
    const value = raw.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(value)) return true;
    if (['0', 'false', 'no', 'off'].includes(value)) return false;
    return fallback;
}

/* Valores ya resueltos: los usa el servidor y los scripts de operación
 * (`ops/`), que cargan el `.env` con dotenv antes de usarlos. */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

/* En una instalación nueva el `.env` no existe todavía (no viene en el
 * repositorio). Se crea a partir de `.env.example` con los valores por
 * defecto, de modo que `npm start` funcione sin pasos manuales y el usuario
 * tenga un fichero donde ajustar la configuración. El `.env` puede contener
 * secretos, así que se deja con permisos de solo para el propietario. */
const ENV_PATH = path.join(ROOT, '.env');
const ENV_EXAMPLE_PATH = path.join(ROOT, '.env.example');
function ensureEnvFile(envPath = ENV_PATH, examplePath = ENV_EXAMPLE_PATH) {
    if (fs.existsSync(envPath)) return false;
    if (!fs.existsSync(examplePath))
        throw new Error(`No existe ${path.basename(envPath)} ni ${path.basename(examplePath)}: ` +
            'no se puede crear la configuración. Copia el .env.example a .env y define DB_USER y DB_PASSWORD.');
    /* Instalación nueva: la credencial del propietario (DB_USER +
       DB_PASSWORD, de la que se deriva la llave maestra) se GENERA
       aleatoria. Ahí el "usuario" no es un nombre de nadie: es un dato
       secreto más, así que se rellena con bytes aleatorios en vez de
       dejar el hueco vacío del ejemplo (una credencial por defecto
       compartida sería peor que ninguna: cualquier instalación nueva
       arrancaría con el mismo secreto). El fichero queda a 0600 y NUNCA
       se muestra por consola. */
    const crypto = require('crypto');
    const user = crypto.randomBytes(18).toString('base64url');
    const pass = crypto.randomBytes(27).toString('base64url');
    const contenido = fs.readFileSync(examplePath, 'utf8')
        .replace(/^DB_USER=.*$/m, 'DB_USER=' + user)
        .replace(/^DB_PASSWORD=.*$/m, 'DB_PASSWORD=' + pass);
    /* Claim atómico por hardlink: dos procesos que arrancan a la vez no deben
       generar DOS credenciales (uno inicializaría la base con una y el .env
       quedaría con otra → base ilegible). Si otro llegó antes, se usa el suyo. */
    const tmp = `${envPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
        fs.writeFileSync(tmp, contenido, { mode: 0o600 });
        try {
            fs.linkSync(tmp, envPath);
            return true;
        } catch (error) {
            if (error.code === 'EEXIST') return false;
            /* Sistema sin hardlinks: repliegue al rename atómico de siempre. */
            const { writeSecretFile } = require('../ops/config/env-writer.js');
            writeSecretFile(envPath, contenido);
            return true;
        }
    } finally {
        try { fs.unlinkSync(tmp); } catch { /* ya no está */ }
    }
}
const envCreated = ensureEnvFile();

/* Actualización ADITIVA de la configuración existente: si una versión nueva de
   `.env.example` trae variables (y sus comentarios) que el `.env` real no
   tiene, se añaden ANTES de cargar dotenv. Los valores y textos que el usuario
   ya tenía no se tocan; solo se incorpora lo que falta. */
if (fs.existsSync(ENV_EXAMPLE_PATH)) {
    const { syncEnvFile } = require('../ops/config/sync-env-example.js');
    const envSync = syncEnvFile(ENV_PATH, ENV_EXAMPLE_PATH);
    if (envSync.added.length)
        console.log(`[config] Se añadieron al .env ${envSync.added.length} variables de .env.example: ${envSync.added.join(', ')}`);
}

// Carga el `.env` de la raiz del proyecto: el servidor y los scripts de
// operacion parten de la misma configuracion. Las variables ya presentes en el
// entorno mandan sobre el fichero.
require('dotenv').config({ path: ENV_PATH, quiet: true });
if (envCreated) {
    console.log(`[config] se creó ${path.relative(ROOT, ENV_PATH)} con credencial del propietario generada (instalación nueva; el fichero es secreto y no se muestra).`);
}

const CONFIG = loadConfig(process.env);
const GIPHY_API_KEY = String(process.env.GIPHY_API_KEY || '').trim();
const PORT = CONFIG.port;
const PUBLIC = path.join(ROOT, 'public');
const DATA = CONFIG.dataDir ? path.resolve(CONFIG.dataDir) : path.join(ROOT, 'data');

/**
 * Resuelve la ruta de un fichero de base a partir de su nombre.
 *
 * El nombre puede ser un nombre simple ("zlapy" → data/zlapy.db) o una ruta
 * ("/srv/zlapy/chat" → /srv/zlapy/chat.db). La extensión ".db" se añade sola
 * si no está, salvo que el valor ya termine en otra extensión (".sqlite3"),
 * que se respeta tal cual.
 */
function resolveDbFile(name, fallback) {
    const raw = typeof name === 'string' && name.trim() ? name.trim() : fallback;
    const conExtension = /\.[A-Za-z0-9]+$/.test(raw) ? raw : `${raw}.db`;
    if (path.isAbsolute(conExtension) || conExtension.includes('/') || conExtension.includes(path.sep))
        return path.resolve(conExtension);
    return path.join(DATA, conExtension);
}

const DB_PATH = resolveDbFile(CONFIG.dbName, 'zlapy');

/* Nombre FINAL de la base de adjuntos. Si BLOB_DB_NAME no se fijó y ya
   existe un `blob.db` de una versión anterior (que llamaba así, sin más, a
   la base de adjuntos), se conserva: renombrarlo de oficio dejaría huérfanos
   todos los adjuntos de esa instalación. En el resto de casos vale el
   derivado (<DB_NAME>-blob). */
const blobNameExplicito = typeof process.env.BLOB_DB_NAME === 'string' && process.env.BLOB_DB_NAME.trim();
let blobDbName = CONFIG.blobDbName;
if (!blobNameExplicito && !fs.existsSync(resolveDbFile(CONFIG.blobDbName, CONFIG.blobDbName)) &&
    fs.existsSync(path.join(DATA, 'blob.db')))
    blobDbName = 'blob';
const BLOB_DB_PATH = resolveDbFile(blobDbName, 'blob');

/* Valor EFECTIVO de FORCE_TLS. CONFIG está congelada a propósito (los ajustes
 * no se recalculan en caliente), pero el repliegue sin certificados necesita
 * rebajarlo al arrancar: sin este portador mutable, la asignación lanza
 * TypeError y el servidor muere al arrancar en cualquier instalación nueva
 * sin cert.pem/key.pem (lo cazó el CI porque el checkout no lleva certificados). */
const tlsState = { forceTls: CONFIG.forceTls };

/* Rutas de los certificados TLS (avanzado): por defecto, en la raíz del
 * proyecto. Se pueden apuntar a otro sitio para pruebas o para instalaciones
 * servidas tras un proxy que termina el TLS. */
const TLS_CERT_FILE = typeof process.env.TLS_CERT_FILE === 'string' && process.env.TLS_CERT_FILE.trim()
    ? path.resolve(process.env.TLS_CERT_FILE.trim()) : path.join(ROOT, 'cert.pem');
const TLS_KEY_FILE = typeof process.env.TLS_KEY_FILE === 'string' && process.env.TLS_KEY_FILE.trim()
    ? path.resolve(process.env.TLS_KEY_FILE.trim()) : path.join(ROOT, 'key.pem');

module.exports = {
    DEFAULTS,
    loadConfig,
    ROOT,
    CONFIG,
    tlsState,
    TLS_CERT_FILE,
    TLS_KEY_FILE,
    GIPHY_API_KEY,
    PORT,
    PUBLIC,
    DATA,
    DB_PATH,
    BLOB_DB_PATH,
    ENV_PATH,
    ENV_EXAMPLE_PATH,
    ensureEnvFile
};
