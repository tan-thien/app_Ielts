const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 300;
const REQUEST_TIMEOUT_MS = 7000;
const AUDIO_REQUEST_TIMEOUT_MS = 4000;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const lookupCache = new Map();
const translationCache = new Map();
const pronunciationAudioCache = new Map();
const commonsAudioCache = new Map();
const AUDIO_MIME_TYPES = new Set([
    'audio/mpeg',
    'audio/ogg',
    'application/ogg',
    'audio/opus',
    'audio/wav',
    'audio/x-wav',
    'audio/mp4',
    'audio/aac',
    'audio/webm'
]);

class UpstreamError extends Error {
    constructor(service, code = 'upstream_error') {
        super(`${service} is temporarily unavailable. Please try again.`);
        this.name = 'UpstreamError';
        this.statusCode = 503;
        this.code = code;
    }
}

const clean = (value, max = 1000) => String(value ?? '').trim().slice(0, max);

const cleanDictionaryText = (value, max = 1000) => {
    const entities = {
        amp: '&',
        apos: "'",
        nbsp: ' ',
        copy: '(c)',
        gt: '>',
        ldquo: '"',
        lsquo: "'",
        lt: '<',
        mdash: '-',
        ndash: '-',
        quot: '"',
        rdquo: '"',
        rsquo: "'",
        trade: '(tm)'
    };

    return String(value ?? '')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&#x([0-9a-f]{1,6});/gi, (_, code) => {
            const point = Number.parseInt(code, 16);
            return point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
        })
        .replace(/&#(\d{1,7});/g, (_, code) => {
            const point = Number.parseInt(code, 10);
            return point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
        })
        .replace(/&([a-z]+);/gi, (match, name) => entities[name.toLowerCase()] ?? match)
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);
};

const cleanHttpsUrl = (value, max = 500) => {
    const url = cleanDictionaryText(value, max);
    if (!url) return '';
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' ? parsed.href : '';
    } catch {
        return '';
    }
};

const cleanRelatedWords = values => [...new Set(
    (Array.isArray(values) ? values : [])
        .map(value => cleanDictionaryText(value, 120))
        .filter(Boolean)
)].slice(0, 100);

const getCached = (cache, key) => {
    const item = cache.get(key);
    if (!item) return null;
    if (item.expiresAt <= Date.now()) {
        cache.delete(key);
        return null;
    }
    cache.delete(key);
    cache.set(key, item);
    return item.value;
};

const setCached = (cache, key, value) => {
    cache.delete(key);
    cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
    if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
};

const clearLookupCaches = () => {
    lookupCache.clear();
    translationCache.clear();
    pronunciationAudioCache.clear();
    commonsAudioCache.clear();
};

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

const logDictionaryLookup = (event, details) => {
    console.info(`[Vocabulary lookup] ${JSON.stringify({ event, ...details })}`);
};

const requestJson = async (url, {
    method = 'GET',
    body,
    headers = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
    retries = 1,
    diagnostics
} = {}) => {
    const startedAt = Date.now();
    const statuses = [];
    let failureCode = '';
    const logRequest = (status, attempts, errorCode = failureCode) => {
        if (!diagnostics) return;
        logDictionaryLookup('upstream_request', {
            ...diagnostics,
            httpStatus: status,
            requestDurationMs: Date.now() - startedAt,
            retryCount: attempts - 1,
            statusHistory: statuses,
            errorCode
        });
    };

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let retry = false;
        try {
            const response = await fetch(url, {
                method,
                signal: controller.signal,
                headers: { Accept: 'application/json', ...headers },
                ...(body === undefined ? {} : { body: JSON.stringify(body) })
            });
            statuses.push(response.status);
            if (!response.ok) {
                failureCode = `http_${response.status}`;
                if (TRANSIENT_STATUSES.has(response.status) && attempt < retries) {
                    retry = true;
                } else {
                    logRequest(response.status, attempt + 1);
                    return { ok: false, status: response.status, body: null };
                }
            } else {
                try {
                    const responseBody = await response.json();
                    logRequest(response.status, attempt + 1);
                    return { ok: true, status: response.status, body: responseBody };
                } catch (error) {
                    failureCode = error?.name === 'AbortError' ? 'timeout' : 'invalid_json';
                    if (attempt === retries) {
                        logRequest(response.status, attempt + 1, failureCode);
                        throw new UpstreamError('Dictionary provider', failureCode);
                    }
                    retry = true;
                }
            }
        } catch (error) {
            if (error instanceof UpstreamError) throw error;
            failureCode = error?.name === 'AbortError'
                ? 'timeout'
                : clean(error?.code || error?.name || 'request_error', 80);
            if (attempt === retries) {
                logRequest(statuses[statuses.length - 1] ?? null, attempt + 1, failureCode);
                throw new UpstreamError('Dictionary provider', failureCode);
            }
            retry = true;
        } finally {
            clearTimeout(timer);
        }
        if (retry) await wait(200 * (attempt + 1));
    }
    logRequest(statuses[statuses.length - 1] ?? null, retries + 1, failureCode || 'request_error');
    throw new UpstreamError('Dictionary provider', failureCode || 'request_error');
};

const normalizeDictionaryWord = word => clean(word, 120)
    .replace(/[“”‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}' -]+$/gu, '')
    .toLowerCase();

const getPronunciationRegion = audio => {
    if (!audio) return '';
    let pathname;
    try {
        pathname = new URL(audio).pathname.toLowerCase();
    } catch {
        pathname = String(audio).toLowerCase();
    }
    const match = pathname.match(/(?:^|[-_])(uk|us)(?:[-_.]|$)/);
    return match ? match[1].toUpperCase() : '';
};

const isAllowedAudioUrl = value => {
    try {
        const url = new URL(value);
        return url.protocol === 'https:'
            && ['api.dictionaryapi.dev', 'upload.wikimedia.org'].includes(url.hostname);
    } catch {
        return false;
    }
};

const isAllowedAudioMimeType = value => {
    const mimeType = clean(value).split(';')[0].toLowerCase();
    return AUDIO_MIME_TYPES.has(mimeType);
};

const probeAudioUrl = async value => {
    if (!isAllowedAudioUrl(value)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUDIO_REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(value, {
            method: 'HEAD',
            redirect: 'follow',
            signal: controller.signal,
            headers: { Accept: 'audio/*' }
        });
        const mimeType = clean(response.headers?.get?.('content-type')).split(';')[0].toLowerCase();
        if (response.ok && isAllowedAudioMimeType(mimeType)) {
            return { url: cleanHttpsUrl(response.url || value), mimeType };
        }
        if (![405, 501].includes(response.status)) return null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }

    const rangeController = new AbortController();
    const rangeTimer = setTimeout(() => rangeController.abort(), AUDIO_REQUEST_TIMEOUT_MS);
    try {
        const response = await fetch(value, {
            method: 'GET',
            redirect: 'follow',
            signal: rangeController.signal,
            headers: { Accept: 'audio/*', Range: 'bytes=0-0' }
        });
        const mimeType = clean(response.headers?.get?.('content-type')).split(';')[0].toLowerCase();
        if (response.ok && isAllowedAudioMimeType(mimeType)) {
            return { url: cleanHttpsUrl(response.url || value), mimeType };
        }
    } catch {
        return null;
    } finally {
        clearTimeout(rangeTimer);
    }
    return null;
};

const getCommonsFileReference = sourceUrl => {
    try {
        const url = new URL(sourceUrl);
        if (url.protocol !== 'https:' || url.hostname !== 'commons.wikimedia.org') return null;
        const pageId = url.searchParams.get('curid');
        if (pageId && /^\d+$/.test(pageId) && Number(pageId) > 0) {
            return { pageId };
        }
        const titleMatch = url.pathname.match(/^\/wiki\/(?:File|Image):(.+)$/i);
        if (!titleMatch) return null;
        const title = decodeURIComponent(titleMatch[1].replace(/_/g, ' ')).trim();
        return title ? { title: `File:${title}` } : null;
    } catch {
        return null;
    }
};

const extractCommonsLicense = extmetadata => ({
    Name: cleanDictionaryText(extmetadata?.LicenseShortName?.value, 100),
    URL: cleanHttpsUrl(extmetadata?.LicenseUrl?.value)
});

const extractCommonsAttribution = extmetadata => {
    const artist = cleanDictionaryText(extmetadata?.Artist?.value, 500);
    const credit = cleanDictionaryText(extmetadata?.Credit?.value, 500);
    const required = cleanDictionaryText(extmetadata?.AttributionRequired?.value, 20).toLowerCase() === 'true';
    const attribution = cleanDictionaryText(extmetadata?.Attribution?.value, 1000);
    return attribution || [required ? artist : '', credit].filter(Boolean).join(' — ');
};

const resolveCommonsAudio = async sourceUrl => {
    const reference = getCommonsFileReference(sourceUrl);
    if (!reference) return null;
    const cacheKey = reference.pageId ? `page:${reference.pageId}` : `title:${reference.title.toLowerCase()}`;
    const cached = getCached(commonsAudioCache, cacheKey);
    if (cached) return cached.unavailable ? null : { ...cached, license: { ...cached.license } };
    const cacheResult = result => {
        if (result !== null) setCached(commonsAudioCache, cacheKey, result || { unavailable: true });
        return result;
    };

    const params = new URLSearchParams({
        action: 'query',
        prop: 'imageinfo',
        ...(reference.pageId ? { pageids: reference.pageId } : { titles: reference.title }),
        iiprop: 'url|mime|mediatype|extmetadata',
        format: 'json',
        origin: '*'
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUDIO_REQUEST_TIMEOUT_MS);
    let response;
    try {
        response = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, {
            signal: controller.signal,
            headers: { Accept: 'application/json' }
        });
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
    if (!response.ok) return cacheResult(null);

    let body;
    try {
        body = await response.json();
    } catch {
        return cacheResult(null);
    }
    const pages = body?.query?.pages;
    const page = Array.isArray(pages)
        ? pages[0]
        : pages?.[reference.pageId] || Object.values(pages || {})[0];
    const file = page?.imageinfo?.[0];
    const mimeType = clean(file?.mime).split(';')[0].toLowerCase();
    const originalUrl = cleanHttpsUrl(file?.url);
    if (page?.missing !== undefined || !file || file.mediatype !== 'AUDIO'
        || !isAllowedAudioMimeType(mimeType) || !isAllowedAudioUrl(originalUrl)) {
        return cacheResult(null);
    }
    return cacheResult({
        url: originalUrl,
        mimeType,
        title: cleanDictionaryText(page.title, 500),
        license: extractCommonsLicense(file.extmetadata),
        attribution: extractCommonsAttribution(file.extmetadata)
    });
};

const resolvePronunciationAudio = async pronunciation => {
    const cacheKey = JSON.stringify([pronunciation.Audio, pronunciation.SourceURL]);
    const cached = getCached(pronunciationAudioCache, cacheKey);
    const applyAccentMatch = result => {
        const commonsRegion = result.CommonsRegion;
        const { CommonsRegion, ...resolvedAudio } = result;
        return {
            ...resolvedAudio,
            ...(pronunciation.Region && commonsRegion && pronunciation.Region !== commonsRegion
                ? { Region: '' }
                : {})
        };
    };
    if (cached) return applyAccentMatch(cached);

    const direct = pronunciation.Audio ? await probeAudioUrl(pronunciation.Audio) : null;
    if (direct) {
        const result = {
            ResolvedAudio: direct.url,
            AudioStatus: 'available',
            AudioMimeType: direct.mimeType,
            AudioLicense: { Name: '', URL: '' },
            AudioAttribution: ''
        };
        setCached(pronunciationAudioCache, cacheKey, result);
        return applyAccentMatch(result);
    }

    let commons = null;
    try {
        commons = await resolveCommonsAudio(pronunciation.SourceURL);
        if (commons) {
            const result = {
                ResolvedAudio: commons.url,
                AudioStatus: 'available',
                AudioMimeType: commons.mimeType,
                AudioLicense: commons.license,
                AudioAttribution: commons.attribution,
                CommonsRegion: getPronunciationRegion(commons.title)
            };
            setCached(pronunciationAudioCache, cacheKey, result);
            return applyAccentMatch(result);
        }
    } catch {
        // Audio resolution is optional and must not fail the dictionary lookup.
    }

    const result = {
        ResolvedAudio: '',
        AudioStatus: 'unavailable',
        AudioMimeType: '',
        AudioLicense: { Name: '', URL: '' },
        AudioAttribution: ''
    };
    setCached(pronunciationAudioCache, cacheKey, result);
    return applyAccentMatch(result);
};

const resolveEntryPronunciations = async groups => mapWithConcurrency(groups, 3, async group => {
    const pronunciations = await mapWithConcurrency(group.Pronunciations, 3, async pronunciation => ({
        ...pronunciation,
        ...await resolvePronunciationAudio(pronunciation)
    }));
    const seenAudio = new Set();
    return {
        ...group,
        Pronunciations: pronunciations.map(pronunciation => {
            if (!pronunciation.ResolvedAudio) return pronunciation;
            if (!seenAudio.has(pronunciation.ResolvedAudio)) {
                seenAudio.add(pronunciation.ResolvedAudio);
                return pronunciation;
            }
            return {
                ...pronunciation,
                ResolvedAudio: '',
                AudioStatus: 'unavailable',
                AudioMimeType: ''
            };
        })
    };
});

const normalizeEntrySenses = entry => (Array.isArray(entry.meanings) ? entry.meanings : [])
    .flatMap(meaning => {
        if (!meaning || typeof meaning !== 'object' || !Array.isArray(meaning.definitions)) return [];
        return meaning.definitions
            .filter(definition => definition && typeof definition === 'object')
            .map(definition => ({
                PartOfSpeech: cleanDictionaryText(meaning.partOfSpeech, 80),
                Meaning: typeof definition.definition === 'string'
                    ? cleanDictionaryText(definition.definition, 5000)
                    : '',
                Translation: '',
                Example: cleanDictionaryText(
                    (typeof definition.example === 'string' ? definition.example : '')
                        || (typeof definition.examples?.[0]?.text === 'string' ? definition.examples[0].text : ''),
                    3000
                ),
                ExampleTranslation: '',
                Synonyms: cleanRelatedWords([
                    ...(Array.isArray(meaning.synonyms) ? meaning.synonyms : []),
                    ...(Array.isArray(definition.synonyms) ? definition.synonyms : [])
                ]),
                Antonyms: cleanRelatedWords([
                    ...(Array.isArray(meaning.antonyms) ? meaning.antonyms : []),
                    ...(Array.isArray(definition.antonyms) ? definition.antonyms : [])
                ])
            }))
            .filter(sense => sense.Meaning);
    });

const normalizeEntryPronunciations = entry => {
    const phonetics = Array.isArray(entry.phonetics) ? entry.phonetics : [];
    const items = phonetics.map(item => {
        const audio = cleanHttpsUrl(item?.audio);
        return {
            Text: cleanDictionaryText(item?.text, 120),
            Audio: audio,
            Region: getPronunciationRegion(audio),
            SourceURL: cleanHttpsUrl(item?.sourceUrl),
            License: {
                Name: cleanDictionaryText(item?.license?.name, 100),
                URL: cleanHttpsUrl(item?.license?.url)
            }
        };
    });
    const entryPhonetic = cleanDictionaryText(entry.phonetic, 120);
    if (entryPhonetic && !items.some(item => item.Text === entryPhonetic)) {
        items.push({
            Text: entryPhonetic,
            Audio: '',
            Region: '',
            SourceURL: '',
            License: { Name: '', URL: '' }
        });
    }

    const seen = new Set();
    return items.filter(item => {
        if (!item.Text && !item.Audio) return false;
        const key = JSON.stringify([item.Text, item.Audio, item.Region, item.SourceURL, item.License.Name, item.License.URL]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

const normalizeEntrySources = entry => ({
    SourceURLs: [...new Set(
        (Array.isArray(entry.sourceUrls) ? entry.sourceUrls : [])
            .map(url => cleanHttpsUrl(url))
            .filter(Boolean)
    )],
    Licenses: [...new Map((Array.isArray(entry.license) ? entry.license : [entry.license])
        .filter(Boolean)
        .map(license => ({
            Name: cleanDictionaryText(license?.name, 100),
            URL: cleanHttpsUrl(license?.url)
        }))
        .filter(item => item.Name || item.URL)
        .map(item => [`${item.Name.toLowerCase()}|${item.URL}`, item])).values()]
});

const groupDictionaryEntries = entries => {
    const entryList = Array.isArray(entries) ? entries : entries ? [entries] : [];
    const groups = entryList.map((item, EntryIndex) => {
        const entry = item && typeof item === 'object' ? item : {};
        return {
            EntryIndex,
            AssociationStatus: 'entry',
            Pronunciations: normalizeEntryPronunciations(entry),
            Senses: normalizeEntrySenses(entry),
            ...normalizeEntrySources(entry)
        };
    });

    return {
        entry: entryList[0] || {},
        groups,
        meanings: groups.flatMap(group => group.Senses),
        phonetic: groups.flatMap(group => group.Pronunciations).find(item => item.Text)?.Text || ''
    };
};

const lookupWiktionary = async word => {
    const result = await requestJson(
        `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}`,
        { diagnostics: { word: normalizeDictionaryWord(word), provider: 'Wiktionary REST' } }
    );
    if (!result.ok) {
        if (TRANSIENT_STATUSES.has(result.status)) {
            throw new UpstreamError('Wiktionary provider', `http_${result.status}`);
        }
        return null;
    }
    if (!Array.isArray(result.body?.en)) return null;
    const senses = result.body.en.flatMap(item =>
        (Array.isArray(item?.definitions) ? item.definitions : [])
            .filter(definition => definition && typeof definition === 'object')
            .map(definition => ({
            PartOfSpeech: cleanDictionaryText(item?.partOfSpeech, 80),
            Meaning: typeof definition.definition === 'string'
                ? cleanDictionaryText(definition.definition, 5000)
                : '',
            Translation: '',
            Example: cleanDictionaryText(
                definition.examples?.[0]?.text || definition.examples?.[0]?.example || '',
                3000
            ),
            ExampleTranslation: '',
            Synonyms: cleanRelatedWords(definition.synonyms),
            Antonyms: cleanRelatedWords(definition.antonyms)
            }))
    ).filter(sense => sense.Meaning);
    return senses.length ? {
        groups: [{
            EntryIndex: 0,
            AssociationStatus: 'unavailable',
            Pronunciations: [],
            Senses: senses,
            SourceURLs: [],
            Licenses: []
        }],
        meanings: senses
    } : null;
};

const usableTranslation = (value, source) => {
    const translation = cleanDictionaryText(value);
    if (!translation || translation.toLowerCase() === cleanDictionaryText(source).toLowerCase()) return '';
    if (/^(my memory warning|please contact|no translation found|translation unavailable)\b/i.test(translation)) return '';
    return translation;
};

const translateFreeText = async value => {
    const source = cleanDictionaryText(value, 500);
    if (!source) return '';
    const cacheKey = source.toLowerCase();
    const cached = getCached(translationCache, cacheKey);
    if (cached) return cached;

    const response = await requestJson(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(source)}&langpair=en|vi`,
        { timeoutMs: 5000 }
    );
    if (!response.ok) {
        if (TRANSIENT_STATUSES.has(response.status)) throw new UpstreamError('Translation provider');
        return '';
    }
    if (response.body?.responseStatus === 429 || response.body?.responseStatus >= 500) {
        throw new UpstreamError('Translation provider');
    }
    if (response.body?.responseStatus !== 200) return '';
    const translation = usableTranslation(response.body?.responseData?.translatedText, source);
    if (translation) setCached(translationCache, cacheKey, translation);
    return translation;
};

const translateWithGemini = async tasks => {
    if (!tasks.length || !process.env.GEMINI_API_KEY) return { translations: new Map(), unavailable: false };
    const model = encodeURIComponent(process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite');
    const key = encodeURIComponent(process.env.GEMINI_API_KEY);
    const response = await requestJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
            method: 'POST',
            timeoutMs: 9000,
            body: {
                contents: [{
                    role: 'user',
                    parts: [{
                        text: [
                            'Translate each English IELTS dictionary definition or example into Vietnamese.',
                            'Return JSON only with shape {"translations":[{"id":"...","translation":"..."}]}.',
                            'Keep every translation tied to its exact input id. Do not add definitions, examples, or facts.',
                            'Do not return an English phrase as its Vietnamese translation.',
                            JSON.stringify(tasks)
                        ].join('\n')
                    }]
                }],
                generationConfig: {
                    temperature: 0,
                    responseMimeType: 'application/json',
                    maxOutputTokens: Math.min(3000, tasks.length * 100)
                }
            },
            headers: { 'Content-Type': 'application/json' }
        }
    );
    if (!response.ok) return { translations: new Map(), unavailable: true };

    const raw = response.body?.candidates?.[0]?.content?.parts
        ?.map(part => part.text || '')
        .join('')
        .trim();
    if (!raw) return { translations: new Map(), unavailable: true };

    try {
        const parsed = JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
        const requested = new Map(tasks.map(task => [task.id, task.text]));
        const translations = new Map();
        for (const item of parsed.translations || []) {
            const source = requested.get(item.id);
            if (!source) continue;
            const translation = usableTranslation(item.translation, source);
            if (translation) translations.set(item.id, translation);
        }
        return { translations, unavailable: false };
    } catch {
        return { translations: new Map(), unavailable: true };
    }
};

const mapWithConcurrency = async (items, limit, handler) => {
    const results = new Array(items.length);
    let nextIndex = 0;
    const worker = async () => {
        while (nextIndex < items.length) {
            const index = nextIndex;
            nextIndex += 1;
            results[index] = await handler(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
};

const lookupWord = async word => {
    const value = normalizeDictionaryWord(word);
    if (!value) {
        const error = new Error('Word is required');
        error.statusCode = 400;
        throw error;
    }
    const cached = getCached(lookupCache, value);
    if (cached?.DictionaryProvider === 'DictionaryAPI') {
        logDictionaryLookup('cache_hit', { word: value, provider: cached.DictionaryProvider });
        return structuredClone(cached);
    }
    if (cached) lookupCache.delete(value);

    let dictionaryFailure = false;
    let dictionaryStatus = 0;
    let dictionaryFailureReason = '';
    let entry = {};
    let pronunciationGroups = [];
    let dictionaryProvider = '';
    logDictionaryLookup('provider_called', { word: value, provider: 'DictionaryAPI' });
    try {
        const result = await requestJson(
            `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(value)}`,
            { diagnostics: { word: value, provider: 'DictionaryAPI' } }
        );
        dictionaryStatus = result.status;
        if (result.ok) {
            const validResponseShape = Array.isArray(result.body)
                || (result.body !== null && typeof result.body === 'object');
            if (!validResponseShape) {
                dictionaryFailureReason = 'invalid_response_shape';
            } else {
                const grouped = groupDictionaryEntries(result.body);
                if (grouped.meanings.length) {
                    entry = grouped.entry && typeof grouped.entry === 'object' ? grouped.entry : {};
                    pronunciationGroups = grouped.groups;
                    dictionaryProvider = 'DictionaryAPI';
                } else {
                    dictionaryFailureReason = 'no_valid_senses';
                }
            }
        } else {
            dictionaryFailureReason = `http_${result.status}`;
        }
    } catch (error) {
        dictionaryFailure = true;
        dictionaryFailureReason = error.code || 'request_error';
    }

    if (!dictionaryProvider) {
        logDictionaryLookup('fallback', {
            word: value,
            from: 'DictionaryAPI',
            to: 'Wiktionary REST',
            reason: dictionaryFailureReason || 'no_valid_senses'
        });
        try {
            const fallback = await lookupWiktionary(value);
            if (fallback?.meanings?.length) {
                pronunciationGroups = fallback.groups;
                dictionaryProvider = 'Wiktionary REST';
            }
            logDictionaryLookup('fallback_result', {
                word: value,
                provider: fallback?.meanings?.length ? 'Wiktionary REST' : null,
                success: Boolean(fallback?.meanings?.length),
                reason: fallback?.meanings?.length ? '' : 'no_valid_senses'
            });
        } catch (error) {
            dictionaryFailure = true;
            logDictionaryLookup('fallback_error', {
                word: value,
                provider: 'Wiktionary REST',
                errorCode: error.code || 'request_error'
            });
        }
    }
    const meanings = pronunciationGroups.flatMap(group => group.Senses);
    if (!meanings.length) {
        logDictionaryLookup('provider_final', {
            word: value,
            provider: null,
            dictionaryFailureReason,
            dictionaryStatus
        });
        if (dictionaryFailure || TRANSIENT_STATUSES.has(dictionaryStatus)) {
            throw new UpstreamError('Dictionary services');
        }
        const notFound = new Error(`No dictionary entry found for “${value}”. Check the spelling or try the base form.`);
        notFound.statusCode = 404;
        throw notFound;
    }

    const translationTasks = pronunciationGroups.flatMap((group, groupIndex) =>
        group.Senses.flatMap((sense, senseIndex) => {
            const id = `entry-${groupIndex}-sense-${senseIndex}`;
            return [
                { id: `${id}-meaning`, groupIndex, senseIndex, field: 'Translation', text: sense.Meaning },
                ...(sense.Example ? [{
                    id: `${id}-example`,
                    groupIndex,
                    senseIndex,
                    field: 'ExampleTranslation',
                    text: sense.Example
                }] : [])
            ];
        })
    );
    let translationProviderUnavailable = false;
    const freeTranslations = await mapWithConcurrency(translationTasks, 3, async task => {
        if (translationProviderUnavailable) return '';
        try {
            return await translateFreeText(task.text);
        } catch {
            translationProviderUnavailable = true;
            return '';
        }
    });
    const translationsById = new Map(
        translationTasks.map((task, index) => [task.id, freeTranslations[index]])
    );
    const missingTasks = translationTasks
        .filter(task => !translationsById.get(task.id))
        .map(task => ({ id: task.id, text: task.text }));
    let geminiResult = { translations: new Map(), unavailable: false };
    if (missingTasks.length && process.env.GEMINI_API_KEY) {
        try {
            geminiResult = await translateWithGemini(missingTasks);
        } catch {
            geminiResult = { translations: new Map(), unavailable: true };
        }
    }

    const translatedGroups = pronunciationGroups.map((group, groupIndex) => ({
        ...group,
        Senses: group.Senses.map((sense, senseIndex) => {
            const id = `entry-${groupIndex}-sense-${senseIndex}`;
            return {
                ...sense,
                Translation: translationsById.get(`${id}-meaning`)
                    || geminiResult.translations.get(`${id}-meaning`)
                    || '',
                ExampleTranslation: sense.Example
                    ? translationsById.get(`${id}-example`)
                        || geminiResult.translations.get(`${id}-example`)
                        || ''
                    : ''
            };
        })
    }));
    const resolvedGroups = await resolveEntryPronunciations(translatedGroups);
    const senses = resolvedGroups.flatMap(group => group.Senses);
    const missingMeaningTranslations = senses.some(sense => !sense.Translation);
    const missingExampleTranslations = senses.some(sense => sense.Example && !sense.ExampleTranslation);
    const warnings = [];
    if (missingMeaningTranslations) warnings.push('Some senses are missing Vietnamese translations; review and complete them before publishing.');
    if (missingExampleTranslations) warnings.push('Some example translations are missing; review and complete them before publishing.');
    if (translationProviderUnavailable) warnings.push('The translation service was temporarily unavailable; missing translations were left blank.');
    if (geminiResult.unavailable) warnings.push('The optional translation fallback was unavailable; missing translations were left blank.');

    const firstSense = senses[0];
    const result = {
        Word: cleanDictionaryText(entry.word || value, 120),
        Meaning: firstSense.Meaning,
        Translation: firstSense.Translation,
        PartOfSpeech: firstSense.PartOfSpeech,
        Example: firstSense.Example,
        ExampleTranslation: firstSense.ExampleTranslation,
        Senses: senses,
        Pronunciation: cleanDictionaryText(entry.phonetic || resolvedGroups[0]?.Pronunciations[0]?.Text || '', 120),
        PronunciationGroups: resolvedGroups,
        DictionaryProvider: dictionaryProvider,
        Level: '',
        warnings
    };
    logDictionaryLookup('provider_final', {
        word: value,
        provider: dictionaryProvider,
        senseCount: senses.length,
        pronunciationCount: resolvedGroups.reduce((count, group) => count + group.Pronunciations.length, 0)
    });
    if (dictionaryProvider === 'DictionaryAPI') setCached(lookupCache, value, result);
    return structuredClone(result);
};

module.exports = {
    clearLookupCaches,
    cleanDictionaryText,
    groupDictionaryEntries,
    lookupWiktionary,
    lookupWord,
    mapWithConcurrency,
    normalizeDictionaryWord,
    requestJson,
    resolveCommonsAudio,
    resolvePronunciationAudio
};
