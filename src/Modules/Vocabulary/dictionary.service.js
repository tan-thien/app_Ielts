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
    const provider = result.DictionaryProvider === 'Wiktionary REST' ? providers.wiktionary : providers.dictionaryapi;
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
        DictionaryStatus: result.Senses?.some(sense => !sense.Meaning) ? 'partial' : 'verified'
    };
};

module.exports = {
    lookupWord,
    providers
};
