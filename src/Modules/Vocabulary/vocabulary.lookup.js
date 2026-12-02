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
    constructor(service, code = 'upstream_error', statusCode = 503) {
        super(`${service} is temporarily unavailable. Please try again.`);
        this.name = 'UpstreamError';
        this.statusCode = statusCode;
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

const getCachedDictionaryResult = (cache, key) => {
    const cached = getCached(cache, key);
    const hasValidSenses = Array.isArray(cached?.Senses)
        && cached.Senses.some(sense => Boolean(sense?.Meaning?.trim()));
    const hasConsistentProvider = !cached?.Source?.Provider
        || cached.Source.Provider === cached.DictionaryProvider;
    if (['DictionaryAPI', 'WiktApi'].includes(cached?.DictionaryProvider)
        && hasValidSenses && hasConsistentProvider) return cached;
    if (cached) cache.delete(key);
    return null;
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
                        throw new UpstreamError('Dictionary provider', failureCode, 502);
                    }
                    retry = true;
                }
            }
        } catch (error) {
            if (error instanceof UpstreamError) throw error;
            failureCode = error?.name === 'AbortError'
                ? 'timeout'
                : clean(error?.code || 'network_error', 80);
            if (/timeout/i.test(failureCode)) failureCode = 'timeout';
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

const getPronunciationRegion = tags => {
    const values = (Array.isArray(tags) ? tags : [tags])
        .map(tag => cleanDictionaryText(tag, 80).toLowerCase().replace(/[\s_]+/g, '-'));
    const hasUS = values.some(tag => ['us', 'usa', 'united-states', 'american', 'general-american', 'genam'].includes(tag));
    const hasUK = values.some(tag => ['uk', 'gb', 'united-kingdom', 'british', 'received-pronunciation', 'rp'].includes(tag));
    return hasUS === hasUK ? '' : hasUS ? 'US' : 'UK';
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
    const cacheKey = JSON.stringify([pronunciation.Audio, pronunciation.AudioFile, pronunciation.SourceURL]);
    const cached = getCached(pronunciationAudioCache, cacheKey);
    if (cached) return { ...cached, AudioLicense: { ...cached.AudioLicense } };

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
        return result;
    }

    let commons = null;
    try {
        commons = await resolveCommonsAudio(pronunciation.SourceURL);
        if (commons) {
            const result = {
                ...(pronunciation.AudioFile ? { Audio: commons.url } : {}),
                ResolvedAudio: commons.url,
                AudioStatus: 'available',
                AudioMimeType: commons.mimeType,
                AudioLicense: commons.license,
                AudioAttribution: commons.attribution
            };
            setCached(pronunciationAudioCache, cacheKey, result);
            return result;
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
    return result;
};

const resolveEntryPronunciations = async groups => mapWithConcurrency(groups, 3, async group => {
    const pronunciations = await mapWithConcurrency(group.Pronunciations, 3, async pronunciation => {
        const { AudioFile, ...publicPronunciation } = pronunciation;
        return {
            ...publicPronunciation,
            ...await resolvePronunciationAudio(pronunciation)
        };
    });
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
            .map(definition => {
                const examples = normalizeWiktExamples([
                    ...(typeof definition.example === 'string' ? [definition.example] : []),
                    ...(Array.isArray(definition.examples) ? definition.examples : [])
                ]);
                return {
                    PartOfSpeech: cleanDictionaryText(meaning.partOfSpeech, 80),
                    Meaning: typeof definition.definition === 'string'
                        ? cleanDictionaryText(definition.definition, 5000)
                        : '',
                    Translation: '',
                    VietnameseMeaning: '',
                    Examples: examples,
                    Example: examples[0] || '',
                    ExampleTranslation: '',
                    Synonyms: cleanRelatedWords([
                        ...(Array.isArray(meaning.synonyms) ? meaning.synonyms : []),
                        ...(Array.isArray(definition.synonyms) ? definition.synonyms : [])
                    ]),
                    Antonyms: cleanRelatedWords([
                        ...(Array.isArray(meaning.antonyms) ? meaning.antonyms : []),
                        ...(Array.isArray(definition.antonyms) ? definition.antonyms : [])
                    ])
                };
            })
            .filter(sense => sense.Meaning);
    });

const normalizeEntryPronunciations = entry => {
    const phonetics = Array.isArray(entry.phonetics) ? entry.phonetics : [];
    const items = phonetics.map(item => {
        const audio = cleanHttpsUrl(item?.audio);
        return {
            Text: cleanDictionaryText(item?.text, 120),
            Audio: audio,
            Region: getPronunciationRegion(
                Array.isArray(item?.tags) && item.tags.length ? item.tags : item?.region
            ),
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

const normalizeTextList = value => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
    .map(item => cleanDictionaryText(item, 1000))
    .filter(Boolean);

const normalizeWiktExamples = examples => [...new Set(
    (Array.isArray(examples) ? examples : [])
        .map(example => typeof example === 'string'
            ? example
            : example && typeof example === 'object'
                ? example.text || example.example || ''
                : '')
        .map(example => cleanDictionaryText(example, 1000))
        .filter(Boolean)
)];

const normalizeTranslationSense = value => cleanDictionaryText(value, 500)
    .normalize('NFKC')
    .toLocaleLowerCase('en')
    .replace(/[.!?;:]+$/g, '')
    .replace(/\s+/g, ' ');

const normalizeWiktEntrySenses = entry => {
    const rawSenses = Array.isArray(entry.senses) ? entry.senses : [];
    const senses = rawSenses.map(sense => {
        if (!sense || typeof sense !== 'object' || Array.isArray(sense)) return null;
        const glosses = normalizeTextList(sense.glosses);
        const rawGlosses = normalizeTextList(sense.raw_glosses);
        const meaning = (glosses.length ? glosses : rawGlosses).join('; ');
        if (!meaning) return null;
        const examples = normalizeWiktExamples(sense.examples);
        return {
            PartOfSpeech: cleanDictionaryText(
                sense.partOfSpeech || sense.part_of_speech || sense.pos
                    || entry.partOfSpeech || entry.part_of_speech || entry.pos,
                80
            ),
            Meaning: cleanDictionaryText(meaning, 1000),
            Translation: '',
            VietnameseMeaning: '',
            Examples: examples,
            Example: examples[0] || '',
            ExampleTranslation: '',
            Synonyms: cleanRelatedWords(sense.synonyms),
            Antonyms: cleanRelatedWords(sense.antonyms),
            _translationKeys: new Set([...glosses, ...rawGlosses].map(normalizeTranslationSense).filter(Boolean))
        };
    }).filter(Boolean);

    const translations = (Array.isArray(entry.translations) ? entry.translations : [])
        .filter(translation => translation && typeof translation === 'object'
            && (String(translation.lang_code || translation.code || '').toLowerCase() === 'vi'
                || String(translation.lang || '').toLowerCase() === 'vietnamese'))
        .map(translation => ({
            sense: normalizeTranslationSense(translation.sense),
            value: cleanDictionaryText(translation.word || translation.translation, 500)
        }))
        .filter(translation => translation.sense && translation.value);

    for (const translation of translations) {
        const matchingSenses = senses.filter(sense => sense._translationKeys.has(translation.sense));
        if (matchingSenses.length !== 1) continue;
        const sense = matchingSenses[0];
        const values = sense.VietnameseMeaning ? sense.VietnameseMeaning.split('; ') : [];
        if (!values.includes(translation.value)) values.push(translation.value);
        sense.VietnameseMeaning = values.join('; ');
    }

    return senses.map(({ _translationKeys, ...sense }) => ({
        ...sense,
        Translation: sense.VietnameseMeaning
    }));
};

const commonsFilePageUrl = file => {
    const title = cleanDictionaryText(file, 500).replace(/ /g, '_');
    return title
        ? `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(title).replace(/%3A/gi, ':')}`
        : '';
};

const normalizeWiktPronunciations = entries => {
    const seen = new Set();
    return entries.flatMap(entry => (Array.isArray(entry.sounds) ? entry.sounds : [])
        .filter(sound => sound && typeof sound === 'object' && !Array.isArray(sound))
        .map(sound => {
            const tags = Array.isArray(sound.tags) ? sound.tags : [];
            const region = getPronunciationRegion(tags);
            const text = cleanDictionaryText(sound.ipa, 120);
            const audioFile = cleanDictionaryText(sound.audio, 500);
            const useAudio = Boolean(audioFile && region);
            if (!text && !useAudio) return null;
            const pronunciation = {
                Text: text,
                Audio: '',
                ...(useAudio ? { AudioFile: audioFile } : {}),
                Region: region,
                SourceURL: useAudio ? commonsFilePageUrl(audioFile) : '',
                License: { Name: '', URL: '' }
            };
            const key = JSON.stringify([
                pronunciation.Text,
                pronunciation.AudioFile || '',
                pronunciation.Region,
                pronunciation.SourceURL
            ]);
            if (seen.has(key)) return null;
            seen.add(key);
            return pronunciation;
        })
        .filter(Boolean));
};

const groupWiktApiEntries = (body, requestedWord) => {
    if (!body || typeof body !== 'object' || !Array.isArray(body.entries)) return null;
    const entries = body.entries.filter(entry =>
        entry && typeof entry === 'object' && !Array.isArray(entry) && Array.isArray(entry.senses)
    );
    const senseGroups = entries.map((entry, EntryIndex) => ({
        EntryIndex,
        Scope: 'entry',
        AssociationStatus: 'unavailable',
        Pronunciations: [],
        Senses: normalizeWiktEntrySenses(entry),
        SourceURLs: [],
        Licenses: []
    })).filter(group => group.Senses.length);
    const meanings = senseGroups.flatMap(group => group.Senses);
    if (!meanings.length) return null;

    const pronunciations = normalizeWiktPronunciations(entries);
    const groups = [{
        EntryIndex: -1,
        Scope: 'word',
        AssociationStatus: 'unavailable',
        Pronunciations: pronunciations,
        Senses: [],
        SourceURLs: [],
        Licenses: []
    }, ...senseGroups];
    return {
        entry: { word: cleanDictionaryText(body.word || requestedWord, 120) },
        groups,
        meanings,
        phonetic: pronunciations.find(item => item.Text)?.Text || ''
    };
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
    const cached = getCachedDictionaryResult(lookupCache, value);
    if (cached) {
        logDictionaryLookup('cache_hit', { word: value, provider: cached.DictionaryProvider });
        return structuredClone(cached);
    }

    let dictionaryStatus = 0;
    let dictionaryFailureReason = '';
    let dictionaryErrorStatus = 0;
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
            const entries = Array.isArray(result.body) ? result.body : [];
            const validEntries = entries.filter(item =>
                item && typeof item === 'object'
                && !Array.isArray(item)
                && Array.isArray(item.meanings)
            );
            if (!entries.length || !validEntries.length) {
                dictionaryFailureReason = 'invalid_response_shape';
                dictionaryErrorStatus = 502;
            } else {
                const grouped = groupDictionaryEntries(validEntries);
                if (grouped.meanings.length) {
                    entry = grouped.entry && typeof grouped.entry === 'object' ? grouped.entry : {};
                    pronunciationGroups = grouped.groups;
                    dictionaryProvider = 'DictionaryAPI';
                } else {
                    dictionaryFailureReason = 'no_valid_senses';
                    dictionaryErrorStatus = 502;
                }
            }
        } else {
            dictionaryFailureReason = `http_${result.status}`;
            dictionaryErrorStatus = result.status === 404 ? 404
                : TRANSIENT_STATUSES.has(result.status) ? 503 : 502;
        }
    } catch (error) {
        dictionaryFailureReason = error.code || 'request_error';
        dictionaryErrorStatus = error.statusCode || 503;
    }

    if (!dictionaryProvider) {
        const dictionaryReason = dictionaryFailureReason || 'no_valid_senses';
        logDictionaryLookup('provider_fallback', {
            word: value,
            fromProvider: 'DictionaryAPI',
            toProvider: 'WiktApi',
            reason: dictionaryReason,
            httpStatus: dictionaryStatus || null
        });
        logDictionaryLookup('provider_called', { word: value, provider: 'WiktApi' });
        let wiktStatus = 0;
        let wiktFailureReason = '';
        let wiktErrorStatus = 0;
        try {
            const result = await requestJson(
                `https://api.wiktapi.dev/v1/en/word/${encodeURIComponent(value)}`,
                {
                    diagnostics: { word: value, provider: 'WiktApi' },
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    retries: 1
                }
            );
            wiktStatus = result.status;
            if (result.ok) {
                const grouped = groupWiktApiEntries(result.body, value);
                if (grouped?.meanings.length) {
                    entry = grouped.entry;
                    pronunciationGroups = grouped.groups;
                    dictionaryProvider = 'WiktApi';
                } else {
                    wiktFailureReason = 'no_valid_senses';
                    wiktErrorStatus = 502;
                }
            } else {
                wiktFailureReason = `http_${result.status}`;
                wiktErrorStatus = result.status === 404 ? 404
                    : TRANSIENT_STATUSES.has(result.status) ? 503 : 502;
            }
        } catch (error) {
            wiktFailureReason = error.code || 'request_error';
            wiktErrorStatus = error.statusCode || 503;
        }

        if (!dictionaryProvider) {
            const bothNotFound = dictionaryFailureReason === 'http_404' && wiktFailureReason === 'http_404';
            const combinedFailure = `dictionaryapi_${dictionaryReason};wiktapi_${wiktFailureReason || 'request_error'}`;
            logDictionaryLookup('provider_final', {
                word: value,
                provider: null,
                httpStatus: dictionaryStatus || null,
                wiktApiHttpStatus: wiktStatus || null,
                errorCode: combinedFailure
            });
            if (bothNotFound) {
                const notFound = new Error(`No dictionary entry found for “${value}”. Check the spelling or try the base form.`);
                notFound.statusCode = 404;
                notFound.code = 'dictionary_entry_not_found';
                throw notFound;
            }
            throw new UpstreamError(
                'Dictionary providers',
                combinedFailure,
                wiktErrorStatus === 404 ? (dictionaryErrorStatus || 502) : (wiktErrorStatus || dictionaryErrorStatus || 502)
            );
        }
    }

    const meanings = pronunciationGroups.flatMap(group => group.Senses);
    if (!meanings.length) {
        logDictionaryLookup('provider_final', {
            word: value,
            provider: dictionaryProvider,
            httpStatus: dictionaryStatus || null,
            errorCode: 'no_valid_senses'
        });
        throw new UpstreamError('Dictionary providers', 'no_valid_senses', 502);
    }

    const translationTasks = pronunciationGroups.flatMap((group, groupIndex) =>
        group.Senses.flatMap((sense, senseIndex) => {
            const id = `entry-${groupIndex}-sense-${senseIndex}`;
            return [
                ...(!sense.VietnameseMeaning && !sense.Translation
                    ? [{ id: `${id}-meaning`, groupIndex, senseIndex, field: 'VietnameseMeaning', text: sense.Meaning }]
                    : []),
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
            const vietnameseMeaning = sense.VietnameseMeaning
                || sense.Translation
                || translationsById.get(`${id}-meaning`)
                || geminiResult.translations.get(`${id}-meaning`)
                || '';
            return {
                ...sense,
                VietnameseMeaning: vietnameseMeaning,
                Translation: vietnameseMeaning,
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
    const missingMeaningTranslations = senses.some(sense => !sense.VietnameseMeaning && !sense.Translation);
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
        dictionaryApiHttpStatus: dictionaryStatus || null,
        dictionaryApiFailureReason: dictionaryFailureReason || null,
        senseCount: senses.length,
        pronunciationCount: resolvedGroups.reduce((count, group) => count + group.Pronunciations.length, 0)
    });
    if (['DictionaryAPI', 'WiktApi'].includes(dictionaryProvider)) setCached(lookupCache, value, result);
    return structuredClone(result);
};

module.exports = {
    clearLookupCaches,
    cleanDictionaryText,
    getCachedDictionaryResult,
    groupDictionaryEntries,
    lookupWord,
    mapWithConcurrency,
    normalizeDictionaryWord,
    requestJson,
    resolveCommonsAudio,
    resolvePronunciationAudio
};
