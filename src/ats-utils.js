const ATS_HOSTS = {
    workday: ['myworkdayjobs.com'],
    successFactors: [
        'successfactors.com',
        'successfactors.eu',
        'jobs2web.com',
        'careers.wipro.com',
        'careers.hcltech.com',
    ],
    taleo: ['taleo.net', 'oraclecloud.com'],
};

function isHostAllowed(hostname, provider) {
    return (ATS_HOSTS[provider] ?? []).some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

export function parseAtsCareerUrl(value, provider) {
    let url;
    try {
        url = new URL(value);
    } catch {
        return null;
    }

    if (url.protocol !== 'https:' || url.username || url.password || !isHostAllowed(url.hostname, provider)) {
        return null;
    }

    return url;
}

export function parseWorkdaySite(siteUrl, tenantOverride = '', siteOverride = '') {
    const url = parseAtsCareerUrl(siteUrl, 'workday');
    if (!url) return null;

    const hostTenant = url.hostname.match(/^([^.]+)\.wd\d+\.myworkdayjobs\.com$/i)?.[1];
    const pathParts = url.pathname.split('/').filter(Boolean);
    const site = siteOverride.trim() || pathParts.at(-1);
    const tenant = tenantOverride.trim() || hostTenant;

    if (!tenant || !site) return null;
    return { origin: url.origin, tenant, site, siteUrl: url };
}

function collectJobPostingNodes(value, output) {
    if (Array.isArray(value)) {
        for (const item of value) collectJobPostingNodes(item, output);
        return;
    }
    if (!value || typeof value !== 'object') return;

    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (types.includes('JobPosting')) output.push(value);

    if (value['@graph']) collectJobPostingNodes(value['@graph'], output);
    if (value.mainEntity) collectJobPostingNodes(value.mainEntity, output);
    if (value.itemListElement) collectJobPostingNodes(value.itemListElement, output);
    if (value.item) collectJobPostingNodes(value.item, output);
}

export function extractJsonLdJobPostings(html) {
    const postings = [];
    let malformedScripts = 0;
    const scripts = html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi);

    for (const [, rawJson] of scripts) {
        try {
            collectJobPostingNodes(JSON.parse(rawJson.trim()), postings);
        } catch {
            malformedScripts += 1;
        }
    }

    return { postings, malformedScripts };
}

export function extractCareerJobLinks(html, baseUrl) {
    const links = new Set();
    const anchors = html.matchAll(/<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi);

    for (const match of anchors) {
        const href = match[1] ?? match[2] ?? match[3];
        const label = match[4].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        if (!href || !/(job|position|requisition|posting|opening)/i.test(`${href} ${label}`)) continue;

        try {
            const url = new URL(href, baseUrl);
            if (url.protocol === 'https:' && url.origin === baseUrl.origin && url.href !== baseUrl.href) {
                links.add(url.href);
            }
        } catch {
            continue;
        }
    }

    return [...links];
}

export function hasPrecisePostingTimestamp(value) {
    return (typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' && /T\d{2}:\d{2}| \d{2}:\d{2}/.test(value));
}

export function extractSuccessFactorsCsrfToken(html, headerToken = '') {
    if (headerToken.trim()) return headerToken.trim();

    const patterns = [
        /\b(?:var|let|const)\s+CSRFToken\s*=\s*["']([^"']+)["']/i,
        /\bwindow\.CSRFToken\s*=\s*["']([^"']+)["']/i,
        /["']x-csrf-token["']\s*:\s*["']([^"']+)["']/i,
        /<meta\b[^>]*name\s*=\s*["']csrf-token["'][^>]*content\s*=\s*["']([^"']+)["']/i,
    ];

    for (const pattern of patterns) {
        const token = html.match(pattern)?.[1];
        if (token) return token;
    }

    return null;
}

function getStructuredLocation(jobLocation) {
    const locations = Array.isArray(jobLocation) ? jobLocation : [jobLocation];
    return locations
        .map((item) => {
            const address = item?.address ?? item;
            return [
                address?.addressLocality,
                address?.addressRegion,
                address?.addressCountry?.name ?? address?.addressCountry,
            ].filter(Boolean).join(', ');
        })
        .filter(Boolean)
        .join('; ');
}

export function normalizeJsonLdJob(posting, pageUrl, company, sourceName, sourceType) {
    const identifier = posting.identifier;
    const id = typeof identifier === 'string' || typeof identifier === 'number'
        ? identifier
        : identifier?.value ?? posting.url ?? pageUrl;
    const location = getStructuredLocation(posting.jobLocation);
    let applyUrl = pageUrl;
    try {
        const candidateUrl = new URL(posting.url ?? pageUrl, pageUrl);
        if (candidateUrl.protocol === 'https:') applyUrl = candidateUrl.href;
    } catch {
        applyUrl = pageUrl;
    }

    return {
        job_key: `${sourceType}:${id}`,
        title: String(posting.title ?? posting.name ?? '').replace(/<[^>]*>/g, ' ').trim(),
        company: posting.hiringOrganization?.name ?? company,
        location,
        remote_status: posting.jobLocationType === 'TELECOMMUTE' ? 'Remote' : 'Not specified',
        job_type: Array.isArray(posting.employmentType)
            ? posting.employmentType.join(', ')
            : posting.employmentType ?? null,
        experience_level: null,
        salary: null,
        department: posting.industry ?? null,
        description: String(posting.description ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
        requirements: [],
        apply_url: applyUrl,
        source_url: pageUrl,
        source_name: `${sourceName} - ${company}`,
        source_type: 'Direct employer',
        source_job_id: String(id),
        source_updated_at: posting.datePosted ?? null,
        posted_at: posting.datePosted ?? null,
        scraped_at: new Date().toISOString(),
    };
}

export function parseWorkdayPostedAt(value, now = Date.now()) {
    if (typeof value !== 'string') return value ?? null;

    const normalized = value.trim().toLowerCase().replace(/^posted\s+/, '');
    if (normalized === 'today') return new Date(now).toISOString();
    if (normalized === 'yesterday') return new Date(now - 24 * 60 * 60 * 1000).toISOString();

    const match = normalized.match(/^(\d+)\+?\s+days?\s+ago$/);
    if (match) return new Date(now - Number(match[1]) * 24 * 60 * 60 * 1000).toISOString();

    return value;
}
