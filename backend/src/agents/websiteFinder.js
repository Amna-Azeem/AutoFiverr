/**
 * @file websiteFinder.js
 * Finds a company's OFFICIAL website when discovery did not get one (for example a company that was found on a
 * review article, like "Akute Health" on a product roundup site).
 *
 * How it decides a site is the company's own:
 *   1. It looks at web search results (and, as a second choice, a few guessed domains such as name.com).
 *   2. Directories, social pages, job sites and review sites are never accepted.
 *   3. The page must say the company's FULL name (title, headline, description, top of the page).
 *   4. The domain should look like the name (akutehealth.com for "Akute Health"). A page found only through a
 *      domain guess must also show the target place, so "akute.com" (a different company) is not accepted.
 *   5. Pages of another country, and "best of / reviews / alternatives" articles, are rejected.
 *
 * ENV: WEBSITE_FINDER_SEARCHES (default 2), WEBSITE_FINDER_MAX_FETCHES (default 6), WEBSITE_FINDER=off
 */

import * as cheerio from 'cheerio';
import { braveSearch, parseGeo } from './candidateDiscoveryAgent.js';
import { classifySource, nameMatchLevel, shortName, geoVerdict } from './webEvidenceAgent.js';
import { emitAgentLog } from '../utils/liveLog.js';

const FETCH_TIMEOUT_MS = 8000;
const MAX_FETCHES = Number(process.env.WEBSITE_FINDER_MAX_FETCHES) || 6;
const MAX_SEARCHES = Number(process.env.WEBSITE_FINDER_SEARCHES) || 2;
const GUESS_TLDS = ['com', 'io', 'co', 'ai'];
const SKIP_CHANNELS = new Set(['directory', 'social', 'linkedin', 'linkedin_post', 'jobs', 'employee_reviews', 'reviews', 'rating', 'listing']);
const GENERIC = new Set([
  'fitness', 'gym', 'gyms', 'center', 'centre', 'club', 'studio', 'health', 'wellness', 'sports', 'clinic', 'dental',
  'group', 'company', 'services', 'service', 'solutions', 'technologies', 'technology', 'tech', 'software', 'systems',
  'pvt', 'ltd', 'inc', 'llc', 'international', 'global', 'digital', 'labs', 'lab', 'ai',
]);
const ARTICLE_TITLE_RE = /\b(best|top\s*\d+|alternatives?|vs\.?|reviews?|review:|pricing|directory|list of|compared|comparison|roundup)\b/i;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/**
 * A person's own site ("I'm Wynter Jones, from Kingston...") is not a company, even when the name matches.
 * Many first-person words and almost no "we / our / us" at the top of the page give it away.
 */
export function looksLikePersonalSite(text) {
  const top = String(text || '').slice(0, 1800);
  const me = (top.match(/\b(?:I|I'm|I've|I'd|my|me|myself)\b/g) || []).length;
  const we = (top.match(/\b(?:we|our|us|we're)\b/gi) || []).length;
  return me >= 8 && we <= 2;
}

/**
 * Is this website the wrong company for this search? Used by discovery (before a company is accepted)
 * and by the website finder.
 * @returns {{reason:string, detail:string}|null}
 */
export function siteProblem({ text, host = '', location = '' }) {
  const place = geoVerdict(location, text, host);
  if (place.verdict === 'foreign') return { reason: 'geography_mismatch', detail: `site_is_in_another_country:${place.detail}` };
  if (looksLikePersonalSite(text)) return { reason: 'wrong_company', detail: 'personal_website' };
  return null;
}
const norm = (s) => clean(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function log(level, message, meta = {}) {
  try { emitAgentLog('Website Finder', level, message, meta); } catch { /* never break the pipeline */ }
}

function tokensOf(name) {
  return norm(shortName(name)).replace(/\b(?:and|the)\b/g, ' ').split(/\s+/).filter(Boolean);
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function hostLabel(host) {
  const p = String(host).split('.');
  if (p.length >= 3 && ['co', 'com', 'org', 'net', 'gov', 'edu'].includes(p[p.length - 2])) return p[p.length - 3];
  return p.length >= 2 ? p[p.length - 2] : p[0];
}

/** 3 = domain is the name, 2 = domain contains the distinctive words, 1 = contains one distinctive word, 0 = unrelated */
function hostScore(host, tokens) {
  const label = hostLabel(host).replace(/[^a-z0-9]/g, '');
  const all = tokens.join('');
  const distinctive = tokens.filter((t) => !GENERIC.has(t));
  const distJoined = distinctive.join('');
  if (label && label === all) return 3;
  if (distJoined && label === distJoined) return 3;
  if (distinctive.length && distinctive.every((t) => label.includes(t))) return 2;
  if (tokens.some((t) => t.length >= 4 && !GENERIC.has(t) && label.includes(t))) return 1;
  return 0;
}

/** "Akute" may be written "Akute Health" in the sources discovery saw: try both. */
function nameVariants(company) {
  const base = shortName(company.companyName);
  const out = new Set([base]);
  const src = (company.discoverySources || []).map((s) => `${s.title || ''} ${s.description || ''}`).join(' ');
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\b${esc}\\s+(?:Health|Labs?|Technologies|Technology|Software|Systems|Solutions|AI|Inc|Group|Studio|Digital)\\b`, 'gi');
  for (const m of src.match(re) || []) out.add(clean(m));
  return [...out].sort((a, b) => b.length - a.length).slice(0, 3);
}

async function fetchHome(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AutoFiverrBot/1.0)', Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const type = String(res.headers.get?.('content-type') || '');
    if (type && !/html/i.test(type)) return null;
    return { url: res.url || url, html: (await res.text()).slice(0, 400000) };
  } catch {
    return null;
  }
}

function identityOf(html) {
  const $ = cheerio.load(html);
  $('script, style, noscript').remove();
  const title = clean($('title').text());
  const site = clean($('meta[property="og:site_name"]').attr('content'));
  const h1 = $('h1').slice(0, 3).map((_, e) => clean($(e).text())).get().join(' ');
  const meta = clean($('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content'));
  const header = clean($('header, nav').first().text()).slice(0, 300);
  const body = clean($('body').text()).slice(0, 1500);
  return { title, site, text: `${title} ${site} ${h1} ${meta} ${header} ${body}` };
}

/**
 * @param {{company:{companyName:string, discoverySources?:any[]}, location?:string}} input
 * @returns {Promise<{website:string, via:'search'|'probe', matchedName:string}|null>}
 */
export async function findOfficialWebsite({ company, location = '' }) {
  if (process.env.WEBSITE_FINDER === 'off' || !company?.companyName) return null;

  const variants = nameVariants(company);
  const geo = parseGeo(location);
  const where = geo.queryLabel || '';
  const candidates = new Map(); // host -> { url, via }
  const ctx = { run: 0, limit: MAX_SEARCHES + 1 };

  // ---- 1) web search
  const queries = [...new Set(variants.flatMap((v) => [`"${v}" ${where} official website`.replace(/\s+/g, ' ').trim(), `"${v}" official site`]))].slice(0, MAX_SEARCHES);
  if (process.env.BRAVE_API_KEY) {
    for (const q of queries) {
      try {
        const results = await braveSearch(q, ctx, {});
        for (const hit of results) {
          const host = hostOf(hit.url);
          if (!host || candidates.has(host)) continue;
          const c = classifySource(hit.url, 'web');
          if (c.skip || SKIP_CHANNELS.has(c.channel)) continue;
          candidates.set(host, { url: `https://${host}`, via: 'search' });
        }
      } catch (error) {
        log('warn', `Website search failed for ${company.companyName}`, { error: String(error?.message || error).slice(0, 160) });
        break;
      }
    }
  }

  // ---- 2) guessed domains (second choice)
  const tlds = [...new Set([...GUESS_TLDS, ...(geo.tlds || [])])];
  for (const v of variants) {
    const tokens = tokensOf(v);
    const names = new Set([tokens.join(''), tokens.filter((t) => !GENERIC.has(t)).join('')].filter((n) => n.length >= 3));
    for (const n of names) for (const tld of tlds) {
      const host = `${n}.${tld}`;
      if (!candidates.has(host)) candidates.set(host, { url: `https://${host}`, via: 'probe' });
    }
  }

  // best first: search results before guesses, then the domain that looks most like the name
  const ordered = [...candidates.entries()]
    .map(([host, c]) => ({ host, ...c, score: Math.max(...variants.map((v) => hostScore(host, tokensOf(v)))) }))
    .sort((a, b) => Number(b.via === 'search') - Number(a.via === 'search') || b.score - a.score)
    .slice(0, MAX_FETCHES);

  // ---- 3) check each page
  for (const cand of ordered) {
    const page = await fetchHome(cand.url);
    if (!page) continue;
    const finalHost = hostOf(page.url);
    const identity = identityOf(page.html);

    const matched = variants.find((v) => nameMatchLevel(identity.text, v) === 'exact');
    if (!matched) continue;

    const score = Math.max(...variants.map((v) => hostScore(finalHost, tokensOf(v))));
    const place = geoVerdict(location, identity.text, finalHost);
    if (siteProblem({ text: identity.text, host: finalHost, location })) continue;
    if (ARTICLE_TITLE_RE.test(identity.title) && score < 2) continue;

    const distinctiveCount = tokensOf(matched).filter((t) => !GENERIC.has(t)).length;
    if (cand.via === 'search') {
      // the domain must look like the company name (an article about the company lives on someone else's domain)
      if (score < 1) continue;
    } else {
      // a guessed domain could belong to a different company with the same name: it must also show the place
      const placeShown = ['match', 'state', 'country', 'global'].includes(place.verdict);
      if (score < 2 || (!placeShown && distinctiveCount <= 1)) continue;
    }

    const origin = new URL(page.url).origin;
    log('success', `Official website found for ${company.companyName}: ${origin}`, { via: cand.via, matchedName: matched });
    return { website: origin, via: cand.via, matchedName: matched, identityText: identity.text };
  }

  log('info', `No official website could be confirmed for ${company.companyName}`, { tried: ordered.length, searches: ctx.run });
  return null;
}

export const __internals = { hostScore, nameVariants, tokensOf };

export default findOfficialWebsite;