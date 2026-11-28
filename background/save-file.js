// XPorter — offscreen file-saver document
// Creates blob: URLs and triggers <a download="..."> so Chromium preserves the
// intended export filename even when another extension listens to
// chrome.downloads.onDeterminingFilename.

(function () {
    const CACHE_NAME = 'xporter-downloads';
    const FALLBACK_REVOKE_MS = 10 * 60 * 1000;
    const MIN_CLICK_INTERVAL_MS = 150;
    const IDLE_CLOSE_DELAY_MS = 2000;
    const activeBlobs = new Map();
    let inFlightSaves = 0;
    let lastClickAt = 0;
    let clickQueue = Promise.resolve();
    let idleCloseTimer = null;

    function cancelIdleClose() {
        if (idleCloseTimer !== null) {
            clearTimeout(idleCloseTimer);
            idleCloseTimer = null;
        }
    }

    function scheduleIdleCloseIfUnused() {
        if (inFlightSaves > 0 || activeBlobs.size > 0) return;
        cancelIdleClose();
        // If the service worker was killed while a download was in flight,
        // close this offscreen document once the final Blob URL is revoked.
        idleCloseTimer = setTimeout(() => {
            idleCloseTimer = null;
            if (inFlightSaves === 0 && activeBlobs.size === 0 && typeof window !== 'undefined' && typeof window.close === 'function') {
                try { window.close(); } catch (_) { /* best-effort */ }
            }
        }, IDLE_CLOSE_DELAY_MS);
    }

    function revokeBlobUrl(blobUrl) {
        if (!blobUrl) return;
        const timer = activeBlobs.get(blobUrl);
        if (timer) {
            clearTimeout(timer);
            activeBlobs.delete(blobUrl);
        }
        try {
            URL.revokeObjectURL(blobUrl);
        } catch (_) { /* best-effort */ }
        scheduleIdleCloseIfUnused();
    }

    function enqueueClick(task) {
        const run = clickQueue.then(async () => {
            const elapsed = Date.now() - lastClickAt;
            if (lastClickAt > 0 && elapsed >= 0 && elapsed < MIN_CLICK_INTERVAL_MS) {
                await new Promise(resolve => setTimeout(resolve, MIN_CLICK_INTERVAL_MS - elapsed));
            }
            lastClickAt = Date.now();
            return task();
        });
        // Keep the queue alive even if one click fails.
        clickQueue = run.catch(() => {});
        return run;
    }

    async function handleSaveCachedBlob(message) {
        const cacheKey = message?.cacheKey;
        const filename = message?.filename;
        if (!cacheKey || !filename) return { error: 'INVALID_REQUEST' };

        cancelIdleClose();
        inFlightSaves += 1;
        try {
            const cache = await caches.open(CACHE_NAME);
            const response = await cache.match(cacheKey);
            if (!response) return { error: 'CACHE_MISS' };

            const blob = await response.blob();
            // Data is now held in the Blob; drop the Cache Storage copy immediately.
            cache.delete(cacheKey).catch(() => {});

            return await enqueueClick(() => {
                const blobUrl = URL.createObjectURL(blob);
                const timer = setTimeout(() => revokeBlobUrl(blobUrl), FALLBACK_REVOKE_MS);
                activeBlobs.set(blobUrl, timer);

                const link = document.createElement('a');
                link.href = blobUrl;
                link.download = filename;
                link.style.display = 'none';
                document.body.appendChild(link);
                try {
                    link.click();
                } finally {
                    link.remove();
                }
                return { ok: true, blobUrl, size: blob.size };
            });
        } finally {
            inFlightSaves = Math.max(0, inFlightSaves - 1);
            scheduleIdleCloseIfUnused();
        }
    }

    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.target !== 'xporter-save-file') return;

        if (message.type === 'SAVE_CACHED_BLOB') {
            handleSaveCachedBlob(message)
                .then(sendResponse)
                .catch((error) => sendResponse({ error: error?.message || 'OFFSCREEN_SAVE_FAILED' }));
            return true;
        }

        if (message.type === 'REVOKE_BLOB_URL') {
            revokeBlobUrl(message.blobUrl);
            sendResponse({ ok: true, activeCount: activeBlobs.size, inFlightSaves });
            return false;
        }

        if (message.type === 'PING') {
            sendResponse({ ok: true, activeCount: activeBlobs.size, inFlightSaves });
            return false;
        }
    });
})();
