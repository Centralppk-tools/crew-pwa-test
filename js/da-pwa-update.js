(function (global) {
    'use strict';

    const POLICY_PATH = './data/pwa-update-policy.json';
    const RELOAD_KEY = 'da_pwa_reload_target';
    const VERSION_FORMAT = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

    function compareVersions(left, right) {
        const a = left.split('.').map(Number);
        const b = right.split('.').map(Number);
        return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    }

    function report(phase, kind = 'success', path = './sw.js', status) {
        global.DaClientDiag?.reportCritical('pwa', kind, path, status, { phase });
    }

    async function readPolicy() {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
            const response = await fetch(POLICY_PATH, { cache: 'no-store', signal: controller.signal });
            if (!response.ok) {
                report('policy', 'http', POLICY_PATH, response.status);
                return null;
            }
            const policy = await response.json();
            if (typeof policy?.minSupportedVersion !== 'string' || typeof policy?.targetVersion !== 'string'
                || !VERSION_FORMAT.test(policy.minSupportedVersion) || !VERSION_FORMAT.test(policy.targetVersion)
                || compareVersions(policy.targetVersion, policy.minSupportedVersion) < 0) {
                report('policy', 'invalid_response', POLICY_PATH);
                return null;
            }
            return policy;
        } catch (error) {
            report('policy', controller.signal.aborted ? 'timeout'
                : error instanceof SyntaxError ? 'invalid_response' : 'network', POLICY_PATH);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    function readWorkerVersion(worker) {
        return new Promise((resolve) => {
            const channel = new MessageChannel();
            const finish = (version) => {
                clearTimeout(timer);
                channel.port1.close();
                channel.port2.close();
                resolve(typeof version === 'string' && VERSION_FORMAT.test(version) ? version : null);
            };
            const timer = setTimeout(() => finish(null), 3000);
            channel.port1.onmessage = (event) => finish(event.data?.version);
            try {
                worker.postMessage({ type: 'GET_APP_VERSION' }, [channel.port2]);
            } catch {
                finish(null);
            }
        });
    }

    async function flushWorkerDiagnostics() {
        try {
            if (!(await global.caches?.has('da-pwa-update-diagnostics'))) return;
            const cache = await global.caches.open('da-pwa-update-diagnostics');
            for (const key of await cache.keys()) {
                const event = await (await cache.match(key))?.json();
                if (event) report(event.phase, event.kind);
                await cache.delete(key);
            }
        } catch {
            // Diagnostics do not affect the update.
        }
    }

    function start({ version, canReload }) {
        const serviceWorker = global.navigator.serviceWorker;
        let registration;
        let policy;
        let check;
        let retry = null;
        let candidate;
        let lastInput = Date.now();
        const watched = new WeakSet();

        function reloadWhenSafe() {
            clearTimeout(retry);
            retry = null;
            const worker = serviceWorker.controller;
            if (!candidate || candidate.worker !== worker || worker.state !== 'activated'
                || candidate.version !== policy?.targetVersion
                || compareVersions(version, policy.minSupportedVersion) >= 0
                || global.navigator.onLine === false || document.visibilityState !== 'visible') return;

            const editable = document.activeElement?.closest?.('input, textarea, select, [contenteditable="true"]');
            if (editable || Date.now() - lastInput < 2000 || !canReload()) {
                retry = setTimeout(reloadWhenSafe, 2000);
                return;
            }

            try {
                const marked = global.sessionStorage.getItem(RELOAD_KEY);
                if (marked && VERSION_FORMAT.test(marked) && compareVersions(marked, candidate.version) >= 0) return;
                global.sessionStorage.setItem(RELOAD_KEY, candidate.version);
            } catch {
                report('reload', 'unavailable');
                return;
            }
            report('reload');
            global.location.reload();
        }

        async function inspectController() {
            const worker = serviceWorker.controller;
            if (worker?.state !== 'activated' || worker !== registration?.active) return;
            if (candidate?.worker !== worker) {
                const activeVersion = await readWorkerVersion(worker);
                if (worker !== serviceWorker.controller) return;
                if (!activeVersion) {
                    report('version', 'unavailable');
                    return;
                }
                void flushWorkerDiagnostics();
                candidate = { worker, version: activeVersion };
            }
            reloadWhenSafe();
        }

        function watch(worker) {
            if (!worker || watched.has(worker)) return;
            watched.add(worker);
            report('detected');
            const stateChanged = () => {
                switch (worker.state) {
                    case 'installed':
                        report('prepared');
                        break;
                    case 'activated':
                        void inspectController();
                        break;
                    case 'redundant':
                        if (worker !== serviceWorker.controller) report('install', 'unavailable');
                        break;
                }
            };
            worker.addEventListener('statechange', stateChanged);
            stateChanged();
        }

        function checkForUpdate() {
            if (global.navigator.onLine === false || !registration || check) {
                reloadWhenSafe();
                return;
            }
            check = Promise.all([
                readPolicy().then((nextPolicy) => {
                    policy = nextPolicy;
                    return inspectController();
                }),
                registration.update().catch(() => report('detection', 'network')),
            ]).finally(() => { check = null; });
        }

        serviceWorker.addEventListener('controllerchange', () => void inspectController());
        const script = new URL('./sw.js', global.location.href);
        // Keep the installed script URL on legacy clients. Its query maps to the
        // same static worker, and keeping it avoids a second install on takeover.
        const existing = serviceWorker.controller?.scriptURL;
        if (existing && existing.split('?')[0] === script.href) script.href = existing;
        serviceWorker.register(script.href, { updateViaCache: 'none' }).then((registered) => {
            registration = registered;
            registration.addEventListener('updatefound', () => watch(registration.installing));
            watch(registration.installing);
            watch(registration.waiting);
            if (registration.active?.state === 'activating') watch(registration.active);
            void flushWorkerDiagnostics();
            for (const type of ['input', 'keydown', 'pointerdown']) {
                document.addEventListener(type, () => { lastInput = Date.now(); }, true);
            }
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible') checkForUpdate();
            });
            global.addEventListener('pageshow', checkForUpdate);
            global.addEventListener('online', checkForUpdate);
            global.setInterval(checkForUpdate, 60 * 60 * 1000);
            checkForUpdate();
        }).catch(() => report('register', 'unavailable'));
    }

    global.DaPwaUpdate = { start };
})(window);
