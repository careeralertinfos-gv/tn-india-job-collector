import { describe, expect, it } from 'vitest';

import {
    extractCareerJobLinks,
    extractJsonLdJobPostings,
    extractSuccessFactorsCsrfToken,
    hasPrecisePostingTimestamp,
    normalizeJsonLdJob,
    parseAtsCareerUrl,
    parseWorkdayPostedAt,
    parseWorkdaySite,
} from '../src/ats-utils.js';
import {
    buildBooleanRoleQuery,
    deduplicateAndPrioritizeJobs,
    getGreenhousePostedAt,
    isPostedWithinLast24Hours,
    normalizeLinkedInJob,
    normalizeNaukriJob,
    parsePostedAt,
    parseRelativePostedAt,
} from '../src/job-utils.js';

describe('job normalization and selection', () => {
    it('derives Workday tenant and site from a public career-site URL', () => {
        expect(parseWorkdaySite('https://example.wd5.myworkdayjobs.com/en-US/External')).toMatchObject({
            origin: 'https://example.wd5.myworkdayjobs.com',
            tenant: 'example',
            site: 'External',
        });
        expect(parseWorkdaySite('https://example.wd5.myworkdayjobs.com/en-US/External', 'tenant-override', 'SiteOverride'))
            .toMatchObject({ tenant: 'tenant-override', site: 'SiteOverride' });
        expect(parseWorkdaySite('http://127.0.0.1/en-US/External')).toBeNull();
    });

    it('accepts only HTTPS careers URLs hosted on the expected ATS domains', () => {
        expect(parseAtsCareerUrl('https://careers.wipro.com/search/', 'successFactors')).not.toBeNull();
        expect(parseAtsCareerUrl('https://careers.hcltech.com/go/India/9553955/', 'successFactors')).not.toBeNull();
        expect(parseAtsCareerUrl('https://jobs.example.taleo.net/careersection/jobs', 'taleo')).not.toBeNull();
        expect(parseAtsCareerUrl('https://example.com/careers', 'taleo')).toBeNull();
        expect(parseAtsCareerUrl('http://example.successfactors.com/career', 'successFactors')).toBeNull();
    });

    it('extracts and normalizes JobPosting JSON-LD from public career pages', () => {
        const html = `<script type="application/ld+json">${JSON.stringify({
            '@context': 'https://schema.org',
            '@type': 'JobPosting',
            title: 'Data Engineer',
            datePosted: '2026-11-28T10:00:00Z',
            url: 'https://jobs.example.taleo.net/job/123',
            identifier: { value: '123' },
            hiringOrganization: { name: 'Example Co' },
            jobLocation: { address: { addressLocality: 'Chennai', addressRegion: 'Tamil Nadu' } },
        })}</script>`;
        const { postings: [posting] } = extractJsonLdJobPostings(html);

        expect(normalizeJsonLdJob(posting, 'https://jobs.example.taleo.net/job/123', 'Example', 'taleo', 'taleo'))
            .toMatchObject({
                job_key: 'taleo:123',
                title: 'Data Engineer',
                company: 'Example Co',
                location: 'Chennai, Tamil Nadu',
                posted_at: '2026-11-28T10:00:00Z',
            });
        expect(extractJsonLdJobPostings('<script type="application/ld+json">{bad json}</script>'))
            .toMatchObject({ postings: [], malformedScripts: 1 });
    });

    it('extracts same-origin job links and interprets Workday relative posting dates', () => {
        const site = new URL('https://example.wd5.myworkdayjobs.com/en-US/External');
        expect(extractCareerJobLinks(
            '<a href="/job/123">Software Engineer</a><a href="https://other.example/job/1">Other job</a>',
            site,
        )).toEqual(['https://example.wd5.myworkdayjobs.com/job/123']);
        const now = Date.parse('2026-11-28T12:00:00Z');
        expect(parseWorkdayPostedAt('Posted Today', now)).toBe('2026-11-28T12:00:00.000Z');
        expect(parseWorkdayPostedAt('Posted 2 Days Ago', now)).toBe('2026-11-26T12:00:00.000Z');
    });

    it('requires an exact timestamp for strict 24-hour ATS filtering', () => {
        expect(hasPrecisePostingTimestamp('2026-11-28T10:00:00Z')).toBe(true);
        expect(hasPrecisePostingTimestamp('2026-11-28 10:00:00')).toBe(true);
        expect(hasPrecisePostingTimestamp('3/6/26')).toBe(false);
    });

    it('extracts SuccessFactors CSRF tokens from page markup and response headers', () => {
        expect(extractSuccessFactorsCsrfToken('var CSRFToken = "page-token";')).toBe('page-token');
        expect(extractSuccessFactorsCsrfToken('window.CSRFToken = \'window-token\';')).toBe('window-token');
        expect(extractSuccessFactorsCsrfToken('<meta name="csrf-token" content="meta-token">')).toBe('meta-token');
        expect(extractSuccessFactorsCsrfToken('no token in page', 'header-token')).toBe('header-token');
        expect(extractSuccessFactorsCsrfToken('no token in page')).toBeNull();
    });

    it('builds a Boolean OR query from non-empty role keywords', () => {
        expect(buildBooleanRoleQuery(['software engineer', '', 'data analyst'])).toBe(
            '"software engineer" OR "data analyst"',
        );
    });

    it('parses Naukri timestamps as India time and excludes date-only values', () => {
        expect(parsePostedAt('2026-11-07 13:23:19', '+05:30')).toBe('2026-11-07T07:53:19.000Z');
        expect(parsePostedAt('2026-11-07')).toBeNull();
    });

    it('keeps only timestamps within the previous 24 hours', () => {
        const now = Date.parse('2026-11-07T12:00:00.000Z');

        expect(isPostedWithinLast24Hours('2026-11-06T12:00:00.000Z', now)).toBe(true);
        expect(isPostedWithinLast24Hours('2026-11-06T11:59:59.999Z', now)).toBe(false);
        expect(isPostedWithinLast24Hours('2026-11-07T12:00:00.001Z', now)).toBe(false);
        expect(isPostedWithinLast24Hours('2026-11-07', now)).toBe(false);
    });

    it('reads Greenhouse first-published timestamps from the board API field', () => {
        expect(getGreenhousePostedAt({ first_published: '2026-11-07T10:00:00.000Z' })).toBe(
            '2026-11-07T10:00:00.000Z',
        );
        expect(getGreenhousePostedAt({ first_published_at: '2026-11-07T10:00:00.000Z' })).toBe(
            '2026-11-07T10:00:00.000Z',
        );
        expect(getGreenhousePostedAt({ created_at: '2026-11-07T10:00:00.000Z' })).toBe(
            '2026-11-07T10:00:00.000Z',
        );
    });

    it('uses LinkedIn relative posting time when its exact timestamp is unavailable', () => {
        const scrapedAt = '2026-11-07T12:00:00.000Z';

        expect(parseRelativePostedAt('2 hours ago', Date.parse(scrapedAt))).toBe('2026-11-07T10:00:00.000Z');
        expect(parseRelativePostedAt('1 day ago', Date.parse(scrapedAt))).toBe('2026-11-06T12:00:00.000Z');
        expect(parseRelativePostedAt('unknown', Date.parse(scrapedAt))).toBeNull();
        expect(
            normalizeLinkedInJob(
                { postedAt: '2026-11-07', postedAtRelative: '2 hours ago' },
                scrapedAt,
            ).posted_at,
        ).toBe('2026-11-07T10:00:00.000Z');
    });

    it('normalizes LinkedIn and Naukri job records into the shared output shape', () => {
        const linkedInJob = normalizeLinkedInJob({
            id: 'li-1',
            title: 'Engineer',
            companyName: 'Example',
            location: 'Chennai, Tamil Nadu, India',
            link: 'https://linkedin.example/job/1',
            postedAtTimestamp: Date.parse('2026-11-07T10:00:00.000Z'),
        });
        const naukriJob = normalizeNaukriJob({
            jobId: 'nk-1',
            title: 'Analyst',
            companyName: 'Example Co',
            location: 'Coimbatore, Tamil Nadu',
            jdURL: 'https://naukri.example/job/1',
            createdDate: '2026-11-07 15:30:00',
        });

        expect(linkedInJob).toMatchObject({
            job_key: 'linkedin:li-1',
            company: 'Example',
            posted_at: '2026-11-07T10:00:00.000Z',
            apply_url: 'https://linkedin.example/job/1',
        });
        expect(naukriJob).toMatchObject({
            job_key: 'naukri:nk-1',
            company: 'Example Co',
            posted_at: '2026-11-07T10:00:00.000Z',
            apply_url: 'https://naukri.example/job/1',
        });
    });

    it('builds a LinkedIn job URL from its numeric ID when the scraper omits a URL', () => {
        expect(normalizeLinkedInJob({ id: 'urn:li:jobPosting:12345' })).toMatchObject({
            job_key: 'linkedin:urn:li:jobPosting:12345',
            source_job_id: 'urn:li:jobPosting:12345',
            apply_url: 'https://www.linkedin.com/jobs/view/12345/',
            source_url: 'https://www.linkedin.com/jobs/view/12345/',
        });
    });

    it('uses alternate or relative Naukri posting dates', () => {
        const scrapedAt = '2026-11-07T12:00:00.000Z';

        expect(normalizeNaukriJob({ postedDate: '2026-11-07 15:30:00' }, scrapedAt).posted_at).toBe(
            '2026-11-07T10:00:00.000Z',
        );
        expect(normalizeNaukriJob({ createdDate: '2 hours ago' }, scrapedAt).posted_at).toBe(
            '2026-11-07T10:00:00.000Z',
        );
    });

    it('does not replace a missing LinkedIn URL when the job ID is not numeric', () => {
        expect(normalizeLinkedInJob({ id: 'not-a-numeric-id' }).apply_url).toBe('');
    });

    it('deduplicates equivalent roles and puts Tamil Nadu results first', () => {
        const jobs = [
            {
                title: 'Engineer',
                company: 'Example',
                location: 'Bengaluru, India',
                posted_at: '2026-11-07T11:00:00.000Z',
                description: 'Role details',
                source_type: 'Job board',
            },
            {
                title: 'Engineer',
                company: 'Example',
                location: 'Chennai, Tamil Nadu',
                posted_at: '2026-11-07T10:00:00.000Z',
                description: 'Employer details',
                source_type: 'Direct employer',
            },
            {
                title: 'Engineer',
                company: 'Example',
                location: 'Chennai, Tamil Nadu',
                posted_at: '2026-11-07T10:00:00.000Z',
                description: 'Duplicate portal listing',
                source_type: 'Job board',
            },
        ];

        const results = deduplicateAndPrioritizeJobs(jobs);

        expect(results).toHaveLength(2);
        expect(results[0].location).toContain('Chennai');
        expect(results[0].source_type).toBe('Direct employer');
    });
});
