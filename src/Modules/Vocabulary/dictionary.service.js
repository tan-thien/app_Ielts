const lookup = require('./vocabulary.lookup');

const providers = {
    dictionaryapi: {
        name: 'DictionaryAPI',
        license: 'Provider license must be verified before redistribution',
        url: 'https://dictionaryapi.dev/'
    },
    wiktionary: {
        name: 'Wiktionary REST',
        license: 'CC BY-SA 3.0 (Wiktionary; verify content-by-content attribution requirements)',
        url: 'https://en.wiktionary.org/'
    }
};

const lookupWord = async word => {
    const result = await lookup.lookupWord(word);
    const pronunciations = (result.PronunciationGroups || []).flatMap(group => group.Pronunciations);
    const ukPronunciation = pronunciations.find(item => item.Region === 'UK');
    const usPronunciation = pronunciations.find(item => item.Region === 'US');
    const provider = Object.values(providers).find(item => item.name === result.DictionaryProvider);
    if (!provider) {
        const error = new Error('Dictionary provider could not be determined');
        error.statusCode = 502;
        throw error;
    }
    const hasMeanings = result.Senses?.length > 0
        && result.Senses.every(sense => Boolean(sense.Meaning?.trim()));
    const hasTranslations = hasMeanings && result.Senses.every(sense => Boolean(sense.Translation?.trim()));
    const hasPronunciation = pronunciations.some(item => Boolean(item.Text?.trim()));
    const hasPlayableAudio = pronunciations.some(item =>
        item.AudioStatus === 'available' && Boolean(item.ResolvedAudio)
    );
    return {
        ...result,
        Source: {
            Provider: provider.name,
            URL: provider.url,
            License: provider.license,
            Attribution: 'Content normalized by the IELTS Vocabulary system'
        },
        IPAUK: ukPronunciation?.Text || result.Pronunciation || '',
        IPAUS: usPronunciation?.Text || result.Pronunciation || '',
        AudioUK: ukPronunciation?.Audio || '',
        AudioUS: usPronunciation?.Audio || '',
        DictionaryStatus: hasMeanings && hasTranslations && hasPronunciation && hasPlayableAudio
            ? 'verified'
            : 'partial'
    };
};

module.exports = {
    lookupWord,
    providers
};
