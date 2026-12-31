(function (global) {
    'use strict';

    async function withDeadline(operation, timeoutMs, externalSignal) {
        externalSignal?.throwIfAborted();
        const controller = new AbortController();
        const { signal } = controller;
        const forwardAbort = () => controller.abort(externalSignal.reason);
        externalSignal?.addEventListener('abort', forwardAbort, { once: true });
        let rejectOnAbort;
        const aborted = new Promise((resolve, reject) => {
            rejectOnAbort = () => reject(signal.reason);
            signal.addEventListener('abort', rejectOnAbort, { once: true });
        });
        const timeout = Object.assign(new Error('request_timeout'), { code: 'TIMEOUT' });
        const startedAt = Date.now();
        const timer = global.setTimeout(() => controller.abort(timeout), timeoutMs);
        const check = () => {
            if (Date.now() - startedAt >= timeoutMs) controller.abort(timeout);
            signal.throwIfAborted();
        };
        try {
            return await Promise.race([aborted, Promise.resolve().then(async () => {
                check();
                const value = await operation(signal, check);
                check();
                return value;
            })]);
        } finally {
            global.clearTimeout(timer);
            signal.removeEventListener('abort', rejectOnAbort);
            externalSignal?.removeEventListener('abort', forwardAbort);
        }
    }

    global.DaRequestDeadline = { withDeadline };
})(typeof window !== 'undefined' ? window : globalThis);
