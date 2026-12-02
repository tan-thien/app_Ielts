const lookup = require('./vocabulary.lookup');

const providers = {
    dictionaryapi: {
        name: 'DictionaryAPI',
        license: 'Provider license must be verified before redistribution',
        url: 'https://dictionaryapi.dev/'
    },
    wiktapi: {
        name: 'WiktApi',
        license: 'WiktApi and underlying content license terms must be verified before redistribution',
        url: 'https://api.wiktapi.dev/v1/en/word/'
    }
};

const lookupWord = async word => {
    const result = await lookup.lookupWord(word);
    const pronunciations = (result.PronunciationGroups || []).flatMap(group => group.Pronunciations);
    const provider = Object.values(providers).find(item => item.name === result.DictionaryProvider);
    if (!provider) {
        const error = new Error('Dictionary provider could not be determined');
        error.statusCode = 502;
        throw error;
    }
    const regionalValue = (region, selector) => {
        const values = [...new Set(pronunciations
            .filter(item => item.Region === region)
            .map(selector)
            .filter(Boolean))];
        return values.length === 1 ? values[0] : null;
    };
    const hasMeanings = result.Senses?.length > 0
        && result.Senses.every(sense => Boolean(sense.Meaning?.trim()));
    const hasTranslations = hasMeanings && result.Senses.every(sense =>
        Boolean((sense.VietnameseMeaning || sense.Translation)?.trim())
    );
    const hasPartOfSpeech = hasMeanings && result.Senses.every(sense => Boolean(sense.PartOfSpeech?.trim()));
    const hasPronunciation = pronunciations.some(item => Boolean(item.Text?.trim()));
    const hasPlayableAudio = pronunciations.some(item =>
        item.AudioStatus === 'available' && Boolean(item.ResolvedAudio)
    );
    return {
        ...result,
        Source: {
            Provider: provider.name,
            URL: provider.name === providers.wiktapi.name
                ? `${provider.url}${encodeURIComponent(result.Word)}`
                : provider.url,
            License: provider.license,
            Attribution: provider.name === providers.wiktapi.name
                ? 'WiktApi response; underlying source attribution and license require verification'
                : 'Content normalized by the IELTS Vocabulary system'
        },
        IPAUK: regionalValue('UK', item => item.Text),
        IPAUS: regionalValue('US', item => item.Text),
        AudioUK: regionalValue('UK', item => item.AudioStatus === 'available' ? item.ResolvedAudio : ''),
        AudioUS: regionalValue('US', item => item.AudioStatus === 'available' ? item.ResolvedAudio : ''),
        DictionaryStatus: hasMeanings && hasTranslations && hasPartOfSpeech && hasPronunciation && hasPlayableAudio
            ? 'verified'
            : 'partial'
    };
};

module.exports = {
    lookupWord,
    providers
};
