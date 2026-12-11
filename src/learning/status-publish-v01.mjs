// Cloud status feed: the hourly cycle writes its compact decision summary to a
// PRIVATE GitHub repository so supervision does not depend on the owner's laptop
// or on a browser session in the Render dashboard.
//
// Off unless BOTH SHADOW_STATUS_REPO ("owner/name") and SHADOW_STATUS_GITHUB_TOKEN are set
// (fine-grained token, Contents read/write on that one repo only). Fails closed: it
// refuses to write if the target repo is not private (the summary contains portfolio values).
// Never throws into the cycle and never logs the token.
export const STATUS_VERSION = 'shadow_status_feed_v0.1';
const REPO_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

async function gh(fetchImpl, token, method, path, body, timeoutMs) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl('https://api.github.com' + path, { method, signal: ctl.signal,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'shadow-status/0.1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch { /* empty body */ }
    return { status: r.status, j };
  } finally { clearTimeout(t); }
}

async function putFile(fetchImpl, token, repo, path, obj, message, timeoutMs) {
  const cur = await gh(fetchImpl, token, 'GET', `/repos/${repo}/contents/${path}`, null, timeoutMs);
  if (cur.status !== 200 && cur.status !== 404) throw new Error('status_get_http_' + cur.status);
  const content = Buffer.from(JSON.stringify(obj, null, 2) + '\n').toString('base64');
  const put = await gh(fetchImpl, token, 'PUT', `/repos/${repo}/contents/${path}`, { message, content, ...(cur.status === 200 && cur.j?.sha ? { sha: cur.j.sha } : {}) }, timeoutMs);
  if (put.status !== 200 && put.status !== 201) throw new Error('status_put_http_' + put.status);
}

export async function publishStatus({ summary, env = process.env, fetchImpl = fetch, now = new Date(), timeoutMs = 8000 }) {
  const repo = String(env.SHADOW_STATUS_REPO || ''), token = String(env.SHADOW_STATUS_GITHUB_TOKEN || '');
  if (!repo && !token) return { ok: true, skipped: 'not_configured' };
  if (!REPO_RE.test(repo) || !token) return { ok: false, error: 'status_config_incomplete' };
  try {
    const meta = await gh(fetchImpl, token, 'GET', `/repos/${repo}`, null, timeoutMs);
    if (meta.status !== 200) return { ok: false, error: 'status_repo_http_' + meta.status };
    if (meta.j?.private !== true) return { ok: false, error: 'status_repo_must_be_private' };
    const doc = { version: STATUS_VERSION, publishedAt: new Date(+now).toISOString(), summary };
    const day = new Date(+now).toISOString().slice(0, 10);
    await putFile(fetchImpl, token, repo, 'status/latest.json', doc, `status ${doc.publishedAt}`, timeoutMs);
    await putFile(fetchImpl, token, repo, `status/daily/${day}.json`, doc, `status ${day}`, timeoutMs);
    return { ok: true, repo, files: ['status/latest.json', `status/daily/${day}.json`] };
  } catch (e) {
    return { ok: false, error: String(e?.name === 'AbortError' ? 'status_timeout' : e?.message || e).replaceAll(token, '***').slice(0, 120) };
  }
}
