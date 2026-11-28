// XPorter — Rate Limit Manager
// Handles request throttling to avoid X API rate limits

// Transient failures reported by utils/api.js with a stable `error.code`
// (the message starts with the same code). They share the network-error
// retry path: bounded by maxRetries, paced by rateLimitPause.
const TRANSIENT_ERROR_CODES = new Set([
    'NETWORK_TIMEOUT',
    'GRAPHQL_TRANSIENT',
    'API_SERVER_ERROR',
    'INVALID_JSON_RESPONSE',
    'COOKIE_READ_FAILED'
]);

function isTransientRequestError(error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (TRANSIENT_ERROR_CODES.has(code)) return true;
    const message = String(error?.message || '');
    const prefix = message.split(/[\s:]/, 1)[0];
    if (TRANSIENT_ERROR_CODES.has(prefix)) return true;
    // HTTP 5xx surfaced as API_ERROR_5xx by older/REST call paths.
    if (/^API_ERROR_5\d\d$/.test(prefix)) return true;
    // Fallback for browser fetch failures that carry no code.
    return message.includes('fetch') || message.includes('network') || message.includes('Failed');
}

class RateLimitManager {
    static isTransientError(error) {
        return isTransientRequestError(error);
    }

    constructor(options = {}) {
        const C = (typeof XPORTER_CONFIG !== 'undefined') ? XPORTER_CONFIG : {};
        this.requestDelay = options.requestDelay || C.REQUEST_DELAY || 3000;
        this.batchSize = options.batchSize || C.BATCH_SIZE || 20;
        this.cooldownDuration = options.cooldownDuration || C.COOLDOWN_DURATION || 180000;
        this.rateLimitPause = options.rateLimitPause || C.RATE_LIMIT_PAUSE || 60000;
        this.maxRetries = options.maxRetries || C.MAX_RETRIES || 5;
        // STALE_QUERY_ID has its own small budget: api.js already walks every
        // queryId candidate, so outer retries only cover a late native template.
        this.maxStaleRetries = options.maxStaleRetries ||
            Math.min(this.maxRetries, C.MAX_STALE_RETRIES || 3);
        // A real 429 is only ever cleared by X's rolling window. Wait for the
        // reset X advertises (or the whole window), retry, and give up only
        // once the user's total wait budget is spent. The budget can never be
        // shorter than one window: a shorter wait always gives up too early.
        this.rateLimitWindow = C.RATE_LIMIT_WINDOW_MS || 900000;
        this.rateLimitWaitBudget = Math.max(
            this.rateLimitWindow,
            Number(options.rateLimitWaitMs) || this.rateLimitWindow
        );

        // Adaptive pacing: when a provider hands us X's live x-rate-limit-*
        // budget, use it only to confirm that the selected pace is current.
        // Advertised exhaustion is advisory: keep trying at the selected pace
        // and wait only after X actually rejects a request.
        this.adaptivePacing = (options.adaptivePacing !== undefined)
            ? options.adaptivePacing
            : (C.ADAPTIVE_PACING !== false);
        this.rateLimitProvider = (typeof options.rateLimitProvider === 'function')
            ? options.rateLimitProvider
            : null;
        this.adaptiveFloor = options.adaptiveFloor || C.ADAPTIVE_MIN_DELAY || 5000;
        this.adaptivePad = (options.adaptivePad != null)
            ? options.adaptivePad
            : (C.ADAPTIVE_PAD != null ? C.ADAPTIVE_PAD : 2000);
        // Speed-preset knobs (see XPORTER_CONFIG.SPEED_PRESETS):
        // budgetFraction < 1 remains available to the generic even-spread
        // mode; raceReserve > 0 marks a fixed-pace preset.
        this.budgetFraction = (options.budgetFraction > 0 && options.budgetFraction <= 1)
            ? options.budgetFraction
            : 1;
        this.raceReserve = options.raceReserve || 0;
        // Optional Scheduled breaks are independent from the speed preset, so
        // honor them even while adaptive pacing is active.
        this.alwaysBatchCooldown = !!options.alwaysBatchCooldown;
        this.adaptiveHeaderTtl = options.adaptiveHeaderTtl || C.ADAPTIVE_HEADER_TTL || 300000;
        this.fallbackMinDelay = options.fallbackMinDelay || this.requestDelay;
        this.fallbackMaxDelay = Math.max(
            this.fallbackMinDelay,
            options.fallbackMaxDelay || this.fallbackMinDelay
        );

        this.requestCount = 0;
        this.totalRequests = 0;
        this.status = 'idle'; // idle, fetching, cooldown, rate_limited, error, retrying
        this.listeners = [];
        this._aborted = false;
        this._abortController = null;
        this.lastRequestAt = null; // wall-clock of the last logical request attempt
        this.waitUntil = null;     // epoch ms the current _wait() ends (UI countdown)
    }

    /**
     * Register a status change listener
     */
    onStatusChange(callback) {
        this.listeners.push(callback);
    }

    /**
     * Apply a new pacing preset without replacing this limiter. The current
     * request or wait is allowed to finish; the next request uses these values.
     * Counters, listeners, rate-limit history, and abort state stay intact.
     */
    reconfigure(options = {}) {
        const setPositive = (key) => {
            const value = Number(options[key]);
            if (Number.isFinite(value) && value > 0) this[key] = value;
        };

        setPositive('requestDelay');
        setPositive('batchSize');
        setPositive('cooldownDuration');
        setPositive('rateLimitPause');
        setPositive('maxRetries');
        setPositive('maxStaleRetries');
        if (Number.isFinite(Number(options.rateLimitWaitMs)) && Number(options.rateLimitWaitMs) > 0) {
            this.rateLimitWaitBudget = Math.max(this.rateLimitWindow, Number(options.rateLimitWaitMs));
        }
        setPositive('adaptiveFloor');
        setPositive('adaptiveHeaderTtl');
        setPositive('fallbackMinDelay');

        if (options.adaptivePad != null && Number.isFinite(Number(options.adaptivePad))) {
            this.adaptivePad = Math.max(0, Number(options.adaptivePad));
        }
        if (options.budgetFraction > 0 && options.budgetFraction <= 1) {
            this.budgetFraction = options.budgetFraction;
        }
        if (options.raceReserve != null && Number.isFinite(Number(options.raceReserve))) {
            this.raceReserve = Math.max(0, Number(options.raceReserve));
        }
        if (options.adaptivePacing !== undefined) {
            this.adaptivePacing = options.adaptivePacing !== false;
        }
        if (Object.hasOwn(options, 'alwaysBatchCooldown')) {
            this.alwaysBatchCooldown = !!options.alwaysBatchCooldown;
        }
        if (Object.hasOwn(options, 'rateLimitProvider')) {
            this.rateLimitProvider = typeof options.rateLimitProvider === 'function'
                ? options.rateLimitProvider
                : null;
        }
        if (options.fallbackMaxDelay != null &&
            Number.isFinite(Number(options.fallbackMaxDelay))) {
            this.fallbackMaxDelay = Math.max(
                this.fallbackMinDelay,
                Number(options.fallbackMaxDelay)
            );
        }
    }

    /**
     * Emit status change event
     */
    _emitStatus(status, detail = {}) {
        this.status = status;
        const event = { running: true, status, ...detail, totalRequests: this.totalRequests };
        // Absolute end-of-wait timestamp so the UI can render a live countdown
        // that stays correct even when the event itself arrives late.
        if (Number.isFinite(detail.duration)) event.until = Date.now() + detail.duration;
        if (Number.isFinite(detail.retryIn)) {
            event.until = Date.now() + detail.retryIn;
            if (!Number.isFinite(event.duration)) event.duration = detail.retryIn;
        }
        this.listeners.forEach(cb => {
            try { cb(event); } catch (e) { XLog.error('Status listener error:', e); }
        });
    }

    /**
     * Wait for specified ms, instantly cancellable via AbortController.
     * No polling — uses a single event listener for abort.
     */
    async _wait(ms) {
        const diagnosticAttemptId = globalThis.XPorterDiagnostics?.currentId;
        const waitStarted = Date.now();
        globalThis.XPorterDiagnostics?.record('metric', { key: 'pauses', attemptId: diagnosticAttemptId });
        this.waitUntil = Date.now() + ms;
        try {
            return await this._waitInner(ms);
        } finally {
            globalThis.XPorterDiagnostics?.record('metric', { key: 'pauseMs',
                value: Date.now() - waitStarted, attemptId: diagnosticAttemptId });
            this.waitUntil = null;
        }
    }

    async _waitInner(ms) {
        return new Promise((resolve, reject) => {
            // Create a fresh controller for this wait
            this._abortController = new AbortController();
            const signal = this._abortController.signal;

            // If already aborted, reject immediately
            if (this._aborted) {
                reject(new Error('ABORTED'));
                return;
            }

            // Keep the MV3 service worker alive during long waits (e.g. the
            // multi-minute batch cooldown). Without this, Chrome unloads the
            // worker after ~30s of inactivity and the export silently dies in
            // the middle of a cooldown. Touching a chrome API every 20s resets
            // the idle timer. Only needed for long waits.
            let keepAlive = null;
            if (ms > 20000 && typeof chrome !== 'undefined' && chrome.runtime?.getPlatformInfo) {
                keepAlive = setInterval(() => {
                    try { chrome.runtime.getPlatformInfo(() => { }); } catch (_) { /* noop */ }
                }, 20000);
            }

            const cleanup = () => {
                if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
                signal.removeEventListener('abort', onAbort);
            };

            const timer = setTimeout(() => {
                cleanup();
                resolve();
            }, ms);

            function onAbort() {
                clearTimeout(timer);
                cleanup();
                reject(new Error('ABORTED'));
            }

            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    /**
     * Work out the wait before the next request from X's advertised budget.
     * Uses X's advertised budget when available. Fixed-pace presets do not
     * schedule a wait until the reset window: they keep the selected delay and
     * let an actual failed request enter the one-minute retry path. Returns
     * null when adaptive pacing isn't usable so the caller uses its fallback.
     *
     * @returns {{delay:number, waiting:boolean}|null}
     */
    _computeAdaptiveDelay() {
        if (!this.adaptivePacing || !this.rateLimitProvider) return null;

        let rl;
        try { rl = this.rateLimitProvider(); } catch (_) { rl = null; }
        if (!rl) return null;

        const remaining = Number(rl.remaining);
        const reset = Number(rl.reset);
        if (!Number.isFinite(remaining) || remaining < 0 || !Number.isFinite(reset) || reset <= 0) {
            return null;
        }

        // A budget we read too long ago no longer reflects reality.
        if (Number.isFinite(rl.at) && (Date.now() - rl.at) > this.adaptiveHeaderTtl) return null;

        const msLeftInWindow = Math.max(0, reset * 1000 - Date.now());

        // Do not treat an advertised zero as a failed request. X's counters can
        // be shared with the open x.com tab or lag behind concurrent batches.
        // Keep the user-selected pace until the endpoint actually rejects us.
        if (remaining <= 0) {
            return {
                delay: this.adaptiveFloor + this.adaptivePad,
                waiting: false
            };
        }

        // Fixed-pace presets keep their promised speed even when the advertised
        // budget reaches the old safety reserve. Only a real 429 may pause.
        if (this.raceReserve > 0) {
            return { delay: this.adaptiveFloor + this.adaptivePad, waiting: false };
        }

        // Quota left → fill the rest of the window evenly. budgetFraction < 1
        // pretends part of the budget is already spent (extra safety margin).
        const effectiveRemaining = Math.max(1, Math.floor(remaining * this.budgetFraction));
        let delay = Math.ceil(msLeftInWindow / effectiveRemaining) + this.adaptivePad;
        if (delay < this.adaptiveFloor) delay = this.adaptiveFloor;
        return { delay, waiting: false };
    }

    // Batch cooldown: pause after every batchSize-th request, crediting wall
    // time already spent idle (e.g. resuming hours later with a restored
    // requestCount) — otherwise a resume starts with a pointless full
    // cooldown before request #1.
    async _maybeBatchCooldown() {
        if (this.requestCount % this.batchSize !== 0) return;
        const elapsed = this.lastRequestAt ? Date.now() - this.lastRequestAt : Infinity;
        const cooldownLeft = this.cooldownDuration - elapsed;
        if (cooldownLeft > 0) {
            this._emitStatus('cooldown', {
                duration: cooldownLeft,
                kind: 'batch',
                reason: `Cooldown after ${this.batchSize} requests`
            });
            await this._wait(cooldownLeft);
        }
    }

    _computeFallbackDelay() {
        if (this.fallbackMaxDelay === this.fallbackMinDelay) return this.fallbackMinDelay;
        return this.fallbackMinDelay
            + Math.floor(Math.random() * (this.fallbackMaxDelay - this.fallbackMinDelay + 1));
    }

    _recordRequestAttempt() {
        this.requestCount++;
        this.totalRequests++;
        this.lastRequestAt = Date.now();
    }

    /**
     * Execute a request with rate limiting
     */
    async executeWithRateLimit(requestFn) {
        if (this._aborted) throw new Error('ABORTED');

        if (this.requestCount > 0) {
            const adaptive = this._computeAdaptiveDelay();
            if (adaptive) {
                // Header-driven pacing IS the throttle, so we normally skip
                // the blanket batch cooldown (Scheduled breaks opt back in).
                if (this.alwaysBatchCooldown) {
                    await this._maybeBatchCooldown();
                    if (this._aborted) throw new Error('ABORTED');
                }
                // Every wait is visible in the UI, including the 2–7 second
                // preset pauses. Hiding short waits leaves the status stuck on
                // "Fetching..." even though no request is in flight.
                this._emitStatus('cooldown', {
                    duration: adaptive.delay,
                    kind: adaptive.waiting ? 'window' : 'pacing',
                    reason: adaptive.waiting
                        ? 'Waiting for X rate-limit window to reset'
                        : 'Pacing to X rate limit'
                });
                await this._wait(adaptive.delay);
            } else {
                // Fallback: no live budget — use the selected per-mode delay.
                // A speed must never invent a multi-minute batch pause;
                // Scheduled breaks are the only opt-in source of one.
                if (this.alwaysBatchCooldown) {
                    await this._maybeBatchCooldown();
                    if (this._aborted) throw new Error('ABORTED');
                }
                const fallbackDelay = this._computeFallbackDelay();
                this._emitStatus('cooldown', {
                    duration: fallbackDelay,
                    kind: 'pacing',
                    reason: 'Pacing between requests'
                });
                await this._wait(fallbackDelay);
            }
        }

        // Execute with retry logic. Each failure class owns its own budget:
        // 429 waits are bounded only by the user's wait budget, so a long
        // rate-limit wait can no longer consume the network/stale retries.
        let lastError = null;
        let retryReason = null;
        let rateLimitedSince = null;
        let pastResetRateLimits = 0;
        let transientRetries = 0;
        let staleRetries = 0;
        for (let attempt = 0; ; attempt++) {
            if (this._aborted) throw new Error('ABORTED');

            try {
                if (attempt > 0) globalThis.XPorterDiagnostics?.record('metric', { key: 'retries' });
                this._emitStatus(attempt === 0 ? 'fetching' : 'retrying', {
                    // User-facing batch = the API page currently being fetched.
                    // The internal cooldown group remains requestInBatch.
                    batch: this.totalRequests + 1,
                    requestInBatch: (this.requestCount % this.batchSize) + 1,
                    ...(attempt > 0 ? { attempt, reason: retryReason } : {})
                });

                const result = await requestFn();
                this._recordRequestAttempt();
                return result;

            } catch (error) {
                lastError = error;

                if (error.message === 'RATE_LIMITED') {
                    if (rateLimitedSince === null) rateLimitedSince = Date.now();
                    const budgetLeft = this.rateLimitWaitBudget - (Date.now() - rateLimitedSince);
                    if (budgetLeft < 5000) {
                        this._recordRequestAttempt();
                        break;
                    }
                    const waitTime = this._rateLimitWaitTime(budgetLeft, pastResetRateLimits);
                    // Consecutive 429s whose fresh reset was already past
                    // double the short retry; a future reset starts over.
                    pastResetRateLimits = this._rateLimitPastReset ? pastResetRateLimits + 1 : 0;
                    retryReason = 'RATE_LIMITED';
                    this._emitStatus('rate_limited', {
                        error: 'RATE_LIMITED',
                        retryIn: waitTime,
                        attempt: attempt + 1,
                        kind: 'window',
                        reason: 'X rate limit reached'
                    });
                    await this._wait(waitTime);
                    continue;
                }

                if (error.message === 'ABORTED') {
                    throw error;
                }

                // Stale query ID — API changed, retry after delay
                if (error.message === 'STALE_QUERY_ID') {
                    // api.js already tried every distinct live, discovered,
                    // freshly-discovered, and fallback candidate. Re-running
                    // that complete recovery cycle here only repeats the same
                    // requests and adds 10+20+30+40+50 seconds of dead time.
                    if (error.staleCandidatesExhausted === true) {
                        this._recordRequestAttempt();
                        throw error;
                    }
                    if (staleRetries >= this.maxStaleRetries) {
                        this._recordRequestAttempt();
                        break;
                    }
                    staleRetries++;
                    const C = (typeof XPORTER_CONFIG !== 'undefined') ? XPORTER_CONFIG : {};
                    const waitTime = (C.STALE_RETRY_BASE_WAIT || 10000) * staleRetries;
                    retryReason = 'STALE_QUERY_ID';
                    this._emitStatus('error', {
                        error: 'STALE_QUERY_ID',
                        retryIn: waitTime,
                        attempt: attempt + 1
                    });
                    await this._wait(waitTime);
                    continue;
                }

                // Network and other transient errors — retry (NETWORK_TIMEOUT =
                // a fetch that hit its deadline in api.js; 5xx, transient
                // GraphQL errors and non-JSON 200 bodies recover the same way).
                if (isTransientRequestError(error)) {
                    if (transientRetries >= this.maxRetries) {
                        this._recordRequestAttempt();
                        break;
                    }
                    transientRetries++;
                    const waitTime = this.rateLimitPause;
                    retryReason = 'NETWORK_ERROR';
                    this._emitStatus('error', {
                        error: 'NETWORK_RETRY',
                        retryIn: waitTime,
                        attempt: attempt + 1
                    });
                    await this._wait(waitTime);
                    continue;
                }

                // Non-retryable errors
                // A terminal logical request still consumed X's request
                // surface. Recording it makes the next endpoint/page honor
                // the selected pace without renumbering in-flight retries.
                this._recordRequestAttempt();
                throw error;
            }
        }

        throw lastError || new Error('MAX_RETRIES_EXCEEDED');
    }

    /**
     * How long to wait after a 429 before the single retry. X tells us the
     * exact reset moment in x-rate-limit-reset (captured from the 429 itself).
     * A fresh reset that is already past (local clock ahead of X, or a retry
     * that raced the window boundary) gets a short retry that doubles with
     * each consecutive past-reset 429 (`pastResetCount`), capped at one
     * window. Only a missing or stale reset assumes one full window. Never
     * longer than the budget left, never shorter than a few seconds. The UI
     * shows this whole wait, so the countdown is the honest "X allows
     * requests again in". Sets `_rateLimitPastReset` for the caller.
     */
    _rateLimitWaitTime(budgetLeft, pastResetCount = 0) {
        let wait = this.rateLimitWindow;
        this._rateLimitPastReset = false;
        let rl = null;
        try { rl = this.rateLimitProvider ? this.rateLimitProvider() : null; } catch (_) { rl = null; }
        const reset = Number(rl?.reset);
        const fresh = !Number.isFinite(Number(rl?.at)) || (Date.now() - Number(rl.at)) <= this.adaptiveHeaderTtl;
        if (Number.isFinite(reset) && reset > 0 && fresh) {
            const msLeft = reset * 1000 - Date.now();
            if (msLeft > 0) {
                wait = msLeft + this.adaptivePad;
            } else {
                this._rateLimitPastReset = true;
                const step = Math.max(5000, Number(this.adaptivePad) || 0);
                const doublings = Math.max(0, Number(pastResetCount) || 0);
                wait = Math.min(this.rateLimitWindow, step * 2 ** doublings);
            }
        }
        return Math.max(5000, Math.min(wait, budgetLeft));
    }

    /**
     * Abort all pending operations — instantly cancels any active _wait()
     */
    isAborted() {
        return this._aborted === true;
    }

    /**
     * Forget request counters without touching abort state or listeners
     * (used when a request against another endpoint must not count here).
     */
    resetCounters() {
        this.requestCount = 0;
        this.totalRequests = 0;
        this.lastRequestAt = null;
    }

    abort() {
        this._aborted = true;
        if (this._abortController) {
            this._abortController.abort();
        }
        // No emit here: _emitStatus events carry running:true, and the SW
        // broadcasts its own definitive 'stopped' — emitting {running:true,
        // status:'idle'} right before it flickered the UI back to running.
        this.status = 'idle';
    }

    /**
     * Get serializable state for storage
     */
    getState() {
        return {
            requestCount: this.requestCount,
            totalRequests: this.totalRequests,
            lastRequestAt: this.lastRequestAt
        };
    }

    /**
     * Restore state from storage
     */
    restoreState(state) {
        if (state) {
            this.requestCount = state.requestCount || 0;
            this.totalRequests = state.totalRequests || 0;
            if (state.lastRequestAt) this.lastRequestAt = state.lastRequestAt;
        }
    }
}

if (typeof globalThis !== 'undefined') {
    globalThis.RateLimitManager = RateLimitManager;
}
