/**
 * @file webEvidenceAgent.js
 * Finds evidence about a company OUTSIDE its own website: news, LinkedIn, reviews, job posts, social pages.
 * It uses Brave web search, so it works for companies with no website at all.
 * Sources are classified (news, job posting, LinkedIn post, reviews, directory ...) and ranked by strength.
 * Employee reviews (Glassdoor, Indeed company reviews) are never used.
 *
 * Every evidence item carries:
 *   - the exact text Brave returned (a quote that really exists in the search result)
 *   - the URL it came from and the channel (news / linkedin / reviews / jobs / social / listing)
 *   - optionally a one-sentence "problem" that an LLM drew from that quote (never invented: the quote is checked)
 *
 * IDENTITY RULES (why wrong-company / wrong-country evidence no longer gets through):
 *   1. NAME: the snippet must contain the company's full name as a phrase ("Element Fitness"), not just
 *      its words scattered around ("ELEMENT Health Fitness Performance", "Element Biosciences").
 *   2. PLACE: a snippet about another country or another city of the same country is rejected
 *      ("Dublin, Ireland" for a Karachi gym). A name made of one distinctive word ("Element", "AA", "CORE")
 *      must also show the target city in the snippet, because such names are shared by many businesses.
 *   3. AGE: news, jobs, reviews and posts older than WEB_EVIDENCE_MAX_AGE_MONTHS (default 18; jobs 9) are dropped.
 *
 * MORE EVIDENCE: a first round of 5 searches; if fewer than 4 usable results survive the rules above, a second
 * round of up to 3 more searches runs. At least WEB_EVIDENCE_MIN_ITEMS (default 3) identity-checked items are
 * kept when they exist, up to WEB_EVIDENCE_MAX_ITEMS (default 5).
 *
 * verifyWebEvidence() re-checks an item later (Agent 5): name + place match, plus a live page fetch when the site allows it.
 *
 * ENV:
 *   BRAVE_API_KEY                   required (without it the module returns only listing evidence)
 *   WEB_EVIDENCE_SEARCHES           first-round searches per company, default 5 (1-5)
 *   WEB_EVIDENCE_EXTRA_SEARCHES     second-round searches when results are thin, default 3 (0-3)
 *   WEB_EVIDENCE_MAX_ITEMS          evidence items kept per company, default 5
 *   WEB_EVIDENCE_MIN_ITEMS          items to aim for, default 3
 *   WEB_EVIDENCE_MAX_AGE_MONTHS     default 18
 *   WEB_EVIDENCE_LLM                "false" turns the LLM relevance judgement off (keyword fallback is always available)
 */

import * as cheerio from 'cheerio';
import { braveSearch, parseGeo } from './candidateDiscoveryAgent.js';
import { callGeminiJson, llmAvailable } from './Llmclient.js';
import { emitAgentLog } from '../utils/liveLog.js';

const AGENT = 'WebEvidence';
const LABEL = 'Web Evidence';
const MAX_ITEMS = Number(process.env.WEB_EVIDENCE_MAX_ITEMS) || 5;
const MIN_ITEMS = Number(process.env.WEB_EVIDENCE_MIN_ITEMS) || 3;
const MAX_AGE_MONTHS = Number(process.env.WEB_EVIDENCE_MAX_AGE_MONTHS) || 18;
const JOB_MAX_AGE_MONTHS = Math.min(9, MAX_AGE_MONTHS);
const MAX_PER_HOST = 2;
const THIN_POOL = MIN_ITEMS + 1; // fewer usable results than this triggers the second search round
const VERIFY_FETCH_TIMEOUT_MS = 7000;

const LEGAL_SUFFIX_RE = /[,\s]+(?:ltd|limited|pvt|private|inc|incorporated|llc|llp|corp|corporation|co|company|plc|gmbh|pte|bv|sa|ag|smc)\.?$/i;
const STOP = new Set(['the', 'and', 'for', 'with', 'our', 'your', 'that', 'this', 'from', 'their', 'services', 'service', 'company', 'business', 'clients', 'help', 'helps', 'provide', 'provides', 'offer', 'offers', 'solutions', 'solution', 'customers', 'including', 'also', 'more', 'every', 'using', 'based', 'across', 'within']);
const TRIGGER_RE = /\b(hiring|recruiting|we(?:'|’)re looking|job opening|launch(?:es|ed)?|expan(?:d|ds|ded|sion)|grow(?:s|ing|th)?|new (?:office|branch|store|location|product|service)|open(?:s|ed|ing)|funding|raised|partnership|announce[sd]?|award|complain\w*|slow|delay\w*|manual|outdated|poor|unresponsive|waiting|issue|problem)\b/i;

const log = (level, message, meta = {}) => {
  const line = JSON.stringify({ ts: new Date().toISOString(), agent: AGENT, level, message, ...meta });
  (level === 'error' ? console.error : console.log)(line);
  try { emitAgentLog(LABEL, level, message, meta); } catch { /* logging never breaks the pipeline */ }
};

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const norm = (s) => clean(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// name comparison: "&" / "and" / "the" never decide a match
const nName = (s) => norm(s).replace(/\b(?:and|the)\b/g, ' ').replace(/\s+/g, ' ').trim();

export function shortName(name) {
  let t = clean(name);
  for (let i = 0; i < 3; i += 1) {
    const next = t.replace(LEGAL_SUFFIX_RE, '').trim();
    if (next === t) break;
    t = next;
  }
  return t || clean(name);
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

/* ------------------------------------------------------------------ name identity */

// Words that name a KIND of business, not one business. A name made only of these (plus one short brand word)
// is shared by many companies, so it needs the target city next to it.
const GENERIC_NAME_WORDS = new Set([
  'fitness', 'gym', 'gyms', 'center', 'centre', 'centers', 'centres', 'club', 'clubs', 'studio', 'studios',
  'health', 'wellness', 'sports', 'sport', 'academy', 'clinic', 'clinics', 'dental', 'salon', 'spa', 'restaurant',
  'cafe', 'hotel', 'group', 'company', 'services', 'service', 'solutions', 'technologies', 'technology', 'tech',
  'software', 'systems', 'pvt', 'ltd', 'international', 'global', 'pakistan', 'karachi', 'lahore', 'islamabad',
]);
const TRAILING_GENERIC = new Set(['center', 'centre', 'centers', 'centres', 'club', 'pvt', 'ltd', 'group']);

function nameParts(companyName) {
  const full = nName(shortName(companyName));
  const tokens = full.split(' ').filter(Boolean);
  const core = tokens.slice();
  while (core.length > 1 && TRAILING_GENERIC.has(core[core.length - 1])) core.pop();
  return {
    full,
    core: core.join(' '),
    joined: tokens.join(''),
    distinctive: tokens.filter((t) => !GENERIC_NAME_WORDS.has(t)),
  };
}

/**
 * 'exact' when the text contains the company's full name as a phrase (or its name without a trailing
 * "Center/Club/Ltd", or the name written as one word like "aafitness"). Otherwise 'none'.
 * Scattered words never count: that is how "ELEMENT Health Fitness Performance" (Dublin) and
 * "Element Biosciences" matched "Element Fitness", and an ABC Fitness press page matched "AA Fitness Center".
 */
export function nameMatchLevel(text, companyName) {
  const p = nameParts(companyName);
  if (!p.full) return 'none';
  const hay = ` ${nName(text)} `;
  if (hay.includes(` ${p.full} `)) return 'exact';
  if (p.core && p.core !== p.full && p.core.length >= 4 && hay.includes(` ${p.core} `)) return 'exact';
  if (p.joined.length >= 6 && hay.includes(` ${p.joined} `)) return 'exact';
  return 'none';
}

/** True when the text clearly talks about this company (its full name appears as a phrase). */
export function mentionsCompany(text, companyName) {
  return nameMatchLevel(text, companyName) !== 'none';
}

/* ------------------------------------------------------------------ place identity */

const COUNTRY_DATA = {
  pakistan: { tld: 'pk', names: ['pakistan'], places: ['karachi', 'lahore', 'islamabad', 'rawalpindi', 'faisalabad', 'peshawar', 'multan', 'quetta', 'sialkot', 'gujranwala', 'sindh', 'khyber pakhtunkhwa'] },
  india: { tld: 'in', names: ['india'], places: ['mumbai', 'delhi', 'new delhi', 'bangalore', 'bengaluru', 'chennai', 'kolkata', 'pune', 'ahmedabad', 'jaipur', 'telangana', 'maharashtra', 'gujarat', 'kerala'] },
  'united arab emirates': { tld: 'ae', names: ['uae', 'united arab emirates'], places: ['dubai', 'abu dhabi', 'sharjah', 'ajman'] },
  'united kingdom': { tld: 'uk', names: ['united kingdom', 'uk', 'england', 'scotland', 'wales'], places: ['london', 'manchester', 'birmingham', 'glasgow', 'liverpool', 'leeds'] },
  ireland: { tld: 'ie', names: ['ireland'], places: ['dublin', 'cork', 'galway', 'limerick'] },
  'united states': { tld: 'us', names: ['united states', 'usa', 'u s', 'america'], places: ['new york', 'los angeles', 'chicago', 'houston', 'california', 'texas', 'florida', 'tampa', 'miami', 'atlanta', 'boston', 'seattle', 'san francisco', 'austin', 'dallas', 'denver', 'san antonio', 'fort worth', 'el paso', 'plano', 'san jose', 'san diego', 'phoenix', 'philadelphia', 'portland', 'nashville', 'charlotte', 'las vegas', 'salt lake city', 'minneapolis', 'detroit', 'pittsburgh', 'columbus', 'indianapolis', 'orlando', 'raleigh', 'baltimore', 'cleveland', 'cincinnati', 'kansas city', 'sacramento', 'oakland', 'irvine'] },
  canada: { tld: 'ca', names: ['canada'], places: ['toronto', 'vancouver', 'montreal', 'calgary', 'ontario'] },
  australia: { tld: 'au', names: ['australia'], places: ['sydney', 'melbourne', 'brisbane', 'perth'] },
  'saudi arabia': { tld: 'sa', names: ['saudi arabia', 'ksa'], places: ['riyadh', 'jeddah', 'dammam'] },
  qatar: { tld: 'qa', names: ['qatar'], places: ['doha'] },
  bangladesh: { tld: 'bd', names: ['bangladesh'], places: ['dhaka', 'chittagong'] },
  turkey: { tld: 'tr', names: ['turkey', 'turkiye'], places: ['istanbul', 'ankara'] },
  egypt: { tld: 'eg', names: ['egypt'], places: ['cairo', 'alexandria'] },
  nigeria: { tld: 'ng', names: ['nigeria'], places: ['lagos', 'abuja'] },
  kenya: { tld: 'ke', names: ['kenya'], places: ['nairobi'] },
  'south africa': { tld: 'za', names: ['south africa'], places: ['johannesburg', 'cape town'] },
  germany: { tld: 'de', names: ['germany'], places: ['berlin', 'munich', 'hamburg'] },
  france: { tld: 'fr', names: ['france'], places: ['paris', 'lyon', 'marseille'] },
  spain: { tld: 'es', names: ['spain'], places: ['madrid', 'barcelona'] },
  italy: { tld: 'it', names: ['italy'], places: ['rome', 'milan'] },
  netherlands: { tld: 'nl', names: ['netherlands'], places: ['amsterdam', 'rotterdam'] },
  malaysia: { tld: 'my', names: ['malaysia'], places: ['kuala lumpur'] },
  singapore: { tld: 'sg', names: ['singapore'], places: [] },
  philippines: { tld: 'ph', names: ['philippines'], places: ['manila'] },
  indonesia: { tld: 'id', names: ['indonesia'], places: ['jakarta'] },
  'new zealand': { tld: 'nz', names: ['new zealand'], places: ['auckland'] },
};
const COUNTRY_ALIAS = { usa: 'united states', 'u.s.': 'united states', america: 'united states', uk: 'united kingdom', england: 'united kingdom', uae: 'united arab emirates', turkiye: 'turkey' };
const TLD_TO_COUNTRY = Object.fromEntries(Object.entries(COUNTRY_DATA).map(([k, d]) => [d.tld, k]));
// the same place name exists in more than one country: never proof of either
const AMBIGUOUS_PLACES = new Set(['hyderabad', 'punjab', 'kashmir']);

const geoCache = new Map();
function geoOf(label) {
  const key = clean(label);
  if (!geoCache.has(key)) {
    const g = parseGeo(key);
    const country = g.countries?.[0] ? (COUNTRY_ALIAS[g.countries[0]] || g.countries[0]) : null;
    geoCache.set(key, {
      global: Boolean(g.global) || !key,
      label: g.label || key,
      queryLabel: g.queryLabel || '',
      specific: g.specific || [],
      countryOnly: Boolean(g.isCountryOnly),
      countryKey: country && COUNTRY_DATA[country] ? country : null,
    });
  }
  return geoCache.get(key);
}

function tldCountry(host) {
  const tld = String(host || '').split('.').pop();
  return TLD_TO_COUNTRY[tld] || null;
}

/**
 * Where does this text say the company is?
 *  'match'     the target city is named (and no other country contradicts it)
 *  'country'   only the target country is named (or the site's domain is from that country)
 *  'neutral'   no place information
 *  'foreign'   another country (or a domain of another country) is named and the target is not
 *  'othercity' another city of the target country is named, the target city is not
 *  'global'    no location was requested
 */
export function geoVerdict(label, text, host = '') {
  const geo = geoOf(label);
  if (geo.global) return { verdict: 'global' };
  const hay = ` ${norm(text)} `;
  const has = (t) => hay.includes(` ${norm(t)} `);

  const target = geo.countryKey ? COUNTRY_DATA[geo.countryKey] : null;
  // First place typed = the city; the rest are states/provinces. "Houston-based ... Texas" must not count
  // as a match for an Austin search just because the state is named.
  const cityTerms = geo.specific.slice(0, 1);
  const stateTerms = geo.specific.slice(1);
  const cityHit = cityTerms.some(has);
  const stateHit = stateTerms.some(has);
  const cityHitUnambiguous = cityTerms.some((t) => has(t) && !AMBIGUOUS_PLACES.has(t));
  const targetCountryHit = target ? target.names.some(has) : false;

  let foreignHit = null;
  for (const [key, d] of Object.entries(COUNTRY_DATA)) {
    if (key === geo.countryKey) continue;
    const hit = [...d.names, ...d.places.filter((p) => !AMBIGUOUS_PLACES.has(p))].find(has);
    if (hit) { foreignHit = hit; break; }
  }
  const hostCountry = tldCountry(host);
  const hostIsTarget = Boolean(hostCountry && hostCountry === geo.countryKey);
  const foreignTld = Boolean(hostCountry && hostCountry !== geo.countryKey);

  if (cityHitUnambiguous) return { verdict: 'match', detail: 'city' };
  // an ambiguous city name (Hyderabad) is settled by the state or country named next to it
  if (cityHit && stateHit) return { verdict: 'match', detail: 'city+state' };
  if (foreignHit && !targetCountryHit && (target || !cityHit)) return { verdict: 'foreign', detail: foreignHit };
  if (foreignTld && !targetCountryHit && !cityHit) return { verdict: 'foreign', detail: `domain .${host.split('.').pop()}` };

  if (target && geo.specific.length && !cityHit) {
    const other = target.places.find((p) => !geo.specific.includes(p) && has(p));
    if (other) return { verdict: 'othercity', detail: other };
  }
  if (cityHit) return targetCountryHit || hostIsTarget || !target ? { verdict: 'match', detail: 'city' } : { verdict: 'neutral' };
  if (stateHit) return { verdict: 'state', detail: stateTerms.find(has) };
  if (targetCountryHit || hostIsTarget) return { verdict: 'country', detail: target ? target.names[0] : '' };
  return { verdict: 'neutral' };
}

/**
 * The single rule used when collecting AND when re-verifying: is this text about THIS company in THIS place?
 * @returns {{ok:boolean, reason?:string, geo?:string}}
 */
export function acceptWebHit({ text, companyName, geoLabel, host }) {
  if (nameMatchLevel(text, companyName) === 'none') return { ok: false, reason: 'source does not mention the company by its full name' };
  const g = geoVerdict(geoLabel, text, host);
  if (g.verdict === 'foreign') return { ok: false, reason: `source is about another country (${g.detail})`, geo: g.verdict };
  if (g.verdict === 'othercity') return { ok: false, reason: `source is about another city (${g.detail})`, geo: g.verdict };
  if (g.verdict === 'global') return { ok: true, geo: 'global' };
  const geo = geoOf(geoLabel);
  const strongPlace = g.verdict === 'match' || (geo.countryOnly && (g.verdict === 'country' || g.verdict === 'state'));
  if (strongPlace) return { ok: true, geo: g.verdict };
  // The target city exists in more than one country (Hyderabad PK / IN): a bare city name proves nothing.
  if (geo.specific.some((t) => AMBIGUOUS_PLACES.has(t)) && !geo.countryOnly && g.verdict === 'neutral') {
    return { ok: false, reason: 'target city name exists in several countries and the source does not say which', geo: g.verdict };
  }
  // No place proof in the snippet: only a name with 2+ distinctive words is unique enough on its own.
  if (nameParts(companyName).distinctive.length >= 2) return { ok: true, geo: g.verdict };
  return { ok: false, reason: 'name is too common and the source does not mention the target city', geo: g.verdict };
}

/* ------------------------------------------------------------------ age */

function parseAge(value) {
  if (!value) return null;
  const d = new Date(value);
  if (!Number.isNaN(d.getTime())) return d;
  const m = String(value).match(/(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago/i);
  if (!m) return null;
  const days = { minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 }[m[2].toLowerCase()] * Number(m[1]);
  return new Date(Date.now() - days * 86400000);
}

const TIME_SENSITIVE = new Set(['news', 'jobs', 'reviews', 'article', 'linkedin_post']);

/** Old news, old job posts and old reviews say nothing about the company today. */
export function isStaleSource({ channel, pageAge, title = '', text = '' }) {
  if (!TIME_SENSITIVE.has(channel)) return false;
  const maxMonths = channel === 'jobs' ? JOB_MAX_AGE_MONTHS : MAX_AGE_MONTHS;
  const d = parseAge(pageAge);
  if (d) return (Date.now() - d.getTime()) / (30.4 * 86400000) > maxMonths;
  // no machine-readable date: if the text only names old years, treat it as old
  const years = (`${title} ${text}`.match(/\b(20[12]\d)\b/g) || []).map(Number);
  if (years.length) return Math.max(...years) <= new Date().getFullYear() - 2;
  return false;
}

/* ------------------------------------------------------------------ source classification */

// Where a result really comes from decides how much it is worth. Search type alone is not enough:
// ZoomInfo or Crunchbase pages show up in a "news" search but are company directories, not news.
const DIRECTORY_RE = /(^|\.)(zoominfo|crunchbase|apollo|rocketreach|dnb|manta|bbb|yellowpages|clutch|goodfirms|tracxn|pitchbook|dealroom|growjo|owler|cbinsights|leadiq|contactout|signalhire|lusha|craft|opencorporates|buzzfile|mapquest|chamberofcommerce|cylex|hotfrog|superpages|bizapedia|corporationwiki|zaubacorp|similarweb|datanyze|globaldatabase)\./i;
const EMPLOYEE_REVIEW_RE = /(^|\.)(glassdoor|comparably|ambitionbox|payscale|salary)\./i;
const JOB_SITE_RE = /(^|\.)(indeed|ziprecruiter|rozee|bayt|wellfound|workable|lever|greenhouse|smartrecruiters|jobvite|monster|simplyhired|careerbuilder|naukri)\./i;
const REVIEW_SITE_RE = /(^|\.)(trustpilot|yelp|g2|capterra|tripadvisor|softwareadvice|getapp|sitejabber|consumeraffairs)\./i;

/** @returns {{channel:string, strength:'strong'|'moderate'|'weak', skip?:boolean}} */
export function classifySource(url, queryChannel) {
  const h = hostOf(url);
  const path = (() => { try { return new URL(url).pathname.toLowerCase(); } catch { return ''; } })();

  if (EMPLOYEE_REVIEW_RE.test(h)) {
    // Glassdoor: only an actual job listing is usable. Employee reviews are never used in outreach.
    return /\/job|\/jobs|job-listing/.test(path) ? { channel: 'jobs', strength: 'strong' } : { channel: 'employee_reviews', strength: 'weak', skip: true };
  }
  if (JOB_SITE_RE.test(h)) {
    // Indeed company pages (/cmp/..., especially /reviews) hold employee reviews: skip. Job pages are fine.
    if (/(^|\.)indeed\./.test(h) && /\/cmp\//.test(path)) return /\/jobs?(\/|$)/.test(path) && !/reviews|salaries|interviews|benefits|questions/.test(path) ? { channel: 'jobs', strength: 'strong' } : { channel: 'employee_reviews', strength: 'weak', skip: true };
    return { channel: 'jobs', strength: 'strong' };
  }
  if (/(^|\.)linkedin\.com$/.test(h)) {
    if (/\/jobs\//.test(path)) return { channel: 'jobs', strength: 'strong' };
    if (/\/posts\/|\/pulse\/|\/feed\/update/.test(path)) return { channel: 'linkedin_post', strength: 'strong' };
    return { channel: 'linkedin', strength: 'weak' }; // company "About" text is mostly boilerplate
  }
  if (DIRECTORY_RE.test(h)) return { channel: 'directory', strength: 'weak' };
  if (/(^|\.)(facebook|instagram|x|twitter|tiktok|youtube)\.com$/.test(h)) return { channel: 'social', strength: 'moderate' };
  if (REVIEW_SITE_RE.test(h) || (/(^|\.)google\./.test(h) && /review/.test(url))) return { channel: 'reviews', strength: 'moderate' };
  if (queryChannel === 'jobs') return { channel: 'jobs', strength: 'moderate' };
  // Came from a "reviews" search but is not a real review site: an article or product roundup, not customer feedback.
  if (queryChannel === 'reviews') return { channel: 'article', strength: 'moderate' };
  if (queryChannel === 'news') return { channel: 'news', strength: 'strong' };
  return { channel: queryChannel || 'web', strength: 'moderate' };
}

export const CHANNEL_LABEL = {
  news: 'news mention',
  linkedin: 'LinkedIn company page',
  linkedin_post: 'LinkedIn post',
  reviews: 'customer reviews',
  article: 'third-party article',
  jobs: 'job posting',
  social: 'social media page',
  directory: 'company directory profile',
  rating: 'Google rating',
  listing: 'business listing',
  web: 'web mention',
};

function serviceKeywords(profile) {
  const text = [profile?.clientServiceSummary, profile?.researchFocus, ...(profile?.targetingSpec?.needTests || []).map((t) => t?.claim)].join(' ');
  const counts = new Map();
  for (const w of norm(text).split(' ')) {
    if (w.length < 5 || STOP.has(w)) continue;
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return [...counts.keys()].slice(0, 14);
}

/**
 * Round 1 = the five core searches. Round 2 = extra angles used only when round 1 left too little.
 * Every query carries the city + country so the engine does not return a same-named business elsewhere.
 */
function buildQueries(name, loc, round, max) {
  const n = shortName(name);
  const where = clean(loc);
  const rounds = {
    1: [
      // company page: gives us the LinkedIn address for the contact step
      { channel: 'linkedin', query: `"${n}" ${where} site:linkedin.com/company`.replace(/\s+/g, ' ') },
      // recent news only
      { channel: 'news', query: `"${n}" ${where} news OR announces OR expands OR launches OR partnership`.replace(/\s+/g, ' '), freshness: 'py' },
      { channel: 'jobs', query: `"${n}" ${where} hiring OR "job openings" OR careers`.replace(/\s+/g, ' ') },
      { channel: 'reviews', query: `"${n}" ${where} customer reviews`.replace(/\s+/g, ' ') },
      // posts and job pages say far more than the company "About" text
      { channel: 'linkedin_post', query: `"${n}" ${where} site:linkedin.com/posts OR site:linkedin.com/jobs OR site:facebook.com OR site:instagram.com`.replace(/\s+/g, ' ') },
    ],
    2: [
      { channel: 'web', query: `"${n}" ${where}`.replace(/\s+/g, ' ') },
      { channel: 'web', query: `"${n}" ${where} contact OR address OR phone OR timings`.replace(/\s+/g, ' ') },
      { channel: 'web', query: `"${n}" ${where} membership OR packages OR services OR offers OR new`.replace(/\s+/g, ' ') },
    ],
  };
  return (rounds[round] || []).slice(0, Math.max(0, Math.min(rounds[round].length, max)));
}

const PICK_SCHEMA = {
  type: 'OBJECT',
  properties: {
    picks: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { index: { type: 'INTEGER' }, problem: { type: 'STRING' }, quote: { type: 'STRING' } },
        required: ['index', 'problem', 'quote'],
      },
    },
  },
  required: ['picks'],
};

async function llmPick(profile, companyName, location, candidates) {
  const list = candidates
    .map((c, i) => `[${i}] (${CHANNEL_LABEL[c.channel] || c.channel}${c.pageAge ? `, ${String(c.pageAge).slice(0, 10)}` : ''}, source strength: ${c.strength}) ${c.title}\n${c.text}`)
    .join('\n\n');
  const prompt = `We sell this service: ${clean(profile?.clientServiceSummary)}
${clean(profile?.researchFocus) ? `Clues we care about: ${clean(profile.researchFocus)}\n` : ''}
Target company: ${companyName}${location ? ` (located in ${location})` : ''}

Below are web search snippets about this company. Pick up to ${MAX_ITEMS} that show something specific and current about THIS company (a launch, expansion, hiring, a customer complaint, a gap) that connects to our service.
Rules:
- The snippet must be about THIS company${location ? ` in ${location}` : ''}. Skip anything about a different business with a similar name or in another city or country.
- Prefer news, job postings and LinkedIn posts. Prefer recent items.
- REJECT generic company descriptions ("provides freight forwarding services", "About us" text, directory profiles) unless nothing better exists. Returning fewer picks, or none, is fine.
- Never pick anything about employee pay, workplace complaints or staff reviews.
For each pick return:
- index: the snippet number
- problem: ONE plain sentence, at most 25 words, saying what in the snippet suggests they could use our service. Use only facts in the snippet. It is our inference, so word it as such ("suggests", "may"). No numbers unless they appear in the snippet. No hype.
- quote: 8 to 30 words copied EXACTLY, character for character, from that snippet.

${list}`;
  const out = await callGeminiJson({ prompt, schema: PICK_SCHEMA, timeoutMs: 25000, retries: 1, maxOutputTokens: 1500 });
  return Array.isArray(out?.picks) ? out.picks : [];
}

function scoreSnippet(c, keywords) {
  const t = norm(`${c.title} ${c.text}`);
  let s = 0;
  for (const k of keywords) if (t.includes(k)) s += 2;
  if (TRIGGER_RE.test(`${c.title} ${c.text}`)) s += 2;
  s += { strong: 3, moderate: 1, weak: -2 }[c.strength] ?? 0;
  if (c.pageAge) s += 1;
  if (c.geoVerdict === 'match') s += 2;
  return s;
}

/** First 8-30 words of the snippet that mention something useful: used when no LLM quote is available. */
function fallbackQuote(text) {
  const sentences = clean(text).split(/(?<=[.!?])\s+/).filter((s) => s.split(' ').length >= 5);
  const best = sentences.find((s) => TRIGGER_RE.test(s)) || sentences[0] || clean(text);
  return best.split(' ').slice(0, 30).join(' ');
}

/**
 * @param {{company:{companyName:string, website?:string|null, discoverySources?:any[], place?:any}, profile:any}} input
 * @returns {Promise<{items:any[], profiles:{linkedin:string|null,facebook:string|null}, searches:number, method:string}>}
 */
export async function gatherWebEvidence({ company, profile }) {
  const name = company?.companyName;
  const ownHost = hostOf(company?.website || '');
  const location = clean(profile?.geographicFocus || profile?.spec?.geography?.label || '');
  const geo = geoOf(location);
  const round1Max = Math.max(1, Math.min(5, Number(process.env.WEB_EVIDENCE_SEARCHES) || 5));
  const round2Max = Math.max(0, Math.min(3, process.env.WEB_EVIDENCE_EXTRA_SEARCHES === undefined ? 3 : Number(process.env.WEB_EVIDENCE_EXTRA_SEARCHES) || 0));
  const profiles = { linkedin: null, facebook: null };
  const pool = [];
  const seen = new Set();
  const dropped = { name: 0, place: 0, stale: 0 };
  const ctx = { run: 0, limit: 12 };

  const runRound = async (queries) => {
    const results = await Promise.all(
      queries.map((q) =>
        braveSearch(q.query, ctx, q.freshness ? { freshness: q.freshness } : {}).then(
          (r) => ({ q, r }),
          (e) => { log('warn', 'Web evidence search failed', { company: name, query: q.query, error: String(e?.message || e).slice(0, 160) }); return { q, r: [] }; },
        ),
      ),
    );
    for (const { q, r } of results) {
      for (const hit of r) {
        if (!hit.url || seen.has(hit.url)) continue;
        const host = hostOf(hit.url);
        if (ownHost && host === ownHost) continue;
        const text = clean([hit.description, ...(hit.extraSnippets || [])].filter(Boolean).join(' ')).slice(0, 700);
        const title = clean(hit.title);
        if (!text) continue;

        // 1) is it about THIS company in THIS place?
        const verdict = acceptWebHit({ text: `${title} ${text}`, companyName: name, geoLabel: location, host });
        if (!verdict.ok) {
          if (/full name|too common/.test(verdict.reason)) dropped.name += 1; else dropped.place += 1;
          continue;
        }
        seen.add(hit.url);
        const { channel, strength, skip } = classifySource(hit.url, q.channel);
        if (/linkedin\.com\/company\//i.test(hit.url) && !profiles.linkedin) profiles.linkedin = hit.url.split('?')[0];
        if (skip) continue; // employee reviews and the like are never used
        if (/facebook\.com\//i.test(hit.url) && !profiles.facebook) profiles.facebook = hit.url.split('?')[0];

        // 2) is it recent enough to say anything about the company today?
        if (isStaleSource({ channel, pageAge: hit.pageAge, title, text })) { dropped.stale += 1; continue; }

        pool.push({ title, url: hit.url, text, channel, strength, pageAge: hit.pageAge || null, geoVerdict: verdict.geo || 'neutral' });
      }
    }
  };

  const usableCount = () => pool.filter((c) => c.strength !== 'weak').length;

  if (process.env.BRAVE_API_KEY && name) {
    await runRound(buildQueries(name, geo.queryLabel, 1, round1Max));
    // Too little survived the identity / place / age rules: look from more angles before giving up.
    if (round2Max > 0 && usableCount() < THIN_POOL) {
      log('info', 'Few verified web results: running extra searches', { company: name, usable: usableCount() });
      await runRound(buildQueries(name, geo.queryLabel, 2, round2Max));
    }
  }
  const searches = ctx.run;

  // Google Places rating (for local businesses found through Places): real customer feedback, no scraping needed.
  const pl = company?.place;
  if (pl && typeof pl.rating === 'number' && pl.mapsUrl) {
    const text = `Google rating ${pl.rating} from ${pl.ratingCount ?? 0} reviews. ${pl.name || name}${pl.address ? `, ${pl.address}` : ''}.`;
    pool.push({ title: `${pl.name || name} on Google Maps`, url: pl.mapsUrl, text, channel: 'rating', strength: pl.rating < 4.2 ? 'moderate' : 'weak', pageAge: null, geoVerdict: 'match' });
  }

  let items = [];
  let method = 'none';

  const STRENGTH_ORDER = { strong: 0, moderate: 1, weak: 2 };
  const ageOf = (c) => parseAge(c.pageAge)?.getTime() || 0;
  // strongest first; inside a strength level, confirmed-city results and newer results first
  pool.sort((a, b) => STRENGTH_ORDER[a.strength] - STRENGTH_ORDER[b.strength]
    || Number(b.geoVerdict === 'match') - Number(a.geoVerdict === 'match')
    || ageOf(b) - ageOf(a));

  if (pool.length) {
    const keywords = serviceKeywords(profile);
    let picks = [];
    if (process.env.WEB_EVIDENCE_LLM !== 'false' && llmAvailable()) {
      try {
        picks = (await llmPick(profile, name, geo.label, pool.slice(0, 16))).slice(0, MAX_ITEMS);
        method = 'llm';
      } catch (e) {
        log('warn', 'LLM relevance pick failed, using keyword fallback', { company: name, error: String(e?.message || e).slice(0, 160) });
      }
    }

    const used = new Set();
    for (const p of picks) {
      const c = pool[p.index];
      if (!c || used.has(p.index)) continue;
      used.add(p.index);
      const quote = clean(p.quote);
      const grounded = quote && norm(c.text).includes(norm(quote));
      items.push(makeItem(c, grounded ? quote : fallbackQuote(c.text), grounded ? clean(p.problem) : '', 'llm', location));
    }

    if (!items.length) {
      method = method === 'llm' ? 'llm+keyword' : 'keyword';
      const ranked = pool
        .map((c, i) => ({ c, i, s: scoreSnippet(c, keywords) }))
        .sort((a, b) => b.s - a.s);
      const chosen = ranked.filter((r) => r.s > 0).slice(0, MAX_ITEMS);
      const final = chosen.length ? chosen : ranked.slice(0, 1);
      items = final.map(({ c, s }) => makeItem(c, fallbackQuote(c.text), '', s > 0 ? 'keyword' : 'identity', location));
    }

    // Top up: a company with one thin item is hard to write about. Add the best remaining identity-checked
    // results (same name rule, same place rule, same age rule) until MIN_ITEMS.
    if (items.length < MIN_ITEMS) {
      const have = new Set(items.map((i) => i.sourceUrl));
      for (const c of pool) {
        if (items.length >= MIN_ITEMS) break;
        if (have.has(c.url)) continue;
        have.add(c.url);
        items.push(makeItem(c, fallbackQuote(c.text), '', 'identity', location));
      }
      if (items.length > 1 && method !== 'none') method = `${method}+topup`;
    }
  }

  // Last resort: what discovery already knew (Google listing, search mentions). Still a real URL and real text.
  if (!items.length && Array.isArray(company?.discoverySources)) {
    for (const src of company.discoverySources) {
      if (!src?.url || !src?.description || src.type === 'website') continue;
      items.push(makeItem({ title: src.title || name, url: src.url, text: clean(src.description).slice(0, 700), channel: 'listing', strength: 'weak', pageAge: null, geoVerdict: 'neutral' }, fallbackQuote(src.description), '', 'listing', location));
      if (items.length >= 2) break;
    }
    if (items.length) method = 'listing';
  }

  // Weak sources (directory pages, LinkedIn About text) only stay when there are not enough better ones.
  if (items.filter((i) => i.strength !== 'weak').length >= MIN_ITEMS) items = items.filter((i) => i.strength !== 'weak');

  // At most MAX_PER_HOST items per site (three Facebook posts are one source, not three).
  const perHost = new Map();
  items = items.filter((i) => {
    const h = hostOf(i.sourceUrl);
    perHost.set(h, (perHost.get(h) || 0) + 1);
    return perHost.get(h) <= MAX_PER_HOST;
  }).slice(0, MAX_ITEMS);

  log(items.length ? 'success' : 'info', items.length ? 'Web evidence collected' : 'No web evidence found', {
    company: name, items: items.length, method, searches, dropped, location: geo.label || 'any',
    channels: items.map((i) => `${i.channel}:${i.strength}`),
  });

  return { items, profiles, searches, method };
}

function makeItem(c, quote, problem, relevance, geoLabel = '') {
  return {
    sourceTitle: c.title || 'Web result',
    sourceUrl: c.url,
    content: quote,
    retrievalMethod: c.channel === 'listing' || c.channel === 'rating' ? 'search_snippet' : 'brave_search',
    sourceType: 'web_source',
    channel: c.channel,
    strength: c.strength || 'moderate',
    problem: problem || '',
    fullSnippet: c.text,
    pageAge: c.pageAge,
    date: c.pageAge ? String(c.pageAge).slice(0, 10) : null,
    relevance,
    geoLabel,
    geoVerdict: c.geoVerdict || 'neutral',
  };
}

/** Re-checks a web evidence item. Never throws. */
export async function verifyWebEvidence(item, companyName) {
  try {
    const url = String(item?.sourceUrl || '');
    const excerpt = clean(item?.excerpt ?? item?.content);
    if (!/^https?:\/\//i.test(url) || !excerpt) return { verified: false, reason: 'missing source or excerpt' };

    const snippet = clean(item?.fullSnippet || excerpt);
    const sourceText = `${item?.sourceTitle || ''} ${snippet}`;
    // Google Places rating items are built from the listing itself (name + address), not searched for.
    if (item.channel !== 'rating') {
      const accepted = acceptWebHit({ text: sourceText, companyName, geoLabel: item?.geoLabel || '', host: hostOf(url) });
      if (!accepted.ok) return { verified: false, reason: accepted.reason };
    } else if (!mentionsCompany(sourceText, companyName)) {
      return { verified: false, reason: 'source does not mention the company' };
    }
    if (item.fullSnippet && !norm(item.fullSnippet).includes(norm(excerpt).slice(0, 60))) {
      return { verified: false, reason: 'excerpt is not part of the retrieved snippet' };
    }

    // Live check where the site lets us in. LinkedIn and some news sites block bots: then the search-engine
    // snippet from this run is the proof, and the method says so.
    if (!/linkedin\.com|facebook\.com|instagram\.com|x\.com|twitter\.com/i.test(url) && item.channel !== 'listing' && item.channel !== 'rating') {
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AutoFiverrBot/1.0)', Accept: 'text/html' },
          redirect: 'follow',
          signal: AbortSignal.timeout(VERIFY_FETCH_TIMEOUT_MS),
        });
        if (res.status === 404 || res.status === 410) return { verified: false, reason: `source page is gone (${res.status})` };
        if (res.ok) {
          const html = (await res.text()).slice(0, 400000);
          const $ = cheerio.load(html);
          $('script, style, noscript').remove();
          const pageText = clean($('title').text() + ' ' + $('body').text());
          if (pageText.length > 400 && !mentionsCompany(pageText, companyName)) {
            return { verified: false, reason: 'live page no longer mentions the company' };
          }
          if (pageText.length > 400) return { verified: true, method: 'live_page_match' };
        }
      } catch { /* blocked or slow: fall through to the snippet proof */ }
    }
    return { verified: true, method: 'search_snippet_match' };
  } catch (error) {
    return { verified: false, reason: error?.message || 'verification error' };
  }
}

export const __internals = { nameMatchLevel, geoVerdict, acceptWebHit, isStaleSource, buildQueries };

export default gatherWebEvidence;