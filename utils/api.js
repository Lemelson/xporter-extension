// XPorter — X/Twitter GraphQL API Integration
// Uses the internal API through the user's authenticated browser session
// Dynamically extracts queryIds and bearer token from X's JS bundles

// Bearer token — dynamically extracted, falls back to config constant
const _C = (typeof XPORTER_CONFIG !== 'undefined') ? XPORTER_CONFIG : {};
const DEFAULT_BEARER_TOKEN = _C.FALLBACK_BEARER_TOKEN
  || 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
let activeBearerToken = DEFAULT_BEARER_TOKEN;

// Every fetch gets its own controller so Stop can cancel an in-flight network
// request immediately instead of waiting for the 30-second deadline. The map
// records whether cancellation was user-driven so it stays distinct from a
// real timeout in retry/error handling.
const activeRequests = new Map();
const responseRequests = new WeakMap();
let requestCancellationEpoch = 0;

function abortActiveRequests() {
  requestCancellationEpoch++;
  for (const [controller, request] of activeRequests) {
    request.aborted = true;
    controller.abort();
  }
  if (typeof XPorterTransactionId !== 'undefined') {
    XPorterTransactionId.abortActiveRequests?.();
  }
}

// Hardcoded queryIds as fallback — refreshed from X.com traffic (Jul 2026).
// Live-captured and dynamically discovered IDs still take priority.
const FALLBACK_ENDPOINTS = {
  UserByScreenName: {
    queryId: 'AWbeRIdkLtqTRN7yL_H8yw',
    operationName: 'UserByScreenName'
  },
  AboutAccountQuery: {
    queryId: 'zs_jFPFT78rBpXv9Z3U2YQ',
    operationName: 'AboutAccountQuery'
  },
  UserTweets: {
    queryId: 'SXVCYB8XHSS25nzIljNtZA',
    operationName: 'UserTweets'
  },
  UserOriginalsTimeline: {
    queryId: 'jcbfqPu_2XMNOwVyGypRhw',
    operationName: 'UserOriginalsTimeline'
  },
  UserRepliesTimeline: {
    queryId: 'dRUXRSlEIPlVmPgOQ8Z43g',
    operationName: 'UserRepliesTimeline'
  },
  UserTweetsAndReplies: {
    queryId: 'qUpkZU6eN8MbtQb7rC_pYg',
    operationName: 'UserTweetsAndReplies'
  },
  Bookmarks: {
    queryId: 'iblrFnKr6PZUR-dWpfXG6g',
    operationName: 'Bookmarks'
  },
  TweetResultsByRestIds: {
    queryId: 'Pho4sg8jLcrVlMeclMayrg',
    operationName: 'TweetResultsByRestIds'
  },
  SearchTimeline: {
    queryId: 'R0u1RWRf748KzyGBXvOYRA',
    operationName: 'SearchTimeline'
  },
  Followers: {
    queryId: 'efNzdTpE-mkUcLARCd3RPQ',
    operationName: 'Followers'
  },
  Following: {
    queryId: 'M3LO-sJg6BCWdEliN_C2fQ',
    operationName: 'Following'
  },
  BlueVerifiedFollowers: {
    queryId: 'YGl_IyrL0bFU7KHxQoSRVg',
    operationName: 'BlueVerifiedFollowers'
  }
};
const SIGNED_REPLY_OPERATIONS = new Set([
  'UserRepliesTimeline',
  'UserTweetsAndReplies'
]);

// Cache for discovered query IDs
let discoveredEndpoints = null;
let endpointsCacheTime = 0;
const ENDPOINTS_CACHE_TTL = _C.ENDPOINT_CACHE_TTL || (30 * 60 * 1000);
// A failed pass caches FALLBACK_ENDPOINTS — but only briefly. Caching a
// failure for the full TTL would suppress re-discovery for a day after one
// network blip.
const FALLBACK_CACHE_TTL = 10 * 60 * 1000;
// Effective TTL of whatever is cached right now (full for discovered data,
// short for the fallback stand-in).
let endpointsCacheTtl = ENDPOINTS_CACHE_TTL;
// The one bundle scan currently running, if any (single-flight guard).
let _discoveryInFlight = null;
// A successful scan can contain fallback stand-ins for operations that were
// absent from the bundle. Keep provenance separately so a fallback value can
// never satisfy discovery for the operation the current export actually needs.
let discoveredOperations = new Set();
// Negative cache: operation -> expiry (ms). An operation absent from X's
// bundles (or unresolved after a failed pass) uses its fallback queryId until
// then, instead of re-scanning multi-MB bundles on every export page.
let missingOperations = Object.create(null);
// Bumped on every committed successful scan so an older failing caller can
// tell that a newer success exists and must not be overwritten.
let _endpointsCommitSeq = 0;

function _operationKnownMissing(operation, now = Date.now()) {
  return Number(missingOperations[operation]) > now;
}

// Persist discovered endpoints across MV3 service-worker restarts.
// The in-memory cache above is wiped every time the worker sleeps, which made
// the extension re-scan X's (multi-MB) JS bundles on every wake. Mirroring the
// cache to chrome.storage.local makes the first export after a wake instant.
const ENDPOINTS_STORAGE_KEY = 'xporter_discovered_endpoints';
const NATIVE_TEMPLATE_STORAGE_KEY = 'xporter_native_request_templates_v1';
const NATIVE_TEMPLATE_TTL = _C.NATIVE_TEMPLATE_TTL || (30 * 60 * 1000);
const NATIVE_TEMPLATE_REWRITE_INTERVAL = 5 * 60 * 1000;

async function _persistEndpoints() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local && discoveredEndpoints) {
      await chrome.storage.local.set({
        [ENDPOINTS_STORAGE_KEY]: {
          endpoints: discoveredEndpoints,
          time: endpointsCacheTime,
          bearer: activeBearerToken,
          discoveredOperations: [...discoveredOperations],
          missingOperations: { ...missingOperations }
        }
      });
    }
  } catch (_) { /* storage best-effort */ }
}

async function _hydrateEndpoints() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const r = await chrome.storage.local.get(ENDPOINTS_STORAGE_KEY);
      const cached = r[ENDPOINTS_STORAGE_KEY];
      const requiredCachedOperations = Object.keys(FALLBACK_ENDPOINTS)
        .filter(key => ![
          'AboutAccountQuery',
          'TweetResultsByRestIds',
          'UserOriginalsTimeline',
          'UserRepliesTimeline'
        ].includes(key));
      const hasCurrentEndpointSet = cached?.endpoints &&
        requiredCachedOperations.every(key => cached.endpoints[key]?.queryId);
      if (hasCurrentEndpointSet && (Date.now() - (cached.time || 0)) < ENDPOINTS_CACHE_TTL) {
        // Older valid caches predate AboutAccountQuery. Preserve their proven
        // endpoints and fill only the new optional operation from fallback.
        discoveredEndpoints = { ...FALLBACK_ENDPOINTS, ...cached.endpoints };
        endpointsCacheTime = cached.time || 0;
        endpointsCacheTtl = ENDPOINTS_CACHE_TTL; // only successful passes are persisted
        discoveredOperations = new Set(
          Array.isArray(cached.discoveredOperations)
            ? cached.discoveredOperations.filter(key => FALLBACK_ENDPOINTS[key])
            : []
        );
        missingOperations = Object.create(null);
        const now = Date.now();
        const cachedMissing = cached.missingOperations;
        if (cachedMissing && typeof cachedMissing === 'object' && !Array.isArray(cachedMissing)) {
          for (const [key, expiresAt] of Object.entries(cachedMissing)) {
            if (FALLBACK_ENDPOINTS[key] && !discoveredOperations.has(key) &&
                Number(expiresAt) > now && Number(expiresAt) <= now + ENDPOINTS_CACHE_TTL) {
              missingOperations[key] = Number(expiresAt);
            }
          }
        }
        if (cached.bearer) activeBearerToken = cached.bearer;
        XLog.log('Endpoints hydrated from storage cache');
        return true;
      }
    }
  } catch (_) { /* storage best-effort */ }
  return false;
}

async function _invalidatePersistedEndpoints() {
  discoveredEndpoints = null;
  endpointsCacheTime = 0;
  endpointsCacheTtl = ENDPOINTS_CACHE_TTL;
  discoveredOperations = new Set();
  missingOperations = Object.create(null);
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.remove) {
      await chrome.storage.local.remove(ENDPOINTS_STORAGE_KEY);
    }
  } catch (_) { /* storage best-effort */ }
}

// Successful native X requests provide an atomic queryId + feature-flag pair.
// This cache contains only that sanitized, non-identifying shape; variables,
// headers, cookies, usernames, user IDs, cursors, and full URLs never enter it.
const liveRequestTemplates = Object.create(null);
let _nativeTemplatesHydrated = false;
let _nativeTemplatesHydrationPromise = null;
let _nativeTemplateWriteChain = Promise.resolve();

function _nativeTemplateSanitizer() {
  return (typeof XPorterNativeTemplate !== 'undefined') ? XPorterNativeTemplate : null;
}

function _nativeTemplateIsFresh(template, now = Date.now()) {
  return template &&
    Number.isFinite(template.capturedAt) &&
    template.capturedAt <= now + (5 * 60 * 1000) &&
    now - template.capturedAt < NATIVE_TEMPLATE_TTL;
}

function _persistNativeTemplates() {
  const snapshot = {};
  for (const [operationName, template] of Object.entries(liveRequestTemplates)) {
    snapshot[operationName] = { ...template };
  }
  _nativeTemplateWriteChain = _nativeTemplateWriteChain
    .catch(() => {})
    .then(async () => {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        await chrome.storage.local.set({
          [NATIVE_TEMPLATE_STORAGE_KEY]: { templates: snapshot }
        });
      }
    })
    .catch(() => {});
  return _nativeTemplateWriteChain;
}

async function _hydrateNativeTemplates() {
  if (_nativeTemplatesHydrated) return;
  if (_nativeTemplatesHydrationPromise) return _nativeTemplatesHydrationPromise;
  _nativeTemplatesHydrationPromise = (async () => {
    const sanitizer = _nativeTemplateSanitizer();
    if (!sanitizer || typeof chrome === 'undefined' || !chrome.storage?.local) return;
    try {
      const stored = await chrome.storage.local.get(NATIVE_TEMPLATE_STORAGE_KEY);
      const candidates = stored[NATIVE_TEMPLATE_STORAGE_KEY]?.templates;
      if (!candidates || typeof candidates !== 'object' || Array.isArray(candidates)) return;
      const now = Date.now();
      let pruned = false;
      for (const [operationName, candidate] of Object.entries(candidates)) {
        const clean = sanitizer.sanitizeStoredTemplate(candidate);
        if (!clean || clean.operationName !== operationName || !_nativeTemplateIsFresh(clean, now)) {
          pruned = true;
          continue;
        }
        liveRequestTemplates[operationName] = clean;
      }
      if (pruned) await _persistNativeTemplates();
    } catch (_) { /* storage best-effort */ }
  })().finally(() => {
    _nativeTemplatesHydrated = true;
    _nativeTemplatesHydrationPromise = null;
  });
  return _nativeTemplatesHydrationPromise;
}

async function setLiveRequestTemplate(candidate) {
  const sanitizer = _nativeTemplateSanitizer();
  const clean = sanitizer?.sanitizeWireTemplate(candidate);
  if (!clean) return false;
  await _hydrateNativeTemplates();
  // X repeats the same request on every scroll. An identical template that is
  // still young needs no storage write; the TTL keeps it usable meanwhile.
  const current = liveRequestTemplates[clean.operationName];
  if (current &&
      Number.isFinite(current.capturedAt) &&
      Date.now() - current.capturedAt >= 0 &&
      Date.now() - current.capturedAt < NATIVE_TEMPLATE_REWRITE_INTERVAL &&
      current.queryId === clean.queryId &&
      JSON.stringify(current.features) === JSON.stringify(clean.features) &&
      JSON.stringify(current.fieldToggles) === JSON.stringify(clean.fieldToggles)) {
    return true;
  }
  liveRequestTemplates[clean.operationName] = {
    ...clean,
    capturedAt: Date.now()
  };
  await _persistNativeTemplates();
  XLog.log(`Native request template captured: ${clean.operationName}`);
  return true;
}

async function _getLiveRequestTemplate(operationName) {
  await _hydrateNativeTemplates();
  const template = liveRequestTemplates[operationName];
  if (_nativeTemplateIsFresh(template)) return template;
  if (template) {
    delete liveRequestTemplates[operationName];
    await _persistNativeTemplates();
  }
  return null;
}

async function _invalidateLiveRequestTemplate(candidate) {
  const current = liveRequestTemplates[candidate?.operationName];
  // A newer native request may arrive while the rejected fetch is in flight.
  // Remove only the exact candidate that failed.
  if (!current ||
      current.queryId !== candidate.queryId ||
      current.capturedAt !== candidate.capturedAt) return;
  delete liveRequestTemplates[candidate.operationName];
  await _persistNativeTemplates();
}

// Live queryIds captured from X.com's own network traffic (highest priority)
const liveQueryIds = {};

// A discovered bearer can rotate while the session cookies stay valid.
// Reverting to the long-lived public token is free (no bundle re-scan) and
// un-wedges the next attempt when the stale bearer was the real cause of a
// 401/403. Persist so a worker restart doesn't re-hydrate the bad token.
function noteAuthFailure() {
  if (activeBearerToken !== DEFAULT_BEARER_TOKEN) {
    XLog.warn('AUTH_ERROR with a discovered bearer — reverting to the built-in public token');
    activeBearerToken = DEFAULT_BEARER_TOKEN;
    _persistEndpoints();
  }
}

// A bearer scraped from X's bundles can expire independently of the user's
// session cookies. Retry the same request once with the long-lived built-in
// token instead of failing the export and requiring a manual second attempt.
async function fetchWithBearerFallback(url, buildOptions) {
  const bearerBeforeRequest = activeBearerToken;
  let response = await fetchTimed(url, buildOptions(bearerBeforeRequest));
  if ((response.status === 401 || response.status === 403) &&
      bearerBeforeRequest !== DEFAULT_BEARER_TOKEN) {
    discardResponse(response);
    noteAuthFailure();
    response = await fetchTimed(url, buildOptions(activeBearerToken));
  }
  return response;
}

// ==================== Timed fetch ====================
// Every network call must have a deadline: a fetch that never settles leaves
// the export stuck on "Resolving user…" with no error, no retry and no
// feedback — the single worst first-run experience (visible in churn data as
// exp_started=1, exp_err=0, items=0). Timeouts convert a hang into
// NETWORK_TIMEOUT, which the rate limiter retries visibly.
async function fetchTimed(url, options = {}, timeoutMs) {
  const diagnosticAttemptId = globalThis.XPorterDiagnostics?.currentId;
  const metric = key => {
    if (diagnosticAttemptId) globalThis.XPorterDiagnostics?.record('metric', {key,attemptId:diagnosticAttemptId});
  };
  const ms = timeoutMs || _C.API_FETCH_TIMEOUT || 30000;
  const controller = new AbortController();
  const request = { aborted: false, timedOut: false, hasResponse: false };
  const externalSignal = options.signal || null;
  const fetchOptions = { ...options };
  delete fetchOptions.signal;
  const abortFromExternal = () => {
    request.aborted = true;
    controller.abort();
  };
  const timer = setTimeout(() => {
    request.timedOut = true;
    metric('timeouts');
    controller.abort();
  }, ms);
  if (externalSignal?.aborted) {
    abortFromExternal();
  } else {
    externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  }
  activeRequests.set(controller, request);
  metric('requests');
  try {
    const response = await fetch(url, { ...fetchOptions, signal: controller.signal });
    if (response.status === 429) metric('rateLimits');
    request.hasResponse = true;
    responseRequests.set(response, {
      controller,
      timer,
      request,
      externalSignal,
      abortFromExternal
    });
    return response;
  } catch (err) {
    if (request.aborted) {
      throw new Error('ABORTED');
    }
    if (request.timedOut || (err && err.name === 'TimeoutError')) {
      throw new Error('NETWORK_TIMEOUT');
    }
    metric('networkErrors');
    throw err;
  } finally {
    // Successful responses stay cancellable until their body has been read.
    if (!request.hasResponse) {
      clearTimeout(timer);
      activeRequests.delete(controller);
      externalSignal?.removeEventListener('abort', abortFromExternal);
    }
  }
}

function releaseResponse(response) {
  const lifecycle = responseRequests.get(response);
  if (!lifecycle) return;
  clearTimeout(lifecycle.timer);
  activeRequests.delete(lifecycle.controller);
  lifecycle.externalSignal?.removeEventListener('abort', lifecycle.abortFromExternal);
  responseRequests.delete(response);
}

function discardResponse(response) {
  try { response.body?.cancel().catch(() => {}); } catch (_) { /* already closed */ }
  releaseResponse(response);
}

function normalizeBodyReadError(response, error) {
  if (!error || (error.name !== 'TimeoutError' && error.name !== 'AbortError')) return error;
  return new Error(responseRequests.get(response)?.request?.aborted ? 'ABORTED' : 'NETWORK_TIMEOUT');
}

async function readTextTimed(response) {
  try {
    return await response.text();
  } catch (err) {
    throw normalizeBodyReadError(response, err);
  } finally {
    releaseResponse(response);
  }
}

// A body read shares fetchTimed's abort signal, so it can hit the same
// deadline after the headers already arrived — normalize it the same way,
// or the raw TimeoutError would bypass the retry path and churn stats.
async function readJsonTimed(response) {
  let data;
  try {
    data = await response.json();
  } catch (err) {
    // A 200 with an HTML/empty/truncated body is a transient server problem,
    // not a code bug: give it a stable code the rate limiter can retry.
    if (err?.name === 'SyntaxError') throw codedError('INVALID_JSON_RESPONSE');
    throw normalizeBodyReadError(response, err);
  } finally {
    releaseResponse(response);
  }
  if (!data || typeof data !== 'object') throw codedError('INVALID_JSON_RESPONSE');
  return data;
}

// Stable machine-readable failure: `code` for new consumers, the message for
// the existing string comparisons across the worker and rate limiter.
function codedError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function httpStatusError(status) {
  const error = new Error(`API_ERROR_${status}`);
  if (status >= 500 && status <= 599) error.code = 'API_SERVER_ERROR';
  return error;
}

// ==================== Rate-limit budget tracking ====================
// X reports a separate quota for each endpoint via x-rate-limit-* headers.
// Keep readings keyed by operation so one endpoint can never pace another.
const rateLimits = Object.create(null);

function captureRateLimit(response, endpointKey) {
  if (!endpointKey) return;
  try {
    if (!response?.headers) {
      delete rateLimits[endpointKey];
      return;
    }

    const remaining = Number.parseInt(response.headers.get('x-rate-limit-remaining'), 10);
    const reset = Number.parseInt(response.headers.get('x-rate-limit-reset'), 10);
    const limit = Number.parseInt(response.headers.get('x-rate-limit-limit'), 10);

    if (!Number.isFinite(remaining) || remaining < 0 || !Number.isFinite(reset) || reset <= 0) {
      delete rateLimits[endpointKey];
      return;
    }

    rateLimits[endpointKey] = {
      remaining,                           // requests left in the current window
      reset,                               // unix SECONDS when the window resets
      limit: Number.isFinite(limit) ? limit : null,
      at: Date.now()                      // when we read it (freshness guard)
    };
  } catch (_) {
    delete rateLimits[endpointKey];
  }
}

function getRateLimit(endpointKey) {
  return rateLimits[endpointKey] || null;
}

// Feature flag constants (USER_FEATURES, USER_FIELD_TOGGLES, TWEETS_FEATURES,
// BOOKMARKS_FEATURES/BOOKMARKS_FIELD_TOGGLES, and follower equivalents) are
// loaded from /utils/api-features.js.

// ==================== Dynamic QueryId Discovery ====================

/**
 * Discover current GraphQL query IDs and bearer token by parsing X's JS bundles.
 * Falls back to hardcoded values if discovery fails.
 */
async function discoverEndpoints(forceRefresh = false, requiredOperation = null) {
  const cancellationEpoch = requestCancellationEpoch;
  // Try the persisted cache first when memory was wiped by a worker restart.
  if (!forceRefresh && !discoveredEndpoints) {
    await _hydrateEndpoints();
  }
  if (cancellationEpoch !== requestCancellationEpoch) throw new Error('ABORTED');

  // Return cached if still valid (unless explicitly forcing a refresh). An
  // operation recently proven absent from the bundles is satisfied by its
  // fallback stand-in; only a forced (stale-recovery) pass re-scans for it.
  const hasRequiredOperation = !requiredOperation ||
    discoveredOperations.has(requiredOperation) ||
    _operationKnownMissing(requiredOperation);
  if (!forceRefresh && hasRequiredOperation &&
      discoveredEndpoints && (Date.now() - endpointsCacheTime) < endpointsCacheTtl) {
    return discoveredEndpoints;
  }

  XLog.log('Discovering GraphQL endpoints...');

  // Cap and cancel the whole pass: scanning several multi-MB bundles on a slow
  // connection must not continue after the caller has already fallen back.
  // Concurrent callers share this generation, including its deadline.
  const commitSeqAtStart = _endpointsCommitSeq;
  try {
    if (!_discoveryInFlight) {
      const flight = _runDiscoveryGeneration();
      const tracked = flight.finally(() => {
        if (_discoveryInFlight === tracked) _discoveryInFlight = null;
      });
      _discoveryInFlight = tracked;
      tracked.catch(() => { /* every caller may time out or disappear */ });
    }
    return await _discoveryInFlight;
  } catch (error) {
    if (cancellationEpoch !== requestCancellationEpoch) throw new Error('ABORTED');
    // A newer pass committed while this one was failing: keep its result.
    if (_endpointsCommitSeq !== commitSeqAtStart && discoveredEndpoints) {
      return discoveredEndpoints;
    }
    XLog.warn('Discovery failed, using fallback endpoints for unresolved operations:', error.message);
    // Never discard operations that an earlier pass really discovered; the
    // fallback fills only the gaps, and the gaps are remembered briefly so a
    // network blip does not re-scan on every page.
    const now = Date.now();
    const merged = { ...FALLBACK_ENDPOINTS };
    for (const key of discoveredOperations) {
      if (discoveredEndpoints?.[key]?.queryId) merged[key] = discoveredEndpoints[key];
    }
    discoveredEndpoints = merged;
    discoveredOperations = new Set(
      [...discoveredOperations].filter(key => merged[key] !== FALLBACK_ENDPOINTS[key])
    );
    for (const key of Object.keys(FALLBACK_ENDPOINTS)) {
      if (!discoveredOperations.has(key)) missingOperations[key] = now + FALLBACK_CACHE_TTL;
    }
    endpointsCacheTime = now;
    endpointsCacheTtl = FALLBACK_CACHE_TTL;
    return discoveredEndpoints;
  }
}

let _discoveryGeneration = 0;

async function _runDiscoveryGeneration() {
  const generation = ++_discoveryGeneration;
  const controller = new AbortController();
  const totalMs = _C.DISCOVERY_TOTAL_TIMEOUT || 25000;
  let timeoutId = null;
  const scan = _discoverEndpointsInner(controller.signal, generation);
  scan.catch(() => { /* a timed-out generation may settle after its caller */ });

  try {
    const result = await Promise.race([
      scan,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('DISCOVERY_TIMEOUT')), totalMs);
      })
    ]);
    clearTimeout(timeoutId);
    timeoutId = null;
    if (controller.signal.aborted || generation !== _discoveryGeneration) {
      throw new Error('DISCOVERY_ABORTED');
    }

    // Commit only after this generation wins its total-deadline race. The
    // single-flight promise remains active through persistence, so no newer
    // generation can start and race this snapshot into storage.
    // Merge: operations found now win; operations an earlier pass discovered
    // (still cached) survive a pass that happened to miss them; everything
    // else uses its fallback stand-in and is negatively cached for the TTL.
    const now = Date.now();
    const cacheStillValid = discoveredEndpoints &&
      (now - endpointsCacheTime) < endpointsCacheTtl;
    const previous = cacheStillValid ? discoveredEndpoints : null;
    const previousOperations = cacheStillValid ? discoveredOperations : new Set();
    const endpoints = { ...FALLBACK_ENDPOINTS };
    const operations = new Set();
    const missing = Object.create(null);
    for (const key of Object.keys(FALLBACK_ENDPOINTS)) {
      if (result.found[key]) {
        endpoints[key] = { queryId: result.found[key], operationName: key };
        operations.add(key);
      } else if (previousOperations.has(key) && previous?.[key]?.queryId) {
        endpoints[key] = previous[key];
        operations.add(key);
      } else {
        missing[key] = now + ENDPOINTS_CACHE_TTL;
      }
    }
    discoveredEndpoints = endpoints;
    discoveredOperations = operations;
    missingOperations = missing;
    endpointsCacheTime = now;
    endpointsCacheTtl = ENDPOINTS_CACHE_TTL;
    _endpointsCommitSeq++;
    if (result.bearer) activeBearerToken = result.bearer;
    XLog.log('Endpoints discovered successfully');
    await _persistEndpoints();
    return discoveredEndpoints;
  } catch (error) {
    if (error.message === 'DISCOVERY_TIMEOUT') {
      controller.abort();
      if (generation === _discoveryGeneration) _discoveryGeneration++;
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function _discoverEndpointsInner(signal = null, generation = 0) {
  // Fetch X's main page to find JS bundle URLs
  const mainPageResponse = await fetchTimed('https://x.com', {
    credentials: 'include',
    headers: { 'User-Agent': navigator.userAgent },
    signal
  }, _C.DISCOVERY_FETCH_TIMEOUT || 15000);
  const mainPageHtml = await readTextTimed(mainPageResponse);

  // Find JS bundle URLs
  const scriptUrls = [];
  const scriptRegex = /src="(https:\/\/abs\.twimg\.com\/responsive-web\/client-web[^"]*\.js)"/g;
  let match;
  while ((match = scriptRegex.exec(mainPageHtml)) !== null) {
    scriptUrls.push(match[1]);
  }

  XLog.log(`Found ${scriptUrls.length} JS bundles to scan`);

  if (scriptUrls.length === 0) {
    throw new Error('No JS bundles found');
  }

  const targetOperations = Object.keys(FALLBACK_ENDPOINTS);
  const found = {};
  let discoveredBearer = null;

  for (const url of scriptUrls) {
    if (signal?.aborted || generation !== _discoveryGeneration) {
      throw new Error('DISCOVERY_ABORTED');
    }
    if (targetOperations.every(op => found[op]) && discoveredBearer) break;

    try {
      const jsResponse = await fetchTimed(
        url,
        { signal },
        _C.DISCOVERY_FETCH_TIMEOUT || 15000
      );
      const jsText = await readTextTimed(jsResponse);

      // Search for bearer token (pattern: "AAAAAAA..." — 100+ chars, URL-safe base64)
      if (!discoveredBearer) {
        const bearerMatch = jsText.match(/"(AAAAAAAAAAAAAAAAAAA[A-Za-z0-9%]{80,})"/)
          || jsText.match(/Bearer\s+(AAAAAAAAAAAAAAAAAAA[A-Za-z0-9%]{80,})/);
        if (bearerMatch) {
          discoveredBearer = bearerMatch[1];
          XLog.log('Dynamically extracted bearer token');
        }
      }

      // Batch approach: find ALL queryId/operationName pairs in one pass
      // X bundles endpoints in various formats, so we scan for all pairs at once
      const batchPatterns = [
        /queryId:"([^"]+)",operationName:"([^"]+)"/g,
        /\{queryId:"([^"]+)",operationName:"([^"]+)"/g,
        /operationName:"([^"]+)"[^}]{0,50}queryId:"([^"]+)"/g
      ];

      for (const pattern of batchPatterns) {
        let m;
        while ((m = pattern.exec(jsText)) !== null) {
          let qId, opName;
          // Different patterns capture in different order
          if (pattern.source.startsWith('operationName')) {
            opName = m[1]; qId = m[2];
          } else {
            qId = m[1]; opName = m[2];
          }
          if (targetOperations.includes(opName) && !found[opName]) {
            found[opName] = qId;
            XLog.log(`Found ${opName} queryId: ${qId}`);
          }
        }
      }

      // Fallback: also try individual per-operation patterns for any still-missing
      for (const opName of targetOperations) {
        if (found[opName]) continue;
        const fallbackPatterns = [
          new RegExp(`queryId:"([^"]+)"[^}]{0,300}operationName:"${opName}"`),
          new RegExp(`"${opName}"[^}]{0,300}queryId:"([^"]+)"`)
        ];
        for (const p of fallbackPatterns) {
          const fm = p.exec(jsText);
          if (fm) {
            found[opName] = fm[1];
            XLog.log(`Found ${opName} queryId (fallback): ${fm[1]}`);
            break;
          }
        }
      }
    } catch (e) {
      if (signal?.aborted || e.message === 'ABORTED' ||
          generation !== _discoveryGeneration) {
        throw new Error('DISCOVERY_ABORTED');
      }
      XLog.warn(`Error scanning bundle ${url}:`, e.message);
    }
  }

  if (signal?.aborted || generation !== _discoveryGeneration) {
    throw new Error('DISCOVERY_ABORTED');
  }

  // A pass that found nothing at all is a failed pass (bundle format drift,
  // blocked scripts). Anything found is committed per operation; the rest keep
  // their fallback stand-ins without failing the operations that were found.
  if (Object.keys(found).length === 0) {
    throw new Error(`Missing queryIds: ${targetOperations.join(', ')}`);
  }
  for (const op of targetOperations) {
    if (found[op]) {
      XLog.log(`✓ ${op}: discovered queryId = ${found[op]}`);
    } else {
      XLog.warn(`✗ ${op}: NOT found in bundles, using fallback = ${FALLBACK_ENDPOINTS[op]?.queryId || 'none'}`);
    }
  }
  return { found, bearer: discoveredBearer };
}

// ==================== Auth ====================

async function getAuthTokens() {
  // Only the csrf token value is ever needed — the browser attaches the
  // session cookie itself via credentials:'include'. auth_token is checked
  // for EXISTENCE only; its value is deliberately never read into JS.
  // A failed cookie read leaves authentication unknown: it rejects with the
  // transient COOKIE_READ_FAILED, never NOT_LOGGED_IN (a missing cookie).
  return new Promise((resolve, reject) => {
    const readCookie = (name, onCookie) => {
      try {
        chrome.cookies.get({ url: 'https://x.com', name }, (cookie) => {
          if (chrome.runtime?.lastError) {
            reject(codedError('COOKIE_READ_FAILED'));
            return;
          }
          if (!cookie) {
            reject(new Error('NOT_LOGGED_IN'));
            return;
          }
          onCookie(cookie);
        });
      } catch (_) {
        reject(codedError('COOKIE_READ_FAILED'));
      }
    };
    readCookie('ct0', (ct0Cookie) => {
      readCookie('auth_token', () => {
        resolve({
          csrfToken: ct0Cookie.value
        });
      });
    });
  });
}

// ==================== GraphQL Request ====================

async function graphqlRequest(endpoint, variables, features, fieldToggles) {
  const cancellationEpoch = requestCancellationEpoch;
  const auth = await getAuthTokens();
  if (cancellationEpoch !== requestCancellationEpoch) throw new Error('ABORTED');
  const nativeTemplate = endpoint.nativeTemplate || null;
  const effectiveFeatures = nativeTemplate ? nativeTemplate.features : features;
  // A native template keeps X's own field toggles, but content XPorter
  // explicitly asks for (full article text) must survive the swap: X's client
  // sends withArticlePlainText=false, which would degrade exports to previews.
  let effectiveFieldToggles = nativeTemplate ? nativeTemplate.fieldToggles : fieldToggles;
  if (nativeTemplate && fieldToggles?.withArticlePlainText === true) {
    effectiveFieldToggles = { ...(nativeTemplate.fieldToggles || {}), withArticlePlainText: true };
  }
  const requestPath = `/i/api/graphql/${endpoint.queryId}/${endpoint.operationName}`;
  let transactionId = null;
  if (SIGNED_REPLY_OPERATIONS.has(endpoint.operationName) &&
      typeof XPorterTransactionId !== 'undefined') {
    try {
      transactionId = await XPorterTransactionId.generate('GET', requestPath);
    } catch (error) {
      if (error?.message === 'ABORTED') throw error;
      // Keep the old no-header request as a bounded fallback. If X requires
      // the challenge it will return 400/404 and the normal template recovery
      // path will stop honestly instead of hanging.
      XLog.warn('Could not initialize X transaction header:', error?.message || 'unknown');
    }
  }

  // IMPORTANT: Use encodeURIComponent, NOT URLSearchParams.
  // X's API rejects URLSearchParams encoding (spaces as + instead of %20, etc.)
  let url = `https://x.com${requestPath}?variables=${encodeURIComponent(JSON.stringify(variables))}`;
  if (effectiveFeatures !== null && effectiveFeatures !== undefined) {
    url += `&features=${encodeURIComponent(JSON.stringify(effectiveFeatures))}`;
  }
  if (effectiveFieldToggles !== null && effectiveFieldToggles !== undefined) {
    url += `&fieldToggles=${encodeURIComponent(JSON.stringify(effectiveFieldToggles))}`;
  }

  if (cancellationEpoch !== requestCancellationEpoch) throw new Error('ABORTED');
  const response = await fetchWithBearerFallback(url, (bearerToken) => ({
    method: 'GET',
    headers: {
      'authorization': `Bearer ${bearerToken}`,
      'x-csrf-token': auth.csrfToken,
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': 'en',
      ...(transactionId ? { 'x-client-transaction-id': transactionId } : {})
    },
    credentials: 'include'
  }));

  // Read X's advertised budget from this response (even on errors) so the next
  // wait can be paced to it.
  captureRateLimit(response, endpoint.operationName);

  if (response.status === 429) {
    discardResponse(response);
    throw new Error('RATE_LIMITED');
  }

  if (response.status === 401 || response.status === 403) {
    discardResponse(response);
    noteAuthFailure();
    throw new Error('AUTH_ERROR');
  }

  if (response.status === 400 || response.status === 404) {
    const body = await readTextTimed(response).catch(() => '');
    XLog.error(`GraphQL ${response.status} error for ${endpoint.operationName}:`, body.substring(0, 200));
    throw new Error('STALE_QUERY_ID');
  }

  if (!response.ok) {
    const body = await readTextTimed(response).catch(() => '');
    XLog.error(`API error ${response.status}:`, body.substring(0, 500));
    throw httpStatusError(response.status);
  }

  const jsonData = await readJsonTimed(response);

  if (hasGraphqlErrors(jsonData)) {
    XLog.error(`GraphQL errors for ${endpoint.operationName}:`, JSON.stringify(jsonData.errors).substring(0, 300));
    // Partial success (rows beside errors) stays a success. Without any data
    // the errors decide the outcome — never blindly "stale query ID", which
    // would discard a working template and re-scan X's bundles.
    if (!hasGraphqlData(jsonData)) {
      throw classifyGraphqlErrors(jsonData.errors);
    }
  }

  return jsonData;
}

function hasGraphqlData(jsonData) {
  const data = jsonData?.data;
  return !!data && typeof data === 'object' &&
    Object.values(data).some(value => value !== null && value !== undefined);
}

function hasGraphqlErrors(jsonData) {
  return !!jsonData?.errors && (!Array.isArray(jsonData.errors) || jsonData.errors.length > 0);
}

function rejectEmptyGraphqlResults(jsonData, items) {
  // Partial success must contain actual rows. An empty timeline accompanied
  // by an error is not evidence that the user's export reached its end.
  if (items.length === 0 && hasGraphqlErrors(jsonData)) {
    throw classifyGraphqlErrors(jsonData.errors);
  }
}

// A nonempty partial page must reach storage before its failure is surfaced.
// Keep the cursor as evidence, but callers must replay this request cursor
// rather than advancing past rows X failed to return.
function markPartialPage(jsonData, page) {
  if (hasGraphqlErrors(jsonData)) {
    // A nested per-row access denial must not report the whole account as
    // unavailable when the page still returned usable rows.
    const classified = classifyGraphqlErrors(jsonData.errors);
    page.partialError = classified.accessDenied === true ? 'GRAPHQL_TRANSIENT' : classified.code;
  }
  return page;
}

const GRAPHQL_AUTH_ERROR_CODES = new Set([32, 64, 239, 326, 353]);
const GRAPHQL_STALE_MESSAGE =
  /GRAPHQL_VALIDATION_FAILED|Query: Unspecified|PersistedQueryNotFound|Cannot query field|Unknown (?:argument|field|feature|type)|features cannot be null|must be defined|Variable ["'$]?\w+["']? (?:of required type|got invalid)/i;

/**
 * Map GraphQL-level errors (HTTP 200) to the codes the rest of the extension
 * already understands. Only query-shape problems are STALE_QUERY_ID; unknown
 * server-side failures become GRAPHQL_TRANSIENT and leave caches untouched.
 * Access-control denials (code 37 / Permissions / AuthorizationError) are
 * USER_UNAVAILABLE with `accessDenied`: the session is valid, so they neither
 * retry nor reset the bearer.
 */
function classifyGraphqlErrors(errors) {
  const list = (Array.isArray(errors) ? errors : [errors])
    .filter(item => item && typeof item === 'object');
  const codes = new Set();
  const messages = [];
  const kinds = [];
  for (const item of list) {
    for (const value of [item.code, item.extensions?.code]) {
      const number = Number(value);
      if (Number.isFinite(number)) codes.add(number);
    }
    if (typeof item.message === 'string') messages.push(item.message);
    for (const value of [item.kind, item.extensions?.kind, item.extensions?.name, item.name,
      item.extensions?.code]) {
      if (typeof value === 'string') kinds.push(value);
    }
  }
  const text = messages.join(' | ');

  if (codes.has(88) || /rate limit/i.test(text) || kinds.includes('RateLimit')) {
    return codedError('RATE_LIMITED');
  }
  if ([...codes].some(code => GRAPHQL_AUTH_ERROR_CODES.has(code)) ||
      /could not authenticate/i.test(text)) {
    noteAuthFailure();
    return codedError('AUTH_ERROR');
  }
  if (codes.has(37) || kinds.includes('Permissions') || kinds.includes('AuthorizationError') ||
      /Denied by access control/i.test(text)) {
    const error = codedError('USER_UNAVAILABLE');
    error.detail = text.substring(0, 200);
    error.accessDenied = true;
    return error;
  }
  if (GRAPHQL_STALE_MESSAGE.test(text) ||
      kinds.includes('Validation') || kinds.includes('GRAPHQL_VALIDATION_FAILED')) {
    return codedError('STALE_QUERY_ID');
  }
  const error = codedError('GRAPHQL_TRANSIENT');
  error.detail = text.substring(0, 200);
  return error;
}

// A 200 whose expected structure is missing: when X attached errors, they
// explain why (rate limit, auth, transient); without errors the operation
// itself no longer matches this client, which is the stale-query path.
function missingStructureError(jsonData) {
  const errors = jsonData?.errors;
  if (errors && (!Array.isArray(errors) || errors.length > 0)) {
    return classifyGraphqlErrors(errors);
  }
  return codedError('STALE_QUERY_ID');
}

// ==================== Stale Query ID Retry Wrapper ====================

/**
 * Executes a GraphQL request with automatic retry on STALE_QUERY_ID.
 * Forces endpoint re-discovery on stale IDs, eliminating duplicated retry logic.
 */
async function withStaleRetry(endpointKey, makeRequest) {
  const cancellationEpoch = requestCancellationEpoch;
  const triedIds = new Set();
  let transactionRefreshUsed = false;
  const assertNotCancelled = () => {
    if (cancellationEpoch !== requestCancellationEpoch) throw new Error('ABORTED');
  };

  // A rotated X transaction challenge looks exactly like a stale query ID.
  // For the signed Replies operation, refresh that context once and retry the
  // SAME candidate before discarding a proven template or cycling query IDs.
  const requestCandidate = async (endpoint) => {
    assertNotCancelled();
    try {
      return await makeRequest(endpoint);
    } catch (error) {
      const canRefreshTransaction =
        error.message === 'STALE_QUERY_ID' &&
        SIGNED_REPLY_OPERATIONS.has(endpointKey) &&
        !transactionRefreshUsed &&
        typeof XPorterTransactionId !== 'undefined' &&
        typeof XPorterTransactionId.invalidate === 'function';
      if (!canRefreshTransaction) throw error;

      transactionRefreshUsed = true;
      XPorterTransactionId.invalidate();
      XLog.warn(`Refreshing X transaction challenge for ${endpointKey}...`);
      assertNotCancelled();
      return await makeRequest(endpoint);
    }
  };

  // Attempt 0: a template from a successful native request keeps queryId,
  // features, and fieldToggles from the same X client generation.
  const nativeTemplate = await _getLiveRequestTemplate(endpointKey);
  assertNotCancelled();
  if (nativeTemplate) {
    triedIds.add(nativeTemplate.queryId);
    try {
      XLog.log(`Trying ${endpointKey} with a native request template`);
      return await requestCandidate({
        queryId: nativeTemplate.queryId,
        operationName: endpointKey,
        nativeTemplate
      });
    } catch (err) {
      if (err.message !== 'STALE_QUERY_ID') throw err;
      await _invalidateLiveRequestTemplate(nativeTemplate);
      XLog.warn(`Native request template for ${endpointKey} was rejected, trying discovery...`);
    }
  }

  // Legacy/test seam: if a queryId was set directly, try it without claiming it
  // has matching feature flags. Runtime page capture uses templates above.
  if (liveQueryIds[endpointKey]) {
    const liveId = liveQueryIds[endpointKey];
    triedIds.add(liveId);
    try {
      const liveEndpoint = { queryId: liveId, operationName: endpointKey };
      XLog.log(`Trying ${endpointKey} with live-captured queryId: ${liveId}`);
      return await requestCandidate(liveEndpoint);
    } catch (err) {
      if (err.message !== 'STALE_QUERY_ID') throw err;
      delete liveQueryIds[endpointKey];
      XLog.warn(`Live queryId for ${endpointKey} was stale, trying discovery...`);
    }
  }

  // Attempt 1: use discovered (or cached) endpoint
  assertNotCancelled();
  const endpoints = await discoverEndpoints(false, endpointKey);
  assertNotCancelled();
  const discoveredId = endpoints[endpointKey]?.queryId;
  if (discoveredId && !triedIds.has(discoveredId)) {
    triedIds.add(discoveredId);
    const wasDiscovered = discoveredOperations.has(endpointKey);
    try {
      return await requestCandidate(endpoints[endpointKey]);
    } catch (err) {
      if (err.message !== 'STALE_QUERY_ID') throw err;
      // A rejected fallback stand-in says nothing about the operations that
      // were really discovered; only a rejected discovered ID drops the cache.
      if (wasDiscovered) await _invalidatePersistedEndpoints();
      XLog.log(`Discovered queryId for ${endpointKey} was stale (${discoveredId}), re-discovering...`);
    }
  }

  // Attempt 2: force re-discovery from JS bundles
  assertNotCancelled();
  const freshEndpoints = await discoverEndpoints(true, endpointKey);
  assertNotCancelled();
  const freshId = freshEndpoints[endpointKey]?.queryId;
  if (freshId && !triedIds.has(freshId)) {
    triedIds.add(freshId);
    const wasDiscovered = discoveredOperations.has(endpointKey);
    try {
      return await requestCandidate(freshEndpoints[endpointKey]);
    } catch (err) {
      if (err.message !== 'STALE_QUERY_ID') throw err;
      if (wasDiscovered) await _invalidatePersistedEndpoints();
      XLog.log(`Fresh queryId for ${endpointKey} also stale (${freshId}), trying fallback...`);
    }
  }

  // Attempt 3: use hardcoded FALLBACK_ENDPOINTS as last resort
  const fallback = FALLBACK_ENDPOINTS[endpointKey];
  if (fallback && !triedIds.has(fallback.queryId)) {
    triedIds.add(fallback.queryId);
    XLog.log(`Trying ${endpointKey} with hardcoded fallback queryId: ${fallback.queryId}`);
    try {
      return await requestCandidate(fallback);
    } catch (err) {
      if (err.message !== 'STALE_QUERY_ID') throw err;
    }
  }

  // A viewer-owned page (notably Bookmarks) may have opened while discovery
  // and fallback attempts were running. Re-check once so the accepted native
  // query/template captured from that page can rescue the same first export
  // instead of forcing the user to press Resume after an X deploy.
  const lateNativeTemplate = await _getLiveRequestTemplate(endpointKey);
  assertNotCancelled();
  if (lateNativeTemplate && !triedIds.has(lateNativeTemplate.queryId)) {
    triedIds.add(lateNativeTemplate.queryId);
    try {
      return await requestCandidate({
        queryId: lateNativeTemplate.queryId,
        operationName: endpointKey,
        nativeTemplate: lateNativeTemplate
      });
    } catch (err) {
      if (err.message !== 'STALE_QUERY_ID') throw err;
      await _invalidateLiveRequestTemplate(lateNativeTemplate);
    }
  }

  XLog.error(`All queryIds exhausted for ${endpointKey}. Tried: ${[...triedIds].join(', ')}`);
  const error = new Error(
    SIGNED_REPLY_OPERATIONS.has(endpointKey)
      ? 'REPLIES_UNAVAILABLE'
      : 'STALE_QUERY_ID'
  );
  error.staleCandidatesExhausted = true;
  throw error;
}

/**
 * Store a live-captured queryId from X.com's own network traffic.
 * Called from the service worker when the content script intercepts a GraphQL request.
 */
function setLiveQueryId(operationName, queryId) {
  // Defense in depth: the value originates from a page-spoofable postMessage
  // relay. content.js and the SW validate too, but this is the last gate
  // before the id is interpolated into an authenticated request URL.
  if (!FALLBACK_ENDPOINTS[operationName]) return;
  if (typeof queryId !== 'string' || !/^[A-Za-z0-9_-]{10,40}$/.test(queryId)) return;
  liveQueryIds[operationName] = queryId;
  XLog.log(`Live queryId captured: ${operationName} = ${queryId}`);
  // Also update discovered endpoints cache if it exists
  if (discoveredEndpoints && discoveredEndpoints[operationName]) {
    discoveredEndpoints[operationName] = { queryId, operationName };
  }
}

// ==================== User Lookup ====================

async function getUserByScreenName(screenName) {
  const variables = {
    screen_name: screenName,
    withSafetyModeUserFields: true
  };

  const data = await withStaleRetry('UserByScreenName', async (endpoint) => {
    const response = await graphqlRequest(endpoint, variables, USER_FEATURES, USER_FIELD_TOGGLES);
    if (!response?.data?.user?.result && response?.errors &&
        (!Array.isArray(response.errors) || response.errors.length > 0)) {
      throw classifyGraphqlErrors(response.errors);
    }
    return response;
  });

  const userResult = data?.data?.user?.result;

  if (!userResult) {
    throw new Error('USER_NOT_FOUND');
  }

  if (userResult.__typename === 'UserUnavailable') {
    if (userResult.reason === 'Suspended') throw new Error('USER_SUSPENDED');
    throw new Error('USER_UNAVAILABLE');
  }

  // X is gradually moving fields out of `legacy`; a profile without it must
  // not crash with a raw TypeError (parseUserObject guards the same way).
  const legacy = userResult.legacy || {};
  const core = userResult.core || {};
  const profileBio = userResult.profile_bio || {};
  const expandedProfileUrl = profileBio.entities?.url?.urls?.find(item => item?.expanded_url)?.expanded_url
    || legacy.entities?.url?.urls?.find(item => item?.expanded_url)?.expanded_url
    || '';
  const professionalCategories = Array.isArray(userResult.professional?.category)
    ? userResult.professional.category.map(item => item?.name).filter(Boolean)
    : [];

  return {
    id: userResult.rest_id,
    name: core.name || legacy.name || '',
    screenName: core.screen_name || legacy.screen_name || '',
    bio: profileBio.description ?? legacy.description ?? '',
    location: userResult.location?.location || legacy.location || '',
    url: expandedProfileUrl || userResult.website?.url || legacy.url || '',
    createdAt: core.created_at || legacy.created_at || '',
    profileImageUrl: (userResult.avatar?.image_url || legacy.profile_image_url_https || '').replace('_normal', '_200x200'),
    // Modern X schema: `location.location` / `privacy.protected`; legacy is the fallback.
    isProtected: Boolean(userResult.privacy?.protected ?? legacy.protected),
    // The signed-in viewer follows this account (an approved follower of a protected one).
    viewerFollows: Boolean(userResult.relationship_perspectives?.following ?? legacy.following),
    isVerified: Boolean(userResult.is_blue_verified || userResult.verification?.verified || legacy.verified),
    tweetCount: userResult.tweet_counts?.tweets ?? legacy.statuses_count ?? null,
    followersCount: userResult.relationship_counts?.followers ?? legacy.followers_count ?? null,
    followingCount: userResult.relationship_counts?.following ?? legacy.friends_count ?? null,
    listedCount: userResult.relationship_counts?.listed ?? legacy.listed_count ?? null,
    likesCount: userResult.action_counts?.favorites_count ?? legacy.favourites_count ?? null,
    mediaCount: userResult.tweet_counts?.media_tweets ?? legacy.media_count ?? null,
    subscriptionsCount: userResult.creator_subscriptions_count ?? legacy.creator_subscriptions_count ?? null,
    professionalCategory: professionalCategories.join(', ')
  };
}

async function getAccountAbout(screenName) {
  const data = await withStaleRetry('AboutAccountQuery', async (endpoint) => {
    const response = await graphqlRequest(endpoint, { screenName }, null, null);
    const result = response?.data?.user_result_by_screen_name?.result || response?.data?.user?.result;
    if (!result?.about_profile && hasGraphqlErrors(response)) {
      throw classifyGraphqlErrors(response.errors);
    }
    return response;
  });
  return XPorterApiParsers.parseAboutAccountResponse(data);
}

// ==================== Followers/Following Fetching ====================

async function fetchFollowers(userId, cursor = null, count = 100) {
  // X has deprecated the GraphQL Followers endpoint (returns 404).
  // Use REST v1.1 /followers/list.json as a reliable alternative.
  // count up to 200 is accepted here; 100 keeps each page reasonable while
  // still cutting the request count 5x vs the old default of 20.
  return _fetchRestUserList('followers', 'Followers', userId, cursor, count);
}

async function fetchFollowing(userId, cursor = null, count = 100) {
  // The GraphQL Following timeline can currently return HTTP 200 with no
  // usable rows. REST v1.1 remains the endpoint used by X's list clients and
  // exposes an explicit cursor, so use the same guarded path as Followers.
  return _fetchRestUserList('friends', 'Following', userId, cursor, count);
}

async function _fetchRestUserList(resource, endpointKey, userId, cursor, count) {
  const cancellationEpoch = requestCancellationEpoch;
  const auth = await getAuthTokens();
  if (cancellationEpoch !== requestCancellationEpoch) throw new Error('ABORTED');

  let url = `https://x.com/i/api/1.1/${resource}/list.json?user_id=${encodeURIComponent(String(userId))}&count=${encodeURIComponent(String(count))}&skip_status=true&include_user_entities=true&include_ext_is_blue_verified=1`;
  if (cursor && cursor !== '0' && cursor !== '-1') {
    url += `&cursor=${encodeURIComponent(String(cursor))}`;
  }

  XLog.log(`[REST] Fetching ${endpointKey} via v1.1 API (cursor: ${cursor || 'initial'})`);

  const response = await fetchWithBearerFallback(url, (bearerToken) => ({
    method: 'GET',
    headers: {
      'authorization': `Bearer ${bearerToken}`,
      'x-csrf-token': auth.csrfToken,
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': 'en'
    },
    credentials: 'include'
  }));

  captureRateLimit(response, endpointKey);

  if (response.status === 429) {
    discardResponse(response);
    throw new Error('RATE_LIMITED');
  }
  if (response.status === 401 || response.status === 403) {
    discardResponse(response);
    noteAuthFailure();
    throw new Error('AUTH_ERROR');
  }
  if (!response.ok) {
    const body = await readTextTimed(response).catch(() => '');
    XLog.error(`[REST] ${endpointKey} API error ${response.status}:`, body.substring(0, 500));
    throw httpStatusError(response.status);
  }

  const data = await readJsonTimed(response);

  if (!Array.isArray(data.users)) {
    if (data.errors && (!Array.isArray(data.errors) || data.errors.length > 0)) {
      throw classifyGraphqlErrors(data.errors);
    }
    throw codedError('INVALID_JSON_RESPONSE');
  }
  rejectEmptyGraphqlResults(data, data.users);

  // Parse REST v1.1 response into the same format used by GraphQL
  const users = data.users.filter(u => u?.id_str || Number.isFinite(u?.id)).map(u => ({
    id: u.id_str || String(u.id),
    name: u.name || '',
    username: u.screen_name || '',
    bio: (u.description || '').replace(/\n/g, ' '),
    location: u.location || '',
    url: u.entities?.url?.urls?.find(item => item?.expanded_url)?.expanded_url || u.url || '',
    followers_count: u.followers_count || 0,
    following_count: u.friends_count || 0,
    tweet_count: u.statuses_count || 0,
    listed_count: u.listed_count || 0,
    // v1.1 never sets `verified` for Premium checkmarks and omits the blue
    // flag unless include_ext_is_blue_verified asks for ext_is_blue_verified.
    verified: u.ext_is_blue_verified || u.is_blue_verified || u.verified || false,
    protected: u.protected || false,
    created_at: u.created_at || '',
    profile_image_url: (u.profile_image_url_https || '').replace('_normal', '_400x400'),
    profile_url: `https://x.com/${u.screen_name}`
  }));

  // REST v1.1 uses numeric cursors; "0" means no more pages
  const nextCursorStr = data.next_cursor_str || String(data.next_cursor || 0);
  const nextCursor = (nextCursorStr && nextCursorStr !== '0') ? nextCursorStr : null;

  XLog.log(`[REST] Parsed ${users.length} ${endpointKey.toLowerCase()}, nextCursor: ${nextCursor ? 'yes' : 'no'}`);
  return markPartialPage(data, { users, nextCursor });
}

async function fetchVerifiedFollowers(userId, cursor = null, count = 50) {
  return _fetchUserList('BlueVerifiedFollowers', userId, cursor, count);
}

/**
 * Internal helper: fetch a user list (following, verified followers)
 * Note: Followers now uses REST v1.1 directly (see fetchFollowers above)
 */
async function _fetchUserList(endpointKey, userId, cursor, count) {
  const variables = {
    userId: userId,
    count: count,
    includePromotedContent: false
  };
  if (cursor) {
    variables.cursor = cursor;
  }

  return withStaleRetry(endpointKey, async (endpoint) => {
    const response = await graphqlRequest(endpoint, variables, FOLLOWERS_FEATURES, FOLLOWERS_FIELD_TOGGLES);
    const result = response?.data?.user?.result;
    if (result?.__typename === 'UserUnavailable') {
      throw new Error(result.reason === 'Suspended' ? 'USER_SUSPENDED' : 'USER_UNAVAILABLE');
    }
    const timeline = result?.timeline_v2?.timeline || result?.timeline?.timeline;
    // Missing payloads are not empty lists: otherwise a transient GraphQL
    // failure would terminate the export with a misleading success status.
    if (!Array.isArray(timeline?.instructions)) throw missingStructureError(response);
    const parsed = XPorterApiParsers.parseFollowersResponse(response);
    rejectEmptyGraphqlResults(response, parsed.users);
    return markPartialPage(response, parsed);
  });
}

// ==================== Tweet Fetching ====================

async function fetchUserTweets(userId, cursor = null, count = 20, profileFeed = 'all') {
  const variables = {
    userId: userId,
    count: count,
    includePromotedContent: true,
    withQuickPromoteEligibilityTweetFields: true,
    withVoice: true,
    withV2Timeline: true
  };

  if (cursor) {
    variables.cursor = cursor;
  }

  // X's redesigned profile uses different one-pass operations for its first
  // tabs: All is UserTweets, Posts is UserOriginalsTimeline, and Replies is
  // UserRepliesTimeline. Boolean values remain a private compatibility seam
  // for resumable exports created before this distinction existed.
  const endpointKey = profileFeed === 'posts'
    ? 'UserOriginalsTimeline'
    : profileFeed === 'replies'
      ? 'UserRepliesTimeline'
      : (profileFeed === true || profileFeed === 'legacy_with_replies')
      ? 'UserTweetsAndReplies'
      : 'UserTweets';
  return withStaleRetry(endpointKey, async (endpoint) => {
    const data = await graphqlRequest(endpoint, variables, TWEETS_FEATURES, {
      // Ask X to inline the plain text of X Articles so long-form posts can be
      // exported in full. X's own client sends this toggle (with false).
      withArticlePlainText: true
    });
    const result = data?.data?.user?.result;
    // The account became unavailable after it was resolved (suspended,
    // deactivated, withheld): a user-facing condition, not a stale query.
    if (result?.__typename === 'UserUnavailable') {
      throw new Error(result.reason === 'Suspended' ? 'USER_SUSPENDED' : 'USER_UNAVAILABLE');
    }
    const timeline = result?.timeline_v2?.timeline || result?.timeline?.timeline;
    if (!Array.isArray(timeline?.instructions)) {
      XLog.error(`GraphQL ${endpointKey} returned no usable timeline`);
      throw missingStructureError(data);
    }
    const parsed = XPorterApiParsers.parseTimelineResponse(data);
    rejectEmptyGraphqlResults(data, parsed.tweets);
    return markPartialPage(data, parsed);
  });
}

async function fetchBookmarks(cursor = null, count = 20) {
  const variables = {
    count,
    includePromotedContent: true
  };
  if (cursor) variables.cursor = cursor;

  return withStaleRetry('Bookmarks', async (endpoint) => {
    const data = await graphqlRequest(
      endpoint,
      variables,
      BOOKMARKS_FEATURES,
      BOOKMARKS_FIELD_TOGGLES
    );
    const timeline = data?.data?.bookmark_timeline_v2?.timeline
      || data?.data?.bookmark_timeline?.timeline;
    if (!Array.isArray(timeline?.instructions)) {
      XLog.error('GraphQL Bookmarks returned no usable timeline');
      throw missingStructureError(data);
    }
    const parsed = XPorterApiParsers.parseBookmarksResponse(data);
    rejectEmptyGraphqlResults(data, parsed.tweets);
    return markPartialPage(data, parsed);
  });
}

async function fetchTweetsByIds(tweetIds) {
  const ids = [...new Set((Array.isArray(tweetIds) ? tweetIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => /^\d{5,30}$/.test(id)))].slice(0, 100);
  if (ids.length === 0) return [];

  const variables = {
    tweetIds: ids,
    includePromotedContent: true,
    withBirdwatchNotes: true,
    withVoice: true,
    withCommunity: true
  };
  return withStaleRetry('TweetResultsByRestIds', async (endpoint) => {
    const response = await graphqlRequest(
      endpoint,
      variables,
      TWEET_RESULTS_FEATURES,
      TWEET_RESULTS_FIELD_TOGGLES
    );
    if (!Array.isArray(response?.data?.tweetResult)) {
      XLog.error('GraphQL TweetResultsByRestIds returned no usable results');
      throw missingStructureError(response);
    }
    const parsed = XPorterApiParsers.parseTweetResultsResponse(response);
    rejectEmptyGraphqlResults(response, parsed);
    return parsed;
  });
}

// Export for use in service worker
if (typeof globalThis !== 'undefined') {
  globalThis.XPorterAPI = {
    getAuthTokens,
    getUserByScreenName,
    getAccountAbout,
    fetchUserTweets,
    fetchBookmarks,
    fetchTweetsByIds,
    fetchFollowers,
    fetchFollowing,
    fetchVerifiedFollowers,
    parseTweetObject: XPorterApiParsers.parseTweetObject,
    toPostContext: XPorterApiParsers.toPostContext,
    parseUserObject: XPorterApiParsers.parseUserObject,
    parseSearchTimelineResponse: XPorterApiParsers.parseSearchTimelineResponse,
    classifyGraphqlErrors,
    discoverEndpoints,
    setLiveRequestTemplate,
    setLiveQueryId,
    getRateLimit,
    abortActiveRequests,
    get BEARER_TOKEN() { return activeBearerToken; }
  };
}
