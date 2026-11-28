// XPorter — response parser module
// Pure normalization of X GraphQL/REST-shaped objects. Network/auth/queryId
// concerns stay in api.js; fixtures can exercise this module directly.

(function () {
  function parseFollowersResponse(data) {
    const result = data?.data?.user?.result;
    const timeline = result?.timeline_v2?.timeline || result?.timeline?.timeline;
    const instructions = timeline?.instructions || [];
    const users = [];
    const seenIds = new Set();
    let nextCursor = null;
    const sinks = {
      addUser(user) {
        if (!user?.id || seenIds.has(user.id)) return;
        seenIds.add(user.id);
        users.push(user);
      },
      setNextCursor(value) { if (value) nextCursor = value; }
    };

    for (const instruction of instructions) {
      if (instruction.entry) {
        extractUserTimelineEntry(instruction.entry, sinks);
      }
      const entries = instruction.entries || [];
      for (const entry of entries) {
        extractUserTimelineEntry(entry, sinks);
      }
      const moduleItems = instruction.moduleItems || [];
      for (const moduleItem of moduleItems) {
        walkUserTimelineNode(moduleItem, sinks);
      }
    }

    XLog.log(`Parsed ${users.length} users, nextCursor: ${nextCursor ? 'yes' : 'no'}`);
    return { users, nextCursor };
  }

  function parseUserObject(result) {
    if (!result?.rest_id) return null;
    const legacy = result.legacy || null;
    const core = result.core || null;
    // X's 2026 BlueVerifiedFollowers GraphQL schema omits `legacy` completely
    // and places user fields on `core`, `profile_bio`, `relationship_counts`,
    // `tweet_counts`, `avatar`, `location`, `privacy`, and `website`.
    if (!legacy && !core) return null;

    const l = legacy || {};
    const c = core || {};
    const bioObj = result.profile_bio || {};
    const name = c.name || l.name || '';
    const screenName = c.screen_name || l.screen_name || '';
    const createdAt = c.created_at || l.created_at || '';
    const rawImageUrl = result.avatar?.image_url || l.profile_image_url_https || '';
    const expandedUrl = bioObj.entities?.url?.urls?.[0]?.expanded_url
      || l.entities?.url?.urls?.[0]?.expanded_url
      || result.website?.url
      || l.url
      || '';

    return {
      id: result.rest_id,
      name,
      username: screenName,
      bio: (bioObj.description ?? l.description ?? '').replace(/\n/g, ' '),
      // X moved location to `result.location.location` and protected to
      // `result.privacy.protected`; legacy fields remain the fallback.
      location: result.location?.location || l.location || '',
      url: expandedUrl,
      followers_count: result.relationship_counts?.followers ?? l.followers_count ?? 0,
      following_count: result.relationship_counts?.following ?? l.friends_count ?? 0,
      tweet_count: result.tweet_counts?.tweets ?? l.statuses_count ?? 0,
      listed_count: result.relationship_counts?.listed ?? l.listed_count ?? 0,
      verified: Boolean(result.is_blue_verified || result.verification?.verified || l.verified),
      protected: Boolean(result.privacy?.protected ?? l.protected),
      created_at: createdAt,
      profile_image_url: rawImageUrl.replace('_normal', '_400x400'),
      profile_url: screenName ? `https://x.com/${screenName}` : ''
    };
  }

  function extractUserTimelineEntry(entry, sinks) {
    if (!entry) return;
    const entryId = entry.entryId || '';
    if (entryId.startsWith('cursor-bottom-')) {
      sinks.setNextCursor(entry.content?.value || null);
    }
    walkUserTimelineNode(entry.content, sinks);
  }

  function walkUserTimelineNode(node, sinks) {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walkUserTimelineNode(item, sinks);
      return;
    }
    if (typeof node !== 'object') return;

    const userResult = node.user_results?.result || node.itemContent?.user_results?.result;
    if (userResult && userResult.__typename !== 'UserUnavailable') {
      const parsed = parseUserObject(userResult);
      if (parsed) sinks.addUser(parsed);
    }
    if ((node.__typename === 'TimelineTimelineCursor' || node.cursorType) &&
        node.cursorType === 'Bottom') {
      sinks.setNextCursor(node.value || null);
    }
    for (const value of Object.values(node)) walkUserTimelineNode(value, sinks);
  }

  function parseAboutAccountResponse(data) {
    const result = data?.data?.user_result_by_screen_name?.result
      || data?.data?.user?.result;
    const about = result?.about_profile || {};
    const usernameChanges = about.username_changes || {};
    return {
      accountBasedIn: about.account_based_in || '',
      locationAccurate: typeof about.location_accurate === 'boolean'
        ? about.location_accurate
        : null,
      accountSource: about.source || '',
      affiliateUsername: about.affiliate_username || '',
      premiumSince: normalizeAccountTimestamp(
        result?.verified_since ?? about.verified_since
      ),
      usernameChangeCount: normalizeNonNegativeInteger(usernameChanges.count),
      usernameLastChangedAt: normalizeAccountTimestamp(
        usernameChanges.last_changed_at_msec
      )
    };
  }

  function normalizeNonNegativeInteger(value) {
    if (value === undefined || value === null || value === '') return null;
    const number = Number(value);
    return Number.isInteger(number) && number >= 0 ? number : null;
  }

  function normalizeAccountTimestamp(value) {
    if (value === undefined || value === null || value === '') return '';

    if (typeof value === 'string' && !/^-?\d+(?:\.\d+)?$/.test(value.trim())) {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
    }

    let milliseconds = Number(value);
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '';
    if (milliseconds >= 1e14) milliseconds /= 1000;
    else if (milliseconds < 1e11) milliseconds *= 1000;

    // X launched in 2006. Values outside the product's lifetime are sentinel
    // or malformed values and should not become misleading export dates.
    const earliest = Date.UTC(2006, 0, 1);
    const latest = Date.now() + (366 * 24 * 60 * 60 * 1000);
    if (milliseconds < earliest || milliseconds > latest) return '';

    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }

  function parseTimelineResponse(data) {
    const result = data?.data?.user?.result;
    const timeline = result?.timeline_v2?.timeline || result?.timeline?.timeline;
    return parseTimelineByInstructions(
      timeline?.instructions || [],
      result?.timeline_v2 ? 'timeline_v2' : 'timeline'
    );
  }

  function parseSearchTimelineResponse(data) {
    const timeline = data?.data?.search_by_raw_query?.search_timeline?.timeline;
    // A successful HTTP status does not imply a successful GraphQL search.
    // X commonly attaches partial `errors` to a page that still carries rows;
    // its own client renders those rows and never re-requests the page, so a
    // retry could only skip ahead. Rows on such a page are accepted below,
    // but the page is never evidence of an exhausted source.
    const hasErrors = !!data?.errors && (!Array.isArray(data.errors) || data.errors.length > 0);
    if (!Array.isArray(timeline?.instructions)) {
      throw new Error(hasErrors ? 'SEARCH_RESPONSE_ERROR' : 'SEARCH_INVALID_RESPONSE');
    }
    // Alerts may accompany entries. They never prove a successful search,
    // even if a termination instruction or no bottom cursor accompanies them.
    if (timeline.instructions.some(instruction => instruction?.type === 'TimelineShowAlert')) {
      throw new Error('SEARCH_RESPONSE_ERROR');
    }
    // Unrecognized instruction types are X drift, not proof of a broken page:
    // they are ignored. A page still needs a recognized paging instruction below.
    if (timeline.instructions.some(instruction => !instruction || typeof instruction !== 'object' ||
        typeof instruction.type !== 'string')) {
      throw new Error('SEARCH_INVALID_RESPONSE');
    }
    const pagingTypes = new Set(['TimelineAddEntries', 'TimelineAddToModule', 'TimelinePinEntry',
      'TimelineReplaceEntry', 'TimelineTerminateTimeline']);
    // Use the same supported list for rows, cursors and terminal evidence.
    const instructions = timeline.instructions.filter(instruction => pagingTypes.has(instruction.type));
    if (timeline.instructions.length && !instructions.length) throw new Error('SEARCH_INVALID_RESPONSE');
    for (const instruction of instructions) {
      if ((instruction.type === 'TimelineAddEntries' && !Array.isArray(instruction.entries)) ||
          (instruction.type === 'TimelineAddToModule' && !Array.isArray(instruction.moduleItems)) ||
          (['TimelinePinEntry', 'TimelineReplaceEntry'].includes(instruction.type) &&
            (!instruction.entry || typeof instruction.entry !== 'object'))) {
        throw new Error('SEARCH_INVALID_RESPONSE');
      }
    }
    const result = parseTimelineByInstructions(instructions, 'search_timeline');
    const terminated = instructions.some(instruction =>
      instruction.type === 'TimelineTerminateTimeline' && instruction.direction === 'Bottom');
    // Native Latest search returns an empty page as one AddEntries or two
    // ReplaceEntry instructions with only explicit Top and Bottom cursors.
    // The same bottom-0 ID occurs on nonterminal pages, so neither its value,
    // a short page, nor a page whose rows were filtered out proves exhaustion.
    const replacements = instructions.length === 2 && instructions.every(instruction =>
      instruction.type === 'TimelineReplaceEntry' &&
      instruction.entry_id_to_replace === instruction.entry?.entryId);
    const entries = instructions.length === 1 &&
      instructions[0].type === 'TimelineAddEntries'
      ? instructions[0].entries : (replacements ? instructions.map(i => i.entry) : []);
    const cursorOnly = entries.length === 2 && ['Top', 'Bottom'].every(direction =>
      entries.filter(entry => entry?.content?.entryType === 'TimelineTimelineCursor' &&
        entry.content.__typename === 'TimelineTimelineCursor' &&
        entry.content.cursorType === direction &&
        typeof entry.content.value === 'string' && entry.content.value.length > 0 &&
        entry.entryId === (direction === 'Top' ? 'cursor-top-9223372036854775807' : 'cursor-bottom-0') &&
        entry.sortIndex === (direction === 'Top' ? '9223372036854775807' : '0')).length === 1);
    if (hasErrors) {
      if (!(result.tweets || []).length) throw new Error('SEARCH_RESPONSE_ERROR');
      return { ...result, sourceExhausted: false, hasPartialErrors: true };
    }
    return { ...result, sourceExhausted: terminated || cursorOnly };
  }

  function parseBookmarksResponse(data) {
    const timeline = data?.data?.bookmark_timeline_v2?.timeline
      || data?.data?.bookmark_timeline?.timeline;
    return parseTimelineByInstructions(timeline?.instructions || [], 'bookmark_timeline_v2');
  }

  function parseTweetResultsResponse(data) {
    const results = data?.data?.tweetResult;
    if (!Array.isArray(results)) return [];
    const tweets = [];
    const seenIds = new Set();
    for (const entry of results) {
      const parsed = parseTweetObject(entry?.result);
      if (!parsed?.id || seenIds.has(parsed.id)) continue;
      seenIds.add(parsed.id);
      tweets.push(parsed);
    }
    return tweets;
  }

  function parseTimelineByInstructions(instructions, sourceLabel = 'timeline') {
    XLog.log(`Response path: ${sourceLabel}, instructions: ${instructions.length}`);
    const tweets = [];
    const seenIds = new Set();
    let nextCursor = null;
    let previousCursor = null;
    const sinks = {
      addTweet(tweet, { pinned = false } = {}) {
        if (!tweet?.id || seenIds.has(tweet.id)) return;
        if (pinned) tweet.is_pinned = true;
        seenIds.add(tweet.id);
        tweets.push(tweet);
      },
      setNextCursor(value) { if (value) nextCursor = value; },
      setPreviousCursor(value) { if (value) previousCursor = value; }
    };

    for (const instruction of instructions) {
      if (!instruction || typeof instruction !== 'object') continue;
      if (instruction.type === 'TimelinePinEntry' && instruction.entry) {
        extractTimelineEntry(instruction.entry, sinks, { pinned: true });
      }
      if (instruction.entry && instruction.type !== 'TimelinePinEntry') {
        extractTimelineEntry(instruction.entry, sinks);
      }
      const entries = instruction.entries || [];
      if (instruction.type === 'TimelineAddEntries' || entries.length > 0) {
        for (const entry of entries) extractTimelineEntry(entry, sinks);
      }
      // Deep conversation/search pages can append rows through
      // TimelineAddToModule instead of TimelineAddEntries. The module item
      // wraps itemContent under `item`, so walk the whole item rather than
      // pretending it has the ordinary entry.content shape.
      const moduleItems = instruction.moduleItems || [];
      for (const moduleItem of moduleItems) {
        walkTimelineNode(moduleItem, sinks);
      }
    }

    attachReplyContexts(tweets);
    XLog.log(`Parsed ${tweets.length} tweets, nextCursor: ${nextCursor ? 'yes' : 'no'}`);
    return { tweets, nextCursor, previousCursor };
  }

  // UserTweetsAndReplies includes foreign conversation rows so X can render
  // the Replies tab. Keep those rows available long enough to attach the
  // direct parent to the profile reply; the worker may then filter the foreign
  // row without losing who was answered or what that post said.
  function attachReplyContexts(tweets) {
    const byId = new Map();
    for (const tweet of tweets) {
      if (tweet?.id && !byId.has(String(tweet.id))) {
        byId.set(String(tweet.id), tweet);
      }
    }
    for (const tweet of tweets) {
      const parentId = tweet?.reply_to_id ? String(tweet.reply_to_id) : '';
      const parent = parentId ? byId.get(parentId) : null;
      if (!parent || parent === tweet) continue;
      tweet.reply_to_post = postContext(parent);
    }
  }

  function postContext(tweet) {
    const context = {
      id: tweet.id,
      type: tweet.type,
      text: tweet.text,
      tweet_url: tweet.tweet_url,
      author_name: tweet.author_name,
      author_username: tweet.author_username,
      author_profile_image_url: tweet.author_profile_image_url,
      created_at: tweet.created_at,
      media_type: tweet.media_type,
      media_urls: tweet.media_urls,
      media_alt_texts: tweet.media_alt_texts,
      article_title: tweet.article_title,
      article_url: tweet.article_url,
      article_text: tweet.article_text,
      reply_to_id: tweet.reply_to_id,
      reply_to_username: tweet.reply_to_username,
      conversation_id: tweet.conversation_id
    };
    const metricPresence = tweet._context_metric_presence;
    for (const key of [
      'view_count', 'bookmark_count', 'favorite_count',
      'retweet_count', 'reply_count', 'quote_count'
    ]) {
      if (!metricPresence || metricPresence[key] === true) {
        context[key] = tweet[key];
      }
    }
    if (tweet.quoted_post) {
      context.quoted_post = { ...tweet.quoted_post };
    }
    return context;
  }

  function extractTimelineEntry(entry, sinks, options = {}) {
    if (!entry) return;
    const entryId = entry.entryId || '';
    if (entryId.startsWith('cursor-bottom-')) sinks.setNextCursor(entry.content?.value || null);
    if (entryId.startsWith('cursor-top-')) sinks.setPreviousCursor(entry.content?.value || null);

    walkTimelineNode(entry.content, sinks, options);
  }

  function walkTimelineNode(node, sinks, options = {}) {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) walkTimelineNode(item, sinks, options);
      return;
    }
    if (typeof node !== 'object') return;

    // Each tweet_results object is parsed exactly once, where it is found;
    // parseTweetObject already handles the quote/repost nested inside it, so
    // the walk never descends into an already-parsed tweet.
    const tweetResult = node.tweet_results?.result;
    if (tweetResult) {
      const parsed = parseTweetObject(tweetResult);
      if (parsed) sinks.addTweet(parsed, options);
    }
    if (node.__typename === 'TimelineTimelineCursor' || node.cursorType) {
      if (node.cursorType === 'Bottom') sinks.setNextCursor(node.value || null);
      if (node.cursorType === 'Top') sinks.setPreviousCursor(node.value || null);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'tweet_results') continue;
      walkTimelineNode(value, sinks, options);
    }
  }

  function unwrapTweetResult(result) {
    return result?.__typename === 'TweetWithVisibilityResults' ? result.tweet : result;
  }

  // X's legacy.full_text is HTML-escaped (&amp; &lt; &gt; only). Decode those
  // three, &amp; last so "&amp;lt;" stays the literal text "&lt;".
  function decodeTextEntities(text) {
    return String(text || '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function toViewCount(value) {
    if (value === undefined || value === null || value === '') return '';
    const number = Number(value);
    return Number.isFinite(number) ? number : '';
  }

  function parseTweetObject(result, options = {}) {
    result = unwrapTweetResult(result);
    if (!result || result.__typename === 'TweetTombstone') return null;
    const legacy = result.legacy;
    if (!legacy?.id_str) return null;

    const tweetUser = result.core?.user_results?.result;
    const userLegacy = tweetUser?.legacy || {};
    const userCore = tweetUser?.core || {};
    const authorName = userCore.name || userLegacy.name || '';
    const authorUsername = userCore.screen_name || userLegacy.screen_name || '';
    const authorProfileImageUrl = (
      tweetUser?.avatar?.image_url || userLegacy.profile_image_url_https || ''
    ).replace('_normal', '_400x400');

    // A repost row stays owned by the reposter (id, URL, date, author and the
    // stable author ID the worker filters by), but its content and engagement
    // belong to the original post: the wrapper only carries a truncated
    // "RT @user: …" text and zeroed metrics.
    const retweetedResult = unwrapTweetResult(
      legacy.retweeted_status_result?.result || result.retweeted_status_result?.result
    );
    const content = retweetedResult?.legacy?.id_str ? retweetedResult : result;
    const contentLegacy = content.legacy;
    const contentUser = content.core?.user_results?.result;
    const contentUsername = content === result
      ? authorUsername
      : (contentUser?.core?.screen_name || contentUser?.legacy?.screen_name || '');

    const note = content.note_tweet?.note_tweet_results?.result;
    const usesNoteText = typeof note?.text === 'string' && note.text !== '';
    let text = usesNoteText ? note.text : decodeTextEntities(contentLegacy.full_text);
    // Long posts carry their complete entity list beside the note text.
    const entities = (usesNoteText && note.entity_set) || contentLegacy.entities || {};
    const media = extractMedia(contentLegacy);
    const article = extractArticle(content, contentUsername);
    if (article.title && !text.trim()) text = article.title;
    if (content !== result && contentUsername) text = `RT @${contentUsername}: ${text}`;

    let urls = (Array.isArray(entities.urls) ? entities.urls : [])
      .map(url => url?.expanded_url).filter(Boolean).join(', ');
    if (!urls) urls = extractCardUrl(content);
    const statusUrl = authorUsername
      ? `https://x.com/${authorUsername}/status/${legacy.id_str}`
      : `https://x.com/i/web/status/${legacy.id_str}`;
    let quotedResult = options.includeQuotedPost === false
      ? null
      : content.quoted_status_result?.result;
    quotedResult = unwrapTweetResult(quotedResult);
    const quotedTweet = quotedResult
      ? parseTweetObject(quotedResult, { includeQuotedPost: false })
      : null;
    const quotedLegacy = quotedResult?.legacy || {};

    const parsed = {
      id: legacy.id_str,
      text,
      tweet_url: statusUrl,
      language: contentLegacy.lang || legacy.lang || '',
      type: detectTweetType(legacy, result),
      author_name: authorName,
      author_username: authorUsername,
      author_profile_image_url: authorProfileImageUrl,
      reply_to_id: legacy.in_reply_to_status_id_str || '',
      reply_to_username: legacy.in_reply_to_screen_name || '',
      conversation_id: legacy.conversation_id_str || '',
      view_count: toViewCount(content.views?.count),
      bookmark_count: contentLegacy.bookmark_count || 0,
      favorite_count: contentLegacy.favorite_count || 0,
      retweet_count: contentLegacy.retweet_count || 0,
      reply_count: contentLegacy.reply_count || 0,
      quote_count: contentLegacy.quote_count || 0,
      created_at: legacy.created_at || '',
      // The client app belongs to the reposter's action (like created_at), so
      // read it from the wrapper; GraphQL keeps it beside legacy, not inside.
      source: extractSource(typeof result.source === 'string' && result.source ? result.source : legacy.source),
      hashtags: (Array.isArray(entities.hashtags) ? entities.hashtags : [])
        .map(tag => tag?.text).filter(Boolean).join(', '),
      urls,
      media_type: media.type,
      media_urls: media.urls,
      media_alt_texts: media.altTexts,
      article_title: article.title,
      article_url: article.url,
      article_text: article.text
    };
    // Stable identity is needed while filtering combined profile timelines:
    // their conversation context may omit display fields for foreign authors.
    // Keep it non-enumerable so it never becomes a user-facing export column.
    Object.defineProperty(parsed, '_author_id', {
      enumerable: false,
      value: tweetUser?.rest_id ? String(tweetUser.rest_id) : ''
    });
    Object.defineProperty(parsed, '_context_metric_presence', {
      enumerable: false,
      value: {
        view_count: content.views?.count !== undefined && content.views?.count !== null,
        bookmark_count: contentLegacy.bookmark_count !== undefined && contentLegacy.bookmark_count !== null,
        favorite_count: contentLegacy.favorite_count !== undefined && contentLegacy.favorite_count !== null,
        retweet_count: contentLegacy.retweet_count !== undefined && contentLegacy.retweet_count !== null,
        reply_count: contentLegacy.reply_count !== undefined && contentLegacy.reply_count !== null,
        quote_count: contentLegacy.quote_count !== undefined && contentLegacy.quote_count !== null
      }
    });
    if (quotedTweet) {
      parsed.quoted_post = {
        id: quotedTweet.id,
        type: quotedTweet.type,
        text: quotedTweet.text,
        tweet_url: quotedTweet.tweet_url,
        author_name: quotedTweet.author_name,
        author_username: quotedTweet.author_username,
        author_profile_image_url: quotedTweet.author_profile_image_url,
        created_at: quotedTweet.created_at,
        media_type: quotedTweet.media_type,
        media_urls: quotedTweet.media_urls,
        media_alt_texts: quotedTweet.media_alt_texts,
        article_title: quotedTweet.article_title,
        article_url: quotedTweet.article_url,
        article_text: quotedTweet.article_text,
        view_count: toViewCount(quotedResult?.views?.count),
        bookmark_count: quotedLegacy.bookmark_count ?? '',
        favorite_count: quotedLegacy.favorite_count ?? '',
        retweet_count: quotedLegacy.retweet_count ?? '',
        reply_count: quotedLegacy.reply_count ?? '',
        quote_count: quotedLegacy.quote_count ?? ''
      };
    }
    return parsed;
  }

  function detectTweetType(legacy, result) {
    if (result.legacy?.retweeted_status_result || legacy.retweeted_status_result ||
        result.retweeted_status_result) return 'retweet';
    if (result.article?.article_results?.result) return 'article';
    if (legacy.in_reply_to_status_id_str) return 'reply';
    if (result.quoted_status_result) return 'quote';
    return 'tweet';
  }

  function extractArticle(result, authorUsername) {
    const article = result.article?.article_results?.result;
    if (!article) return { title: '', url: '', text: '' };
    const title = article.title || '';
    const text = article.plain_text || article.preview_text || '';
    const articleId = article.rest_id || article.id || '';
    let url = '';
    if (articleId && authorUsername) {
      url = `https://x.com/${authorUsername}/article/${articleId}`;
    } else if (result.legacy?.id_str && authorUsername) {
      url = `https://x.com/${authorUsername}/status/${result.legacy.id_str}`;
    }
    return { title, url, text };
  }

  function extractCardUrl(result) {
    const cardLegacy = result.card?.legacy;
    if (!cardLegacy) return '';
    const values = cardLegacy.binding_values;
    const lookup = (key) => {
      if (Array.isArray(values)) {
        return values.find(value => value?.key === key)?.value?.string_value || '';
      }
      return values?.[key]?.string_value || '';
    };
    return lookup('website_url') || lookup('card_url') || cardLegacy.url || '';
  }

  function extractSource(sourceHtml) {
    if (!sourceHtml || typeof sourceHtml !== 'string') return '';
    const match = sourceHtml.match(/>([^<]+)</);
    return match ? match[1] : sourceHtml;
  }

  function extractMedia(legacy) {
    const candidates = [legacy?.extended_entities?.media, legacy?.entities?.media]
      .find(Array.isArray) || [];
    const media = candidates.filter(item => item && typeof item === 'object');
    if (media.length === 0) return { type: '', urls: '', altTexts: '' };

    const types = new Set(media.map(item => item.type));
    let type = '';
    if (types.has('video')) type = 'video';
    else if (types.has('animated_gif')) type = 'animated_gif';
    else if (types.has('photo')) type = 'photo';

    const urls = media.map(item => {
      if (item.type === 'video' || item.type === 'animated_gif') {
        const variants = (Array.isArray(item.video_info?.variants) ? item.video_info.variants : [])
          .filter(variant => variant?.content_type === 'video/mp4' && variant.url)
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
        if (variants.length > 0) return variants[0].url;
      }
      return item.media_url_https || item.media_url || '';
    }).join(', ');
    const altTexts = media.some(item => item.ext_alt_text)
      ? media.map(item => item.ext_alt_text || '').join(' | ')
      : '';
    return { type, urls, altTexts };
  }

  globalThis.XPorterApiParsers = {
    parseFollowersResponse,
    parseUserObject,
    parseAboutAccountResponse,
    parseTimelineResponse,
    parseSearchTimelineResponse,
    parseBookmarksResponse,
    parseTweetResultsResponse,
    toPostContext: postContext,
    parseTweetObject
  };
})();
