const test = require('node:test');
const assert = require('node:assert/strict');
const lookup = require('../src/Modules/Vocabulary/vocabulary.lookup');
const dictionaryService = require('../src/Modules/Vocabulary/dictionary.service');
const diagnosticsService = require('../src/Modules/Vocabulary/vocabulary.diagnostics.service');

const response = (body, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
});

const audioResponse = (url, status, mimeType) => ({
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: name => name.toLowerCase() === 'content-type' ? mimeType : null }
});

const setup = (context, fetcher) => {
    const originalFetch = global.fetch;
    const originalKey = process.env.GEMINI_API_KEY;
    const originalInfo = console.info;
    delete process.env.GEMINI_API_KEY;
    lookup.clearLookupCaches();
    global.fetch = fetcher;
    console.info = () => {};
    context.after(() => {
        global.fetch = originalFetch;
        console.info = originalInfo;
        if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = originalKey;
        lookup.clearLookupCaches();
    });
};

const dictionaryEntry = {
    word: 'milestone',
    phonetics: [{ text: '/ˈmaɪl.stoʊn/' }],
    meanings: [
        {
            partOfSpeech: 'noun',
            definitions: [
                { definition: 'A numbered marker on a road.' },
                { definition: 'An important event in a project.' }
            ]
        },
        {
            partOfSpeech: 'verb',
            definitions: [
                { definition: 'To place milestones along a road.' },
                { definition: 'To plan a project in major steps.' }
            ]
        }
    ]
};

const wiktEntry = (word, senses = [{ glosses: [`WiktApi definition for ${word}.`] }], extra = {}) => ({
    word,
    edition: 'en',
    entries: [{ senses, ...extra }]
});

test('lookup keeps every dictionary sense and never invents examples', async context => {
    setup(context, async url => {
        if (String(url).includes('dictionaryapi.dev')) return response([dictionaryEntry]);
        if (String(url).includes('mymemory.translated.net')) {
            const source = new URL(url).searchParams.get('q');
            return response({ responseStatus: 200, responseData: { translatedText: `VI ${source}` } });
        }
        throw new Error('Unexpected upstream request');
    });

    const result = await lookup.lookupWord('milestone');
    assert.equal(result.Senses.length, 4);
    assert.deepEqual(result.Senses.map(sense => sense.PartOfSpeech), ['noun', 'noun', 'verb', 'verb']);
    assert.equal(new Set(result.Senses.map(sense => sense.Translation)).size, 4);
    assert.ok(result.Senses.every(sense => sense.Example === '' && sense.ExampleTranslation === ''));
    assert.equal(result.Example, '');
    assert.equal(result.Pronunciation, '/ˈmaɪl.stoʊn/');
});

test('lookup keeps each result object, pronunciation, sources, and senses associated', async context => {
    const entries = [
        {
            word: 'content',
            phonetic: '/kənˈtɛnt/',
            sourceUrls: ['https://en.wiktionary.org/wiki/content'],
            license: { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0' },
            phonetics: [{
                text: '/kənˈtɛnt/',
                audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/content-1-uk.mp3',
                tags: ['UK'],
                sourceUrl: 'https://commons.wikimedia.org/wiki/File:content-1.ogg',
                license: { name: 'BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0' }
            }],
            meanings: [{
                partOfSpeech: 'adjective',
                synonyms: ['pleased'],
                antonyms: ['dissatisfied'],
                definitions: [{ definition: 'Satisfied.', synonyms: ['contented'] }]
            }]
        },
        {
            word: 'content',
            sourceUrls: ['https://en.wiktionary.org/wiki/content'],
            license: { name: 'CC BY-SA 3.0', url: 'https://creativecommons.org/licenses/by-sa/3.0' },
            phonetics: [
                {
                    text: '/ˈkɒn.tɛnt/',
                    audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/content-2-uk.mp3',
                    tags: ['UK']
                },
                {
                    text: '/ˈkɑn.tɛnt/',
                    audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/content-2-us.mp3',
                    tags: ['US']
                }
            ],
            meanings: [{
                partOfSpeech: 'noun',
                definitions: [
                    { definition: 'That which is contained.' },
                    { definition: 'Subject matter.' }
                ]
            }]
        }
    ];
    setup(context, async url => {
        if (String(url).includes('dictionaryapi.dev')) return response(entries);
        if (String(url).includes('mymemory.translated.net')) {
            const source = new URL(url).searchParams.get('q');
            return response({ responseStatus: 200, responseData: { translatedText: `VI ${source}` } });
        }
        throw new Error('Unexpected upstream request');
    });

    const result = await lookup.lookupWord('content');
    assert.equal(result.Senses.length, 3);
    assert.equal(result.PronunciationGroups.length, 2);
    assert.deepEqual(result.PronunciationGroups.map(group => group.Senses.length), [1, 2]);
    assert.deepEqual(result.PronunciationGroups[0].Pronunciations.map(item => item.Text), ['/kənˈtɛnt/']);
    assert.deepEqual(result.PronunciationGroups[1].Pronunciations.map(item => item.Text), ['/ˈkɒn.tɛnt/', '/ˈkɑn.tɛnt/']);
    assert.deepEqual(result.PronunciationGroups[1].Pronunciations.map(item => item.Region), ['UK', 'US']);
    assert.ok(result.PronunciationGroups.every(group =>
        group.Pronunciations.every(item => item.Audio.startsWith('https://'))
    ));
    assert.equal(result.PronunciationGroups[0].Pronunciations[0].License.Name, 'BY-SA 4.0');
    assert.deepEqual(result.PronunciationGroups[0].Senses[0].Synonyms, ['pleased', 'contented']);
    assert.deepEqual(result.PronunciationGroups[0].Senses[0].Antonyms, ['dissatisfied']);
    assert.deepEqual(result.PronunciationGroups[0].SourceURLs, ['https://en.wiktionary.org/wiki/content']);
    assert.deepEqual(result.PronunciationGroups.map(group => group.Licenses[0].Name), ['CC BY-SA 4.0', 'CC BY-SA 3.0']);
});

test('dictionary service retains region-specific pronunciation groups', async context => {
    setup(context, async (url, options = {}) => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev' && requestUrl.pathname.includes('/media/')) {
            return audioResponse(requestUrl.href, 200, 'audio/mpeg');
        }
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            return response([{
                word: 'read',
                phonetics: [
                    { text: '/riːd/', audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/read-uk.mp3', tags: ['UK'] },
                    { text: '/rɛd/', audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/read-us.mp3', tags: ['US'] }
                ],
                meanings: [{ partOfSpeech: 'verb', definitions: [{ definition: 'To interpret written words.' }] }]
            }]);
        }
        if (String(url).includes('mymemory.translated.net')) {
            return response({ responseStatus: 200, responseData: { translatedText: 'đọc' } });
        }
        throw new Error('Unexpected upstream request');
    });

    const result = await dictionaryService.lookupWord('read');
    assert.equal(result.IPAUK, '/riːd/');
    assert.equal(result.IPAUS, '/rɛd/');
    assert.match(result.AudioUK, /read-uk\.mp3$/);
    assert.match(result.AudioUS, /read-us\.mp3$/);
    assert.equal(result.PronunciationGroups.length, 1);
    assert.equal(result.PronunciationGroups[0].Senses.length, 1);
    assert.deepEqual(result.PronunciationGroups[0].Pronunciations.map(item => item.Region), ['UK', 'US']);
    assert.equal(result.DictionaryStatus, 'verified');
});

test('DictionaryAPI succeeds without IPA or audio and does not fall back', async context => {
    let wiktionaryCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            return response([{
                word: 'plainword',
                meanings: [{
                    partOfSpeech: 'noun',
                    definitions: [{ definition: 'A valid definition without pronunciation metadata.' }]
                }]
            }]);
        }
        if (requestUrl.hostname === 'en.wiktionary.org') {
            wiktionaryCalls += 1;
            throw new Error('Wiktionary should not be requested');
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'nghĩa hợp lệ' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await dictionaryService.lookupWord('plainword');
    assert.equal(result.DictionaryProvider, 'DictionaryAPI');
    assert.equal(result.Source.Provider, 'DictionaryAPI');
    assert.equal(result.Senses.length, 1);
    assert.equal(result.PronunciationGroups[0].Pronunciations.length, 0);
    assert.equal(result.DictionaryStatus, 'partial');
    assert.equal(wiktionaryCalls, 0);
});

test('DictionaryAPI HTTP failures fall back to WiktApi, with no retry for 403', async context => {
    const attempts = new Map();
    let wiktApiCalls = 0;
    const statuses = {
        missingword: 404,
        forbiddenword: 403,
        limitedword: 429,
        servererror: 500,
        unavailableword: 503
    };
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            const word = decodeURIComponent(requestUrl.pathname.split('/').pop());
            const count = (attempts.get(word) || 0) + 1;
            attempts.set(word, count);
            return response({}, statuses[word]);
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            const word = decodeURIComponent(requestUrl.pathname.split('/').pop());
            return response(wiktEntry(word));
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    for (const [word, status] of Object.entries(statuses)) {
        const result = await lookup.lookupWord(word);
        assert.equal(result.DictionaryProvider, 'WiktApi');
        assert.equal(result.Meaning, `WiktApi definition for ${word}.`);
    }
    assert.equal(attempts.get('missingword'), 1);
    assert.equal(attempts.get('forbiddenword'), 1);
    assert.equal(attempts.get('limitedword'), 2);
    assert.equal(attempts.get('servererror'), 2);
    assert.equal(attempts.get('unavailableword'), 2);
    assert.equal(wiktApiCalls, 5);
});

test('invalid JSON, malformed shape, and empty senses fall back to WiktApi', async context => {
    let dictionaryCalls = 0;
    let wiktApiCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryCalls += 1;
            if (requestUrl.pathname.endsWith('/invalidjson')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => { throw new SyntaxError('invalid JSON'); }
                };
            }
            if (requestUrl.pathname.endsWith('/invalidshape')) {
                return response({
                    word: 'invalidshape',
                    meanings: [{
                        partOfSpeech: 'noun',
                        definitions: [{ definition: 'Not an entry array.' }]
                    }]
                });
            }
            if (requestUrl.pathname.endsWith('/invalidentry')) {
                return response([null, { word: 'invalidentry', meanings: 'not-an-array' }]);
            }
            return response([{
                word: 'emptymeaning',
                meanings: [
                    null,
                    { partOfSpeech: 'noun', definitions: [{ definition: '   ' }, { definition: { text: 'not a definition string' } }] }
                ]
            }]);
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            const word = decodeURIComponent(requestUrl.pathname.split('/').pop());
            return response(wiktEntry(word));
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    for (const word of ['invalidjson', 'emptymeaning', 'invalidshape', 'invalidentry']) {
        const result = await lookup.lookupWord(word);
        assert.equal(result.DictionaryProvider, 'WiktApi');
        assert.equal(result.Meaning, `WiktApi definition for ${word}.`);
    }
    assert.equal(dictionaryCalls, 5);
    assert.equal(wiktApiCalls, 4);
});

test('failed lookups are not cached and a later DictionaryAPI result is cached', async context => {
    let dictionaryCalls = 0;
    let wiktApiCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryCalls += 1;
            if (dictionaryCalls <= 2) return response({}, 503);
            return response([{
                word: 'recoverword',
                meanings: [{
                    partOfSpeech: 'noun',
                    definitions: [{ definition: 'Recovered DictionaryAPI definition.' }]
                }]
            }]);
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            return response({}, 503);
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    await assert.rejects(lookup.lookupWord('recoverword'), error =>
        error.statusCode === 503
            && error.code === 'dictionaryapi_http_503;wiktapi_http_503'
    );
    const second = await lookup.lookupWord('recoverword');
    const third = await lookup.lookupWord('recoverword');
    assert.equal(second.DictionaryProvider, 'DictionaryAPI');
    assert.equal(second.Meaning, 'Recovered DictionaryAPI definition.');
    assert.equal(third.DictionaryProvider, 'DictionaryAPI');
    assert.equal(dictionaryCalls, 3);
    assert.equal(wiktApiCalls, 2);
});

test('lookup cache keeps the selected primary provider and returns its cached result', async context => {
    let dictionaryCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryCalls += 1;
            return response([{
                word: 'cachedprimary',
                meanings: [{
                    partOfSpeech: 'noun',
                    definitions: [{ definition: 'DictionaryAPI cached definition.' }]
                }]
            }]);
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const first = await lookup.lookupWord('cachedprimary');
    const second = await lookup.lookupWord('cachedprimary');
    assert.equal(first.DictionaryProvider, 'DictionaryAPI');
    assert.equal(second.DictionaryProvider, 'DictionaryAPI');
    assert.equal(second.Meaning, 'DictionaryAPI cached definition.');
    assert.equal(dictionaryCalls, 1);
});

test('WiktApi fallback preserves senses and examples, matches Vietnamese translations exactly, and trusts tags only', async context => {
    let dictionaryCalls = 0;
    let wiktApiCalls = 0;
    const commonsCalls = [];
    const translationCalls = [];
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryCalls += 1;
            return response({}, 403);
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            return response({
                word: 'fallbackword',
                edition: 'en',
                entries: [
                    {
                        senses: [
                            { glosses: ['to construct'], raw_glosses: ['to construct'], examples: [{ text: 'They construct a bridge.' }] },
                            { glosses: ['to create something'] }
                        ],
                        sounds: [
                            { ipa: '/kənˈstrʌkt/', tags: ['US'] },
                            { audio: 'En-uk-fallbackword.ogg', tags: ['US'] },
                            { audio: 'En-us-tagged-uk.ogg', tags: ['UK'] },
                            { ipa: '/ˈfallback/', tags: [] },
                            { audio: 'En-us-untagged.ogg', tags: [] }
                        ],
                        translations: [
                            { lang: 'Vietnamese', lang_code: 'vi', sense: 'to construct', word: 'xây dựng' },
                            { lang: 'Vietnamese', lang_code: 'vi', sense: 'unmatched sense', word: 'không được gán' }
                        ]
                    },
                    {
                        senses: [{ raw_glosses: ['a constructed object'], examples: ['The object was constructed last year.'] }],
                        sounds: [{ ipa: '/kənˈstrʌkt/', tags: ['US'] }]
                    }
                ]
            });
        }
        if (requestUrl.hostname === 'commons.wikimedia.org') {
            const title = requestUrl.searchParams.get('titles');
            commonsCalls.push(title);
            const isTaggedUK = title === 'File:En-us-tagged-uk.ogg';
            return response({
                query: {
                    pages: {
                        [isTaggedUK ? 102 : 101]: {
                            pageid: isTaggedUK ? 102 : 101,
                            title: isTaggedUK ? 'File:En-us-tagged-uk.ogg' : 'File:En-uk-fallbackword.ogg',
                            imageinfo: [{
                                url: isTaggedUK
                                    ? 'https://upload.wikimedia.org/wikipedia/commons/f/f2/En-us-tagged-uk.ogg'
                                    : 'https://upload.wikimedia.org/wikipedia/commons/f/f1/En-uk-fallbackword.ogg',
                                mime: 'application/ogg',
                                mediatype: 'AUDIO',
                                extmetadata: {
                                    LicenseShortName: { value: 'CC BY 4.0' },
                                    LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' },
                                    Artist: { value: 'Audio contributor' },
                                    AttributionRequired: { value: 'true' }
                                }
                            }]
                        }
                    }
                }
            });
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            const source = requestUrl.searchParams.get('q');
            translationCalls.push(source);
            return response({ responseStatus: 200, responseData: { translatedText: `dịch ${source}` } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await dictionaryService.lookupWord('fallbackword');
    assert.equal(dictionaryCalls, 1);
    assert.equal(wiktApiCalls, 1);
    assert.equal(result.DictionaryProvider, 'WiktApi');
    assert.equal(result.Source.Provider, 'WiktApi');
    assert.equal(result.Source.URL, 'https://api.wiktapi.dev/v1/en/word/fallbackword');
    assert.equal(result.Senses.length, 3);
    assert.deepEqual(result.Senses.map(sense => sense.PartOfSpeech), ['', '', '']);
    assert.deepEqual(result.Senses.map(sense => sense.Meaning), [
        'to construct',
        'to create something',
        'a constructed object'
    ]);
    assert.equal(result.Senses[0].VietnameseMeaning, 'xây dựng');
    assert.equal(result.Senses[0].Translation, 'xây dựng');
    assert.equal(result.Senses[1].VietnameseMeaning, 'dịch to create something');
    assert.equal(result.Senses[2].Examples[0], 'The object was constructed last year.');
    assert.equal(result.Senses[0].Examples[0], 'They construct a bridge.');
    assert.equal(result.PronunciationGroups[0].Scope, 'word');
    assert.equal(result.PronunciationGroups[0].AssociationStatus, 'unavailable');
    assert.deepEqual(result.PronunciationGroups[0].Pronunciations.map(item => item.Region), ['US', 'US', 'UK', '']);
    assert.equal(result.PronunciationGroups[0].Pronunciations[0].Text, '/kənˈstrʌkt/');
    assert.equal(result.PronunciationGroups[0].Pronunciations[1].ResolvedAudio,
        'https://upload.wikimedia.org/wikipedia/commons/f/f1/En-uk-fallbackword.ogg');
    assert.equal(result.PronunciationGroups[0].Pronunciations[1].AudioLicense.Name, 'CC BY 4.0');
    assert.equal(result.PronunciationGroups[0].Pronunciations[1].AudioAttribution, 'Audio contributor');
    assert.equal(result.PronunciationGroups[0].Pronunciations[2].ResolvedAudio,
        'https://upload.wikimedia.org/wikipedia/commons/f/f2/En-us-tagged-uk.ogg');
    assert.equal(result.IPAUS, '/kənˈstrʌkt/');
    assert.equal(result.IPAUK, null);
    assert.equal(result.AudioUS, 'https://upload.wikimedia.org/wikipedia/commons/f/f1/En-uk-fallbackword.ogg');
    assert.equal(result.AudioUK, 'https://upload.wikimedia.org/wikipedia/commons/f/f2/En-us-tagged-uk.ogg');
    assert.equal(commonsCalls.length, 2);
    assert.ok(commonsCalls.includes('File:En-uk-fallbackword.ogg'));
    assert.ok(commonsCalls.includes('File:En-us-tagged-uk.ogg'));
    assert.equal(translationCalls.includes('to construct'), false);
    assert.equal(translationCalls.includes('unmatched sense'), false);
    assert.ok(translationCalls.includes('to create something'));
});

test('WiktApi may omit POS and pronunciation while valid meanings still succeed', async context => {
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') return response([], 404);
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            return response(wiktEntry('no-pos-or-sound', [{
                glosses: ['A meaning without POS, IPA, or audio.']
            }]));
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 404, responseData: { translatedText: '' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await dictionaryService.lookupWord('no-pos-or-sound');
    assert.equal(result.DictionaryProvider, 'WiktApi');
    assert.equal(result.Senses.length, 1);
    assert.equal(result.Senses[0].PartOfSpeech, '');
    assert.equal(result.Senses[0].VietnameseMeaning, '');
    assert.equal(result.PronunciationGroups.length, 2);
    assert.equal(result.PronunciationGroups[0].Pronunciations.length, 0);
    assert.equal(result.IPAUS, null);
    assert.equal(result.IPAUK, null);
    assert.equal(result.AudioUS, null);
    assert.equal(result.AudioUK, null);
    assert.ok(result.warnings.some(warning => warning.includes('missing Vietnamese translations')));
});

test('WiktApi fallback result is cached with its provider and not mixed with DictionaryAPI', async context => {
    let dictionaryCalls = 0;
    let wiktApiCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryCalls += 1;
            return response({}, 404);
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            return response(wiktEntry('cachedfallback'));
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const first = await lookup.lookupWord('cachedfallback');
    const second = await lookup.lookupWord('cachedfallback');
    assert.equal(first.DictionaryProvider, 'WiktApi');
    assert.equal(second.DictionaryProvider, 'WiktApi');
    assert.equal(second.Meaning, 'WiktApi definition for cachedfallback.');
    assert.equal(dictionaryCalls, 1);
    assert.equal(wiktApiCalls, 1);
});

test('both providers failing returns a controlled error retaining both internal reasons', async context => {
    let dictionaryCalls = 0;
    let wiktApiCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryCalls += 1;
            return response({}, 403);
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            return response({}, 503);
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    await assert.rejects(lookup.lookupWord('bothdown'), error =>
        error.statusCode === 503
            && error.code === 'dictionaryapi_http_403;wiktapi_http_503'
    );
    assert.equal(dictionaryCalls, 1);
    assert.equal(wiktApiCalls, 2);
});

test('a not-found response from both providers remains a not-found error', async context => {
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') return response({}, 404);
        if (requestUrl.hostname === 'api.wiktapi.dev') return response({}, 404);
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    await assert.rejects(lookup.lookupWord('notaword'), error =>
        error.statusCode === 404 && error.code === 'dictionary_entry_not_found'
    );
});

test('lookup cache deletes stale entries from a non-DictionaryAPI provider', () => {
    const cache = new Map([['stale-word', {
        value: { DictionaryProvider: 'Wiktionary REST', Meaning: 'stale meaning' },
        expiresAt: Date.now() + 60_000
    }]]);

    assert.equal(lookup.getCachedDictionaryResult(cache, 'stale-word'), null);
    assert.equal(cache.has('stale-word'), false);
});

test('make resolves a broken DictionaryAPI URL through its Commons curid without changing attribution', async context => {
    const dictionaryAudio = 'https://api.dictionaryapi.dev/media/pronunciations/en/make-us.mp3';
    const sourceUrl = 'https://commons.wikimedia.org/w/index.php?curid=9028078';
    let commonsUrl;
    setup(context, async (url, options = {}) => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev' && requestUrl.pathname.includes('/api/v2/')) {
            return response([{
                word: 'make',
                phonetics: [{
                    text: '/meɪk/',
                    audio: dictionaryAudio,
                    sourceUrl,
                    license: { name: 'Dictionary source license', url: 'https://creativecommons.org/licenses/by/4.0/' }
                }],
                meanings: [{ partOfSpeech: 'verb', definitions: [{ definition: 'To create something.' }] }]
            }]);
        }
        if (requestUrl.href === dictionaryAudio) return audioResponse(dictionaryAudio, 404, 'text/html');
        if (requestUrl.hostname === 'commons.wikimedia.org') {
            commonsUrl = requestUrl;
            assert.equal(options.method, undefined);
            assert.equal(requestUrl.searchParams.get('pageids'), '9028078');
            assert.equal(requestUrl.searchParams.get('iiprop'), 'url|mime|mediatype|extmetadata');
            return response({
                query: {
                    pages: {
                        9028078: {
                            pageid: 9028078,
                            title: 'File:En-uk-to make.ogg',
                            imageinfo: [{
                                url: 'https://upload.wikimedia.org/wikipedia/commons/4/4d/En-uk-to_make.ogg?utm_source=commons.wikimedia.org',
                                mime: 'application/ogg',
                                mediatype: 'AUDIO',
                                extmetadata: {
                                    LicenseShortName: { value: 'CC BY 3.0 us' },
                                    LicenseUrl: { value: 'https://creativecommons.org/licenses/by/3.0/us/' },
                                    Artist: { value: 'Association Shtooka, Judith Franck' },
                                    AttributionRequired: { value: 'true' }
                                }
                            }]
                        }
                    }
                }
            });
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'tạo ra' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await lookup.lookupWord('make');
    const pronunciation = result.PronunciationGroups[0].Pronunciations[0];
    assert.ok(commonsUrl);
    assert.equal(pronunciation.Audio, dictionaryAudio);
    assert.equal(pronunciation.SourceURL, sourceUrl);
    assert.equal(pronunciation.ResolvedAudio, 'https://upload.wikimedia.org/wikipedia/commons/4/4d/En-uk-to_make.ogg?utm_source=commons.wikimedia.org');
    assert.equal(pronunciation.AudioStatus, 'available');
    assert.equal(pronunciation.AudioMimeType, 'application/ogg');
    assert.equal(pronunciation.Text, '/meɪk/');
    assert.equal(pronunciation.Region, '');
    assert.deepEqual(pronunciation.License, {
        Name: 'Dictionary source license',
        URL: 'https://creativecommons.org/licenses/by/4.0/'
    });
    assert.deepEqual(pronunciation.AudioLicense, {
        Name: 'CC BY 3.0 us',
        URL: 'https://creativecommons.org/licenses/by/3.0/us/'
    });
    assert.equal(pronunciation.AudioAttribution, 'Association Shtooka, Judith Franck');
});

test('present keeps multiple IPA audio resolutions attached to their own pronunciation', async context => {
    const audioUK = 'https://api.dictionaryapi.dev/media/pronunciations/en/present-uk.mp3';
    const audioUS = 'https://api.dictionaryapi.dev/media/pronunciations/en/present-us.mp3';
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev' && requestUrl.pathname.includes('/api/v2/')) {
            return response([{
                word: 'present',
                phonetics: [
                    { text: '/ˈprez.ənt/', audio: audioUK, tags: ['UK'] },
                    { text: '/prɪˈzent/', audio: audioUS, tags: ['US'], sourceUrl: 'https://commons.wikimedia.org/wiki/File:En-us-present.ogg' }
                ],
                meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'A gift.' }] }]
            }]);
        }
        if (requestUrl.href === audioUK) return audioResponse(audioUK, 200, 'audio/mpeg');
        if (requestUrl.href === audioUS) return audioResponse(audioUS, 404, 'text/html');
        if (requestUrl.hostname === 'commons.wikimedia.org') {
            assert.equal(requestUrl.searchParams.get('titles'), 'File:En-us-present.ogg');
            return response({
                query: {
                    pages: {
                        42: {
                            pageid: 42,
                            title: 'File:En-us-present.ogg',
                            imageinfo: [{
                                url: 'https://upload.wikimedia.org/wikipedia/commons/present.ogg',
                                mime: 'audio/ogg',
                                mediatype: 'AUDIO',
                                extmetadata: {}
                            }]
                        }
                    }
                }
            });
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'món quà' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await lookup.lookupWord('present');
    const pronunciations = result.PronunciationGroups[0].Pronunciations;
    assert.deepEqual(pronunciations.map(item => item.Text), ['/ˈprez.ənt/', '/prɪˈzent/']);
    assert.deepEqual(pronunciations.map(item => item.Region), ['UK', 'US']);
    assert.deepEqual(pronunciations.map(item => item.ResolvedAudio), [
        audioUK,
        'https://upload.wikimedia.org/wikipedia/commons/present.ogg'
    ]);
    assert.deepEqual(pronunciations.map(item => item.AudioMimeType), ['audio/mpeg', 'audio/ogg']);
    assert.equal(new Set(pronunciations.map(item => item.ResolvedAudio)).size, 2);
});

test('broken audio without a Commons source stays unavailable and does not request Commons', async context => {
    const audio = 'https://api.dictionaryapi.dev/media/pronunciations/en/no-source.mp3';
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev' && requestUrl.pathname.includes('/api/v2/')) {
            return response([{
                word: 'nosource',
                phonetics: [{ text: '/ˈnoʊ.sɔːrs/', audio }],
                meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'A test word.' }] }]
            }]);
        }
        if (requestUrl.href === audio) return audioResponse(audio, 404, 'text/html');
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'từ thử nghiệm' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await lookup.lookupWord('nosource');
    const pronunciation = result.PronunciationGroups[0].Pronunciations[0];
    assert.equal(pronunciation.Audio, audio);
    assert.equal(pronunciation.SourceURL, '');
    assert.equal(pronunciation.ResolvedAudio, '');
    assert.equal(pronunciation.AudioStatus, 'unavailable');
});

test('Commons missing pages and non-audio files are rejected', async context => {
    let commonsCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev' && requestUrl.pathname.includes('/api/v2/')) {
            return response([{
                word: 'invalidcommons',
                phonetics: [
                    { text: '/ɪnˈvæl.ɪd/', audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/missing.mp3', sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=999999999' },
                    { text: '/ˈkɒn.tɛnt/', audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/image.mp3', sourceUrl: 'https://commons.wikimedia.org/w/index.php?curid=888888888' }
                ],
                meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'A test word.' }] }]
            }]);
        }
        if (requestUrl.hostname === 'api.dictionaryapi.dev' && requestUrl.pathname.includes('/media/')) {
            return audioResponse(requestUrl.href, 404, 'text/html');
        }
        if (requestUrl.hostname === 'commons.wikimedia.org') {
            commonsCalls += 1;
            const pageId = requestUrl.searchParams.get('pageids');
            return response({
                query: {
                    pages: {
                        [pageId]: pageId === '999999999'
                            ? { pageid: Number(pageId), missing: '' }
                            : {
                                pageid: Number(pageId),
                                title: 'File:Not-audio.png',
                                imageinfo: [{
                                    url: 'https://upload.wikimedia.org/wikipedia/commons/not-audio.png',
                                    mime: 'image/png',
                                    mediatype: 'BITMAP'
                                }]
                            }
                    }
                }
            });
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'từ thử nghiệm' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await lookup.lookupWord('invalidcommons');
    assert.equal(commonsCalls, 2);
    assert.deepEqual(result.PronunciationGroups[0].Pronunciations.map(item => item.AudioStatus), ['unavailable', 'unavailable']);
    assert.deepEqual(result.PronunciationGroups[0].Pronunciations.map(item => item.ResolvedAudio), ['', '']);
});

test('Commons resolution is cached per pronunciation and leaves unknown accents unlabelled', async context => {
    const sourceUrl = 'https://commons.wikimedia.org/wiki/File:En-uk-unknown.ogg';
    let commonsCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'commons.wikimedia.org') {
            commonsCalls += 1;
            assert.equal(requestUrl.searchParams.get('titles'), 'File:En-uk-unknown.ogg');
            return response({
                query: {
                    pages: {
                        77: {
                            pageid: 77,
                            title: 'File:En-uk-unknown.ogg',
                            imageinfo: [{
                                url: 'https://upload.wikimedia.org/wikipedia/commons/unknown.ogg',
                                mime: 'audio/ogg',
                                mediatype: 'AUDIO'
                            }]
                        }
                    }
                }
            });
        }
        if (requestUrl.href === 'https://api.dictionaryapi.dev/media/pronunciations/en/unknown.mp3') {
            return audioResponse(requestUrl.href, 404, 'text/html');
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const pronunciation = {
        Text: '/əˈnəʊn/',
        Audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/unknown.mp3',
        Region: '',
        SourceURL: sourceUrl
    };
    const first = await lookup.resolvePronunciationAudio(pronunciation);
    const second = await lookup.resolvePronunciationAudio(pronunciation);
    assert.equal(commonsCalls, 1);
    assert.equal(first.ResolvedAudio, 'https://upload.wikimedia.org/wikipedia/commons/unknown.ogg');
    assert.equal(second.ResolvedAudio, first.ResolvedAudio);
    assert.equal(first.Region, undefined);
});

test('entry grouping does not truncate long meaning lists or infer absent pronunciations', () => {
    const definitions = Array.from({ length: 45 }, (_, index) => ({ definition: `Meaning ${index + 1}.` }));
    const [group] = lookup.groupDictionaryEntries([{
        word: 'longword',
        meanings: [{ partOfSpeech: 'noun', definitions }]
    }]).groups;

    assert.equal(group.Senses.length, 45);
    assert.equal(group.Pronunciations.length, 0);
    assert.deepEqual(group.Senses.map(sense => sense.Meaning), definitions.map(item => item.definition));
});

test('DictionaryAPI timeout falls back to WiktApi after bounded retries', async context => {
    let dictionaryAttempts = 0;
    let wiktApiCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryAttempts += 1;
            const timeout = new Error('request aborted');
            timeout.name = 'AbortError';
            throw timeout;
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            return response(wiktEntry('timeoutword'));
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error('Unexpected upstream request');
    });

    const result = await lookup.lookupWord('timeoutword');
    assert.equal(result.DictionaryProvider, 'WiktApi');
    assert.equal(dictionaryAttempts, 2);
    assert.equal(wiktApiCalls, 1);
});

test('a missing sense translation stays blank instead of reusing the word translation', async context => {
    setup(context, async url => {
        if (String(url).includes('dictionaryapi.dev')) {
            return response([{
                word: 'testword',
                meanings: [{
                    partOfSpeech: 'noun',
                    definitions: [
                        { definition: 'First definition.' },
                        { definition: 'Second definition.' }
                    ]
                }]
            }]);
        }
        if (String(url).includes('mymemory.translated.net')) {
            const source = new URL(url).searchParams.get('q');
            return response({
                responseStatus: source.startsWith('First') ? 200 : 404,
                responseData: { translatedText: source.startsWith('First') ? 'bản dịch thứ nhất' : '' }
            });
        }
        throw new Error('Unexpected upstream request');
    });

    const result = await lookup.lookupWord('testword');
    assert.equal(result.Senses[0].Translation, 'bản dịch thứ nhất');
    assert.equal(result.Senses[1].Translation, '');
    assert.ok(result.warnings.some(warning => warning.includes('missing Vietnamese translations')));
});

test('Gemini translation fallback accepts only returned sense identifiers', async context => {
    setup(context, async url => {
        if (String(url).includes('dictionaryapi.dev')) {
            return response([{
                word: 'testword',
                meanings: [{
                    partOfSpeech: 'noun',
                    definitions: [{ definition: 'First definition.' }, { definition: 'Second definition.' }]
                }]
            }]);
        }
        if (String(url).includes('mymemory.translated.net')) {
            return response({ responseStatus: 404, responseData: { translatedText: '' } });
        }
        if (String(url).includes('generativelanguage.googleapis.com')) {
            return response({
                candidates: [{
                    content: {
                        parts: [{ text: JSON.stringify({ translations: [{ id: 'entry-0-sense-0-meaning', translation: 'nghĩa thứ nhất' }] }) }]
                    }
                }]
            });
        }
        throw new Error('Unexpected upstream request');
    });
    process.env.GEMINI_API_KEY = 'test-key';

    const result = await lookup.lookupWord('testword');
    assert.equal(result.Senses[0].Translation, 'nghĩa thứ nhất');
    assert.equal(result.Senses[1].Translation, '');
    assert.ok(result.warnings.some(warning => warning.includes('missing Vietnamese translations')));
});

test('DictionaryAPI network errors fall back to WiktApi', async context => {
    let dictionaryAttempts = 0;
    let wiktApiCalls = 0;
    setup(context, async url => {
        const requestUrl = new URL(String(url));
        if (requestUrl.hostname === 'api.dictionaryapi.dev') {
            dictionaryAttempts += 1;
            throw new Error('simulated network failure');
        }
        if (requestUrl.hostname === 'api.wiktapi.dev') {
            wiktApiCalls += 1;
            return response(wiktEntry('unknownword'));
        }
        if (requestUrl.hostname === 'api.mymemory.translated.net') {
            return response({ responseStatus: 200, responseData: { translatedText: 'bản dịch' } });
        }
        throw new Error(`Unexpected upstream request: ${url}`);
    });

    const result = await lookup.lookupWord('unknownword');
    assert.equal(result.DictionaryProvider, 'WiktApi');
    assert.equal(dictionaryAttempts, 2);
    assert.equal(wiktApiCalls, 1);
});

test('transient dictionary errors receive one bounded retry', async context => {
    let attempts = 0;
    setup(context, async () => {
        attempts += 1;
        return attempts === 1 ? response({}, 503) : response({ ok: true });
    });

    const result = await lookup.requestJson('https://dictionary.example.test', { timeoutMs: 100, retries: 1 });
    assert.equal(attempts, 2);
    assert.equal(result.ok, true);
});

test('provider request diagnostics include safe status and retry metadata', async context => {
    const logs = [];
    const originalInfo = console.info;
    let attempts = 0;
    setup(context, async () => {
        attempts += 1;
        return attempts === 1 ? response({}, 503) : response({ ok: true });
    });
    console.info = message => logs.push(message);

    try {
        const result = await lookup.requestJson('https://dictionary.example.test/private-path', {
            retries: 1,
            diagnostics: { word: 'present', provider: 'DictionaryAPI' }
        });
        assert.equal(result.ok, true);
    } finally {
        console.info = originalInfo;
    }

    const diagnostic = JSON.parse(logs[0].replace(/^\[Vocabulary lookup\] /, ''));
    assert.equal(diagnostic.event, 'upstream_request');
    assert.equal(diagnostic.word, 'present');
    assert.equal(diagnostic.provider, 'DictionaryAPI');
    assert.equal(diagnostic.httpStatus, 200);
    assert.deepEqual(diagnostic.statusHistory, [503, 200]);
    assert.equal(diagnostic.retryCount, 1);
    assert.equal(diagnostic.errorCode, 'http_503');
    assert.equal(logs.join(' ').includes('private-path'), false);
});

test('upstream diagnostics checks outbound IP and compares default and explicit headers', async context => {
    const requests = [];
    setup(context, async (url, options = {}) => {
        requests.push({ url: String(url), options });
        if (String(url) === 'https://api.ipify.org?format=json') {
            return new Response(JSON.stringify({ ip: '74.220.48.42' }), {
                status: 200,
                headers: { 'content-type': 'application/json', server: 'ipify' }
            });
        }
        if (!options.headers) {
            return new Response('default response', {
                status: 403,
                headers: {
                    'content-type': 'text/plain',
                    server: 'cloudflare',
                    'set-cookie': 'session=secret'
                }
            });
        }
        return new Response('custom response '.repeat(200), {
            status: 403,
            headers: { 'content-type': 'text/plain', server: 'cloudflare' }
        });
    });

    const result = await diagnosticsService.diagnoseDictionaryUpstream();

    assert.deepEqual(requests.map(request => request.url), [
        'https://api.ipify.org?format=json',
        'https://api.dictionaryapi.dev/api/v2/entries/en/make',
        'https://api.dictionaryapi.dev/api/v2/entries/en/make'
    ]);
    assert.equal(requests[1].options.headers, undefined);
    assert.deepEqual(requests[2].options.headers, {
        Accept: 'application/json',
        'User-Agent': 'IELTS-Vocabulary-App/1.0'
    });
    assert.equal(result.outboundIp, '74.220.48.42');
    assert.equal(result.outboundIpError, null);
    assert.equal(result.dictionaryDefaultHeaders.status, 403);
    assert.equal(result.dictionaryDefaultHeaders.headers.server, 'cloudflare');
    assert.equal(result.dictionaryDefaultHeaders.headers['set-cookie'], '[redacted]');
    assert.equal(result.dictionaryDefaultHeaders.body, 'default response');
    assert.equal(result.dictionaryCustomHeaders.status, 403);
    assert.equal(result.dictionaryCustomHeaders.body.length, 2000);
    assert.equal(result.dictionaryCustomHeaders.bodyTruncated, true);
    assert.equal(result.dictionaryCustomHeaders.durationMs >= 0, true);
    assert.equal(result.dictionaryCustomHeaders.networkError, null);
});

test('upstream diagnostics reports network errors without suppressing later probes', async context => {
    setup(context, async url => {
        if (String(url) === 'https://api.ipify.org?format=json') {
            throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
        }
        return new Response('dictionary response', { status: 200 });
    });

    const result = await diagnosticsService.diagnoseDictionaryUpstream();

    assert.equal(result.outboundIp, null);
    assert.equal(result.outboundIpError, 'ECONNRESET');
    assert.equal(result.ipify.status, null);
    assert.equal(result.ipify.networkError.code, 'ECONNRESET');
    assert.equal(result.dictionaryDefaultHeaders.status, 200);
    assert.equal(result.dictionaryCustomHeaders.status, 200);
});

test('parallel work respects its configured concurrency limit', async () => {
    let active = 0;
    let maxActive = 0;
    await lookup.mapWithConcurrency([1, 2, 3, 4, 5], 2, async value => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setTimeout(resolve, 2));
        active -= 1;
        return value;
    });
    assert.equal(maxActive, 2);
});
