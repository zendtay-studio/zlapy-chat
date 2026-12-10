(() => {
    'use strict';

    const params = new URLSearchParams(location.search);
    const embedded = params.get('embedded') === '1' && window.parent !== window;
    const groupId = params.get('id') || '';
    const PREVIEW_KEY = 'zlapy:group-details-preview:' + groupId;
    const LIST_LIMIT = 20;
    const AVATAR_COLORS = ['#2f6f68', '#4a5b8c', '#7a4d7d', '#8a5a3b', '#3f6b4a', '#6b5a2f'];

    const refs = {
        backBtn: document.getElementById('backBtn'),
        topbarName: document.getElementById('topbarName'),
        appbarSub: document.getElementById('appbarSub'),
        editQuick: document.getElementById('editQuick'),
        loadingState: document.getElementById('loadingState'),
        errorState: document.getElementById('errorState'),
        errorTitle: document.getElementById('errorTitle'),
        errorText: document.getElementById('errorText'),
        errorBackBtn: document.getElementById('errorBackBtn'),
        retryBtn: document.getElementById('retryBtn'),
        mainContent: document.getElementById('mainContent'),
        heroAvatarArt: document.getElementById('heroAvatarArt'),
        groupName: document.getElementById('groupName'),
        heroMeta: document.getElementById('heroMeta'),
        visibilityPill: document.getElementById('visibilityPill'),
        heroPresence: document.getElementById('heroPresence'),
        addQuick: document.getElementById('addQuick'),
        shareQuick: document.getElementById('shareQuick'),
        muteQuick: document.getElementById('muteQuick'),
        muteIcon: document.getElementById('muteIcon'),
        muteLabel: document.getElementById('muteLabel'),
        muteHint: document.getElementById('muteHint'),
        inviteCard: document.getElementById('inviteCard'),
        inviteLink: document.getElementById('inviteLink'),
        copyInviteMain: document.getElementById('copyInviteMain'),
        aboutCard: document.getElementById('aboutCard'),
        aboutText: document.getElementById('aboutText'),
        aboutToggle: document.getElementById('aboutToggle'),
        infoDetails: document.getElementById('infoDetails'),
        infoSummary: document.getElementById('infoSummary'),
        infoNote: document.getElementById('infoNote'),
        banListRow: document.getElementById('banListRow'),
        banListBtn: document.getElementById('banListBtn'),
        requestsCard: document.getElementById('requestsCard'),
        requestCount: document.getElementById('requestCount'),
        requestList: document.getElementById('requestList'),
        memberCount: document.getElementById('memberCount'),
        memberStrip: document.getElementById('memberStrip'),
        memberSearchWrap: document.getElementById('memberSearchWrap'),
        memberSearch: document.getElementById('memberSearch'),
        clearSearch: document.getElementById('clearSearch'),
        memberList: document.getElementById('memberList'),
        memberEmpty: document.getElementById('memberEmpty'),
        viewAllBtn: document.getElementById('viewAllBtn'),
        leaveBtn: document.getElementById('leaveBtn'),
        deleteBtn: document.getElementById('deleteBtn'),
        pickerOverlay: document.getElementById('pickerOverlay'),
        peopleTitle: document.getElementById('peopleTitle'),
        peopleHint: document.getElementById('peopleHint'),
        copyInviteRow: document.getElementById('copyInviteRow'),
        copyInviteBtn: document.getElementById('copyInviteBtn'),
        peopleSearch: document.getElementById('peopleSearch'),
        peopleList: document.getElementById('peopleList'),
        peopleOk: document.getElementById('peopleOk'),
        sheetOverlay: document.getElementById('sheetOverlay'),
        sheet: document.getElementById('sheet'),
        toast: document.getElementById('toast'),
        toastText: document.getElementById('toastText')
    };

    const state = {
        me: null,
        group: null,
        profiles: {},
        contacts: [],
        /* Contactos y miembros llegan PAGINADOS del servidor: aquí se
           guardan todas las páginas ya cargadas y el estado del cursor. */
        contactsOffset: 0, contactsMore: false, contactsTotal: 0, contactsCargando: false, contactsQuery: '',
        membersPages: [], membersOffset: 0, membersMore: false, membersTotal: 0, membersCargando: false,
        picker: null,
        query: '',
        expanded: false,
        aboutExpanded: false,
        muted: false,
        busy: false,
        confirmResolve: null,
        toastTimer: 0,
        copyTimer: 0
    };

    /* ============ utilidades ============ */

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalize(value) {
        return String(value || '')
            .trim()
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '');
    }

    function initials(value) {
        const parts = String(value || '').trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return '?';
        return (parts[0][0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
    }

    function colorFor(username) {
        let hash = 0;
        const text = String(username || '');
        for (let index = 0; index < text.length; index += 1)
            hash = ((hash << 5) - hash) + text.charCodeAt(index);
        return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
    }

    function avatarStyle(username) {
        const color = colorFor(username);
        return `--av-a:${color};--av-b:color-mix(in srgb, ${color} 52%, #000)`;
    }

    function profileFor(username) {
        return state.profiles[username] || null;
    }

    /* El servidor sustituye el @usuario oculto por un alias opaco (el UUID
       de la cuenta): un nombre de usuario válido nunca tiene esa forma. */
    const ALIAS_OCULTO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    function esAliasOculto(username) {
        return ALIAS_OCULTO.test(String(username || ''));
    }

    /* ¿El @usuario de u está oculto para mí? El servidor decide: los alias
       opacos y la lista hideUsuario del grupo mandan; el perfil es respaldo. */
    function usuarioOculto(username) {
        if (isSelf(username)) return false;
        if (esAliasOculto(username)) return true;
        if (state.group && Array.isArray(state.group.hideUsuario) && state.group.hideUsuario.includes(username)) return true;
        const profile = profileFor(username);
        return !!(profile && profile.permisos && profile.permisos.verUsuario === false);
    }

    function displayName(username) {
        const profile = profileFor(username);
        if (profile && typeof profile.name === 'string' && profile.name.trim()) return profile.name.trim();
        /* Sin perfil (p. ej. un oculto que aún no cargó): nunca pintar el
           UUID del alias como si fuera un nombre. */
        return esAliasOculto(username) ? 'Usuario' : String(username || '');
    }

    function avatarSrc(username) {
        const profile = profileFor(username);
        if (profile && typeof profile.avatar === 'string' && profile.avatar) return profile.avatar;
        const key = (profile && profile.id) || username;
        return key ? '/avatar/' + encodeURIComponent(key) + '.svg' : '';
    }

    function contactByUsername(username) {
        const directo = state.contacts.find(contact => contact && contact.username === username);
        if (directo) return directo;
        /* Un oculto suele seguir en mi lista de contactos con su @usuario
           real: el perfil cargado por alias trae su id y permite resolverlo
           sin que el nombre viaje en el payload del grupo. */
        const perfil = profileFor(username);
        const id = perfil && perfil.id;
        return id ? state.contacts.find(contact => contact && contact.id === id) || null : null;
    }

    function isSelf(username) {
        return Boolean(state.me && state.me.username === username);
    }

    function isAdmin(username) {
        const target = username || (state.me && state.me.username);
        return Boolean(target && state.group && (state.group.admins || []).includes(target));
    }

    function isModerator(username) {
        const target = username || (state.me && state.me.username);
        return Boolean(target && state.group && (state.group.moderators || []).includes(target));
    }

    /* Permisos del modelador actual (el admin los tiene todos). */
    function myModPerms() {
        if (!state.group || !state.me) return [];
        const permisos = (state.group.modPerms || {})[state.me.username];
        return Array.isArray(permisos) ? permisos : [];
    }

    function canModerate(perm) {
        if (!state.group) return false;
        if (isAdmin()) return true;
        return isModerator() && myModPerms().includes(perm);
    }

    function canAdd() {
        return Boolean(state.group && (['all', 'request'].includes(state.group.addPolicy) || isAdmin()));
    }

    function canEdit() {
        return Boolean(state.group && (isAdmin() || state.group.editPolicy === 'all'));
    }

    function memberWord(count) {
        return count === 1 ? 'integrante' : 'integrantes';
    }

    function presenceText(contact) {
        if (!contact) return '';
        if (contact.online) return 'en línea';
        if (!contact.lastSeen) return '';
        /* Misma escalera que el chat (js/presence.js). */
        return window.ZlapyPresence.lastSeenLabel(contact.lastSeen);
    }

    function createdText(timestamp) {
        const date = new Date(timestamp);
        if (!Number.isFinite(date.getTime())) return '';
        return date.toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    function avatarHtml(username, className, withPresence) {
        const src = avatarSrc(username);
        const online = Boolean(contactByUsername(username) && contactByUsername(username).online);
        const dot = withPresence !== false && online ? '<span class="online-dot"></span>' : '';
        const art = src
            ? `<img src="${escapeHtml(src)}" alt="">`
            : escapeHtml(initials(displayName(username) || username));
        return `<span class="${className}" style="${avatarStyle(username)}">${art}${dot}</span>`;
    }

    function showToast(message, kind) {
        if (!message) return;
        window.clearTimeout(state.toastTimer);
        refs.toastText.textContent = message;
        refs.toast.className = 'toast show' + (kind === 'alert' ? ' alert' : '');
        state.toastTimer = window.setTimeout(() => {
            refs.toast.className = 'toast';
        }, 3200);
    }

    function postToParent(type, payload) {
        if (!embedded) return;
        try {
            window.parent.postMessage({ type, ...(payload || {}) }, location.origin);
        } catch (error) {
            console.error('[detalles] No se pudo avisar a la app:', error);
        }
    }

    /* ============ carga de datos ============ */

    async function fetchGroup() {
        /* membersLimit=20: del grupo sólo viaja la primera página de
           integrantes; el resto lo pide /members (paginado). */
        const response = await fetch('/groups/' + encodeURIComponent(groupId) + '?light=1&membersLimit=20', { cache: 'no-store' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(data.error || 'No se pudo cargar el grupo.');
            error.status = response.status;
            throw error;
        }
        if (!data || !data.id) throw new Error('El grupo no está disponible.');
        return data;
    }

    async function fetchMe() {
        try {
            const response = await fetch('/auth/session', { cache: 'no-store' });
            const data = await response.json().catch(() => ({}));
            return data && data.user ? data.user : null;
        } catch {
            return null;
        }
    }

    /* Contactos paginados: loadContacts(true) empieza de cero (init o
        búsqueda); sin argumentos pide la siguiente página (scroll). */
    async function loadContacts(reset = false, query) {
        if (query !== undefined) state.contactsQuery = query || '';
        if (reset) { state.contactsOffset = 0; state.contacts = []; }
        if (state.contactsCargando) return;
        if (!reset && !state.contactsMore) return;
        state.contactsCargando = true;
        try {
            const params = new URLSearchParams({ limit: '40', offset: String(state.contactsOffset) });
            if (state.contactsQuery) params.set('q', state.contactsQuery);
            const response = await fetch('/contacts?' + params.toString(), { cache: 'no-store' });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) return;
            const page = Array.isArray(data.users) ? data.users : [];
            const previos = new Set(state.contacts.map(contact => contact.username));
            state.contacts = state.contacts.concat(page.filter(contact =>
                contact && contact.username && !isSelf(contact.username) && !previos.has(contact.username)));
            state.contactsOffset += page.length;
            state.contactsMore = !!data.more;
            state.contactsTotal = typeof data.total === 'number' ? data.total : 0;
            if (state.picker) renderPicker();
        } catch (error) {
            console.error('[detalles] No se pudieron cargar los contactos:', error);
        } finally {
            state.contactsCargando = false;
        }
    }

    /* Miembros del grupo paginados: la pantalla pide la primera página y
       el resto al deslizar o al tocar «Ver todos». `perfilar=false` pide
       sólo los usuarios (para el selector de añadir, donde no hacen falta
       los perfiles de todos). */
    async function cargarMiembrosPagina(append = false, perfilar = true) {
        if (state.membersCargando) return;
        if (append && !state.membersMore) return;
        if (!append) { state.membersOffset = 0; state.membersPages = []; }
        state.membersCargando = true;
        try {
            const response = await fetch(`/groups/${encodeURIComponent(groupId)}/members?limit=20&offset=${state.membersOffset}`, { cache: 'no-store' });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) return;
            const page = Array.isArray(data.members) ? data.members : [];
            const previos = new Set(state.membersPages);
            state.membersPages = state.membersPages.concat(page.filter(username => !previos.has(username)));
            state.membersOffset = (typeof data.offset === 'number' ? data.offset : state.membersOffset) + page.length;
            state.membersMore = !!data.more;
            state.membersTotal = typeof data.total === 'number' ? data.total : state.membersPages.length;
            if (perfilar) await ensureProfiles(state.membersPages);
            renderMembers();
        } catch (error) {
            console.error('[detalles] No se pudieron cargar los integrantes:', error);
        } finally {
            state.membersCargando = false;
        }
    }

    /* Trae TODAS las páginas de integrantes (sin perfilar): la usa el
       selector de añadir para saber quién ya está dentro. */
    async function asegurarTodosMiembros() {
        let vueltas = 0;
        while (state.membersMore && !state.membersCargando && vueltas++ < 60) {
            const antes = state.membersOffset;
            await cargarMiembrosPagina(true, false);
            if (!state.membersMore || state.membersOffset === antes) break;
        }
        return new Set(state.membersPages);
    }

    /* «Ver todos»: si quedan páginas en el servidor, las trae todas antes
       de desplegar la lista completa. */
    async function verTodosMiembros() {
        if (state.expanded) { state.expanded = false; renderMembers(); return; }
        let vueltas = 0;
        while (state.membersMore && !state.membersCargando && vueltas++ < 50) {
            const antes = state.membersOffset;
            await cargarMiembrosPagina(true);
            if (!state.membersMore || state.membersOffset === antes) break;
        }
        state.expanded = true;
        renderMembers();
    }

    async function loadPreferences() {
        try {
            const response = await fetch('/chat/preferences', { cache: 'no-store' });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) return;
            const muted = Array.isArray(data.mutedPeers) ? data.mutedPeers : [];
            state.muted = muted.includes('group:' + groupId);
        } catch (error) {
            console.error('[detalles] No se pudo leer el estado de silencio:', error);
        }
    }

    function groupProfileNames(group) {
        const names = [...(group.members || [])];
        for (const request of group.joinRequests || []) {
            if (request && request.username) names.push(request.username);
        }
        return [...new Set(names.filter(Boolean))];
    }

    async function ensureProfiles(usernames) {
        const wanted = [...new Set((usernames || []).filter(Boolean))]
            .filter(username => !state.profiles[username]);
        if (!wanted.length) return;
        await Promise.all(wanted.map(async username => {
            try {
                const response = await fetch('/profile?username=' + encodeURIComponent(username), { cache: 'no-store' });
                if (!response.ok) return;
                const profile = await response.json().catch(() => null);
                if (profile && profile.username) state.profiles[username] = profile;
            } catch (error) {
                console.error('[detalles] No se pudo cargar el perfil de @' + username + ':', error);
            }
        }));
    }

    async function post(path, body) {
        const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'No se pudo completar la acción.');
        return data;
    }

    function readPreview() {
        try {
            const parsed = JSON.parse(sessionStorage.getItem(PREVIEW_KEY) || 'null');
            if (parsed && parsed.group && parsed.group.id === groupId) {
                state.group = parsed.group;
                state.me = parsed.me || state.me;
            }
        } catch { }
    }

    /* ============ pintado ============ */

    function renderHeader() {
        const group = state.group;
        const count = (group.members || []).length;
        document.title = (group.name || 'Grupo') + ' — Zlapy';
        refs.topbarName.textContent = 'Detalles del grupo';
        refs.appbarSub.textContent = `${count} ${memberWord(count)}`;
    }

    function renderIdentity() {
        const group = state.group;
        if (group.avatar && typeof group.avatar === 'string') {
            refs.heroAvatarArt.innerHTML = '';
            const img = document.createElement('img');
            img.src = group.avatar;
            img.alt = '';
            refs.heroAvatarArt.append(img);
            return;
        }
        const members = (group.members || []).slice(0, 4);
        if (!members.length) {
            refs.heroAvatarArt.innerHTML =
                `<span class="collage" data-count="1"><span class="collage-tile" style="${avatarStyle(group.id || group.name)}">${escapeHtml(initials(group.name))}</span></span>`;
            return;
        }
        const tiles = members.map(username => {
            const src = avatarSrc(username);
            const art = src
                ? `<img src="${escapeHtml(src)}" alt="">`
                : `<span style="${avatarStyle(username)}">${escapeHtml(initials(displayName(username) || username))}</span>`;
            return `<span class="collage-tile">${art}</span>`;
        }).join('');
        refs.heroAvatarArt.innerHTML = `<span class="collage" data-count="${members.length}">${tiles}</span>`;
    }

    function renderHero() {
        const group = state.group;
        renderIdentity();
        refs.groupName.textContent = group.name || 'Grupo';
        const publicGroup = group.visibility === 'public';
        refs.visibilityPill.innerHTML =
            `<svg class="icon" aria-hidden="true"><use href="#i-${publicGroup ? 'globe' : 'lock'}"></use></svg>${publicGroup ? 'Grupo público' : 'Grupo privado'}`;

        const knownMembers = (group.members || []).filter(username => !isSelf(username));
        const created = createdText(group.createdAt);
        refs.heroMeta.hidden = !created;
        refs.heroMeta.textContent = created ? `Creado el ${created}` : '';
        const allKnown = knownMembers.length > 0 && knownMembers.every(username => Boolean(contactByUsername(username)));
        const online = knownMembers.filter(username => {
            const contact = contactByUsername(username);
            return contact && contact.online;
        }).length;
        refs.heroPresence.hidden = !allKnown || !online;
        refs.heroPresence.textContent = online === 1 ? '1 contacto en línea' : `${online} contactos en línea`;
        refs.heroPresence.title = refs.heroPresence.textContent;

        refs.addQuick.hidden = !canAdd();
        refs.editQuick.hidden = !canEdit();
        refs.muteQuick.classList.toggle('on', state.muted);
        refs.muteQuick.setAttribute('aria-checked', String(state.muted));
        refs.muteQuick.setAttribute('aria-label', state.muted ? 'Reactivar avisos del grupo' : 'Silenciar grupo');
        refs.muteQuick.title = state.muted ? 'Reactivar avisos del grupo' : 'Silenciar grupo';
        refs.muteLabel.textContent = state.muted ? 'Silenciado' : 'Silenciar';
        refs.muteHint.textContent = state.muted ? 'Los avisos de este grupo no sonarán' : 'Los avisos de este grupo sonarán';
        const use = refs.muteIcon.querySelector('use');
        if (use) use.setAttribute('href', state.muted ? '#i-bell-off' : '#i-bell');

        const invite = groupInviteLink();
        refs.inviteCard.hidden = !invite;
        if (invite) refs.inviteLink.textContent = invite.replace(/^https?:\/\//, '');

        refs.deleteBtn.hidden = !isAdmin();
    }

    /* Markdown compartido por la página (grupo e integrantes); si el
       formateador no cargó, cae a texto escapado. */
    function decorateSafe(texto) {
        return typeof window.decorateMarkdownInline === 'function' ? window.decorateMarkdownInline(texto) : escapeHtml(texto);
    }

    function decorateBlockSafe(texto) {
        return typeof window.decorateMarkdownText === 'function' ? window.decorateMarkdownText(texto) : escapeHtml(texto);
    }

    function renderAbout() {
        const group = state.group;
        const description = typeof group.description === 'string' ? group.description.trim() : '';
        /* Sin descripción no hay tarjeta: un bloque «Acerca de» vacío solo
           añade ruido entre la portada y los integrantes. */
        refs.aboutCard.hidden = !description;
        if (!description) return;
        /* La descripción admite el mismo markdown que las burbujas (se
           inserta como HTML ya escapado por el formateador). */
        refs.aboutText.innerHTML = decorateBlockSafe(description);
        refs.aboutText.classList.add('clamped');
        refs.aboutText.classList.remove('is-empty');
        const long = refs.aboutText.scrollHeight > refs.aboutText.clientHeight + 2;
        if (!long) state.aboutExpanded = false;
        refs.aboutText.classList.toggle('clamped', !state.aboutExpanded);
        refs.aboutToggle.hidden = !long;
        refs.aboutToggle.textContent = state.aboutExpanded ? 'Leer menos' : 'Leer más';
        refs.aboutToggle.setAttribute('aria-expanded', String(state.aboutExpanded));
    }

    const INFO_FIELDS = {
        visibility: 'visibility',
        join: 'joinPolicy',
        write: 'writePolicy',
        add: 'addPolicy',
        edit: 'editPolicy',
        mention: 'mentionAllPolicy'
    };

    function renderInfo() {
        const group = state.group;
        const values = {
            visibility: group.visibility,
            join: group.joinPolicy,
            write: group.writePolicy,
            add: group.addPolicy,
            edit: group.editPolicy,
            mention: group.mentionAllPolicy
        };
        refs.infoDetails.querySelectorAll('.info-row[data-info-key]').forEach(row => {
            const key = row.dataset.infoKey;
            row.querySelectorAll('.seg button[data-value]').forEach(button => {
                const active = button.dataset.value === values[key];
                button.classList.toggle('on', active);
                button.setAttribute('aria-pressed', String(active));
                /* Los permisos son cosa de administradores: el resto ve el
                   estado, pero no puede cambiarlo desde aquí. */
                button.disabled = !isAdmin();
            });
        });
        const activeLabel = key => {
            const button = refs.infoDetails.querySelector(`.info-row[data-info-key="${key}"] button.on`);
            return button ? button.textContent.trim() : '';
        };
        refs.infoSummary.textContent =
            `${activeLabel('visibility')} · ${activeLabel('join')} · ${activeLabel('write') === 'Todos' ? 'Todos escriben' : 'Solo admins escriben'}`;
        refs.infoNote.hidden = isAdmin();
        if (refs.banListRow) refs.banListRow.hidden = !canModerate('ban');
    }

    async function updateInfoPolicy(key, value) {
        const field = INFO_FIELDS[key];
        if (!field || !isAdmin() || state.busy || !state.group || state.group[field] === value) return;
        await groupAction({ [field]: value }, 'Permisos actualizados.');
    }

    function memberRank(username) {
        if ((state.group.admins || []).includes(username)) return 0;
        if ((state.group.moderators || []).includes(username)) return 1;
        return 2;
    }

    function memberSort(left, right) {
        const diff = memberRank(left) - memberRank(right);
        if (diff) return diff;
        return displayName(left).localeCompare(displayName(right), 'es', { sensitivity: 'base' });
    }

    function memberRow(username) {
        const admin = (state.group.admins || []).includes(username);
        const moderator = !admin && (state.group.moderators || []).includes(username);
        const modLevel = moderator ? Number((state.group.modLevels || {})[username]) || 0 : 0;
        const contact = contactByUsername(username);
        const presence = contact ? presenceText(contact) : '';
        const subtitle = [(usuarioOculto(username) ? '' : '@' + username), presence].filter(Boolean).join(' · ');
        return `<button class="contact" type="button" data-profile="${escapeHtml(username)}">
            ${avatarHtml(username, 'person-avatar', true)}
            <span class="person-copy">
                <span class="person-name">
                    <b>${escapeHtml(displayName(username))}</b>
                    ${admin ? '<span class="tag admin">Admin</span>' : moderator ? `<span class="tag admin">${modLevel ? 'Mod ' + modLevel : 'Modelador'}</span>` : ''}
                    ${isSelf(username) ? '<span class="tag you">Tú</span>' : ''}
                </span>
                <span class="person-sub">${escapeHtml(subtitle)}</span>
            </span>
            <svg class="icon member-chevron"><use href="#i-chevron"></use></svg>
        </button>`;
    }

    function renderMembers() {
        /* Base: las páginas ya cargadas (el total lo da el servidor, así
           que el contador no depende de cuánto se haya traído). */
        const members = [...state.membersPages].sort(memberSort);
        const total = Math.max(state.membersTotal, members.length);
        if (total < 8 && state.query) {
            state.query = '';
            refs.memberSearch.value = '';
        }
        const query = normalize(state.query);
        const filtered = members.filter(username => {
            if (!query) return true;
            return normalize(`${displayName(username)} ${username}`).includes(query);
        });
        const visible = state.expanded || query ? filtered : filtered.slice(0, LIST_LIMIT);

        const faces = members.slice(0, 5)
            .map(username => avatarHtml(username, 'strip-avatar', false))
            .join('');
        const remaining = total - Math.min(members.length, 5);
        const names = members.map(username => displayName(username));
        const summary = !names.length
            ? ''
            : names.length === 1
                ? names[0]
                : names.length === 2
                    ? `${names[0]} y ${names[1]}`
                    : names.length === 3
                        ? `${names[0]}, ${names[1]} y ${names[2]}`
                        : `${names.slice(0, 2).join(', ')} y ${names.length - 2} más`;
        refs.memberStrip.innerHTML = `<span class="strip-faces">${faces}${remaining > 0 ? `<span class="strip-more">+${remaining}</span>` : ''}</span><span class="strip-label">${escapeHtml(summary)}</span>`;
        refs.memberStrip.hidden = !members.length || Boolean(query);
        refs.memberSearchWrap.hidden = total < 8;

        refs.memberCount.textContent = String(total);
        refs.memberCount.classList.toggle('is-empty', members.length === 0);
        refs.memberList.innerHTML = visible.map(memberRow).join('');
        /* Solo se avisa de lista vacía cuando no hay resultados NI más
           páginas por cargar. Antes la condición estaba invertida y el aviso
           salía con la lista llena. */
        refs.memberEmpty.hidden = state.membersMore || filtered.length > 0;
        refs.clearSearch.hidden = !state.query;
        if (document.activeElement !== refs.memberSearch) refs.memberSearch.value = state.query;
        refs.viewAllBtn.hidden = Boolean(query) || total <= LIST_LIMIT;
        refs.viewAllBtn.textContent = state.expanded ? 'Ver menos' : `Ver todos (${total})`;
    }

    function requestRow(request) {
        const username = typeof request === 'string' ? request : request && request.username;
        if (!username) return '';
        return `<div class="contact">
            ${avatarHtml(username, 'person-avatar', false)}
            <span class="person-copy">
                <span class="person-name"><b>${escapeHtml(displayName(username))}</b></span>
                <span class="person-sub">${usuarioOculto(username) ? '' : '@' + escapeHtml(username)}</span>
            </span>
            <span class="request-actions">
                <button class="icon-action accept" type="button" data-request-action="approve" data-user="${escapeHtml(username)}" aria-label="Aceptar solicitud" title="Aceptar solicitud">
                    <svg class="icon"><use href="#i-check"></use></svg>
                </button>
                <button class="icon-action reject" type="button" data-request-action="reject" data-user="${escapeHtml(username)}" aria-label="Rechazar solicitud" title="Rechazar solicitud">
                    <svg class="icon"><use href="#i-x"></use></svg>
                </button>
            </span>
        </div>`;
    }

    function renderRequests() {
        const requests = canModerate('approve') && Array.isArray(state.group.joinRequests)
            ? state.group.joinRequests.filter(request => request && (typeof request === 'string' || request.username))
            : [];
        refs.requestsCard.hidden = !requests.length;
        refs.requestCount.textContent = String(requests.length);
        refs.requestList.innerHTML = requests.map(requestRow).join('');
    }

    function renderAll() {
        if (!state.group) return;
        renderHeader();
        renderHero();
        renderAbout();
        renderInfo();
        renderRequests();
        renderMembers();
    }

    /* ============ estados ============ */

    function showLoading() {
        refs.loadingState.hidden = false;
        refs.errorState.hidden = true;
        refs.mainContent.hidden = true;
    }

    function showError(error) {
        const status = error && error.status;
        refs.loadingState.hidden = true;
        refs.mainContent.hidden = true;
        refs.errorState.hidden = false;
        refs.topbarName.textContent = 'Detalles del grupo';
        refs.errorTitle.textContent = status === 403
            ? 'No tienes acceso a este grupo'
            : status === 404
                ? 'El grupo ya no está disponible'
                : 'No se pudo abrir el grupo';
        refs.errorText.textContent = (error && error.message)
            || 'Comprueba la conexión e inténtalo de nuevo.';
    }

    function revealGroup() {
        refs.loadingState.hidden = true;
        refs.errorState.hidden = true;
        refs.mainContent.hidden = false;
        renderAll();
    }

    async function refreshGroup() {
        const group = await fetchGroup();
        state.group = group;
        await ensureProfiles(groupProfileNames(group));
        /* La lista de integrantes se recarga desde la primera página: si
           entró o salió gente, las páginas anteriores pueden haber
           cambiado. */
        state.membersOffset = 0;
        state.membersPages = [];
        state.membersMore = true;
        state.membersTotal = 0;
        void cargarMiembrosPagina(false);
        return group;
    }

    /* ============ hojas (modales) ============ */

    function openSheet(content) {
        refs.sheet.innerHTML = content;
        refs.sheetOverlay.hidden = false;
    }

    function settleConfirm(value) {
        const resolve = state.confirmResolve;
        state.confirmResolve = null;
        refs.sheetOverlay.hidden = true;
        refs.sheet.innerHTML = '';
        if (resolve) resolve(value);
    }

    function closeSheet() {
        settleConfirm(false);
    }

    function confirmAction(options) {
        if (state.confirmResolve) settleConfirm(false);
        return new Promise(resolve => {
            state.confirmResolve = resolve;
            openSheet(`<div class="mTitle">${escapeHtml(options.title)}</div>
            <div class="mText">${escapeHtml(options.text)}</div>
            <div class="mBtns">
                <button class="mBtn" type="button" data-confirm="no">Cancelar</button>
                <button class="mBtn peligro" type="button" data-confirm="yes">${escapeHtml(options.confirmLabel || 'Confirmar')}</button>
            </div>`);
        });
    }

    function openProfile(username) {
        if (!username || !state.group) return;
        const contact = contactByUsername(username);
        /* Dirección real para las acciones que el chat necesita (mensaje,
           ver perfil). Solo se conoce si sigue siendo contacto; para los
           demás, el servidor resuelve el alias opaco. */
        const cuenta = contact ? contact.username : username;
        const admin = (state.group.admins || []).includes(username);
        const moderator = !admin && (state.group.moderators || []).includes(username);
        const presence = contact ? presenceText(contact) : '';
        const profile = profileFor(username);
        /* Descripción del integrante (la privacidad la deja fuera si toca):
           markdown de línea y una sola línea, como en el resto de la app. */
        const profileDesc = String((profile && profile.desc) || '').trim();
        const descChars = Array.from(profileDesc);
        const descCorta = descChars.slice(0, 120).join('') + (descChars.length > 120 ? '…' : '');
        const actions = [];

        if (contact && !isSelf(username)) {
            actions.push(`<button class="mBtn sec" type="button" data-sheet-action="message" data-user="${escapeHtml(cuenta)}">Enviar mensaje</button>`);
        }
        if (isAdmin() && !isSelf(username)) {
            actions.push(`<button class="mBtn sec" type="button" data-sheet-action="${admin ? 'remove-admin' : 'make-admin'}" data-user="${escapeHtml(username)}">${admin ? 'Quitar administrador' : 'Hacer administrador'}</button>`);
            if (!admin && moderator) {
                actions.push(`<button class="mBtn sec" type="button" data-sheet-action="edit-moderator" data-user="${escapeHtml(username)}">Editar permisos de modelador</button>`);
                actions.push(`<button class="mBtn sec" type="button" data-sheet-action="remove-moderator" data-user="${escapeHtml(username)}">Quitar modelador</button>`);
            } else if (!admin) {
                actions.push(`<button class="mBtn sec" type="button" data-sheet-action="make-moderator" data-user="${escapeHtml(username)}">Hacer modelador</button>`);
            }
        }
        if (canModerate('ban') && !isSelf(username) && (isAdmin() || !admin)) {
            actions.push(`<button class="mBtn peligro" type="button" data-sheet-action="ban-member" data-user="${escapeHtml(username)}">Banear del grupo</button>`);
        }
        if (!isSelf(username)) {
            /* «Agregar» solo cuando no es contacto: al añadirlo, el selector
               de contactos y la ficha se refrescan con el nuevo. */
            actions.push(`<button class="mBtn sec" type="button" data-sheet-action="${contact ? 'view-profile' : 'add-contact'}" data-user="${escapeHtml(contact ? cuenta : username)}">${contact ? 'Ver perfil' : 'Agregar contacto'}</button>`);
        }

        const name = displayName(username);
        const avatar = avatarHtml(username, 'profile-avatar', false);
        const modLevel = moderator ? Number((state.group.modLevels || {})[username]) || 0 : 0;
        const permisosMod = moderator ? (state.group.modPerms || {})[username] : null;
        /* El admin ve el detalle de permisos; el resto, solo el nivel. */
        const permisosTexto = Array.isArray(permisosMod) && isAdmin()
            ? `<div class="mText">Permisos: ${permisosMod.length
                ? MOD_PERM_LABELS.filter(([perm]) => permisosMod.includes(perm)).map(([, label]) => escapeHtml(label)).join(' · ')
                : 'ninguno'}</div>`
            : '';
        openSheet(`<div class="profile-hero">
            ${avatar}
            <div class="mTitle">${escapeHtml(name)}</div>
            <div class="mText">${usuarioOculto(username) ? '' : '@' + escapeHtml(username)}${presence ? (usuarioOculto(username) ? escapeHtml(presence) : ' · ' + escapeHtml(presence)) : ''}</div>
            ${admin ? '<span class="tag admin profile-role">Administrador</span>'
                : moderator ? `<span class="tag admin profile-role">${modLevel ? 'Modelador · nivel ' + modLevel : 'Modelador'}</span>` : ''}
        </div>
        ${permisosTexto}
        ${descCorta ? `<div class="profile-desc sheetMarkdown">${decorateSafe(descCorta)}</div>` : ''}
        ${actions.length ? `<div class="mBtns">${actions.join('')}</div>` : ''}
        ${canModerate('kick') && !isSelf(username) && (isAdmin() || !admin) ? `<div class="mBtns"><button class="mBtn peligro" type="button" data-sheet-action="remove-member" data-user="${escapeHtml(username)}">Quitar del grupo</button></div>` : ''}
        <div class="mBtns">
            <button class="mBtn" type="button" data-sheet-action="close">Cerrar</button>
        </div>`);
    }

    /* ============ acciones sobre el grupo ============ */

    async function groupAction(payload, message) {
        if (state.busy || !state.group) return;
        state.busy = true;
        try {
            await post('/groups/' + encodeURIComponent(state.group.id), payload);
            await refreshGroup();
            renderAll();
            showToast(message, 'check');
        } catch (error) {
            console.error('[detalles] No se pudo actualizar el grupo:', error);
            showToast(error.message || 'No se pudo actualizar el grupo.', 'alert');
        } finally {
            state.busy = false;
        }
    }

    function makeAdmin(username) {
        closeSheet();
        return groupAction({ approveAdmin: username }, 'Ahora es administrador.');
    }

    function removeAdmin(username) {
        closeSheet();
        return groupAction({ removeAdmin: username }, 'Ya no es administrador.');
    }

    const MOD_PERM_LABELS = [
        ['approve', 'Aprobar solicitudes de entrada'],
        ['kick', 'Expulsar integrantes'],
        ['ban', 'Gestionar la lista negra'],
        ['delete', 'Borrar mensajes ajenos']
    ];

    /* El admin elige los permisos al nombrar al modelador (y puede editarlos
       después sin quitarlo). */
    function currentModPerms(username) {
        const mapa = (state.group && state.group.modPerms) || {};
        return Array.isArray(mapa[username]) ? mapa[username] : [];
    }

    function openModeratorPerms(username, editing) {
        const actuales = editing ? currentModPerms(username) : MOD_PERM_LABELS.map(([perm]) => perm);
        openSheet(`<div class="mTitle">${editing ? 'Editar permisos' : 'Permisos del modelador'}</div>
            <div class="mText">Elige qué puede hacer ${escapeHtml(displayName(username))} en el grupo.</div>
            ${MOD_PERM_LABELS.map(([perm, label]) => `<label class="mRow"><input type="checkbox" data-mod-perm="${perm}" ${actuales.includes(perm) ? 'checked' : ''}><span class="mSwitch" aria-hidden="true"></span><div class="meta"><div class="name">${label}</div></div></label>`).join('')}
            <div class="mBtns">
                <button class="mBtn" type="button" data-sheet-action="close">Cancelar</button>
                <button class="mBtn" type="button" id="modPermsOk">${editing ? 'Guardar permisos' : 'Nombrar modelador'}</button>
            </div>`);
        const confirmar = refs.sheet.querySelector('#modPermsOk');
        if (confirmar) confirmar.onclick = () => {
            const perms = [...refs.sheet.querySelectorAll('input[data-mod-perm]:checked')].map(input => input.dataset.modPerm);
            closeSheet();
            groupAction({ approveModerator: username, modPerms: perms }, editing ? 'Permisos actualizados.' : 'Ahora es modelador.');
        };
    }

    function makeModerator(username) {
        openModeratorPerms(username, false);
    }

    function editModerator(username) {
        openModeratorPerms(username, true);
    }

    function removeModerator(username) {
        closeSheet();
        return groupAction({ removeModerator: username }, 'Ya no es modelador.');
    }

    async function banMember(username) {
        const name = displayName(username);
        const ok = await confirmAction({
            title: 'Banear del grupo',
            text: `¿Quieres banear a ${name}? No podrá volver a unirse hasta que un admin lo levante.`,
            confirmLabel: 'Banear'
        });
        if (!ok) return;
        await groupAction({ banMember: username }, 'Integrante baneado.');
    }

    function unbanMember(username) {
        return groupAction({ unbanMember: username }, 'Cuenta desbaneada.');
    }

    function openBanList() {
        const banned = Array.isArray(state.group.banned) ? state.group.banned : [];
        openSheet(`<div class="mTitle">Lista negra</div>
            <div class="mText">Estas cuentas no pueden volver a unirse (ni por enlace, ni por solicitud, ni añadidas por otros).</div>
            ${banned.length
                ? banned.map(name => `<div class="mRow"><span>${escapeHtml(displayName(name))}</span><button class="mBtn sec" type="button" data-sheet-action="unban-member" data-user="${escapeHtml(name)}">Desbanear</button></div>`).join('')
                : '<div class="mText">No hay cuentas en la lista.</div>'}
            <div class="mBtns"><button class="mBtn" type="button" data-sheet-action="close">Cerrar</button></div>`);
    }

    async function removeMember(username) {
        const name = displayName(username);
        const ok = await confirmAction({
            title: 'Quitar del grupo',
            text: usuarioOculto(username) ? `¿Quieres quitar a ${name} del grupo?` : `¿Quieres quitar a ${name} (@${username}) del grupo?`,
            confirmLabel: 'Quitar'
        });
        if (!ok) return;
        await groupAction({ removeMember: username }, 'Integrante eliminado.');
    }

    function approveRequest(username) {
        return groupAction({ approveJoin: username }, 'Solicitud aceptada.');
    }

    function rejectRequest(username) {
        return groupAction({ rejectJoin: username }, 'Solicitud rechazada.');
    }

    async function toggleMute() {
        if (!state.group || state.busy) return;
        const next = !state.muted;
        state.muted = next;
        renderHero();
        try {
            await post('/chat/preferences', {
                targets: ['group:' + state.group.id],
                muted: next
            });
            showToast(next ? 'Grupo silenciado.' : 'Avisos del grupo activados.', 'check');
        } catch (error) {
            state.muted = !next;
            renderHero();
            showToast(error.message || 'No se pudo cambiar el silencio.', 'alert');
        }
    }

    /* ============ selector de personas (añadir / compartir) ============ */

    function openPeoplePicker(mode) {
        if (!state.group) return;
        const adding = mode === 'add';
        /* El conjunto de integrantes sale de las páginas ya cargadas; en
           modo añadir se completa en segundo plano (sin perfilar) para
           filtrar bien a quien ya está dentro. */
        if (adding) {
            void asegurarTodosMiembros().then(() => {
                if (state.picker && state.picker.mode === 'add') renderPicker();
            });
        }
        state.picker = { mode, selected: new Set(), query: '' };
        refs.peopleTitle.textContent = adding ? 'Añadir participantes' : 'Compartir grupo';
        refs.peopleOk.textContent = adding ? 'Añadir' : 'Compartir';
        window.clearTimeout(state.copyTimer);
        refs.copyInviteBtn.classList.remove('copied');
        refs.copyInviteBtn.textContent = 'Copiar enlace de invitación';
        refs.copyInviteRow.hidden = adding || !state.group.inviteCode;
        refs.peopleSearch.value = '';
        refs.pickerOverlay.hidden = false;
        renderPicker();
        /* El selector se abre SIEMPRE con los contactos cargados: antes los
           pedía solo el modo «añadir» y en «Compartir grupo» (desde los
           detalles) salía «Todavía no tienes contactos.» teniéndolos. */
        if (!state.contacts.length && !state.contactsCargando) void loadContacts(true);
        refs.peopleSearch.focus({ preventScroll: true });
    }

    /* Texto del selector vacío: se calcula AL PINTAR (no al abrir), porque
       la primera página de contactos puede llegar después. */
    function pickerEmptyText(picker) {
        if (state.contactsCargando && !state.contacts.length) return 'Cargando contactos…';
        if (!state.contacts.length) return 'Todavía no tienes contactos.';
        const members = new Set(state.membersPages);
        const adding = picker.mode === 'add';
        if (!state.contacts.some(contact => !adding || !members.has(contact.username)))
            return adding ? 'Tus contactos ya están en el grupo.' : 'No hay contactos que coincidan.';
        return 'No hay contactos que coincidan.';
    }

    function closePeoplePicker() {
        refs.pickerOverlay.hidden = true;
        state.picker = null;
        state.busy = false;
    }

    function renderPicker() {
        const picker = state.picker;
        if (!picker) return;
        const members = new Set(state.membersPages);
        /* Los integrantes con el @usuario oculto llegan como alias (UUID):
           para no ofrecer «añadir» a quien ya está dentro se compara también
           por el id del perfil cargado. */
        const memberIds = new Set(state.membersPages.map(name => (profileFor(name) || {}).id).filter(Boolean));
        const query = normalize(picker.query);
        const candidates = state.contacts.filter(contact => {
            if (picker.mode === 'add' && (members.has(contact.username) || (contact.id && memberIds.has(contact.id)))) return false;
            return !query || normalize(`${displayName(contact.username)} ${contact.username}`).includes(query);
        });
        refs.peopleList.innerHTML = candidates.length
            ? candidates.map(contact => {
                const username = contact.username;
                const checked = picker.selected.has(username);
                const src = avatarSrc(username);
                const art = src
                    ? `<img src="${escapeHtml(src)}" alt="">`
                    : escapeHtml(initials(displayName(username) || username));
                return `<label class="pickerPerson">
                    <input type="checkbox" value="${escapeHtml(username)}" ${checked ? 'checked' : ''}>
                    <span class="mSwitch" aria-hidden="true"></span>
                    <span class="av" style="${avatarStyle(username)}">${art}</span>
                    <span class="meta"><b>${escapeHtml(displayName(username))}</b>${usuarioOculto(username) ? '' : '<span class="sub">@' + escapeHtml(username) + '</span>'}</span>
                </label>`;
            }).join('')
            : `<div class="help">${escapeHtml(pickerEmptyText(picker))}</div>`;
        refs.peopleOk.disabled = !picker.selected.size || state.busy;
        updatePickerHint(picker);
    }

    function updatePickerHint(picker) {
        const names = [...picker.selected].map(username => displayName(username));
        refs.peopleHint.textContent = names.length
            ? `Seleccionados: ${names.join(', ')}`
            : 'Ningún contacto seleccionado';
    }

    async function addSelectedMembers(selected) {
        let added = 0;
        for (const username of selected) {
            try {
                await post('/groups/' + encodeURIComponent(state.group.id), { addMember: username });
                added += 1;
            } catch (error) {
                showToast(error.message || 'No se pudo añadir al integrante.', 'alert');
                break;
            }
        }
        if (!added) return;
        await refreshGroup();
        renderAll();
        showToast(added === 1 ? 'Integrante añadido.' : `Integrantes añadidos: ${added}.`, 'check');
    }

    async function shareInvite(selected) {
        if (!state.group.inviteCode) {
            showToast('No tienes una invitación disponible para compartir.', 'alert');
            return;
        }
        let shared = 0;
        for (const username of selected) {
            try {
                await post('/send', {
                    to: username,
                    kind: 'group-invite',
                    groupId: state.group.id,
                    inviteCode: state.group.inviteCode
                });
                shared += 1;
            } catch (error) {
                console.error('[detalles] No se pudo compartir la invitación:', error);
            }
        }
        showToast(shared
            ? `Invitación compartida en ${shared} chat${shared === 1 ? '' : 's'}.`
            : 'No se pudo compartir la invitación.', shared ? 'check' : 'alert');
    }

    /* El enlace lleva el ID personalizado cuando el grupo la tiene (más
       corta y memorable); el servidor resuelve igual por id interna. */
    function groupInviteLink() {
        if (!state.group || !state.group.inviteCode) return '';
        const groupRef = state.group.customId || state.group.id;
        return `${location.origin}/?join=${encodeURIComponent(groupRef)}&code=${encodeURIComponent(state.group.inviteCode)}`;
    }

    async function copyInviteLink() {
        const link = groupInviteLink();
        if (!link) {
            showToast('No tienes una invitación disponible para compartir.', 'alert');
            return;
        }
        try {
            if (navigator.clipboard && window.isSecureContext) {
                await navigator.clipboard.writeText(link);
            } else {
                const field = document.createElement('textarea');
                field.value = link;
                field.setAttribute('readonly', '');
                field.style.position = 'fixed';
                field.style.left = '-9999px';
                document.body.append(field);
                field.select();
                field.setSelectionRange(0, field.value.length);
                const copied = document.execCommand('copy');
                field.remove();
                if (!copied) throw new Error('copy');
            }
            refs.copyInviteBtn.textContent = 'Enlace copiado';
            refs.copyInviteBtn.classList.add('copied');
            window.clearTimeout(state.copyTimer);
            state.copyTimer = window.setTimeout(() => {
                refs.copyInviteBtn.textContent = 'Copiar enlace de invitación';
                refs.copyInviteBtn.classList.remove('copied');
            }, 2000);
        } catch (error) {
            console.error('[detalles] No se pudo copiar el enlace:', error);
            showToast('No se pudo copiar el enlace.', 'alert');
        }
    }

    async function confirmPickerSelection() {
        const picker = state.picker;
        if (!picker || !picker.selected.size || state.busy) return;
        const selected = [...picker.selected];
        state.busy = true;
        refs.peopleOk.disabled = true;
        try {
            if (picker.mode === 'add') await addSelectedMembers(selected);
            else await shareInvite(selected);
        } catch (error) {
            showToast(error.message || 'No se pudo completar la acción.', 'alert');
        } finally {
            state.busy = false;
            closePeoplePicker();
        }
    }

    function finishGroupRemoval(type) {
        try { sessionStorage.removeItem(PREVIEW_KEY); } catch { }
        if (embedded) {
            postToParent(type, { groupId: state.group.id });
            window.setTimeout(() => {
                if (!state.group) return;
                showToast(type === 'zlapy:group-deleted' ? 'Grupo eliminado.' : 'Saliste del grupo.', 'check');
                goBack();
            }, 1200);
            return;
        }
        location.assign('/');
    }

    async function leaveGroup() {
        if (!state.group || state.busy) return;
        const ok = await confirmAction({
            title: 'Salir del grupo',
            text: `¿Seguro que quieres salir de "${state.group.name}"? Dejarás de recibir sus mensajes.`,
            confirmLabel: 'Salir'
        });
        if (!ok) return;
        state.busy = true;
        try {
            await post('/groups/' + encodeURIComponent(state.group.id), { leave: true });
            finishGroupRemoval('zlapy:group-left');
        } catch (error) {
            showToast(error.message || 'No se pudo salir del grupo.', 'alert');
        } finally {
            state.busy = false;
        }
    }

    async function deleteGroup() {
        if (!state.group || !isAdmin() || state.busy) return;
        const ok = await confirmAction({
            title: 'Eliminar grupo',
            text: `Se eliminará "${state.group.name}" para todos los integrantes y no se podrá recuperar.`,
            confirmLabel: 'Eliminar para todos'
        });
        if (!ok) return;
        state.busy = true;
        try {
            await post('/groups/' + encodeURIComponent(state.group.id), { deleteGroup: true });
            finishGroupRemoval('zlapy:group-deleted');
        } catch (error) {
            showToast(error.message || 'No se pudo eliminar el grupo.', 'alert');
        } finally {
            state.busy = false;
        }
    }

    function requestEdit() {
        if (!state.group || !canEdit()) return;
        if (embedded) {
            postToParent('zlapy:edit-group', { groupId: state.group.id });
            return;
        }
        location.assign('/group-create.html?mode=edit&id=' + encodeURIComponent(state.group.id));
    }

    function goBack() {
        if (embedded) {
            postToParent('zlapy:group-details-close');
            return;
        }
        if (history.length > 1) history.back();
        else location.assign('/');
    }

    function handleSheetAction(action, username) {
        if (action === 'close') {
            closeSheet();
            return;
        }
        if (action === 'message') {
            closeSheet();
            if (embedded) postToParent('zlapy:open-chat', { username });
            else showToast('Abre el chat desde la app para enviar un mensaje.', 'alert');
            return;
        }
        if (action === 'view-profile' || action === 'add-contact') {
            const target = username;
            if (action === 'view-profile') {
                closeSheet();
                if (embedded) postToParent('zlapy:open-contact', { username: target });
                else showToast('Abre su perfil desde la app.', 'alert');
                return;
            }
            addContactFromSheet(target);
            return;
        }
        if (action === 'make-admin') {
            makeAdmin(username);
            return;
        }
        if (action === 'remove-admin') {
            removeAdmin(username);
            return;
        }
        if (action === 'remove-member') {
            closeSheet();
            removeMember(username);
            return;
        }
        if (action === 'make-moderator') {
            makeModerator(username);
            return;
        }
        if (action === 'edit-moderator') {
            editModerator(username);
            return;
        }
        if (action === 'remove-moderator') {
            removeModerator(username);
            return;
        }
        if (action === 'ban-member') {
            closeSheet();
            banMember(username);
            return;
        }
        if (action === 'unban-member') {
            unbanMember(username);
            return;
        }
    }

    /* Añadir a un integrante como contacto desde su ficha: tras el POST,
       entra en la lista local (selector de compartir y fichas siguientes). */
    async function addContactFromSheet(username) {
        if (!username || isSelf(username)) return;
        try {
            await post('/contacts', { username });
            if (!state.contacts.some(contact => contact.username === username)) state.contacts.push({ username });
            await ensureProfiles([username]);
            closeSheet();
            showToast('Contacto añadido.', 'check');
        } catch (error) {
            showToast(error.message || 'No se pudo añadir el contacto.', 'alert');
        }
    }

    /* ============ eventos ============ */

    function bindEvents() {
        /* En escritorio el cierre se representa con ✕ (patrón de los paneles
           de WhatsApp Desktop); en Android se mantiene la flecha atrás. */
        if (!/Android/i.test(navigator.userAgent)) {
            const use = refs.backBtn.querySelector('use');
            if (use) use.setAttribute('href', '#i-x');
            refs.backBtn.setAttribute('aria-label', 'Cerrar detalles del grupo');
            refs.backBtn.setAttribute('title', 'Cerrar');
        }
        refs.backBtn.addEventListener('click', goBack);
        refs.errorBackBtn.addEventListener('click', goBack);
        refs.retryBtn.addEventListener('click', () => location.reload());
        refs.editQuick.addEventListener('click', requestEdit);
        refs.infoDetails.addEventListener('click', event => {
            const button = event.target.closest('.seg button[data-value]');
            const row = button && button.closest('.info-row[data-info-key]');
            if (!row) return;
            updateInfoPolicy(row.dataset.infoKey, button.dataset.value);
        });
        if (refs.banListBtn) refs.banListBtn.addEventListener('click', openBanList);

        refs.addQuick.addEventListener('click', () => openPeoplePicker('add'));
        refs.shareQuick.addEventListener('click', () => openPeoplePicker('share'));
        refs.muteQuick.addEventListener('click', toggleMute);

        refs.aboutToggle.addEventListener('click', () => {
            state.aboutExpanded = !state.aboutExpanded;
            renderAbout();
        });

        refs.memberSearch.addEventListener('input', event => {
            state.query = event.target.value;
            renderMembers();
        });
        refs.clearSearch.addEventListener('click', () => {
            state.query = '';
            refs.memberSearch.value = '';
            renderMembers();
            refs.memberSearch.focus();
        });
        refs.viewAllBtn.addEventListener('click', () => { void verTodosMiembros(); });
        /* Paginación al deslizar: UN listener en captura cubre tanto el
           scroll de la página (.scroll) como el del selector (overlay),
           porque ninguna de las dos listas scrollea por su cuenta. */
        document.addEventListener('scroll', () => {
            const pickerAbierto = refs.pickerOverlay && !refs.pickerOverlay.hidden;
            const cerca = el => {
                const r = el.getBoundingClientRect();
                return r.height > 0 && r.bottom < window.innerHeight + 300;
            };
            if (pickerAbierto) {
                if (state.contactsMore && !state.contactsCargando && cerca(refs.peopleList)) void loadContacts();
            } else if (state.membersMore && !state.membersCargando && cerca(refs.memberList)) {
                void cargarMiembrosPagina(true);
            }
        }, { passive: true, capture: true });
        refs.memberList.addEventListener('click', event => {
            const row = event.target.closest('[data-profile]');
            if (row) openProfile(row.dataset.profile);
        });

        refs.requestList.addEventListener('click', event => {
            const button = event.target.closest('[data-request-action]');
            if (!button) return;
            const username = button.dataset.user;
            if (button.dataset.requestAction === 'approve') approveRequest(username);
            else rejectRequest(username);
        });

        refs.leaveBtn.addEventListener('click', leaveGroup);
        refs.deleteBtn.addEventListener('click', deleteGroup);

        refs.pickerOverlay.addEventListener('click', event => {
            if (event.target === refs.pickerOverlay) {
                closePeoplePicker();
                return;
            }
            const action = event.target.closest('[data-action]');
            if (!action) return;
            if (action.dataset.action === 'close') closePeoplePicker();
            else if (action.dataset.action === 'ok') confirmPickerSelection();
        });
        refs.peopleSearch.addEventListener('input', event => {
            if (!state.picker) return;
            state.picker.query = event.target.value;
            renderPicker();
            /* La búsqueda la filtra el servidor (usuario o nombre): se
               reinicia la paginación con el texto escrito. */
            clearTimeout(state.picker.searchTimer);
            state.picker.searchTimer = setTimeout(() => {
                void loadContacts(true, state.picker ? state.picker.query : '');
            }, 180);
        });
        refs.peopleList.addEventListener('change', event => {
            const input = event.target.closest('input[type="checkbox"]');
            if (!input || !state.picker) return;
            if (input.checked) state.picker.selected.add(input.value);
            else state.picker.selected.delete(input.value);
            refs.peopleOk.disabled = !state.picker.selected.size || state.busy;
            updatePickerHint(state.picker);
        });
        refs.copyInviteBtn.addEventListener('click', copyInviteLink);
        refs.copyInviteMain.addEventListener('click', copyInviteLink);

        refs.sheetOverlay.addEventListener('click', event => {
            if (event.target === refs.sheetOverlay) closeSheet();
        });
        refs.sheet.addEventListener('click', event => {
            const confirmButton = event.target.closest('[data-confirm]');
            if (confirmButton) {
                settleConfirm(confirmButton.dataset.confirm === 'yes');
                return;
            }
            const action = event.target.closest('[data-sheet-action]');
            if (action) handleSheetAction(action.dataset.sheetAction, action.dataset.user || '');
        });

        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            if (!refs.pickerOverlay.hidden) closePeoplePicker();
            else if (!refs.sheetOverlay.hidden) closeSheet();
        });
    }

    /* ============ arranque ============ */

    async function init() {
        bindEvents();
        if (!groupId) {
            showError(new Error('Falta el identificador del grupo.'));
            return;
        }

        readPreview();
        if (state.group) {
            revealGroup();
        } else {
            showLoading();
        }

        try {
            const [me, group] = await Promise.all([fetchMe(), fetchGroup()]);
            if (me) state.me = me;
            state.group = group;
            /* loadContacts(true): reset explícito — sin él la primera
               llamada salía temprano (contactsMore arranca en false) y la
               página de detalles se quedaba sin contactos. */
            await Promise.all([loadContacts(true), loadPreferences(), cargarMiembrosPagina(false)]);
            await ensureProfiles([...groupProfileNames(group), ...state.contacts.map(contact => contact.username)]);
            revealGroup();
        } catch (error) {
            console.error('[detalles] No se pudo cargar el grupo:', error);
            if (state.group) {
                revealGroup();
                showToast('No se pudo actualizar la información del grupo.', 'alert');
            } else {
                showError(error);
            }
        }
    }

    init();
})();
