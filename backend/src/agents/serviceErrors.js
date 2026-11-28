/**
 * @file serviceErrors.js
 * Turns technical failures (Gemini limit, Brave quota, slow internet, bad key ...) into one plain sentence
 * and shows it in the live log under the label "Service Alert", so a failed or weakened run is never silent.
 *
 * Use:  notifyFailure('Gemini', error, { impact: 'Built-in rules are used instead.' });
 * The same alert is shown at most once every 30 seconds, so ten companies failing together make one alert, not ten.
 */
import { emitAgentLog } from '../utils/liveLog.js';

const THROTTLE_MS = 30000;
const recent = (globalThis.__serviceAlertThrottle ??= new Map());

/** @returns {{code:string, message:string}} a plain-language reason and what to do about it */
export function explainError(error, service = 'Service') {
  const raw = `${error?.name || ''} ${error?.message || error || ''} ${error?.status || ''} ${error?.code || ''} ${error?.cause?.code || ''}`;
  const t = raw.toLowerCase();
  const status = (raw.match(/\b([45]\d\d)\b/) || [])[1] || '';
  const s = service;

  if (/not configured|api key is not|key is missing|your_gemini_api_key_here|my_gemini_api_key/.test(t)) {
    return { code: 'missing_key', message: `${s}: the API key is missing. Add it to your .env file and restart the server.` };
  }
  if (/quota block active/.test(t)) {
    return { code: 'quota_wait', message: `${s}: the limit was reached a moment ago and the app is pausing calls to it. Wait a minute and run again.` };
  }
  if (/fetch failed|enotfound|econnreset|econnrefused|eai_again|enetunreach|network|socket|unreachable|getaddrinfo/.test(t)) {
    return { code: 'network', message: `Cannot reach ${s}. Your internet may be down or too slow. Check the connection and run again.` };
  }
  if (/abort|timed out|timeout|etimedout/.test(t)) {
    return { code: 'timeout', message: `${s} did not answer in time. Your internet is slow or ${s} is busy. The step was retried and may have been skipped.` };
  }
  if (/quota_limited|perday|per day|daily|monthly|exceeded your current quota/.test(t)) {
    return { code: 'quota_used_up', message: `${s}: the daily or monthly limit is used up. It resets later (usually every 24 hours or each month). Use another API key or a paid plan, or try again later.` };
  }
  if (status === '429' || /rate.?limit|resource_exhausted|too many requests|quota/.test(t)) {
    return { code: 'rate_limit', message: `${s} says there are too many requests too fast. The app already retries. If it keeps happening, wait a few minutes or lower the number of leads.` };
  }
  if (status === '402') {
    return { code: 'payment', message: `${s}: no credits left or the plan needs payment. Top up or change the plan.` };
  }
  if (status === '401' || status === '403' || /api[_ ]key.*(invalid|expired|not valid)|token_invalid|invalid.*token|permission|unauthori[sz]ed|forbidden|billing/.test(t)) {
    return { code: 'auth', message: `${s} rejected the API key. It may be wrong, expired, or this service or billing is not enabled for it.` };
  }
  if (/^5\d\d$/.test(status) || /overloaded|unavailable|internal server error|bad gateway/.test(t)) {
    return { code: 'server', message: `${s} is busy or down right now${status ? ` (error ${status})` : ''}. This is on their side. Try again in a few minutes.` };
  }
  if (status === '400' || /invalid argument|bad request/.test(t)) {
    return { code: 'bad_request', message: `${s} refused the request as invalid (error 400). Check the model name and the request settings.` };
  }
  return { code: 'unknown', message: `${s} failed: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 140)}` };
}

/**
 * Show the failure in the live log (once per 30 s per service+reason) and return the plain message.
 * Never throws: reporting must not break a run.
 */
export function notifyFailure(service, error, { impact = '', level = 'error' } = {}) {
  const { code, message } = explainError(error, service);
  const text = impact ? `${message} ${impact}` : message;
  try {
    const key = `${service}|${code}`;
    const now = Date.now();
    if (now - (recent.get(key) || 0) >= THROTTLE_MS) {
      recent.set(key, now);
      console.error(JSON.stringify({ ts: new Date().toISOString(), agent: 'ServiceAlert', level, service, code, message: text, detail: String(error?.message || error).slice(0, 200) }));
      emitAgentLog('Service Alert', level, text, { service, code, detail: String(error?.message || error).slice(0, 200) });
    }
  } catch { /* ignore */ }
  return text;
}

export default notifyFailure;