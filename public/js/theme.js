/* Tema de la aplicación: Sistema, Claro u Oscuro.
   Es la MISMA pieza en todas las páginas (index, login, perfil, historias,
   grupos, privacidad y vista) y se carga en el head ANTES del primer pintado:
   deja `data-theme="light|dark"` en <html> y theme.css decide con ese atributo
   (los tokens oscuros siguen siendo el :root por defecto; el tema claro solo
   los reescribe).

   La preferencia es de ESTE dispositivo, no de la cuenta: el modo del sistema
   depende de dónde estés mirando la app, y por eso se guarda en localStorage
   (zlapy_theme) y no en los ajustes de la cuenta como la apariencia del chat.

   «Sistema» sigue al sistema operativo en vivo (prefers-color-scheme), no una
   foto del momento: si el móvil cambia a oscuro por la noche, la app cambia
   con él. Claro y Oscuro fijan el tema aunque el sistema diga otra cosa. */
(() => {
    'use strict';

    const KEY = 'zlapy_theme';
    const MODES = ['system', 'light', 'dark'];
    const LABELS = { system: 'Sistema', light: 'Claro', dark: 'Oscuro' };
    /* Color de la barra del navegador en tema claro: el MISMO de la barra
       superior de la app (--surface), para que no haya un borde de otro
       color entre el sistema y el toolbar. En oscuro se restaura el
       original de cada página. */
    const LIGHT_THEME_COLOR = '#ffffff';
    const query = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: light)')
        : null;
    const listeners = new Set();

    const read = () => {
        try {
            const stored = localStorage.getItem(KEY);
            if (MODES.includes(stored)) return stored;
        } catch (error) {
            console.error('[tema] No se pudo leer la preferencia:', error);
        }
        /* Sin preferencia guardada se sigue al sistema: es lo que espera
           quien llega por primera vez y ya tiene el móvil en un modo. */
        return 'system';
    };

    const resolve = mode => mode === 'system'
        ? (query && query.matches ? 'light' : 'dark')
        : mode;

    let mode = read();
    /* El color oscuro original de la barra del navegador se recuerda al
       pintar por primera vez: al volver de claro hay que restaurarlo (y cada
       página trae el suyo: #111b21, #0b141a…). */
    let originalThemeColor = null;

    const apply = () => {
        const resolved = resolve(mode);
        const root = document.documentElement;
        root.dataset.theme = resolved;
        root.dataset.themeMode = mode;
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) {
            if (originalThemeColor === null) originalThemeColor = meta.content;
            meta.content = resolved === 'light' ? LIGHT_THEME_COLOR : originalThemeColor;
        }
        listeners.forEach(listener => {
            try { listener(mode, resolved); }
            catch (error) { console.error('[tema] Un oyente falló al repintar:', error); }
        });
    };

    const set = next => {
        if (!MODES.includes(next)) return mode;
        mode = next;
        try { localStorage.setItem(KEY, mode); }
        catch (error) { console.error('[tema] No se pudo guardar la preferencia:', error); }
        apply();
        return mode;
    };

    /* El sistema cambia en vivo (o el usuario cambia el modo del móvil):
       solo repinta si la preferencia es «Sistema». */
    if (query) {
        const onSystemChange = () => { if (mode === 'system') apply(); };
        if (typeof query.addEventListener === 'function') query.addEventListener('change', onSystemChange);
        else if (typeof query.addListener === 'function') query.addListener(onSystemChange);
    }

    /* Otra pestaña (o ventana) del mismo dispositivo cambió el tema. */
    window.addEventListener('storage', event => {
        if (event.key !== KEY) return;
        mode = read();
        apply();
    });

    window.ZlapyTheme = {
        modes: MODES.slice(),
        labels: { ...LABELS },
        get: () => mode,
        resolved: () => resolve(mode),
        set,
        /* Suscripción para la UI de Ajustes: devuelve la función para darse
           de baja y avisa UNA vez al registrarse con el estado actual. */
        onChange(listener) {
            if (typeof listener !== 'function') return () => { };
            listeners.add(listener);
            listener(mode, resolve(mode));
            return () => listeners.delete(listener);
        }
    };

    apply();
})();
