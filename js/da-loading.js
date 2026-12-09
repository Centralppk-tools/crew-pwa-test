/**
 * Единый реестр загрузок: колесо + теги операций, ошибки через toast.
 * Сетевой бейдж: только через setNetworkStatus.
 */
(function (global) {
    'use strict';

    const tasks = new Map();
    let networkMode = 'online';
    let offlineLatched = false;
    let syncDepth = 0;
    let syncLabel = 'Синхронизация';
    let blockingSequence = 0;
    let activeBlockingSession = null;
    const blockingSessions = [];

    function noop() { /* optional hook */ }

    function abortError() {
        try {
            return new DOMException('Операция отменена', 'AbortError');
        } catch (_) {
            const err = new Error('Операция отменена');
            err.name = 'AbortError';
            return err;
        }
    }

    function releaseDocumentScroll() {
        try {
            const root = global.document?.documentElement;
            const body = global.document?.body;
            root?.classList?.remove('da-auth-booting', 'da-scroll-lock');
            body?.classList?.remove('da-scroll-lock', 'auth-locked-scroll');
            if (root) {
                root.style.removeProperty('overflow');
            }
            if (body) {
                body.style.removeProperty('overflow');
            }
        } catch (_) { /* */ }
    }

    function endAuthBootShell() {
        releaseDocumentScroll();
        try {
            const shell = global.document?.getElementById('daLoadShell');
            if (shell) {
                shell.setAttribute('hidden', '');
                shell.classList.add('is-hiding');
                shell.setAttribute('aria-busy', 'false');
            }
        } catch (_) { /* */ }
    }

    function getBlockingShellParts() {
        const doc = global.document;
        return {
            root: doc?.documentElement,
            shell: doc?.getElementById('daLoadShell'),
            title: doc?.getElementById('daLoadTitle'),
            tags: doc?.getElementById('daLoadTags'),
            recovery: doc?.getElementById('daLoadRecovery'),
            offlineButton: doc?.getElementById('daLoadOfflineBtn'),
            resetButton: doc?.getElementById('daLoadResetBtn'),
        };
    }

    function showBlockingShell(session) {
        const parts = getBlockingShellParts();
        parts.root?.classList?.add('da-blocking-loading', 'da-scroll-lock');
        if (parts.title) parts.title.textContent = session.title;
        if (parts.tags) parts.tags.innerHTML = `<span class="da-load-tag">${session.label}</span>`;
        if (parts.recovery) parts.recovery.hidden = true;
        if (parts.offlineButton) {
            parts.offlineButton.textContent = session.offlineLabel;
            parts.offlineButton.hidden = true;
            parts.offlineButton.onclick = () => session.openOffline();
        }
        if (parts.resetButton) parts.resetButton.hidden = true;
        if (parts.shell) {
            parts.shell.hidden = false;
            parts.shell.classList.remove('is-hiding');
            parts.shell.setAttribute('aria-busy', 'true');
        }
    }

    function revealBlockingOfflineButton(session) {
        if (activeBlockingSession !== session || session.settled) return;
        const { recovery, offlineButton } = getBlockingShellParts();
        if (recovery) recovery.hidden = false;
        if (offlineButton) offlineButton.hidden = false;
    }

    function hideBlockingShell(session) {
        if (activeBlockingSession && activeBlockingSession !== session) return;
        const parts = getBlockingShellParts();
        parts.root?.classList?.remove('da-blocking-loading', 'da-scroll-lock');
        if (parts.offlineButton) parts.offlineButton.onclick = null;
        if (parts.recovery) parts.recovery.hidden = true;
        if (parts.resetButton) parts.resetButton.hidden = false;
        if (parts.shell && !parts.root?.classList?.contains('da-auth-booting')) {
            parts.shell.setAttribute('hidden', '');
            parts.shell.classList.add('is-hiding');
            parts.shell.setAttribute('aria-busy', 'false');
        }
        releaseDocumentScroll();
    }

    function finishBlockingSession(session) {
        const index = blockingSessions.indexOf(session);
        if (index >= 0) blockingSessions.splice(index, 1);
        if (activeBlockingSession !== session) return;
        const next = blockingSessions.at(-1);
        if (!next) hideBlockingShell(session);
        activeBlockingSession = next || null;
        if (next) {
            showBlockingShell(next);
            if (next.canOpenOffline) revealBlockingOfflineButton(next);
        }
    }

    /**
     * Запускает запрос, без которого экран пуст. Через delayMs показывает отмену
     * и гарантирует, что поздний ответ отменённой сессии не попадёт в UI.
     * @param {{id?:string,label?:string,title?:string,offlineLabel?:string,delayMs?:number,onOffline?:Function}} options
     * @param {(context:{signal:AbortSignal,isCurrent:Function,throwIfCancelled:Function})=>Promise<*>} worker
     */
    async function runBlockingSession(options, worker) {
        const opts = options && typeof options === 'object' ? options : {};
        if (typeof worker !== 'function') throw new TypeError('runBlockingSession: worker is required');

        const controller = new AbortController();
        opts.signal?.throwIfAborted();
        const session = {
            id: String(opts.id || `blocking-${++blockingSequence}`),
            label: String(opts.label || 'Получение данных…'),
            title: String(opts.title || 'Загрузка…'),
            offlineLabel: String(opts.offlineLabel || 'Работать офлайн'),
            controller,
            cancelled: false,
            settled: false,
            timer: 0,
            openOffline: () => {
                if (session.settled || session.cancelled) return;
                session.cancelled = true;
                controller.abort(abortError());
                finishBlockingSession(session);
                try { opts.onOffline?.(); } catch (_) { /* UI fallback is best-effort */ }
            },
        };
        opts.signal?.addEventListener('abort', session.openOffline, { once: true });
        blockingSessions.push(session);
        activeBlockingSession = session;
        showBlockingShell(session);
        session.timer = global.setTimeout(
            () => {
                session.canOpenOffline = true;
                revealBlockingOfflineButton(session);
            },
            Math.max(0, Number(opts.delayMs) || 2000)
        );

        const context = {
            signal: controller.signal,
            isCurrent: () => !session.settled && !session.cancelled,
            throwIfCancelled: () => {
                if (session.cancelled || controller.signal.aborted) throw abortError();
            },
        };

        try {
            const value = await worker(context);
            context.throwIfCancelled();
            return value;
        } finally {
            session.settled = true;
            opts.signal?.removeEventListener('abort', session.openOffline);
            global.clearTimeout(session.timer);
            finishBlockingSession(session);
        }
    }

    function abortCurrentBlockingSession() {
        activeBlockingSession?.openOffline?.();
    }

    function applyNetworkBadge() {
        const badges = global.document?.querySelectorAll?.('.crew-sync-badge');
        if (!badges || !badges.length) return;

        if (offlineLatched || networkMode === 'offline') {
            badges.forEach((el) => {
                el.textContent = 'Офлайн';
                el.hidden = false;
                el.classList.add('is-offline-active');
                el.classList.remove('is-sync-active', 'is-hiding');
                el.setAttribute('aria-busy', 'false');
            });
            return;
        }

        if (syncDepth > 0 || networkMode === 'syncing') {
            const label = String(syncLabel || 'Синхронизация').trim() || 'Синхронизация';
            badges.forEach((el) => {
                el.textContent = label;
                el.hidden = false;
                el.classList.remove('is-offline-active', 'is-hiding');
                el.classList.add('is-sync-active');
                el.setAttribute('aria-busy', 'true');
            });
            return;
        }

        badges.forEach((el) => {
            el.classList.remove('is-sync-active', 'is-offline-active', 'is-hiding');
            el.hidden = true;
            el.setAttribute('aria-busy', 'false');
        });
    }

    /**
     * @param {'online'|'syncing'|'offline'} mode
     * @param {{ label?: string, force?: boolean }} [options]
     */
    function setNetworkStatus(mode, options) {
        const opts = options && typeof options === 'object' ? options : {};
        const m = mode === 'syncing' || mode === 'offline' ? mode : 'online';

        if (m === 'offline') {
            offlineLatched = true;
            networkMode = 'offline';
            applyNetworkBadge();
            return;
        }

        if (m === 'syncing') {
            if (opts.label) syncLabel = String(opts.label);
            if (!offlineLatched) networkMode = 'syncing';
            applyNetworkBadge();
            return;
        }

        if (opts.force === true) {
            offlineLatched = false;
        }
        if (!offlineLatched) {
            networkMode = 'online';
        }
        applyNetworkBadge();
    }

    function confirmNetworkOnline() {
        offlineLatched = false;
        networkMode = syncDepth > 0 ? 'syncing' : 'online';
        applyNetworkBadge();
    }

    function isOfflineLatched() {
        return offlineLatched;
    }

    function beginNetworkSync(label) {
        syncDepth += 1;
        if (label) syncLabel = String(label);
        if (!offlineLatched) networkMode = 'syncing';
        applyNetworkBadge();
    }

    function endNetworkSync() {
        syncDepth = Math.max(0, syncDepth - 1);
        if (syncDepth === 0 && !offlineLatched) {
            networkMode = 'online';
        }
        applyNetworkBadge();
    }

    function resetNetworkSync() {
        syncDepth = 0;
        if (!offlineLatched) {
            networkMode = 'online';
        }
        applyNetworkBadge();
    }

    function error(message, durationMs) {
        const text = String(message || '').trim() || 'Не удалось выполнить операцию';
        if (typeof global.showDaErrorToast === 'function') {
            global.showDaErrorToast(text, durationMs);
            return;
        }
        if (typeof global.showDaActionToast === 'function') {
            global.showDaActionToast(text, durationMs);
        }
    }

    function start(id, label) {
        const key = String(id || '').trim() || `task_${tasks.size + 1}`;
        tasks.set(key, String(label || key).trim() || key);
        return key;
    }

    function end(id) {
        tasks.delete(String(id || '').trim());
    }

    async function run(id, label, fn) {
        start(id, label);
        try {
            return await fn();
        } catch (err) {
            const msg = err && err.message ? String(err.message) : 'Ошибка загрузки';
            error(msg);
            throw err;
        } finally {
            end(id);
        }
    }

    global.DaLoad = {
        start,
        end,
        run,
        runBlockingSession,
        abortCurrentBlockingSession,
        isBlocking: () => Boolean(activeBlockingSession && !activeBlockingSession.settled),
        releaseBoot: endAuthBootShell,
        releaseDocumentScroll,
        holdBoot: () => {
            try {
                global.document?.documentElement?.classList?.add('da-auth-booting');
                const shell = global.document?.getElementById('daLoadShell');
                if (shell) {
                    shell.removeAttribute('hidden');
                    shell.classList.remove('is-hiding');
                    shell.setAttribute('aria-busy', 'true');
                }
            } catch (_) { /* */ }
        },
        error,
        armBootFailsafe: noop,
        showBootRecovery: noop,
        isActive: () => tasks.size > 0,
        setNetworkStatus,
        confirmNetworkOnline,
        isOfflineLatched,
        beginNetworkSync,
        endNetworkSync,
        resetNetworkSync,
    };

    global.setNetworkStatus = setNetworkStatus;
    global.confirmNetworkOnline = confirmNetworkOnline;
})(typeof window !== 'undefined' ? window : globalThis);