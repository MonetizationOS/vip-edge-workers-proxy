// End-to-end: real compiled worker + Node host + fake MOS API + fake WordPress
// origin. Pages come from the modelled edge cache or the origin, and the worker transforms
// them in onClientResponse, so assertions are against the response the reader gets.
import { readFileSync } from 'node:fs';
import { EdgeWorkerHost } from '../devkit/host.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const WASM = readFileSync(new URL('../build/mos-proxy/release.wasm', import.meta.url));

const ENV = {
    MOS_HOST: 'https://api.mos.test',
    MOS_SURFACE_SLUG: 'news',
    MOS_SECRET_KEY: 'sk_live_ab12cd',
    MOS_IGNORE_PREFIXES: '/wp-admin,/wp-login.php',
    MOS_AUTHENTICATED_ROUTES: 'POST /wp-json/mos/checkout>/api/v1/checkout',
};

const SITE = 'https://site.test';

const ORIGIN_HTML = `<!doctype html>
<html><head><title>Story</title><meta name="category" content="sport"></head>
<body><article class="article-body"><p id="lede">Free para.</p><p>Paid para.</p></article></body></html>`;

const paywalled = (page) => page.replace('<p>Paid para.</p>', '<div class="paywall">Subscribe</div>');
const PAYWALLED_HTML = paywalled(ORIGIN_HTML);

const decisions = (over = {}) => ({
    status: 'success',
    identity: { identifier: 'anon-wb-1', isAuthenticated: false, authType: 'anonymous', jwtClaims: {} },
    features: {},
    customer: { hasProducts: true },
    surfaceBehavior: {},
    componentsSkipped: false,
    // Applied by MOS server-side; the worker must skip the unknown key.
    componentBehaviors: [{ metadata: { cssSelector: '.article-body' }, content: { append: [{ type: 'html', content: '<aside>Promo</aside>' }] } }],
    ...over,
});

/** Fake WordPress, reached by VIP on a cache miss: HTML pages, a redirect, a feed, a gzip page and byte ranges. */
function wordpress(state, { url, headers }) {
    state.originCalls.push({ url, headers });
    const range = header(headers, 'range')[0];
    if (range === 'bytes=0-9') {
        const page = state.originHtml ?? ORIGIN_HTML;
        return { status: 206, headers: [['content-type', 'text/html; charset=utf-8'], ['accept-ranges', 'bytes'], ['content-range', `bytes 0-9/${page.length}`]], body: page.slice(0, 10) };
    }
    if (url === '/old') return { status: 301, headers: [['location', '/story']], body: '' };
    if (url === '/upper') return { status: 200, headers: [['content-type', 'Text/HTML; charset=UTF-8']], body: ORIGIN_HTML };
    if (url === '/feed') return { status: 200, headers: [['content-type', 'application/rss+xml']], body: '<rss/>' };
    if (url === '/gz') return { status: 200, headers: [['content-type', 'text/html'], ['content-encoding', 'gzip']], body: 'binary' };
    if (url.endsWith('.css')) return { status: 200, headers: [['content-type', 'text/css']], body: 'body{}' };
    return {
        status: state.originStatus ?? 200,
        headers: [['content-type', 'text/html; charset=utf-8'], ['etag', 'W/"abc"'], ['accept-ranges', 'bytes'], ['set-cookie', 'wp_session=xyz; Path=/'], ...(state.originSetCookies ?? [])],
        body: state.originHtml ?? ORIGIN_HTML,
    };
}

const STREAM_TYPE = 'application/vnd.mos.decision-stream.v1';
// Core's anonymous cookie attributes: a year, HTTPS only, sent on top-level navigations.
const ANON_ATTRIBUTES = 'Path=/; Max-Age=31536000; Secure; SameSite=Lax';

/** The JSON line and the page after it; a body with no newline is all JSON. */
const split = (body) => {
    const newline = body.indexOf('\n');
    return newline === -1 ? { line: body, page: null } : { line: body.slice(0, newline), page: body.slice(newline + 1) };
};

/**
 * Fake MOS: a secret key streams the page (JSON line, newline, page) and is answered the same
 * way; a publishable one sends plain JSON. state.respond(sent, page) returns a decision, which
 * goes back as the JSON line alone, or { decision, page } to stream a page after it.
 */
function mos(state, { method, url, headers, body }) {
    state.mosCalls.push({ method, url, headers, body });
    const path = url.replace('https://api.mos.test', '');
    if (path === '/api/v1/surface-decisions') {
        if (state.mosFail) return { errorKind: state.mosFail === true ? 'timeout' : state.mosFail, errorMessage: 'upstream failed' };
        if (state.decisionsStatus && state.decisionsStatus !== 200) {
            const error = { status: 'error', message: 'nope', statusCode: state.decisionsStatus };
            return { status: state.decisionsStatus, headers: [['content-type', 'application/json']], body: JSON.stringify(error) };
        }
        const { line, page } = split(body);
        const answer = state.respond(JSON.parse(line), page);
        const { decision, page: out } = 'decision' in answer ? answer : { decision: answer, page: null };
        if (header(headers, 'content-type')[0] !== STREAM_TYPE) {
            return { status: 200, headers: [['content-type', 'application/json']], body: JSON.stringify(decision) };
        }
        return { status: 200, headers: [['content-type', STREAM_TYPE]], body: JSON.stringify(decision) + (out === null ? '' : `\n${out}`) };
    }
    if (path.startsWith('/api/v1/envs/')) {
        const echo = { proxied: path, method, echo: body ? JSON.parse(body) : null };
        return { status: 200, headers: [['content-type', 'application/json'], ['x-endpoint', 'hit']], body: JSON.stringify(echo) };
    }
    if (path === '/api/v1/checkout') return { status: 201, headers: [['content-type', 'application/json']], body: JSON.stringify({ ok: true, received: JSON.parse(body) }) };
    if (path === '/api/v1/access-checks') return { status: 200, headers: [['content-type', 'application/json']], body: JSON.stringify({ ok: true, received: JSON.parse(body) }) };
    return { status: 404, headers: [], body: '{}' };
}

/**
 * One request: client request, then the edge cache (keyed by URL and Accept-Encoding, as
 * an origin sending Vary: Accept-Encoding would have it), WordPress on a miss, then the
 * client response. The worker's own fetches may only go to MOS.
 */
async function request(state, { method = 'GET', url = '/story', headers = [['host', 'site.test']], body = null } = {}) {
    const host = await new EdgeWorkerHost(WASM, {
        env: state.env ?? ENV,
        fetchHandler: async (call) => {
            if (call.url.startsWith('https://api.mos.test')) return mos(state, call);
            state.otherFetches.push(call.url);
            return { errorKind: 'transport', errorMessage: 'unexpected fetch' };
        },
    }).init();

    const phase1 = await host.clientRequest({ method, url, headers, body });
    if (phase1.shortCircuited) return { ...phase1, hitOrigin: false };

    const key = `${phase1.url}|${phase1.headers.get('accept-encoding') ?? ''}`;
    let stored = method === 'GET' ? state.cache.get(key) : undefined;
    const hitOrigin = stored === undefined;
    if (hitOrigin) {
        stored = wordpress(state, { url: phase1.url, headers: phase1.headers });
        if (method === 'GET') state.cache.set(key, stored);
    }

    const phase2 = await host.clientResponse({
        status: stored.status,
        headers: stored.headers,
        body: stored.body,
        snapshot: { method, url, headers },
    });
    return { shortCircuited: false, status: phase2.status, headers: phase2.headers, body: phase2.body, hitOrigin };
}

// Fetch calls carry header pairs; responses come back as the devkit's HeaderMap.
const header = (headers, name) =>
    Array.isArray(headers) ? headers.filter((h) => h[0].toLowerCase() === name).map((h) => h[1]) : headers.getAll(name);

// What the worker sent MOS: the JSON line, and the page after it.
const sentBody = (call) => JSON.parse(split(call.body).line);
const sentPage = (call) => split(call.body).page;

let pass = 0, fail = 0;
const eq = (name, actual, expected) => {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a === e) { pass++; console.log(`  ok   ${name}`); }
    else { fail++; console.log(`  FAIL ${name}\n       expected ${e}\n       actual   ${a}`); }
};
const ok = (name, cond) => eq(name, !!cond, true);
const section = (s) => console.log(`\n${s}`);

const fresh = (over = {}) => ({
    originCalls: [],
    mosCalls: [],
    otherFetches: [],
    cache: new Map(),
    // MOS applied the paywall component and streams the page back.
    respond: (sent, page) => (page === null ? decisions() : { decision: decisions(), page: paywalled(page) }),
    ...over,
});

section('page view: the served page goes to MOS, transformed page comes back');
{
    const state = fresh();
    const res = await request(state, { headers: [['host', 'site.test'], ['cookie', 'wordpress_logged_in=u1'], ['user-agent', 'UA'], ['accept-encoding', 'gzip, br']] });

    eq('VIP fetched the origin once, then one MOS call', [state.originCalls.length, state.mosCalls.length], [1, 1]);
    eq('the worker fetched nothing but MOS', state.otherFetches, []);
    eq('WordPress cookie reached the origin', header(state.originCalls[0].headers, 'cookie'), ['wordpress_logged_in=u1']);
    eq('asked origin for an uncompressed page', header(state.originCalls[0].headers, 'accept-encoding'), ['identity']);

    const call = state.mosCalls[0];
    const sent = sentBody(call);
    eq('sent as a decision stream', header(call.headers, 'content-type'), [STREAM_TYPE]);
    eq('origin status in the JSON line, nothing else in proxyOrigin', sent.http.proxyOrigin, { status: 200 });
    eq('the page follows the newline byte for byte', sentPage(call), ORIGIN_HTML);
    eq('left resource.meta for MOS to read from the page', sent.resource, { id: '/story' });
    eq('identifies as the whole-body client (D11)', header(state.mosCalls[0].headers, 'x-mos-proxy-client'), ['vip-edge-worker-whole-body-poc']);

    eq('origin status', res.status, 200);
    eq('transformed page', res.body, PAYWALLED_HTML);
    eq('origin headers kept', [header(res.headers, 'content-type'), header(res.headers, 'etag')], [['text/html; charset=utf-8'], ['W/"abc"']]);
    eq('origin cookie then anon cookie', header(res.headers, 'set-cookie'), ['wp_session=xyz; Path=/', `mos_anon_id=anon-wb-1; ${ANON_ATTRIBUTES}`]);
    eq('reader copy is private', header(res.headers, 'cache-control'), ['private, no-store']);
}

section('cache: origin rendered once, every reader gets their own page');
{
    const state = fresh({ respond: (r, page) => ({ decision: decisions(), page: page.replace('Free para.', `Hello ${r.identity.anonymousIdentifier}`) }) });
    const a = await request(state, { headers: [['host', 'site.test'], ['cookie', 'mos_anon_id=reader-a']] });
    const b = await request(state, { headers: [['host', 'site.test'], ['cookie', 'mos_anon_id=reader-b'], ['accept-encoding', 'br']] });

    eq('origin rendered once', state.originCalls.length, 1);
    eq('second reader served from cache', [a.hitOrigin, b.hitOrigin], [true, false]);
    eq('MOS saw the raw page both times', state.mosCalls.map(sentPage), [ORIGIN_HTML, ORIGIN_HTML]);
    ok('each reader personalised', a.body.includes('Hello reader-a') && b.body.includes('Hello reader-b') && !b.body.includes('reader-a'));
    eq('cached copy is the origin page', [...state.cache.values()].map((r) => r.body), [ORIGIN_HTML]);
}

section('cookies forwarded to decisions, as upstream surfaceDecisionsCookies');
{
    let state = fresh();
    await request(state, { headers: [['host', 'site.test'], ['cookie', 'theme=dark']] });
    eq('none unless configured', sentBody(state.mosCalls[0]).http.cookies, undefined);

    state = fresh({ env: { ...ENV, MOS_SURFACE_DECISIONS_COOKIES: '^wp_ ^theme$' } });
    await request(state, { headers: [['host', 'site.test'], ['cookie', 'theme=dark; wp_session=from-reader']] });
    eq('matching cookies, origin wins', sentBody(state.mosCalls[0]).http.cookies, { theme: 'dark', wp_session: 'xyz' });
}

section('MOS_DECISIONS_PERCENT: readers outside it get the page without a MOS call');
{
    const state = fresh({ env: { ...ENV, MOS_DECISIONS_PERCENT: '0' } });
    const res = await request(state);
    eq('no MOS call', state.mosCalls.length, 0);
    eq('the page as served', [res.body, header(res.headers, 'cache-control')], [ORIGIN_HTML, []]);

    const half = fresh({ env: { ...ENV, MOS_DECISIONS_PERCENT: '50' } });
    const first = await request(half);
    ok('50%: a new reader gets a bucket token', header(first.headers, 'set-cookie').some((c) => /^mos_bucket=[0-9a-f]{16};/.test(c)));
}

section('no page after the JSON line: origin page served with the http ops');
{
    const state = fresh({ respond: () => decisions({ surfaceBehavior: { http: { addHeaders: [{ name: 'x-mos', value: '1' }], removeHeaders: ['etag'] } } }) });
    const res = await request(state);
    eq('origin page', res.body, ORIGIN_HTML);
    eq('header added and removed', [header(res.headers, 'x-mos'), header(res.headers, 'etag')], [['1'], []]);
}

section("workflow's own response replaces the page");
{
    const state = fresh({
        respond: () => decisions({ surfaceBehavior: { http: { status: 402, headers: { 'content-type': 'text/plain' }, cookies: ['paywall=1'], body: 'Payment required' } } }),
    });
    const res = await request(state);
    eq('status', res.status, 402);
    eq('body', res.body, 'Payment required');
    eq('headers replaced', header(res.headers, 'content-type'), ['text/plain']);
    eq('cookies replaced, the anon cookie kept', header(res.headers, 'set-cookie'), ['paywall=1', `mos_anon_id=anon-wb-1; ${ANON_ATTRIBUTES}`]);

    const own = fresh({ respond: () => decisions({ surfaceBehavior: { http: { cookies: ['mos_anon_id=from-workflow; Path=/'] } } }) });
    eq("the workflow's own anon cookie wins", header((await request(own)).headers, 'set-cookie'), ['mos_anon_id=from-workflow; Path=/']);
}

section('origin 404 still gets a decision, status preserved');
{
    const state = fresh({ originStatus: 404 });
    const res = await request(state);
    eq('sent 404 to MOS', sentBody(state.mosCalls[0]).http.proxyOrigin.status, 404);
    eq('served 404 with the transformed page', [res.status, res.body], [404, PAYWALLED_HTML]);
}

section('fail open');
{
    const state = fresh({ mosFail: true });
    const res = await request(state);
    eq('MOS down: the page as served', [res.status, res.body, header(res.headers, 'set-cookie')], [200, ORIGIN_HTML, ['wp_session=xyz; Path=/']]);

    const unconfigured = fresh({ env: {} });
    const passed = await request(unconfigured);
    eq('unconfigured: no MOS call, page untouched', [unconfigured.mosCalls.length, passed.body], [0, ORIGIN_HTML]);
}

section('only uncompressed HTML pages go to MOS');
{
    for (const [url, status, body] of [['/feed', 200, '<rss/>'], ['/old', 301, ''], ['/gz', 200, 'binary'], ['/wp-content/style.css', 200, 'body{}'], ['/wp-admin/', 200, ORIGIN_HTML]]) {
        const state = fresh();
        const res = await request(state, { url });
        eq(`${url}: served as is, no MOS call`, [res.status, res.body, state.mosCalls.length], [status, body, 0]);
    }
    const post = fresh();
    await request(post, { method: 'POST', url: '/story' });
    eq('POST answered with HTML: decided, as upstream', post.mosCalls.length, 1);
    // Not reader pages, so no decision, and their compression is left alone. No ignore lists configured.
    for (const url of ['/wp-admin/edit.php', '/wp-login.php', '/wp-json/wp/v2/posts', '/xmlrpc.php', '/wp-cron.php', '/wp-includes/js/x', '/wp-content/uploads/2026/x', '/feed/', '/category/news/feed/']) {
        const s = fresh({ env: { ...ENV, MOS_IGNORE_PREFIXES: '' } });
        await request(s, { url, headers: [['host', 'site.test'], ['accept-encoding', 'br']] });
        eq(`WordPress path ${url}: no MOS call, accept-encoding kept`, [s.mosCalls.length, header(s.originCalls[0].headers, 'accept-encoding')], [0, ['br']]);
    }
    const asset = fresh();
    await request(asset, { url: '/wp-content/style.css', headers: [['host', 'site.test'], ['accept-encoding', 'br']] });
    eq('asset keeps its accept-encoding', header(asset.originCalls[0].headers, 'accept-encoding'), ['br']);
}

section('custom endpoints still route to MOS');
{
    const state = fresh();
    const res = await request(state, { url: '/mos-endpoints/hello' });
    eq('endpoint served from the request phase, no origin', [res.shortCircuited, res.status, state.originCalls.length], [true, 200, 0]);
}

section('a large page');
{
    const big = ORIGIN_HTML.replace('<p>Paid para.</p>', `<p>Paid para.</p>${'<p>Lorem ipsum dolor sit amet, "quoted" & escaped \\ text.</p>\n'.repeat(30000)}`);
    const state = fresh({ originHtml: big, respond: (r, page) => ({ decision: decisions(), page: page.replace('Free para.', 'FREE') }) });
    const started = performance.now();
    const res = await request(state);
    const ms = performance.now() - started;
    ok(`${(big.length / 1024 / 1024).toFixed(1)} MB page round-trips intact`, res.body === big.replace('Free para.', 'FREE'));
    const call = state.mosCalls[0];
    const line = call.body.indexOf('\n');
    ok(`the page is not part of the 1 MiB JSON line (${line} bytes)`, line < 1024 && sentPage(call) === big);
    console.log(`       ${ms.toFixed(0)} ms in the local host (frame, split, copy)`);
}

const setCookieNames = (res) => header(res.headers, 'set-cookie').map((c) => c.split('=')[0]);
const mosDecision = (id) => ({ identifier: id, isAuthenticated: false, authType: 'anonymous', jwtClaims: {} });

section('decisions call: URL, method, auth, slug, resource, mint');
{
    const state = fresh();
    await request(state);
    const call = state.mosCalls[0];
    eq('surface-decisions URL', call.url, 'https://api.mos.test/api/v1/surface-decisions');
    eq('POST with the secret key as Bearer', [call.method, header(call.headers, 'authorization')], ['POST', ['Bearer sk_live_ab12cd']]);
    const sent = sentBody(call);
    eq('surface slug', sent.surfaceSlug, 'news');
    eq('resource id is the path', sent.resource.id, '/story');
    eq('mints an identity when there is no cookie, with no other identity keys', sent.identity, { createAnonymousIdentifier: true });
    eq('absent userAgent, clientIP and referer are left out', Object.keys(sent.http).sort(), ['proxyOrigin', 'url']);
    eq('http.url is built from the host', sent.http.url, 'https://site.test/story');
    eq('reports the ported core version', header(call.headers, 'x-mos-proxy-version'), [pkg.config.portedCoreVersion]);
}

section('surfaceBehavior status 304 override drops the body');
{
    const state = fresh({ respond: () => decisions({ surfaceBehavior: { http: { status: 304, body: 'ignored' } } }) });
    const res = await request(state);
    eq('304 applied, body dropped', [res.status, res.body], [304, '']);
}

section('surfaceBehavior ops: cookie order, headers, status');
{
    const state = fresh({
        respond: () => decisions({
            surfaceBehavior: { http: { status: 451, addHeaders: [{ name: 'x-mos-region', value: 'blocked' }], removeHeaders: ['etag'], addCookies: ['mos_geo=eu; Path=/'] } },
        }),
    });
    const res = await request(state);
    eq('status overridden', res.status, 451);
    eq('header added, etag removed', [header(res.headers, 'x-mos-region'), header(res.headers, 'etag')], [['blocked'], []]);
    eq('origin cookie, then anon, then addCookies', header(res.headers, 'set-cookie'), ['wp_session=xyz; Path=/', `mos_anon_id=anon-wb-1; ${ANON_ATTRIBUTES}`, 'mos_geo=eu; Path=/']);
    eq('page untouched without a body', res.body, ORIGIN_HTML);
}

section('surfaceBehavior headers replacement wipes origin headers');
{
    const state = fresh({ respond: () => decisions({ surfaceBehavior: { http: { headers: { 'content-type': 'text/html', 'x-only': 'this' } } } }) });
    const res = await request(state);
    eq('origin etag gone', header(res.headers, 'etag'), []);
    eq('replacement header present', header(res.headers, 'x-only'), ['this']);
    eq('the anon cookie survives the replacement', header(res.headers, 'set-cookie'), [`mos_anon_id=anon-wb-1; ${ANON_ATTRIBUTES}`]);
    eq('no origin headers survive the replacement',
        res.headers.entries().filter(([n]) => !['content-type', 'x-only', 'cache-control', 'set-cookie'].includes(n)), []);
    eq('cache-control is set after the replacement', header(res.headers, 'cache-control'), ['private, no-store']);
}

section('custom endpoints: full request and response');
{
    const state = fresh();
    const res = await request(state, {
        method: 'POST',
        url: '/mos-endpoints/subscribe?plan=gold',
        headers: [['content-type', 'application/json'], ['cookie', 'mos_user_jwt=a.b.c'], ['host', 'site.test']],
        body: '{"email":"x@y.z"}',
    });
    const call = state.mosCalls[0];

    ok('short-circuited', res.shortCircuited);
    eq('origin never contacted', state.originCalls.length, 0);
    eq('exactly one MOS call', state.mosCalls.length, 1);
    eq('rewritten to envs/endpoints with query', call.url, 'https://api.mos.test/api/v1/envs/live_ab12cd/endpoints/subscribe?plan=gold');
    eq('method forwarded', call.method, 'POST');
    eq('client body forwarded', call.body, '{"email":"x@y.z"}');
    eq('client cookie forwarded', header(call.headers, 'cookie'), ['mos_user_jwt=a.b.c']);
    eq('host header stripped', header(call.headers, 'host'), []);
    eq('no authorization header is added', header(call.headers, 'authorization'), []);
    eq('x-mos-key carries the key as PublicBearer', header(call.headers, 'x-mos-key'), ['PublicBearer sk_live_ab12cd']);
    eq('reports the ported core version', header(call.headers, 'x-mos-proxy-version'), [pkg.config.portedCoreVersion]);
    eq('status passed through', res.status, 200);
    eq('api response headers passed through', header(res.headers, 'x-endpoint'), ['hit']);
    eq('api body passed through', JSON.parse(res.body).proxied, '/api/v1/envs/live_ab12cd/endpoints/subscribe?plan=gold');
    eq('api saw the client json body', JSON.parse(res.body).echo, { email: 'x@y.z' });
}

section("custom endpoints: an app's namespace");
{
    const state = fresh();
    const res = await request(state, { url: '/mos-namespaces/app_123/endpoints/subscribe?plan=gold', headers: [['host', 'site.test'], ['cookie', 'mos_anon_id=a1']] });
    eq('short-circuited, origin never contacted', [res.shortCircuited, state.originCalls.length], [true, 0]);
    eq("rewritten to the app's namespace with query", state.mosCalls[0].url, 'https://api.mos.test/api/v1/envs/live_ab12cd/namespaces/app_123/endpoints/subscribe?plan=gold');
    eq('with the key and request context', [header(state.mosCalls[0].headers, 'x-mos-key'), header(state.mosCalls[0].headers, 'x-mos-endpoint-request-context')],
        [['PublicBearer sk_live_ab12cd'], ['{"identity":{"anonymousIdentifier":"a1"},"clientMetadata":{}}']]);

    const other = fresh();
    const page = await request(other, { url: '/mos-namespaces/app_123/other' });
    eq('another path under the prefix goes to the origin', [page.shortCircuited, other.originCalls.length], [false, 1]);
}

section('authenticated route with JWT');
{
    const state = fresh();
    const res = await request(state, {
        method: 'POST',
        url: '/wp-json/mos/checkout',
        headers: [['content-type', 'application/json'], ['cookie', 'mos_user_jwt=head.body.sig; other=1'], ['user-agent', 'Mozilla/5.0'], ['x-forwarded-for', '203.0.113.9, 10.0.0.1'], ['referer', 'https://site.test/story'], ['host', 'site.test']],
        body: '{"plan":"gold","qty":2}',
    });
    const call = state.mosCalls[0];

    ok('short-circuited', res.shortCircuited);
    eq('origin never contacted', state.originCalls.length, 0);
    eq('called the mapped MOS path', call.url, 'https://api.mos.test/api/v1/checkout');
    eq('secret key sent as PublicBearer', header(call.headers, 'authorization'), ['PublicBearer sk_live_ab12cd']);
    eq('reports the ported core version', header(call.headers, 'x-mos-proxy-version'), [pkg.config.portedCoreVersion]);

    const sent = sentBody(call);
    eq('client body merged', [sent.plan, sent.qty], ['gold', 2]);
    eq('JWT passed through', sent.identity.userJwt, 'head.body.sig');
    eq('JWT identity carries the fallback flag and nothing else', sent.identity, { userJwt: 'head.body.sig', createAnonymousIdentifierFallback: true });
    eq('client ip is the first xff hop (D10)', sent.http.clientIP, '203.0.113.9');
    eq('user agent forwarded', sent.http.userAgent, 'Mozilla/5.0');
    eq('referer forwarded', sent.http.referer, 'https://site.test/story');
    eq('full url built from host', sent.http.url, 'https://site.test/wp-json/mos/checkout');
    eq('api status passed through', res.status, 201);
    eq('api body passed through', JSON.parse(res.body).received.plan, 'gold');
}

section('JWT identity on the decisions call');
{
    const state = fresh();
    await request(state, { headers: [['host', 'site.test'], ['cookie', 'mos_user_jwt=j.w.t; mos_anon_id=existing-1']] });
    const sent = sentBody(state.mosCalls[0]);
    eq('JWT wins over anon id', [sent.identity.userJwt, sent.identity.anonymousIdentifier ?? null], ['j.w.t', null]);
}

section('anonymous cookie: set only when core would');
{
    const anonCookies = (res) => header(res.headers, 'set-cookie').filter((c) => c.startsWith('mos_anon_id='));
    const asReader = (cookie) => [['host', 'site.test'], ...(cookie ? [['cookie', cookie]] : [])];

    let state = fresh({ respond: () => decisions({ identity: mosDecision('new-1') }) });
    let res = await request(state, { headers: asReader('') });
    eq('minted: the id is set', anonCookies(res), [`mos_anon_id=new-1; ${ANON_ATTRIBUTES}`]);

    state = fresh({ respond: () => decisions({ identity: mosDecision('existing-1') }) });
    res = await request(state, { headers: asReader('mos_anon_id=existing-1') });
    eq('existing anon id sent', sentBody(state.mosCalls[0]).identity.anonymousIdentifier, 'existing-1');
    eq('existing anon cookie: not set again', anonCookies(res), []);
    eq('the origin cookie is left alone', header(res.headers, 'set-cookie'), ['wp_session=xyz; Path=/']);

    // The JWT fallback: MOS reports the JWT unauthenticated and hands back a fresh anonymous id.
    state = fresh({ respond: () => decisions({ identity: mosDecision('fallback-1') }) });
    res = await request(state, { headers: asReader('mos_user_jwt=j.w.t') });
    eq('jwt fallback sent', sentBody(state.mosCalls[0]).identity, { userJwt: 'j.w.t', createAnonymousIdentifierFallback: true });
    eq('jwt reported unauthenticated, no anon cookie: set', anonCookies(res), [`mos_anon_id=fallback-1; ${ANON_ATTRIBUTES}`]);

    state = fresh({ respond: () => decisions({ identity: mosDecision('fallback-1') }) });
    res = await request(state, { headers: asReader('mos_user_jwt=j.w.t; mos_anon_id=existing-1') });
    eq('jwt reported unauthenticated but the reader has an anon cookie: not set', anonCookies(res), []);

    state = fresh({ respond: () => decisions({ identity: { ...mosDecision('user-1'), isAuthenticated: true, authType: 'jwt' } }) });
    res = await request(state, { headers: asReader('mos_user_jwt=j.w.t') });
    eq('jwt authenticated: not set', anonCookies(res), []);

    state = fresh({ originSetCookies: [['set-cookie', 'mos_user_jwt=origin.jwt; Path=/']], respond: () => decisions({ identity: mosDecision('fallback-1') }) });
    res = await request(state, { headers: asReader('mos_anon_id=req-anon') });
    eq('the origin jwt hides the request anon cookie, so the fallback id is set', anonCookies(res), [`mos_anon_id=fallback-1; ${ANON_ATTRIBUTES}`]);

    state = fresh({ env: { ...ENV, MOS_ANON_FALLBACK: 'false' }, respond: () => decisions({ identity: mosDecision('fallback-1') }) });
    res = await request(state, { headers: asReader('mos_user_jwt=j.w.t') });
    eq('jwt with the fallback off: not set', anonCookies(res), []);

    state = fresh({ respond: () => decisions({ identity: mosDecision('') }) });
    res = await request(state, { headers: asReader('') });
    eq('MOS returns no identifier: not set', anonCookies(res), []);
}

section('cookies forwarded to decisions are decoded');
{
    const state = fresh({ env: { ...ENV, MOS_SURFACE_DECISIONS_COOKIES: '^wp_ ^theme$' } });
    await request(state, { headers: [['host', 'site.test'], ['cookie', 'theme=dark%20blue; wp_session=from-reader; other=1; mos_anon_id=a1']] });
    eq('matching cookies, decoded, origin wins', sentBody(state.mosCalls[0]).http.cookies, { theme: 'dark blue', wp_session: 'xyz' });
}

section('MOS_DECISIONS_PERCENT: sticky per reader through the bucket cookie (D4)');
{
    const env = { ...ENV, MOS_DECISIONS_PERCENT: '50' };
    const bucketCookie = (res) => header(res.headers, 'set-cookie').find((c) => c.startsWith('mos_bucket='));

    const called = async (token) => {
        const s = fresh({ env });
        const r = await request(s, { headers: [['host', 'site.test'], ['cookie', `mos_bucket=${token}`]] });
        return [s.mosCalls.length === 1, bucketCookie(r) === undefined];
    };
    const tokens = Array.from({ length: 40 }, (_, i) => `token-${i}`);
    const first = await Promise.all(tokens.map(called));
    const again = await Promise.all(tokens.map(called));
    eq('a reader with a token keeps it and gets the same answer every time', again, first);
    ok('no new token for a reader who has one', first.every(([, kept]) => kept));
    ok('some readers in, some out', first.some(([inSample]) => inSample) && first.some(([inSample]) => !inSample));

    // A new reader who lands in the rollout: the token is not an origin cookie and outlives a cookie reset.
    let inSample;
    for (let i = 0; i < 30 && !inSample; i++) {
        const s = fresh({ env: { ...env, MOS_SURFACE_DECISIONS_COOKIES: '^mos_' }, respond: () => decisions({ surfaceBehavior: { http: { cookies: ['reset=1'] } } }) });
        const r = await request(s);
        if (s.mosCalls.length === 1) inSample = { s, r };
    }
    ok('a new reader landed in the rollout', inSample);
    eq('the token is not forwarded as an origin cookie', sentBody(inSample.s.mosCalls[0]).http.cookies, undefined);
    eq('and survives a cookie reset, as the anon cookie does', setCookieNames(inSample.r), ['reset', 'mos_anon_id', 'mos_bucket']);
}

section('ignore patterns are regexes, anchored by the pattern');
{
    const state = fresh({ env: { ...ENV, MOS_IGNORE_PATTERNS: '^/tag/ \\.amp$' } });
    await request(state, { url: '/tag/news' });
    await request(state, { url: '/story.amp' });
    eq('matching paths: no MOS call', state.mosCalls.length, 0);
    await request(state, { url: '/tagged-story' });
    eq('/tagged-story is not matched by ^/tag/, so it is decided', state.mosCalls.length, 1);
}

section('gating by response, not by path guess');
{
    let state = fresh();
    await request(state, { url: '/story.json' });
    eq('HTML at an asset-looking path is decided (the path guess only picks accept-encoding, D7)', state.mosCalls.length, 1);

    state = fresh();
    const res = await request(state, { url: '/assets/app.css' });
    eq('static asset: no MOS call, untouched', [state.mosCalls.length, res.body], [0, 'body{}']);
}

section('range requests for pages get the whole page');
{
    const state = fresh();
    const res = await request(state, { headers: [['host', 'site.test'], ['range', 'bytes=0-9'], ['if-range', 'W/"abc"']] });
    eq('Range and If-Range not sent on', [header(state.originCalls[0].headers, 'range'), header(state.originCalls[0].headers, 'if-range')], [[], []]);
    eq('MOS got the whole page', sentPage(state.mosCalls[0]), ORIGIN_HTML);
    eq('the whole transformed page served', [res.status, res.body], [200, PAYWALLED_HTML]);
    eq('Accept-Ranges removed from the decided page', header(res.headers, 'accept-ranges'), []);

    const failed = await request(fresh({ mosFail: true }));
    eq('the page as served keeps Accept-Ranges', header(failed.headers, 'accept-ranges'), ['bytes']);

    const kept = fresh({ respond: () => decisions({ surfaceBehavior: { http: { addHeaders: [{ name: 'accept-ranges', value: 'none' }] } } }) });
    eq('a workflow can set Accept-Ranges', header((await request(kept)).headers, 'accept-ranges'), ['none']);

    // The path guess keeps Range on an asset-looking path, so a page there can come back partial (D22).
    const asset = fresh();
    const partial = await request(asset, { url: '/story.json', headers: [['host', 'site.test'], ['range', 'bytes=0-9']] });
    eq('a range of a page is served as it is, with no MOS call', [asset.mosCalls.length, partial.status, partial.body, header(partial.headers, 'content-range')],
        [0, 206, ORIGIN_HTML.slice(0, 10), [`bytes 0-9/${ORIGIN_HTML.length}`]]);
}

section('HTML Content-Type matched whatever its case');
{
    const state = fresh();
    await request(state, { url: '/upper' });
    eq('Text/HTML is decided', state.mosCalls.length, 1);
}

section('fail open on a MOS API error');
{
    // 400: a public key or a JSON line over 1 MiB. 403: whole-body mode is off for the org.
    for (const decisionsStatus of [400, 403, 500]) {
        const state = fresh({ decisionsStatus });
        const res = await request(state);
        eq(`API ${decisionsStatus}: the page as served`, [res.status, res.body, header(res.headers, 'set-cookie'), header(res.headers, 'cache-control')], [200, ORIGIN_HTML, ['wp_session=xyz; Path=/'], []]);
    }

    // The host fails the fetch when the response body errors, as MOS's does once a transform fails mid-page.
    const torn = await request(fresh({ mosFail: 'body_read' }));
    eq('body errors mid-page: the page as served', [torn.status, torn.body, header(torn.headers, 'cache-control')], [200, ORIGIN_HTML, []]);
}

section('partial env passes through');
{
    const state = fresh({ env: { MOS_HOST: 'https://api.mos.test' } });
    const res = await request(state);
    eq('incomplete config: no MOS call, page untouched', [state.mosCalls.length, res.body], [0, ORIGIN_HTML]);
    const endpoint = await request(state, { url: '/mos-endpoints/hello' });
    eq('and custom endpoints are not routed', [endpoint.shortCircuited, state.mosCalls.length], [false, 0]);
}

section('custom endpoints: request context header');
{
    const state = fresh();
    await request(state, { url: '/mos-endpoints/hello', headers: [['host', 'site.test'], ['cookie', 'mos_user_jwt=a.b.c; mos_anon_id=ignored']] });
    eq('identity from the request cookies, empty client metadata',
        header(state.mosCalls[0].headers, 'x-mos-endpoint-request-context'), ['{"identity":{"userJwt":"a.b.c","createAnonymousIdentifierFallback":true},"clientMetadata":{}}']);

    const minted = fresh();
    await request(minted, { url: '/mos-endpoints/hello' });
    eq('a reader with no cookies mints',
        header(minted.mosCalls[0].headers, 'x-mos-endpoint-request-context'), ['{"identity":{"createAnonymousIdentifier":true},"clientMetadata":{}}']);

    const forged = fresh();
    await request(forged, {
        url: '/mos-endpoints/hello',
        headers: [['host', 'site.test'], ['x-mos-key', 'PublicBearer forged'], ['x-mos-endpoint-request-context', '{"identity":{"userJwt":"forged"}}'], ['x-mos-proxy-version', '9.9.9']],
    });
    const headers = forged.mosCalls[0].headers;
    eq('client copies of the key and context header are overwritten', [header(headers, 'x-mos-key'), header(headers, 'x-mos-endpoint-request-context')],
        [['PublicBearer sk_live_ab12cd'], ['{"identity":{"createAnonymousIdentifier":true},"clientMetadata":{}}']]);
    eq('so is the version header', header(headers, 'x-mos-proxy-version'), [pkg.config.portedCoreVersion]);
}

section('default authenticated routes');
{
    const state = fresh();
    const res = await request(state, {
        method: 'POST',
        url: '/mos-api/access-checks',
        headers: [['content-type', 'application/json'], ['host', 'site.test']],
        body: '{"resourceId":"r1"}',
    });
    const call = state.mosCalls[0];
    eq('POST /mos-api/access-checks reaches /api/v1/access-checks', [res.shortCircuited, call.url], [true, 'https://api.mos.test/api/v1/access-checks']);
    eq('with PublicBearer and the secret key', header(call.headers, 'authorization'), ['PublicBearer sk_live_ab12cd']);
    eq('client body and minted identity merged', [sentBody(call).resourceId, sentBody(call).identity], ['r1', { createAnonymousIdentifier: true }]);

    const get = fresh();
    const page = await request(get, { url: '/mos-api/access-checks' });
    eq('a GET is not a route: it goes to the origin as a page', [page.shortCircuited, get.originCalls.length], [false, 1]);
}

section('identity from the origin Set-Cookie');
{
    const state = fresh({ originSetCookies: [['set-cookie', 'mos_user_jwt=origin.jwt; Path=/']] });
    await request(state, { headers: [['host', 'site.test'], ['cookie', 'mos_anon_id=req-anon; mos_user_jwt=req.jwt']] });
    eq('the origin jwt is the identity, the request cookies are ignored',
        sentBody(state.mosCalls[0]).identity, { userJwt: 'origin.jwt', createAnonymousIdentifierFallback: true });

    const custom = fresh({ originSetCookies: [['set-cookie', 'mos_user_jwt=origin.jwt; Path=/']] });
    await request(custom, { url: '/mos-endpoints/hello', headers: [['host', 'site.test'], ['cookie', 'mos_anon_id=req-anon']] });
    eq('custom endpoints use the request cookies only',
        header(custom.mosCalls[0].headers, 'x-mos-endpoint-request-context'), ['{"identity":{"anonymousIdentifier":"req-anon"},"clientMetadata":{}}']);
}

section('no-body statuses');
{
    const state = fresh({ respond: () => decisions({ surfaceBehavior: { http: { status: 204 } } }) });
    const res = await request(state);
    eq('a 204 override gives an empty body, even with no body key', [res.status, res.body], [204, '']);

    const blank = fresh({ respond: () => decisions({ surfaceBehavior: { http: { body: '' } } }) });
    const emptied = await request(blank);
    eq('an empty body replacement at 200 replaces the page', [emptied.status, emptied.body], [200, '']);

    const kept = fresh({ respond: () => decisions({ surfaceBehavior: { http: { status: 402 } } }) });
    const paid = await request(kept);
    eq('a 402 override keeps the page', [paid.status, paid.body], [402, ORIGIN_HTML]);
}

section('decision stream: a non-ASCII page passes byte for byte, ops and page together');
{
    const html = ORIGIN_HTML.replace('Free para.', 'Frée 🎉 para.');
    const state = fresh({ originHtml: html, respond: (sent, page) => ({ decision: decisions(), page: page.replace('<p>Paid para.</p>', '<div class="paywall">Subscribe ✓</div>') }) });
    const res = await request(state);
    eq('the page follows the newline byte for byte', sentPage(state.mosCalls[0]), html);
    eq('transformed page served', res.body, html.replace('<p>Paid para.</p>', '<div class="paywall">Subscribe ✓</div>'));
    eq('cached copy is the origin page', [...state.cache.values()].map((r) => r.body), [html]);

    const both = fresh({ respond: (sent, page) => ({ decision: decisions({ surfaceBehavior: { http: { status: 451 } } }), page: page.replace('Paid para.', 'X') }) });
    const both451 = await request(both);
    eq('status op and streamed page together', [both451.status, both451.body], [451, ORIGIN_HTML.replace('Paid para.', 'X')]);

    const empty = fresh({ respond: () => ({ decision: decisions(), page: '' }) });
    eq('an empty page after the newline replaces the page', (await request(empty)).body, '');
}

section('decision stream: only with a secret key (D9)');
{
    const state = fresh({
        env: { ...ENV, MOS_SECRET_KEY: 'pk_live_ab12cd' },
        respond: (sent, page) => decisions({ surfaceBehavior: { http: { addHeaders: [{ name: 'x-mos', value: page === null ? 'no-page' : 'page' }] } } }),
    });
    const res = await request(state);
    const call = state.mosCalls[0];
    eq('plain JSON, no http, no page', [header(call.headers, 'content-type'), call.body.includes('\n'), sentBody(call).http], [['application/json'], false, undefined]);
    eq('identifies as the plain client', header(call.headers, 'x-mos-proxy-client'), ['vip-edge-worker-poc']);
    eq('the decision still applies to the origin page', [res.body, header(res.headers, 'x-mos'), header(res.headers, 'cache-control')], [ORIGIN_HTML, ['no-page'], ['private, no-store']]);
}

section('decision stream: the JSON line never holds a raw newline');
{
    const state = fresh({ env: { ...ENV, MOS_SURFACE_DECISIONS_COOKIES: '^theme$' } });
    await request(state, { headers: [['host', 'site.test'], ['cookie', 'theme=dark%0Ablue']] });
    eq('a decoded newline is escaped in the JSON', sentBody(state.mosCalls[0]).http.cookies, { theme: 'dark\nblue' });
    eq('the first newline ends the JSON', sentPage(state.mosCalls[0]), ORIGIN_HTML);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
