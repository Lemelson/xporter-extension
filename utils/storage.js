// XPorter — Chrome Storage Helpers
// Persist export state for service worker resilience
// All operations include error handling and quota awareness

const STORAGE_KEYS = {
    EXPORT_STATE: 'xporter_export_state',
    SETTINGS: 'xporter_settings',
    USERNAME: 'xporter_detected_username',
    CURRENT_ACCOUNT: 'xporter_current_account',
    TWEETS_PREFIX: 'xporter_tweets_batch_',
    EXPORT_HISTORY: 'xporter_export_history',
    ABOUT_ACCOUNT_CACHE: 'xporter_about_account_cache',
    USAGE: 'xporter_usage'
};

const MAX_HISTORY_ENTRIES = 20;
const MAX_HISTORY_DATA_ENTRIES = 5;
// Earliest completedAt among history entries that still hold a payload, so
// idle expiry checks can skip deserializing the whole history value.
let earliestPayloadCompletedAtMs; // undefined = unknown, must read; Infinity = no payloads

// Use config constant if available, otherwise default
const MAX_TWEETS_PER_BATCH = (typeof XPORTER_CONFIG !== 'undefined')
    ? XPORTER_CONFIG.TWEETS_PER_BATCH
    : 50;

// Each storage record owns one recoverable queue. All writers run in the worker;
// independent records can still be updated concurrently.
function createMutationQueue() {
    let tail = Promise.resolve();
    return (mutate) => {
        const run = tail.then(mutate, mutate);
        tail = run.catch(() => {});
        return run;
    };
}

const queueHistoryMutation = createMutationQueue();
const queueSettingsMutation = createMutationQueue();
const queueUsageMutation = createMutationQueue();

// Any history write from another path or context invalidates the expiry cache.
if (typeof chrome !== 'undefined' && typeof chrome.storage?.onChanged?.addListener === 'function') {
    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === 'local' && changes && Object.hasOwn(changes, STORAGE_KEYS.EXPORT_HISTORY)) {
            earliestPayloadCompletedAtMs = undefined;
        }
    });
}

// ==================== Storage Quota ====================

/**
 * Check storage usage and warn if approaching quota.
 * Returns { bytesInUse, quota, percentUsed, isWarning }
 */
async function checkStorageQuota() {
    try {
        // With unlimitedStorage there is no quota to approach; skip the
        // getBytesInUse(null) walk over every stored key.
        const hasUnlimitedStorage = chrome.runtime?.getManifest?.().permissions?.includes('unlimitedStorage');
        if (hasUnlimitedStorage) {
            return { bytesInUse: null, quota: Infinity, percentUsed: 0, isWarning: false };
        }
        const bytesInUse = await chrome.storage.local.getBytesInUse(null);
        const quota = chrome.storage.local.QUOTA_BYTES || 10485760; // 10 MB default
        const threshold = (typeof XPORTER_CONFIG !== 'undefined')
            ? XPORTER_CONFIG.STORAGE_WARN_THRESHOLD
            : 0.8;
        const percentUsed = bytesInUse / quota;
        const isWarning = percentUsed >= threshold;
        if (isWarning) {
            const log = (typeof XLog !== 'undefined') ? XLog : console;
            log.warn(`Storage usage: ${Math.round(percentUsed * 100)}% (${bytesInUse} / ${quota} bytes)`);
        }
        return { bytesInUse, quota, percentUsed, isWarning };
    } catch (e) {
        return { bytesInUse: 0, quota: 0, percentUsed: 0, isWarning: false };
    }
}

// ==================== Safe Storage Wrappers ====================

/**
 * Safe write to chrome.storage.local with error handling
 */
async function safeSet(data, onError = null) {
    try {
        await chrome.storage.local.set(data);
        return true;
    } catch (e) {
        const log = (typeof XLog !== 'undefined') ? XLog : console;
        log.error('Storage write failed:', e.message);
        onError?.(e);
        return false;
    }
}

/**
 * Safe read from chrome.storage.local with error handling
 */
async function safeGet(keys) {
    try {
        return await chrome.storage.local.get(keys);
    } catch (e) {
        const log = (typeof XLog !== 'undefined') ? XLog : console;
        log.error('Storage read failed:', e.message);
        return {};
    }
}

// Reads that control data export or retention must distinguish a failed read
// from a missing key. Only optional display/cache values may use safeGet.
async function requiredGet(keys) {
    try {
        return await chrome.storage.local.get(keys);
    } catch (e) {
        const log = (typeof XLog !== 'undefined') ? XLog : console;
        log.error('Storage read failed:', e.message);
        throw new Error('STORAGE_READ_FAILED');
    }
}

// ==================== Export State ====================

/**
 * Save current export state
 */
async function saveExportState(state) {
    return safeSet({
        [STORAGE_KEYS.EXPORT_STATE]: {
            ...state,
            updatedAt: Date.now()
        }
    });
}

/**
 * Load current export state. Missing state is null; a failed read must abort
 * callers before they treat saved data as absent or replace a resumable export.
 */
async function loadExportState() {
    const result = await requiredGet(STORAGE_KEYS.EXPORT_STATE);
    return result[STORAGE_KEYS.EXPORT_STATE] || null;
}

// ==================== Tweet Batches ====================

/**
 * Save a batch of tweets to storage (with quota check)
 */
async function saveTweetBatch(batchIndex, tweets) {
    // Check quota every 10 batches to reduce overhead
    if (batchIndex % 10 === 0) {
        const { isWarning, percentUsed } = await checkStorageQuota();
        if (isWarning) {
            const log = (typeof XLog !== 'undefined') ? XLog : console;
            log.warn(`Storage at ${Math.round(percentUsed * 100)}% — tweet batch ${batchIndex} may fail`);
        }
    }
    const key = STORAGE_KEYS.TWEETS_PREFIX + batchIndex;
    return safeSet({ [key]: tweets });
}

/**
 * Read saved batches by index. Batch data must never degrade to an empty
 * batch: a rejected read, or a missing key inside the saved range (batches are
 * written contiguously), rejects with STORAGE_READ_FAILED so callers cannot
 * turn it into a short file or history entry reported as complete.
 */
async function readTweetBatches(indices) {
    const keys = indices.map(index => STORAGE_KEYS.TWEETS_PREFIX + index);
    const result = await requiredGet(keys);
    return keys.map(key => {
        const batch = result?.[key];
        if (!Array.isArray(batch)) {
            const log = (typeof XLog !== 'undefined') ? XLog : console;
            log.error(`Saved batch ${key} is missing`);
            throw new Error('STORAGE_READ_FAILED');
        }
        return batch;
    });
}

/**
 * Load all tweet batches (rejects with STORAGE_READ_FAILED on a failed read)
 */
async function loadAllTweets() {
    const state = await loadExportState();
    if (!state || !state.totalBatches) return [];

    const indices = Array.from({ length: state.totalBatches }, (_, index) => index);
    const allTweets = [];
    for (const batch of await readTweetBatches(indices)) {
        allTweets.push(...batch);
    }
    return allTweets;
}

// ==================== About This Account Cache ====================

// A failed read rejects with STORAGE_READ_FAILED (a missing key still returns
// {}), so callers never mistake an unreadable cache for an empty one and write
// a near-empty object back over the stored entries.
async function loadAboutAccountCache() {
    const result = await requiredGet(STORAGE_KEYS.ABOUT_ACCOUNT_CACHE);
    const stored = result[STORAGE_KEYS.ABOUT_ACCOUNT_CACHE];
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};

    const C = (typeof XPORTER_CONFIG !== 'undefined') ? XPORTER_CONFIG : {};
    const successTtl = C.ABOUT_ACCOUNT_CACHE_TTL || (7 * 24 * 60 * 60 * 1000);
    const failureTtl = C.ABOUT_ACCOUNT_FAILURE_CACHE_TTL || (60 * 60 * 1000);
    const now = Date.now();
    const fresh = {};
    for (const [key, entry] of Object.entries(stored)) {
        if (!entry || typeof entry !== 'object') continue;
        const cachedAt = Number(entry.cachedAt) || 0;
        const ttl = entry.failed ? failureTtl : successTtl;
        if (cachedAt > 0 && now - cachedAt <= ttl) fresh[key] = entry;
    }
    return fresh;
}

async function saveAboutAccountCache(cache) {
    const C = (typeof XPORTER_CONFIG !== 'undefined') ? XPORTER_CONFIG : {};
    const maxEntries = Math.max(1, Number(C.ABOUT_ACCOUNT_CACHE_MAX_ENTRIES) || 25000);
    const entries = Object.entries(cache || {})
        .filter(([, entry]) => entry && typeof entry === 'object')
        .sort((a, b) => (Number(b[1].cachedAt) || 0) - (Number(a[1].cachedAt) || 0))
        .slice(0, maxEntries);
    return safeSet({ [STORAGE_KEYS.ABOUT_ACCOUNT_CACHE]: Object.fromEntries(entries) });
}

/**
 * Load one saved export batch (rejects with STORAGE_READ_FAILED).
 */
async function loadTweetBatch(batchIndex) {
    const [batch] = await readTweetBatches([batchIndex]);
    return batch;
}

/**
 * Load a bounded range of saved batches without materializing the whole export.
 * The returned array preserves batch boundaries so callers can split output at
 * an exact item count even when API pages produced short batches.
 */
async function loadTweetBatches(startBatch, count) {
    const start = Math.max(0, Number(startBatch) || 0);
    const size = Math.max(0, Number(count) || 0);
    if (size === 0) return [];

    return readTweetBatches(Array.from({ length: size }, (_, offset) => start + offset));
}

// ==================== Cleanup ====================

/**
 * Clear all export data
 */
async function clearExportState() {
    const keysToRemove = [STORAGE_KEYS.EXPORT_STATE];

    // Sweep by prefix rather than by the saved totalBatches: a crash between a
    // batch write and the state update — or a new export state overwriting an
    // older, larger one — otherwise strands unreachable batch keys that eat
    // quota forever.
    try {
        // getKeys (Chrome 130+) lists keys without loading every saved batch.
        const keys = typeof chrome.storage.local.getKeys === 'function'
            ? await chrome.storage.local.getKeys()
            : Object.keys(await chrome.storage.local.get(null));
        for (const key of keys) {
            if (key.startsWith(STORAGE_KEYS.TWEETS_PREFIX)) {
                keysToRemove.push(key);
            }
        }
    } catch (e) {
        // Prefix sweep unavailable — fall back to the state-derived range.
        const state = await loadExportState();
        if (state && state.totalBatches) {
            for (let i = 0; i <= state.totalBatches; i++) {
                keysToRemove.push(STORAGE_KEYS.TWEETS_PREFIX + i);
            }
        }
    }

    try {
        await chrome.storage.local.remove(keysToRemove);
        return true;
    } catch (e) {
        const log = (typeof XLog !== 'undefined') ? XLog : console;
        log.error('Failed to clear export state:', e.message);
        return false;
    }
}

// ==================== Export History ====================

/**
 * Save a completed export to history (metadata only, max 20 entries FIFO)
 */
function saveExportHistory(entry) {
    return queueHistoryMutation(async () => {
        earliestPayloadCompletedAtMs = undefined;
        const history = await loadExportHistory();
        history.unshift({
            ...entry,
            // Date.now() alone can collide for same-millisecond writes, making
            // delete-by-id remove two entries.
            id: (typeof crypto !== 'undefined' && crypto.randomUUID)
                ? crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            hasData: Array.isArray(entry.items) && entry.items.length > 0
        });
        // Keep only the most recent entries
        while (history.length > MAX_HISTORY_ENTRIES) {
            history.pop();
        }
        history.forEach((item, index) => {
            if (index >= MAX_HISTORY_DATA_ENTRIES && item.items) {
                delete item.items;
                item.hasData = false;
            }
        });
        let writeError = null;
        const saved = await safeSet({ [STORAGE_KEYS.EXPORT_HISTORY]: history }, error => {
            writeError = error;
        });
        const quotaExceeded = writeError?.name === 'QuotaExceededError' ||
            /QUOTA_BYTES|QUOTA_EXCEEDED|quota exceeded/i.test(String(writeError?.message || ''));
        if (!saved && quotaExceeded) {
            // Only a confirmed quota error permits this destructive fallback.
            // Transient I/O failures leave the previously saved history intact.
            // Quota retry: strip item payloads from EVERY entry, not just the new
            // one — older large entries can be what is actually blocking the write.
            let stripped = false;
            history.forEach(item => {
                if (item.items) {
                    delete item.items;
                    item.hasData = false;
                    stripped = true;
                }
            });
            if (stripped) {
                return safeSet({ [STORAGE_KEYS.EXPORT_HISTORY]: history });
            }
        }
        return saved;
    });
}

/**
 * Load export history array
 */
async function loadExportHistory() {
    // A failed read must abort a mutation; an empty fallback would erase history.
    const result = await chrome.storage.local.get(STORAGE_KEYS.EXPORT_HISTORY);
    return result[STORAGE_KEYS.EXPORT_HISTORY] || [];
}

function historyEntryCompletedAtMs(entry) {
    const completedAt = entry?.completedAt;
    if (typeof completedAt === 'number' && Number.isFinite(completedAt)) return completedAt;
    if (typeof completedAt === 'string') {
        const parsed = Date.parse(completedAt);
        if (Number.isFinite(parsed)) return parsed;
    }
    // Legacy IDs were Date.now() numbers before UUIDs were introduced.
    const id = Number(entry?.id);
    return Number.isFinite(id) ? id : null;
}

function earliestHistoryPayloadCompletedAtMs(history) {
    let earliest = Infinity;
    for (const entry of history) {
        if (!entry?.items) continue;
        const completedAtMs = historyEntryCompletedAtMs(entry);
        // Entries without a usable timestamp can never expire.
        if (Number.isFinite(completedAtMs) && completedAtMs < earliest) earliest = completedAtMs;
    }
    return earliest;
}

/**
 * Drop downloadable payloads for history entries older than the auto-expire
 * window. The metadata stays visible in Export History.
 */
function pruneExpiredExportHistory(settings, now = Date.now()) {
    return queueHistoryMutation(async () => {
        const effectiveSettings = settings || await loadSettings();
        if (effectiveSettings.autoExpireEnabled === false) {
            return { changed: false, expired: 0 };
        }

        const hours = Number(effectiveSettings.autoExpireHours) || 4;
        const maxAge = Math.max(1, hours) * 60 * 60 * 1000;
        // Cache the timestamp, not the decision: a shorter window applies at once.
        if (earliestPayloadCompletedAtMs !== undefined &&
            (earliestPayloadCompletedAtMs === Infinity || now - earliestPayloadCompletedAtMs <= maxAge)) {
            return { changed: false, expired: 0 };
        }
        earliestPayloadCompletedAtMs = undefined;
        const history = await loadExportHistory();
        let changed = false;
        let expired = 0;

        for (const entry of history) {
            const completedAtMs = historyEntryCompletedAtMs(entry);
            const isExpired = Number.isFinite(completedAtMs) && now - completedAtMs > maxAge;
            if (isExpired && entry.items) {
                delete entry.items;
                entry.hasData = false;
                changed = true;
                expired++;
            } else if (!entry.items && entry.hasData) {
                entry.hasData = false;
                changed = true;
            }
        }

        if (changed) {
            if (!await safeSet({ [STORAGE_KEYS.EXPORT_HISTORY]: history })) {
                // Leave the cache unknown so the next call reads and retries.
                throw new Error('STORAGE_WRITE_FAILED');
            }
        }
        earliestPayloadCompletedAtMs = earliestHistoryPayloadCompletedAtMs(history);
        return { changed, expired };
    });
}

async function loadExportHistoryEntry(id) {
    const history = await loadExportHistory();
    return history.find(e => String(e.id) === String(id)) || null;
}

/**
 * Delete a single history entry by id
 */
function deleteExportHistoryEntry(id) {
    return queueHistoryMutation(async () => {
        earliestPayloadCompletedAtMs = undefined;
        const history = await loadExportHistory();
        // Older releases stored numeric Date.now() IDs; DOM dataset/message
        // transport turns them into strings. Compare canonically so those legacy
        // entries remain deletable after migrating new entries to UUIDs.
        const filtered = history.filter(e => String(e.id) !== String(id));
        return safeSet({ [STORAGE_KEYS.EXPORT_HISTORY]: filtered });
    });
}

/**
 * Clear all export history
 */
function clearExportHistory() {
    return queueHistoryMutation(async () => {
        earliestPayloadCompletedAtMs = undefined;
        return safeSet({ [STORAGE_KEYS.EXPORT_HISTORY]: [] });
    });
}

// ==================== Settings ====================

// Partial settings updates are read→merge→write transactions. Serialize only
// this mutation path so two concurrent popup/worker patches cannot both read
// the same snapshot and overwrite each other. Keep the queue recoverable: a
// rejected transaction must not prevent later settings writes from running.

/**
 * Save settings
 */
function saveSettings(settings) {
    return queueSettingsMutation(() => saveSettingsPatch(settings));
}

async function saveSettingsPatch(settings) {
    // Read directly (not via safeGet): a transient read failure must abort the
    // save — merging the patch into {} would silently wipe every other setting.
    let current;
    try {
        const result = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
        current = result[STORAGE_KEYS.SETTINGS] || {};
    } catch (e) {
        const log = (typeof XLog !== 'undefined') ? XLog : console;
        log.error('Settings read failed — aborting save to avoid wiping settings:', e.message);
        return false;
    }
    const migratedPostSelection = normalizePostSelection(current);
    const {
        includeReplies: _legacyIncludeReplies,
        profileFeed: _legacyProfileFeed,
        ...currentSettings
    } = current;
    const saved = await safeSet({
        [STORAGE_KEYS.SETTINGS]: {
            ...currentSettings,
            ...migratedPostSelection,
            ...settings
        }
    });
    if (saved) {
        // Count committed choices, not previews or failed saves. Defaults are
        // display values: saving the default for the first time is not a change.
        const themeBefore = typeof XPorterThemes !== 'undefined'
            ? XPorterThemes.resolve(current).id : (current.themePreset || current.theme || 'dark');
        const themeAfter = typeof XPorterThemes !== 'undefined'
            ? XPorterThemes.resolve({ ...current, ...settings }).id
            : (settings.themePreset || settings.theme || themeBefore);
        const changedSpeed = ['exportSpeed', 'userExportSpeed', 'customDelaySec', 'userCustomDelaySec']
            .some(key => Object.hasOwn(settings, key) && settings[key] !==
                (current[key] ?? (key.endsWith('DelaySec') ? 5 : 'standard')));
        // Optional diagnostics must never turn a successful settings save into a failure.
        if (themeAfter !== themeBefore) await recordUIEvent('themeChanges').catch(() => {});
        if (changedSpeed) await recordUIEvent('speedChanges').catch(() => {});
    }
    return saved;
}

function normalizePostSelection(saved = {}) {
    if (saved.postSelectionVersion === 1) {
        return {
            postSelectionVersion: 1,
            includeOriginalPosts: saved.includeOriginalPosts !== false,
            includeQuotes: saved.includeQuotes !== false,
            includeReplies: saved.includeReplies === true,
            includeRetweets: saved.includeRetweets === true,
            includeArticles: saved.includeArticles === true
        };
    }

    const legacyFeed = ['all', 'posts', 'replies'].includes(saved.profileFeed)
        ? saved.profileFeed
        : Object.hasOwn(saved, 'includeReplies')
            ? (saved.includeReplies === true ? 'all' : 'posts')
            : 'all';
    const repliesOnly = legacyFeed === 'replies';
    return {
        postSelectionVersion: 1,
        includeOriginalPosts: !repliesOnly,
        includeQuotes: !repliesOnly,
        includeReplies: legacyFeed === 'all' || repliesOnly,
        includeRetweets: !repliesOnly && saved.includeRetweets !== false,
        includeArticles: !repliesOnly && saved.includeArticles !== false
    };
}

/**
 * Load settings with defaults only for absent values. A failed read must not
 * replace a disabled expiry preference with the enabled-by-default value.
 */
async function loadSettings() {
    const C = (typeof XPORTER_CONFIG !== 'undefined') ? XPORTER_CONFIG : {};
    const result = await requiredGet(STORAGE_KEYS.SETTINGS);
    const saved = result[STORAGE_KEYS.SETTINGS] || {};
    const postSelection = normalizePostSelection(saved);
    // Convert the two previous post-filter models at the read boundary. New
    // runtime code sees five explicit content choices and never has to infer
    // what "All" or "Posts" meant.
    const {
        includeReplies: _legacyIncludeReplies,
        profileFeed: _legacyProfileFeed,
        ...savedSettings
    } = saved;
    return {
        postSelectionVersion: 1,
        includeOriginalPosts: true,
        includeQuotes: true,
        includeReplies: true,
        includeRetweets: true,
        includeArticles: true,
        includeBookmarkReplyContext: true,
        includeBookmarkArticles: true,
        embedPostPhotos: false,
        embedBookmarkPhotos: false,
        includeAboutAccountDetails: false,
        aboutAccountSpeed: 'standard',
        aboutAccountCustomBatchSize: C.ABOUT_ACCOUNT_CUSTOM_BATCH_RANGE?.[2] ?? 5,
        aboutAccountMaxRetries: C.RATE_LIMIT_WAIT_RANGE_MINUTES?.[2] ?? 15, // minutes to wait for X's limit (historical key name)
        exportMode: 'posts',
        outputFormat: 'csv',
        quantityLimit: 500,
        requestDelay: C.REQUEST_DELAY || 3000,
        exportSpeed: 'standard',
        customDelaySec: C.CUSTOM_SPEED_LIMITS?.delaySec?.[2] ?? 5,
        postSafetyBreakEnabled: false,
        postSafetyBreakEvery: C.CUSTOM_SPEED_LIMITS?.batch?.[2] ?? 20,
        postSafetyBreakMin: C.CUSTOM_SPEED_LIMITS?.cooldownMin?.[2] ?? 3,
        userExportSpeed: 'standard',
        userCustomDelaySec: C.CUSTOM_SPEED_LIMITS?.delaySec?.[2] ?? 5,
        userSafetyBreakEnabled: false,
        userSafetyBreakEvery: C.CUSTOM_SPEED_LIMITS?.batch?.[2] ?? 20,
        userSafetyBreakMin: C.CUSTOM_SPEED_LIMITS?.cooldownMin?.[2] ?? 3,
        batchSize: C.BATCH_SIZE || 20,
        cooldownDuration: C.COOLDOWN_DURATION || 180000,
        adaptivePacing: (C.ADAPTIVE_PACING !== false),
        theme: 'dark',
        themePreset: null, // Legacy settings resolve to the matching classic theme.
        simplifiedDesign: false,
        uiScale: 100,
        textScale: 100,
        popupWidth: 100,
        popupHeight: 100,
        autoExpireEnabled: true,
        autoExpireHours: 4,
        ladybugEnabled: true,
        localizeExportHeaders: true,
        ...savedSettings,
        ...postSelection
    };
}

// ==================== Username ====================

/**
 * Save detected username from content script
 */
async function saveDetectedUsername(username) {
    return safeSet({ [STORAGE_KEYS.USERNAME]: username });
}

/**
 * Load detected username
 */
async function loadDetectedUsername() {
    const result = await safeGet(STORAGE_KEYS.USERNAME);
    return result[STORAGE_KEYS.USERNAME] || '';
}

async function saveCurrentAccount(account) {
    const username = String(account?.username || '').replace(/^@/, '');
    if (!/^[a-zA-Z0-9_]{1,15}$/.test(username)) return false;
    return safeSet({
        [STORAGE_KEYS.CURRENT_ACCOUNT]: {
            name: String(account?.name || '').slice(0, 200),
            username,
            avatarUrl: String(account?.avatarUrl || '').slice(0, 500)
        }
    });
}

async function loadCurrentAccount() {
    const result = await safeGet(STORAGE_KEYS.CURRENT_ACCOUNT);
    return result[STORAGE_KEYS.CURRENT_ACCOUNT] || null;
}

// ==================== Usage Stats (for uninstall feedback) ====================
// Anonymous, non-personal counters. Used only to build the uninstall feedback
// URL so churn can be understood. No X data, nothing identifying. Cleared on
// uninstall like all other storage. Disclosed in the privacy policy.

function defaultUsage() {
    return {
        installedAt: 0,
        installVersion: '',
        installedAtApprox: false,
        exportsStarted: 0,
        exportsOk: 0,
        exportsErr: 0,
        exportsStopped: 0,
        byMode: { posts: 0, bookmarks: 0, followers: 0, following: 0, verifiedFollowers: 0 },
        byFormat: { csv: 0, json: 0, xlsx: 0, txt: 0, pdf: 0 },
        dateRangeExports: 0,
        resumes: 0,
        downloads: 0,
        itemsTotal: 0,
        lastExportAt: 0,
        lastError: '',
        lastPhase: '',
        firstItemMs: 0,
        currentExportStartedAt: 0,
        // Engagement signals (anonymous): how many times the UI was opened and
        // how much time was actually spent looking at it. Together they tell
        // "installed but never really used" from "used a lot then left".
        ladybugSquashes: 0,
        opens: 0,
        activeMs: 0,
        lastOpenAt: 0
    };
}

async function loadUsage() {
    // Counter mutations must stop on read failure instead of resetting to defaults.
    const result = await chrome.storage.local.get(STORAGE_KEYS.USAGE);
    return { ...defaultUsage(), ...(result[STORAGE_KEYS.USAGE] || {}) };
}

// Mutators edit one snapshot synchronously; returning false skips a no-op write.
// Reads, writes and queue recovery belong here, not in every individual counter.
function mutateUsage(mutate) {
    return queueUsageMutation(async () => {
        const usage = await loadUsage();
        if (mutate(usage) !== false) {
            await safeSet({ [STORAGE_KEYS.USAGE]: usage });
        }
        return usage;
    });
}

/** Record the first install time + version (no-op if already set). */
function markInstalled(version) {
    return mutateUsage(usage => {
        if (usage.installedAt) return false;
        usage.installedAt = Date.now();
        usage.installVersion = version || '';
    });
}

/** Backfill install time for users who installed before usage tracking existed. */
function backfillInstalledAt() {
    return mutateUsage(usage => {
        if (usage.installedAt) return false;
        usage.installedAt = Date.now();
        usage.installedAtApprox = true;
    });
}

function recordLadybugSquash() {
    return mutateUsage(usage => {
        usage.ladybugSquashes = (usage.ladybugSquashes || 0) + 1;
    });
}

/** Count one open of the popup / export UI. */
function recordOpen() {
    return mutateUsage(usage => {
        ensureUIDiagnostics(usage);
        usage.opens = (usage.opens || 0) + 1;
        usage.lastOpenAt = Date.now();
    });
}

// This baseline starts when the new instrumentation is actually observed.
// Legacy missing counters stay unknown until that point, never lifetime zero.
const UI_DIAGNOSTIC_EVENTS = new Set(['startClicks', 'startSent', 'startAccepted',
    'startInvalid', 'startWorkerError', 'noSessionViews', 'statusReadErrors',
    'themeChanges', 'speedChanges', 'settingsViews', 'aboutViews']);

function ensureUIDiagnostics(usage) {
    if (usage.uiDiagnostics?.version === 1 && Number.isFinite(usage.uiDiagnostics.since)
        && usage.uiDiagnostics.since > 0) return usage.uiDiagnostics;
    usage.uiDiagnostics = { version: 1, since: Date.now() };
    for (const event of UI_DIAGNOSTIC_EVENTS) usage.uiDiagnostics[event] = 0;
    return usage.uiDiagnostics;
}

function recordUIEvent(event) {
    if (event !== 'init' && !UI_DIAGNOSTIC_EVENTS.has(event)) return Promise.resolve(null);
    return mutateUsage(usage => {
        const existing = usage.uiDiagnostics?.version === 1 && usage.uiDiagnostics.since > 0;
        const diagnostics = ensureUIDiagnostics(usage);
        if (event === 'init') return !existing;
        const previous = Number.isSafeInteger(diagnostics[event]) && diagnostics[event] >= 0
            ? diagnostics[event] : 0;
        diagnostics[event] = Math.min(1e12, previous + 1);
    });
}

// The popup flushes about every 10 s; one message can never legitimately
// carry more than a few minutes (e.g. a laptop waking from sleep mid-interval).
const MAX_ACTIVE_MS_PER_TICK = 5 * 60 * 1000;

/** Accumulate active (visible) time spent in the extension UI, in ms. */
function addActiveMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return Promise.resolve();
    const n = Math.min(ms, MAX_ACTIVE_MS_PER_TICK);
    return mutateUsage(usage => {
        usage.activeMs = (usage.activeMs || 0) + n;
    });
}

/** Bump counters when an export begins (mode + output format known up front). */
function recordExportStart(mode, format, opts = {}) {
    return mutateUsage(usage => {
        usage.exportsStarted += 1;
        const m = mode === 'verified_followers' ? 'verifiedFollowers' : (mode || 'posts');
        usage.byMode[m] = (usage.byMode[m] || 0) + 1;
        const f = (format || 'csv').toLowerCase();
        usage.byFormat[f] = (usage.byFormat[f] || 0) + 1;
        // Extra churn-analysis signals: the date-range path is separate and
        // fragile (search-tab capture), and resumes were invisible before.
        if (opts.dateRange) usage.dateRangeExports = (usage.dateRangeExports || 0) + 1;
        if (opts.resume) usage.resumes = (usage.resumes || 0) + 1;
        usage.lastPhase = opts.resume ? 'fetching' : 'resolving_user';
        usage.firstItemMs = 0;
        usage.currentExportStartedAt = Date.now();
    });
}

const KNOWN_EXPORT_PHASES = new Set([
    'resolving_user', 'fetching', 'rate_limit', 'complete', 'stopped', 'error'
]);

/** Store only a small whitelisted phase label for uninstall diagnosis. */
function recordExportPhase(phase) {
    if (!KNOWN_EXPORT_PHASES.has(phase)) return Promise.resolve();
    return mutateUsage(usage => {
        usage.lastPhase = phase;
    });
}

/** Capture time from export start to the first collected row, once per run. */
function recordFirstItem(at = Date.now()) {
    return mutateUsage(usage => {
        if (usage.firstItemMs || !usage.currentExportStartedAt) return false;
        usage.firstItemMs = Math.max(0, Math.round(at - usage.currentExportStartedAt));
    });
}

/** Count one file download (fresh export or re-download from history). */
function recordDownload() {
    return mutateUsage(usage => {
        usage.downloads = (usage.downloads || 0) + 1;
    });
}

/** Bump counters on successful completion. */
function recordExportComplete(itemCount) {
    return mutateUsage(usage => {
        usage.exportsOk += 1;
        usage.itemsTotal += (itemCount || 0);
        usage.lastExportAt = Date.now();
        usage.lastPhase = 'complete';
    });
}

/** Bump counters when an export is stopped by the user. */
function recordExportStopped() {
    return mutateUsage(usage => {
        usage.exportsStopped += 1;
        usage.lastExportAt = Date.now();
        usage.lastPhase = 'stopped';
    });
}

// Error codes allowed into the anonymous uninstall URL. The privacy policy
// promises "a short error code" — free text could one day carry a username
// inside a message, so anything unknown is collapsed to UNKNOWN.
const KNOWN_ERROR_CODES = new Set([
    'NOT_LOGGED_IN', 'USER_NOT_FOUND', 'USER_SUSPENDED', 'USER_UNAVAILABLE',
    'ACCOUNT_PRIVATE', 'INVALID_DATE_RANGE', 'NO_POST_TYPES_SELECTED',
    'RATE_LIMITED', 'STALE_QUERY_ID',
    'REPLIES_UNAVAILABLE',
    'AUTH_ERROR', 'ENDPOINT_DISCOVERY_FAILED', 'MAX_RETRIES_EXCEEDED',
    'ABORTED', 'STORAGE_FULL', 'SEARCH_CAPTURE_TIMEOUT', 'DOWNLOAD_FAILED',
    'NETWORK_TIMEOUT', 'COOKIE_READ_FAILED',
    'SEARCH_TAB_UNAVAILABLE',
    'SEARCH_PAGE_CHANGED',
    'SEARCH_BRIDGE_UNAVAILABLE',
    'SEARCH_NO_RESPONSE',
    'SEARCH_RESPONSE_ERROR',
    'SEARCH_INVALID_RESPONSE',
    'SEARCH_RESPONSE_TOO_LARGE',
    'SEARCH_NETWORK_ERROR',
    'SEARCH_STALLED',
    'SEARCH_END_UNCONFIRMED',
    'DATE_EXPORT_RESTART_REQUIRED'
]);

/** Bump counters on failure (stores a whitelisted error code, no free text). */
function recordExportError(error) {
    return mutateUsage(usage => {
        usage.exportsErr += 1;
        const code = String(error || '');
        usage.lastError = KNOWN_ERROR_CODES.has(code)
            ? code
            : (/^API_ERROR_\d{3}$/.test(code) ? code : 'UNKNOWN');
        usage.lastExportAt = Date.now();
        usage.lastPhase = 'error';
    });
}

if (typeof globalThis !== 'undefined') {
    globalThis.XPorterStorage = {
        saveExportState, loadExportState,
        saveTweetBatch, loadTweetBatch, loadTweetBatches, loadAllTweets,
        loadAboutAccountCache, saveAboutAccountCache,
        clearExportState,
        saveSettings, loadSettings,
        saveDetectedUsername, loadDetectedUsername,
        saveCurrentAccount, loadCurrentAccount,
        saveExportHistory, loadExportHistory, loadExportHistoryEntry,
        pruneExpiredExportHistory,
        deleteExportHistoryEntry, clearExportHistory,
        checkStorageQuota,
        loadUsage, markInstalled, backfillInstalledAt,
        recordOpen, recordLadybugSquash, recordUIEvent, addActiveMs,
        recordExportStart, recordExportPhase, recordFirstItem,
        recordExportComplete, recordExportStopped, recordExportError, recordDownload,
        STORAGE_KEYS, MAX_TWEETS_PER_BATCH
    };
}
