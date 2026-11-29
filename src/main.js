import { Actor } from 'apify';
import { log } from 'apify';
import { setTimeout as delay } from 'node:timers/promises';
import {
    extractCareerJobLinks,
    extractJsonLdJobPostings,
    normalizeJsonLdJob,
    parseAtsCareerUrl,
    parseWorkdayPostedAt,
    parseWorkdaySite,
} from './ats-utils.js';
import {
    buildBooleanRoleQuery,
    deduplicateAndPrioritizeJobs,
    getGreenhousePostedAt,
    isPostedWithinLast24Hours,
    isTamilNaduLocation,
    normalizeLinkedInJob,
    normalizeNaukriJob,
} from './job-utils.js';

await Actor.init();

const DEFAULT_ROLE_KEYWORDS = [
    'software engineer',
    'software developer',
    'backend developer',
    'backend engineer',
    'frontend developer',
    'frontend engineer',
    'full stack developer',
    'full-stack developer',
    'java developer',
    'python developer',
    '.net developer',
    'mobile developer',
    'android developer',
    'ios developer',
    'qa automation',
    'devops',
    'cloud engineer',
    'it support',
    'application support',
    'data analyst',
    'bi analyst',
    'business intelligence',
    'bi developer',
    'data engineer',
    'analytics engineer',
    'data scientist',
    'machine learning engineer',
    'ai engineer',
    'generative ai',
    'mlops',
];

function cleanText(value = '') {
    return String(value ?? '')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function escapeHtml(value = '') {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function matchesAny(value, terms) {
    if (!terms.length) return true;

    const normalizedValue = String(value).toLowerCase();
    return terms.some((term) => normalizedValue.includes(String(term).toLowerCase()));
}

function createBloggerHtml(job) {
    const details = [
        ['Company', job.company],
        ['Location', job.location],
        ['Employment type', job.job_type],
        ['Experience level', job.experience_level],
        ['Department', job.department],
        ['Posted at', job.posted_at],
    ].filter(([, value]) => value);

    const detailHtml = details
        .map(([label, value]) => `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>`)
        .join('');

    const descriptionHtml = job.description
        ? `<h3>Job description</h3><p>${escapeHtml(job.description)}</p>`
        : '';

    return [
        `<h2>${escapeHtml(job.title)}</h2>`,
        detailHtml,
        descriptionHtml,
        `<p><a href="${escapeHtml(job.apply_url)}" rel="nofollow">Apply on the company careers page</a></p>`,
        `<p><small>Source: ${escapeHtml(job.source_name)}</small></p>`,
    ].join('\n');
}

function smartRecruitersDescription(jobDetails) {
    const sections = jobDetails.jobAd?.sections ?? {};

    return Object.values(sections)
        .map((section) => {
            if (typeof section === 'string') return section;
            if (section && typeof section === 'object') {
                return section.text ?? section.content ?? '';
            }
            return '';
        })
        .join(' ');
}

function isRelevantJob(title, location, targetLocations, keywords, collectAllLocations) {
    const matchesLocation = matchesAny(location, targetLocations);
    if (!collectAllLocations && !matchesLocation) {
        return false;
    }

    if (keywords.length && !matchesAny(title, keywords)) {
        return false;
    }

    return true;
}

function addAtsJobIfEligible(
    job,
    collectedJobs,
    postedAt,
    collectionStartedAt,
    { targetLocations, keywords, collectAllLocations },
) {
    if (!isRelevantJob(job.title, job.location, targetLocations, keywords, collectAllLocations)) return false;
    if (!isPostedWithinLast24Hours(postedAt, collectionStartedAt)) return false;
    job.posted_at = postedAt;
    job.source_updated_at = postedAt;
    collectedJobs.push(job);
    return true;
}

async function fetchAtsResponse(url, provider, options = {}) {
    let currentUrl = parseAtsCareerUrl(String(url), provider);
    if (!currentUrl) throw new Error(`Unsupported public ${provider} URL: ${url}`);

    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
        const response = await fetch(currentUrl, { ...options, redirect: 'manual' });
        if (response.status < 300 || response.status >= 400) return response;

        const location = response.headers.get('location');
        if (!location) return response;

        const redirectUrl = new URL(location, currentUrl);
        currentUrl = parseAtsCareerUrl(redirectUrl.href, provider);
        if (!currentUrl) {
            throw new Error(`${provider} career page redirected to an unsupported host.`);
        }
    }

    throw new Error(`${provider} career page exceeded the redirect limit.`);
}

async function collectStructuredAtsSite({
    provider,
    sourceName,
    company,
    careerSiteUrl,
    maxJobsPerBoard,
    targetLocations,
    keywords,
    collectAllLocations,
    collectionStartedAt,
}) {
    const siteUrl = parseAtsCareerUrl(careerSiteUrl, provider);
    if (!siteUrl) {
        log.warning(`${company}: invalid or unsupported ${provider} career URL; use the public ATS-hosted HTTPS URL.`);
        return [];
    }

    const response = await fetchAtsResponse(siteUrl, provider);
    if (!response.ok) {
        log.warning(`Could not load ${company} ${provider} career page: ${response.status} ${response.statusText}`);
        return [];
    }

    const html = await response.text();
    const entries = new Map();
    const listingData = extractJsonLdJobPostings(html);
    if (listingData.malformedScripts) {
        log.warning(`${company}: ignored ${listingData.malformedScripts} malformed JSON-LD script(s) on the ${provider} listing page.`);
    }
    for (const posting of listingData.postings) {
        const pageUrl = new URL(posting.url ?? siteUrl.href, siteUrl).href;
        entries.set(pageUrl, { posting, pageUrl });
    }

    const links = extractCareerJobLinks(html, siteUrl).slice(0, maxJobsPerBoard);
    for (const link of links) {
        if (entries.has(link)) continue;

        await delay(200);
        const jobResponse = await fetchAtsResponse(link, provider);
        if (!jobResponse.ok) {
            log.warning(`Could not load ${company} ${provider} job page: ${jobResponse.status} ${jobResponse.statusText}`);
            continue;
        }

        const jobHtml = await jobResponse.text();
        const jobData = extractJsonLdJobPostings(jobHtml);
        if (jobData.malformedScripts) {
            log.warning(`${company}: ignored ${jobData.malformedScripts} malformed JSON-LD script(s) on a ${provider} job page.`);
        }
        for (const posting of jobData.postings) {
            const pageUrl = new URL(posting.url ?? link, link).href;
            entries.set(pageUrl, { posting, pageUrl });
        }
    }

    if (!entries.size) {
        log.warning(
            `${company}: no public JobPosting structured data or linked job details found on the ${provider} career page.`,
        );
        return [];
    }

    const collectedJobs = [];
    let excludedByFilters = 0;
    let missingDates = 0;

    for (const { posting, pageUrl } of entries.values()) {
        const job = normalizeJsonLdJob(posting, pageUrl, company, sourceName, provider);
        if (!job.title) continue;

        const postedAt = posting.datePosted ?? null;
        if (!postedAt) {
            missingDates += 1;
            continue;
        }
        if (!addAtsJobIfEligible(
            job,
            collectedJobs,
            postedAt,
            collectionStartedAt,
            { targetLocations, keywords, collectAllLocations },
        )) {
            excludedByFilters += 1;
            continue;
        }
        if (collectedJobs.length >= maxJobsPerBoard) break;
    }

    log.info(
        `${company}: ${provider} loaded ${entries.size} structured postings and collected ${collectedJobs.length} (excluded ${excludedByFilters} by date/location/title filters, ${missingDates} without a posting date).`,
    );
    return collectedJobs;
}

async function runStoreActor(actorId, actorInput, maxItems, maxTotalChargeUsd, searchLabel) {
    log.info(
        `Starting ${actorId} (${searchLabel}) with a maximum of ${maxItems} results and $${maxTotalChargeUsd.toFixed(2)} in event charges.`,
    );
    const run = await Actor.call(actorId, actorInput, {
        maxItems,
        maxTotalChargeUsd,
        waitSecs: 300,
    });

    if (!run.id) {
        throw new Error(`${actorId} call did not return a run ID.`);
    }

    log.info(`${actorId} run ${run.id} returned with status ${run.status ?? 'unknown'}.`);

    let completedRun = run;
    if (completedRun.status === 'READY' || completedRun.status === 'RUNNING') {
        log.info(`Waiting for ${actorId} run ${run.id} to finish before reading its dataset.`);
        completedRun = await Actor.apifyClient.run(run.id).get({ waitForFinish: 300 });
    }

    if (!completedRun || completedRun.status !== 'SUCCEEDED') {
        throw new Error(
            `${actorId} run ${run.id} finished with status ${completedRun?.status ?? 'unknown'}; check its run log in Apify Console.`,
        );
    }

    if (!completedRun.defaultDatasetId) {
        throw new Error(`${actorId} run ${run.id} completed without a default dataset.`);
    }

    const dataset = await Actor.openDataset(completedRun.defaultDatasetId);
    const { items } = await dataset.getData({ limit: maxItems });
    log.info(`${actorId} returned ${items.length} jobs.`);
    return items;
}

try {
    const input = (await Actor.getInput()) ?? {};

    const greenhouseBoards = input.greenhouseBoards ?? [];
    const workdaySites = input.workdaySites ?? [];
    const successFactorsSites = input.successFactorsSites ?? [];
    const taleoSites = input.taleoSites ?? [];
    const smartRecruitersCompanies = input.smartRecruitersCompanies ?? [];
    const enableLinkedInJobs = input.enableLinkedInJobs !== false;
    const enableNaukriJobs = input.enableNaukriJobs !== false;
    const externalSearchKeyword = input.externalSearchKeyword?.trim() ?? '';
    const maxExternalJobsPerSearch = input.maxExternalJobsPerSearch ?? 10;
    const maxExternalChargePerSearchUsd = input.maxExternalChargePerSearchUsd ?? 0.1;
    const collectionStartedAt = Date.now();
    const targetLocations = input.targetLocations ?? [
        'Tamil Nadu',
        'Chennai',
    ];
    const keywords = input.keywords ?? DEFAULT_ROLE_KEYWORDS;
    const finalRoleKeywords = externalSearchKeyword
        ? [...new Set([...keywords, externalSearchKeyword])]
        : keywords;
    const maxJobsPerBoard = input.maxJobsPerBoard ?? 25;
    const collectAllLocations = input.collectAllLocations === true;

    if (
        !greenhouseBoards.length &&
        !workdaySites.length &&
        !successFactorsSites.length &&
        !taleoSites.length &&
        !smartRecruitersCompanies.length &&
        !enableLinkedInJobs &&
        !enableNaukriJobs
    ) {
        throw new Error('Enable LinkedIn or Naukri, or configure at least one supported ATS company site.');
    }

    const collectedJobs = [];

    for (const board of greenhouseBoards) {
        const token = board.token?.trim();
        const company = board.company?.trim() || token;

        if (!token) {
            log.warning('Skipping a Greenhouse board without a token.');
            continue;
        }

        const apiUrl = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs?content=true`;
        const response = await fetch(apiUrl);

        if (!response.ok) {
            log.warning(`Could not load ${company}: ${response.status} ${response.statusText}`);
            continue;
        }

        const data = await response.json();
        const jobs = Array.isArray(data.jobs) ? data.jobs : [];
        log.info(`${company}: loaded ${jobs.length} Greenhouse postings.`);
        let collectedForBoard = 0;
        let jobsWithoutPostingDate = 0;
        let jobsOutside24Hours = 0;
        let jobsOutsideLocation = 0;
        let jobsOutsideKeywords = 0;

        for (const sourceJob of jobs) {
            if (collectedForBoard >= maxJobsPerBoard) {
                break;
            }

            const title = cleanText(sourceJob.title);
            const location = cleanText(sourceJob.location?.name);

            if (!collectAllLocations && !matchesAny(location, targetLocations)) {
                jobsOutsideLocation += 1;
                continue;
            }

            if (keywords.length && !matchesAny(title, keywords)) {
                jobsOutsideKeywords += 1;
                continue;
            }

            const postedAt = getGreenhousePostedAt(sourceJob);
            if (!isPostedWithinLast24Hours(postedAt, collectionStartedAt)) {
                if (!postedAt) {
                    jobsWithoutPostingDate += 1;
                } else {
                    jobsOutside24Hours += 1;
                }
                continue;
            }

            const job = {
                job_key: `greenhouse:${token}:${sourceJob.id}`,
                title,
                company,
                location,
                remote_status: location.toLowerCase().includes('remote') ? 'Remote' : 'Not specified',
                job_type: null,
                experience_level: null,
                salary: null,
                department: cleanText(sourceJob.departments?.map((item) => item.name).join(', ')),
                description: cleanText(sourceJob.content),
                requirements: [],
                apply_url: sourceJob.absolute_url,
                source_url: sourceJob.absolute_url,
                source_name: `Greenhouse - ${company}`,
                source_type: 'Direct employer',
                source_job_id: String(sourceJob.id),
                source_updated_at: sourceJob.updated_at ?? null,
                posted_at: postedAt,
                scraped_at: new Date().toISOString(),
            };

            collectedJobs.push(job);
            collectedForBoard += 1;
        }

        if (jobsWithoutPostingDate) {
            log.warning(
                `Excluded ${jobsWithoutPostingDate} Greenhouse jobs from ${company} because the feed did not provide posting timestamps.`,
            );
        }

        log.info(
            `${company}: collected ${collectedForBoard} Greenhouse jobs (excluded ${jobsOutsideLocation} by location, ${jobsOutsideKeywords} by title keywords, ${jobsOutside24Hours} outside the last 24 hours, and ${jobsWithoutPostingDate} without a posting date).`,
        );
    }

    for (const source of smartRecruitersCompanies) {
        const identifier = source.identifier?.trim();
        const configuredCompany = source.company?.trim() || identifier;

        if (!identifier) {
            log.warning('Skipping a SmartRecruiters company without an identifier.');
            continue;
        }

        const pageSize = 100;
        let offset = 0;
        let collectedForCompany = 0;
        while (collectedForCompany < maxJobsPerBoard) {
            const listUrl = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(identifier)}/postings?limit=${pageSize}&offset=${offset}`;
            const listResponse = await fetch(listUrl);

            if (!listResponse.ok) {
                log.warning(`Could not load ${configuredCompany} postings at offset ${offset}: ${listResponse.status} ${listResponse.statusText}`);
                break;
            }

            const listData = await listResponse.json();
            const postings = Array.isArray(listData.content) ? listData.content : [];
            log.info(`${configuredCompany}: loaded ${postings.length} postings at offset ${offset} of ${listData.totalFound ?? 'unknown'}`);

            if (postings.length === 0) {
                break;
            }

            for (const posting of postings) {
                const postingId = posting.id ?? posting.postingId;
                const title = cleanText(posting.name ?? posting.title);
                const countryCode = cleanText(posting.location?.country);
                const country = countryCode.toLowerCase() === 'in' ? 'India' : countryCode;

                const location = cleanText([
                    posting.location?.city,
                    posting.location?.region,
                    country,
                ].filter(Boolean).join(', '));
                if (!postingId || !isRelevantJob(title, location, targetLocations, keywords, collectAllLocations)) {
                    continue;
                }
                if (posting.releasedDate && !isPostedWithinLast24Hours(posting.releasedDate, collectionStartedAt)) {
                    continue;
                }

                let details = {};

                try {
                    const detailsUrl = `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(identifier)}/postings/${encodeURIComponent(postingId)}`;
                    const detailsResponse = await fetch(detailsUrl);

                    if (detailsResponse.ok) {
                        details = await detailsResponse.json();
                    } else {
                        log.warning(`Could not load details for ${configuredCompany} job ${postingId}.`);
                    }
                } catch (error) {
                    log.warning(`Could not load details for ${configuredCompany} job ${postingId}: ${error.message}`);
                }

                const postedAt = posting.releasedDate ?? details.releasedDate ?? null;
                if (!isPostedWithinLast24Hours(postedAt, collectionStartedAt)) {
                    continue;
                }

                const company = cleanText(posting.company?.name ?? configuredCompany);
                const job = {
                    job_key: `smartrecruiters:${identifier}:${postingId}`,
                    title,
                    company,
                    location,
                    remote_status: location.toLowerCase().includes('remote') ? 'Remote' : 'Not specified',
                    job_type: cleanText(posting.typeOfEmployment?.label ?? details.typeOfEmployment?.label),
                    experience_level: cleanText(posting.experienceLevel?.label ?? details.experienceLevel?.label),
                    salary: null,
                    department: cleanText(posting.department?.label ?? details.department?.label),
                    description: cleanText(smartRecruitersDescription(details)),
                    requirements: [],
                    apply_url: `https://jobs.smartrecruiters.com/${encodeURIComponent(identifier)}/${encodeURIComponent(postingId)}`,
                    source_url: `https://jobs.smartrecruiters.com/${encodeURIComponent(identifier)}/${encodeURIComponent(postingId)}`,
                    source_name: `SmartRecruiters - ${company}`,
                    source_type: 'Direct employer',
                    source_job_id: String(postingId),
                    source_updated_at: postedAt,
                    posted_at: postedAt,
                    scraped_at: new Date().toISOString(),
                };

                collectedJobs.push(job);
                collectedForCompany += 1;

                if (collectedForCompany >= maxJobsPerBoard) {
                    break;
                }
            }

            offset += postings.length;
            if (postings.length < pageSize || offset >= (listData.totalFound ?? Infinity)) {
                break;
            }
        }
    }

    for (const site of workdaySites) {
        const company = site.company?.trim() || site.tenant?.trim() || 'Workday company';
        const parsedSite = parseWorkdaySite(site.siteUrl, site.tenant ?? '', site.site ?? '');
        if (!parsedSite) {
            log.warning(`${company}: invalid Workday site; enter its public site URL and optional tenant/site overrides.`);
            continue;
        }

        let offset = 0;
        let collectedForSite = 0;
        let scannedForSite = 0;
        const maxScannedPerSite = maxJobsPerBoard * 10;
        while (collectedForSite < maxJobsPerBoard && scannedForSite < maxScannedPerSite) {
            const pageLimit = Math.min(20, maxJobsPerBoard - collectedForSite);
            await delay(200);
            const response = await fetchAtsResponse(
                `${parsedSite.origin}/wday/cxs/${encodeURIComponent(parsedSite.tenant)}/${encodeURIComponent(parsedSite.site)}/jobs`,
                'workday',
                {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ appliedFacets: {}, limit: pageLimit, offset, searchText: '' }),
                },
            );

            if (!response.ok) {
                log.warning(`Could not load ${company} Workday postings: ${response.status} ${response.statusText}`);
                break;
            }

            const data = await response.json();
            const postings = Array.isArray(data.jobPostings) ? data.jobPostings : [];
            log.info(`${company}: Workday loaded ${postings.length} postings at offset ${offset}.`);
            if (!postings.length) break;
            scannedForSite += postings.length;

            for (const posting of postings) {
                const title = cleanText(posting.title);
                const location = cleanText(posting.locationsText ?? posting.location ?? '');
                if (!isRelevantJob(title, location, targetLocations, keywords, collectAllLocations)) continue;

                const postedAt = parseWorkdayPostedAt(posting.postedOn, collectionStartedAt);
                if (!isPostedWithinLast24Hours(postedAt, collectionStartedAt)) continue;

                const jobUrl = new URL(posting.externalPath ?? '', parsedSite.siteUrl).href;
                collectedJobs.push({
                    job_key: `workday:${parsedSite.tenant}:${posting.jobPostingId ?? posting.id ?? jobUrl}`,
                    title,
                    company,
                    location,
                    remote_status: /remote|hybrid/i.test(`${location} ${posting.title}`) ? 'Remote or hybrid' : 'Not specified',
                    job_type: cleanText(posting.bulletFields?.find((field) => /full.time|part.time|contract/i.test(field)) ?? ''),
                    experience_level: null,
                    salary: null,
                    department: cleanText(posting.bulletFields?.join(', ') ?? ''),
                    description: cleanText(posting.jobDescription ?? ''),
                    requirements: [],
                    apply_url: jobUrl,
                    source_url: jobUrl,
                    source_name: `Workday - ${company}`,
                    source_type: 'Direct employer',
                    source_job_id: String(posting.jobPostingId ?? posting.id ?? ''),
                    source_updated_at: postedAt,
                    posted_at: postedAt,
                    scraped_at: new Date().toISOString(),
                });
                collectedForSite += 1;
                if (collectedForSite >= maxJobsPerBoard) break;
            }

            offset += postings.length;
            if (postings.length < pageLimit || offset >= (data.total ?? Infinity)) break;
        }
        log.info(
            `${company}: collected ${collectedForSite} Workday jobs from ${scannedForSite} scanned postings matching the configured filters.`,
        );
    }

    for (const [provider, sites, sourceName] of [
        ['successFactors', successFactorsSites, 'SAP SuccessFactors'],
        ['taleo', taleoSites, 'Oracle Taleo'],
    ]) {
        for (const site of sites) {
            const company = site.company?.trim() || sourceName;
            const jobs = await collectStructuredAtsSite({
                provider,
                sourceName,
                company,
                careerSiteUrl: site.careerSiteUrl,
                maxJobsPerBoard,
                targetLocations,
                keywords,
                collectAllLocations,
                collectionStartedAt,
            });
            collectedJobs.push(...jobs);
        }
    }

    const roleSearchQuery = externalSearchKeyword || buildBooleanRoleQuery(keywords);
    const externalSearches = [];

    if (enableLinkedInJobs) {
        const linkedinInput = {
            keywords: roleSearchQuery || undefined,
            location: 'Chennai, Tamil Nadu, India',
            datePosted: 'past24Hours',
            autoConvertToAiSearch: true,
            scrapeCompany: false,
            limitPerSource: maxExternalJobsPerSearch,
            splitByLocation: false,
        };
        externalSearches.push({
            label: 'LinkedIn - Chennai, Tamil Nadu',
            actorId: 'curious_coder/linkedin-jobs-scraper',
            input: linkedinInput,
            normalize: normalizeLinkedInJob,
        });
    }

    if (enableNaukriJobs) {
        const naukriInput = {
            jobBoard: 'naukri',
            maxJobs: Math.max(50, maxExternalJobsPerSearch),
            keyword: roleSearchQuery || undefined,
            freshness: '1',
            sortBy: 'date',
            cities: ['183'],
            fetchDetails: false,
        };
        externalSearches.push({
            label: 'Naukri - Chennai, Tamil Nadu',
            actorId: 'muhammetakkurtt/naukri-job-scraper',
            input: naukriInput,
            normalize: normalizeNaukriJob,
        });
    }

    const externalResults = await Promise.allSettled(
        externalSearches.map(async ({ actorId, input: actorInput, label, normalize }) => {
            const sourceJobs = await runStoreActor(
                actorId,
                actorInput,
                maxExternalJobsPerSearch,
                maxExternalChargePerSearchUsd,
                label,
            );
            log.info(`${label} returned ${sourceJobs.length} raw jobs.`);
            return sourceJobs.map((job) => normalize(job));
        }),
    );

    for (const [index, result] of externalResults.entries()) {
        if (result.status === 'fulfilled') {
            collectedJobs.push(...result.value);
        } else {
            log.error(
                `${externalSearches[index].label} failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
            );
        }
    }

    const recentJobs = collectedJobs.filter((job) =>
        isPostedWithinLast24Hours(job.posted_at, collectionStartedAt),
    );
    const locationMatchedJobs = recentJobs.filter((job) =>
        isRelevantJob(job.title, job.location, targetLocations, [], collectAllLocations),
    );
    const relevantJobs = locationMatchedJobs.filter((job) => matchesAny(job.title, finalRoleKeywords));
    const prioritizedJobs = deduplicateAndPrioritizeJobs(relevantJobs);

    for (const job of prioritizedJobs) {
        job.blogger_html = createBloggerHtml(job);
        await Actor.pushData(job);
    }

    const missingPostingDates = collectedJobs.filter((job) => !job.posted_at).length;
    const tamilNaduJobs = prioritizedJobs.filter((job) => isTamilNaduLocation(job.location)).length;
    const withoutRecentPostDate = collectedJobs.length - recentJobs.length;
    const outsideTargetLocations = recentJobs.length - locationMatchedJobs.length;
    const outsideRoleKeywords = locationMatchedJobs.length - relevantJobs.length;
    if (missingPostingDates) {
        log.warning(`Excluded ${missingPostingDates} jobs without a reliable posting timestamp from the 24-hour results.`);
    }
    if (externalSearches.length && externalResults.some((result) => result.status === 'rejected')) {
        log.warning('One or more external searches failed; check the error logs above for the affected portal and child run.');
    }
    if (collectedJobs.length) {
        log.warning(
            `Job filter summary: ${collectedJobs.length} collected; ${withoutRecentPostDate} outside the 24-hour window or missing a usable date; ${outsideTargetLocations} outside target locations; ${outsideRoleKeywords} outside role keywords; ${prioritizedJobs.length} unique jobs kept.`,
        );
    } else if (!collectedJobs.length) {
        log.warning('No jobs matched the configured sources and filters. Check ATS inputs, source logs, location, title keywords, and posting dates.');
    }
    log.info(
        `Collected ${prioritizedJobs.length} unique jobs posted in the last 24 hours (${tamilNaduJobs} Tamil Nadu, ${prioritizedJobs.length - tamilNaduJobs} other India locations); Tamil Nadu jobs are listed first.`,
    );
} finally {
    await Actor.exit();
}
