// Tema de la aplicación: Sistema, Claro u Oscuro.
//
// La preferencia es del DISPOSITIVO (localStorage, zlapy_theme), no de la
// cuenta: el modo del sistema depende de dónde estés mirando la app. Este
// test ejecuta public/js/theme.js en un DOM mínimo y comprueba las tres
// decisiones que importan: qué modo resuelve cada opción, que «Sistema»
// sigue al sistema en vivo, y que las demás páginas no se queden sin el
// script (media app clara y media oscura sería peor que no tener tema).
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');
const PUBLIC = path.join(ROOT, 'public');
const THEME_JS = fs.readFileSync(path.join(PUBLIC, 'js', 'theme.js'), 'utf8');
const INDEX = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const THEME_CSS = fs.readFileSync(path.join(PUBLIC, 'css', 'theme.css'), 'utf8');

/* DOM mínimo: <html data-theme>, el meta theme-color, localStorage y un
   matchMedia controlable. Devuelve también los disparadores del sistema y
   de la pestaña para simular cambios en vivo. */
function fakePage({ stored = null, systemLight = false } = {}) {
    const store = new Map();
    if (stored !== null) store.set('zlapy_theme', stored);
    const systemListeners = [];
    const windowListeners = {};
    const media = {
        matches: systemLight,
        addEventListener: (type, listener) => { if (type === 'change') systemListeners.push(listener); }
    };
    const meta = { content: '#111b21' };
    const page = {
        window: {
            matchMedia: () => media,
            addEventListener: (type, listener) => { (windowListeners[type] ||= []).push(listener); }
        },
        document: {
            documentElement: { dataset: {} },
            querySelector: selector => (selector === 'meta[name="theme-color"]' ? meta : null)
        },
        localStorage: {
            getItem: key => (store.has(key) ? store.get(key) : null),
            setItem: (key, value) => store.set(key, String(value))
        },
        console
    };
    page.store = store;
    page.meta = meta;
    page.media = media;
    page.setSystemLight = value => {
        media.matches = value;
        systemListeners.forEach(listener => listener());
    };
    page.fireStorage = (key, value) => {
        if (value === null) store.delete(key);
        else store.set(key, value);
        (windowListeners.storage || []).forEach(listener => listener({ key }));
    };
    const context = vm.createContext(page);
    vm.runInContext(THEME_JS, context, { filename: 'theme.js' });
    return page;
}

test('sin preferencia guardada se sigue al sistema (y se puede forzar)', () => {
    const oscuro = fakePage({ systemLight: false });
    assert.equal(oscuro.document.documentElement.dataset.theme, 'dark');
    assert.equal(oscuro.document.documentElement.dataset.themeMode, 'system');
    const claro = fakePage({ systemLight: true });
    assert.equal(claro.document.documentElement.dataset.theme, 'light');
    assert.equal(claro.window.ZlapyTheme.get(), 'system');
});

test('una preferencia guardada manda sobre el sistema', () => {
    const page = fakePage({ stored: 'light', systemLight: false });
    assert.equal(page.document.documentElement.dataset.theme, 'light');
    assert.equal(page.window.ZlapyTheme.get(), 'light');
    // Un valor desconocido no rompe: vuelve a «Sistema».
    const roto = fakePage({ stored: 'morado' });
    assert.equal(roto.window.ZlapyTheme.get(), 'system');
});

test('las tres opciones existen y se llaman Sistema, Claro y Oscuro', () => {
    const page = fakePage();
    assert.deepEqual(Array.from(page.window.ZlapyTheme.modes), ['system', 'light', 'dark']);
    assert.deepEqual(
        { system: page.window.ZlapyTheme.labels.system, light: page.window.ZlapyTheme.labels.light, dark: page.window.ZlapyTheme.labels.dark },
        { system: 'Sistema', light: 'Claro', dark: 'Oscuro' }
    );
});

test('set() cambia el tema, lo guarda y no toca el modo del sistema', () => {
    const page = fakePage({ systemLight: false });
    page.window.ZlapyTheme.set('light');
    assert.equal(page.document.documentElement.dataset.theme, 'light');
    assert.equal(page.document.documentElement.dataset.themeMode, 'light');
    assert.equal(page.store.get('zlapy_theme'), 'light');
    page.window.ZlapyTheme.set('system');
    assert.equal(page.document.documentElement.dataset.theme, 'dark', 'vuelve a lo que diga el sistema');
});

test('«Sistema» sigue al sistema en vivo; los modos fijos no', () => {
    const page = fakePage({ systemLight: false });
    page.setSystemLight(true);
    assert.equal(page.document.documentElement.dataset.theme, 'light', 'en modo sistema cambia con el SO');
    page.window.ZlapyTheme.set('dark');
    page.setSystemLight(false);
    page.setSystemLight(true);
    assert.equal(page.document.documentElement.dataset.theme, 'dark', 'Oscuro fijo ignora al sistema');
});

test('el meta theme-color se repinta con el tema y se restaura al volver', () => {
    const page = fakePage({ systemLight: false });
    const original = page.meta.content;
    page.window.ZlapyTheme.set('light');
    assert.equal(page.meta.content, '#ffffff');
    page.window.ZlapyTheme.set('dark');
    assert.equal(page.meta.content, original, 'el color oscuro propio de la página vuelve intacto');
});

test('otra pestaña del mismo dispositivo sincroniza el tema', () => {
    const page = fakePage({ stored: 'dark' });
    page.fireStorage('zlapy_theme', 'light');
    assert.equal(page.document.documentElement.dataset.theme, 'light');
    assert.equal(page.window.ZlapyTheme.get(), 'light');
});

test('todas las páginas que usan theme.css cargan theme.js', () => {
    const pages = fs.readdirSync(PUBLIC).filter(name => name.endsWith('.html'));
    const conTema = pages.filter(name => fs.readFileSync(path.join(PUBLIC, name), 'utf8').includes('/css/theme.css'));
    assert.ok(conTema.length >= 8, `hay páginas con theme.css (${conTema.length})`);
    for (const name of conTema) {
        const html = fs.readFileSync(path.join(PUBLIC, name), 'utf8');
        assert.match(html, /<script src="\/js\/theme\.js"><\/script>/, `${name} carga theme.js`);
    }
    const sandbox = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
    assert.ok(sandbox.indexOf('/js/theme.js') < sandbox.indexOf('</head>'), 'en index va en el head, antes del primer pintado');
});

test('theme.css define el tema claro con los mismos tokens', () => {
    assert.match(THEME_CSS, /:root\[data-theme="light"\]\s*\{/);
    const block = THEME_CSS.slice(THEME_CSS.indexOf(':root[data-theme="light"]'));
    for (const token of ['--page', '--surface', '--text', '--muted', '--line', '--accent-readable'])
        assert.match(block, new RegExp(token + ':'), `el token ${token} tiene versión clara`);
    assert.match(block, /color-scheme:\s*light/);
});

test('Ajustes > Apariencia ofrece el selector con las tres opciones', () => {
    assert.match(INDEX, /data-theme-mode="system"/);
    assert.match(INDEX, /data-theme-mode="light"/);
    assert.match(INDEX, /data-theme-mode="dark"/);
    assert.match(INDEX, /window\.ZlapyTheme\.set\(button\.dataset\.themeMode\)/, 'el botón fija el tema');
    assert.match(INDEX, /key === 'apariencia' \? themeModeLabel\(\)/, 'el hub resume el tema elegido');
});

test('el fondo y las burbujas de fábrica siguen al tema; lo elegido manda', () => {
    assert.match(INDEX, /const LIGHT_CHAT_APPEARANCE = \{/);
    assert.match(INDEX, /function effectiveChatAppearance\(/);
    assert.match(INDEX, /const shown = effectiveChatAppearance\(appearance\)/, 'applyWall pinta la apariencia efectiva');
    assert.match(INDEX, /chatWallOverlayRgb\(\)/, 'la capa del fondo también cambia de signo con el tema');
    // Los cinco colores base se sustituyen SOLO si siguen siendo los de fábrica.
    assert.match(INDEX, /String\(appearance\[key\]\)\.toLowerCase\(\) === CHAT_APPEARANCE_DEFAULTS\[key\]\.toLowerCase\(\)/);
});

test('cada fondo de la paleta tiene su pareja clara y se usa la del tema', () => {
    const walls = INDEX.match(/const WALLS = \[([\s\S]*?)\n\s*\];/);
    assert.ok(walls, 'la paleta WALLS existe');
    const dark = (walls[1].match(/\{ c: /g) || []).length;
    const light = (walls[1].match(/light: /g) || []).length;
    assert.equal(light, dark, `las ${dark} entradas llevan versión clara`);
    assert.match(INDEX, /function wallPaletteColor\(entry\)/);
    assert.match(INDEX, /function lightWallColor\(wall\)/);
    assert.match(INDEX, /wall: lightWallColor\(appearance\.wall\)/, 'la apariencia efectiva cambia el fondo por su pareja clara');
    assert.match(INDEX, /saveChatAppearance\(\{ wall: WALLS\[\+button\.dataset\.wallIndex\]\.c \}\)/, 'se guarda el color canónico, no el del tema');
    assert.match(INDEX, /wallPaletteColor\(WALLS\[\+button\.dataset\.wallIndex\]\) === next\.wall/, 'la selección se compara con el color pintado');
});
