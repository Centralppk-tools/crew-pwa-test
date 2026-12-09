(function (root) {
    let opening;
    root.DaPushLedger = {
        async claim(userId, key) {
            if (!key || !userId) return true;
            try {
                opening ??= new Promise((resolve, reject) => {
                    const request = indexedDB.open('da-push-ledger', 1);
                    request.onupgradeneeded = () => {
                        request.result.createObjectStore('events').createIndex('at', 'at');
                    };
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
                const db = await opening;
                return await new Promise((resolve, reject) => {
                    const transaction = db.transaction('events', 'readwrite');
                    const events = transaction.objectStore('events');
                    const insert = events.add({ at: Date.now() }, JSON.stringify([String(userId), key]));
                    let accepted = true;
                    insert.onerror = (event) => {
                        if (insert.error.name !== 'ConstraintError') return;
                        accepted = false;
                        event.preventDefault();
                        event.stopPropagation();
                    };
                    const old = events.index('at').openCursor(IDBKeyRange.upperBound(Date.now() - 172800000));
                    old.onsuccess = () => {
                        const cursor = old.result;
                        if (!cursor) return;
                        cursor.delete();
                        cursor.continue();
                    };
                    transaction.oncomplete = () => resolve(accepted);
                    transaction.onabort = () => reject(transaction.error);
                });
            } catch {
                return true;
            }
        },
    };
})(globalThis);
