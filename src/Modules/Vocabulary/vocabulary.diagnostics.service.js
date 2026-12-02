const { isIP } = require('node:net');

const IPIFY_URL = 'https://api.ipify.org?format=json';
const DICTIONARY_API_URL = 'https://api.dictionaryapi.dev/api/v2/entries/en/make';
const REQUEST_TIMEOUT_MS = 7000;
const MAX_RESPONSE_BODY_LENGTH = 2000;
const REDACTED_RESPONSE_HEADERS = new Set([
    'authorization',
    'proxy-authenticate',
    'set-cookie',
    'set-cookie2',
    'www-authenticate'
]);

const getResponseHeaders = response => Object.fromEntries(
    [...response.headers.entries()].map(([name, value]) => [
        name,
        REDACTED_RESPONSE_HEADERS.has(name.toLowerCase()) ? '[redacted]' : value
    ])
);

const requestDiagnostic = async (url, options = {}) => {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let status = null;
    let headers = {};

    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        status = response.status;
        headers = getResponseHeaders(response);
        const body = await response.text();
        const bodyCharacters = Array.from(body);
        return {
            status,
            headers,
            body: bodyCharacters.slice(0, MAX_RESPONSE_BODY_LENGTH).join(''),
            bodyTruncated: bodyCharacters.length > MAX_RESPONSE_BODY_LENGTH,
            durationMs: Date.now() - startedAt,
            networkError: null
        };
    } catch (error) {
        return {
            status,
            headers,
            body: '',
            bodyTruncated: false,
            durationMs: Date.now() - startedAt,
            networkError: {
                code: controller.signal.aborted
                    ? 'timeout'
                    : String(error?.cause?.code || error?.code || error?.name || 'network_error').slice(0, 100),
                message: String(error?.message || 'Request failed').slice(0, 500)
            }
        };
    } finally {
        clearTimeout(timer);
    }
};

const diagnoseDictionaryUpstream = async () => {
    const ipify = await requestDiagnostic(IPIFY_URL);
    let outboundIp = null;
    let outboundIpError = ipify.networkError?.code
        || (ipify.status !== null && (ipify.status < 200 || ipify.status >= 300) ? `http_${ipify.status}` : null);

    if (ipify.status >= 200 && ipify.status < 300 && ipify.body) {
        try {
            const result = JSON.parse(ipify.body);
            if (typeof result.ip === 'string' && isIP(result.ip)) {
                outboundIp = result.ip;
                outboundIpError = null;
            } else {
                outboundIpError = 'invalid_ip_response';
            }
        } catch {
            outboundIpError = 'invalid_json';
        }
    } else if (!outboundIpError) {
        outboundIpError = 'empty_response';
    }

    const [dictionaryDefaultHeaders, dictionaryCustomHeaders] = await Promise.all([
        requestDiagnostic(DICTIONARY_API_URL),
        requestDiagnostic(DICTIONARY_API_URL, {
            headers: {
                Accept: 'application/json',
                'User-Agent': 'IELTS-Vocabulary-App/1.0'
            }
        })
    ]);

    return {
        outboundIp,
        outboundIpError,
        ipify,
        dictionaryDefaultHeaders,
        dictionaryCustomHeaders
    };
};

module.exports = { diagnoseDictionaryUpstream };
