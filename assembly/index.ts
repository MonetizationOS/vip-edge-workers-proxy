// POC: MOS proxy for WP-VIP edge workers.
//
// Runs in onClientResponse, after the cache: VIP serves the page from its cache or the
// origin as usual, and this worker sends it to MOS and swaps in what comes back. MOS
// applies componentBehaviors server-side and fills resource.meta from the page.
import { onClientRequest, onClientResponse, Request, Response } from "@automattic/vip-edge-workers-sdk/assembly/index";
import { Config, loadConfig } from "./config";
import { selectDecisionCookies, setCookieValue } from "./cookies";
import { fetchDecisions } from "./decisions";
import { buildResource, resourceFor } from "./resource";
import { sampleReader } from "./sampling";
import { apiEndpointsPath, handleAuthenticatedRoute, handleCustomEndpoint, identityForDecision, shouldSetAnonCookie } from "./endpoints";
import { clientIpFrom, mayBePage, wantsDecision } from "./http";
import { applyHttpOps, compileHttpBehavior, statusAllowsBody } from "./behavior";

export {
  alloc,
  on_client_request,
  on_client_response,
  // Custom endpoints forward the client body; authenticated routes read it as JSON.
  needs_client_request_body,
  // Buffers every client response, not just pages; anything else passes straight through.
  needs_client_response_body,
} from "@automattic/vip-edge-workers-sdk/assembly/index";

// Without an expiry the cookie lasts only as long as the browser keeps its session, which varies by
// browser. Not HttpOnly: sites read it from page scripts.
const ANON_COOKIE_ATTRIBUTES = "Path=/; Max-Age=31536000; Secure; SameSite=Lax";

/** MOS can only read an uncompressed page; a compressed one is served as it is (D7). */
function isUncompressed(resp: Response): bool {
  const encoding = resp.headers.get("content-encoding");
  return encoding === null || encoding.length == 0 || encoding.toLowerCase() == "identity";
}

onClientRequest((req: Request): void => {
  const cfg = loadConfig();
  if (!cfg.valid) return; // unconfigured: pass through untouched (D21)

  const path = req.path;
  const host = req.headers.get("host");
  const fullUrl = "https://" + (host === null ? "" : host) + req.url;

  // Stage 1a: custom endpoint routing (any method).
  const endpointsPath = apiEndpointsPath(cfg, path);
  if (endpointsPath !== null) {
    handleCustomEndpoint(cfg, req, endpointsPath);
    return;
  }

  // Stage 1b: authenticated API routing (POST/PUT/PATCH).
  if (handleAuthenticatedRoute(cfg, req, path, fullUrl)) return;

  // MOS needs the whole page uncompressed, which has to be asked for before the response exists.
  // Every page request asks for the same variant, so the cache still shares one copy.
  if (mayBePage(cfg, req)) {
    req.headers.set("accept-encoding", "identity");
    // Core refetches a partial page without these, which the worker cannot (D22).
    req.headers.delete("range");
    req.headers.delete("if-range");
  }
});

onClientResponse((resp: Response): void => {
  const cfg = loadConfig();
  if (!cfg.valid) return;

  // The client's request as it arrived, before onClientRequest.
  const req = resp.request;
  if (!wantsDecision(cfg, req, resp) || !isUncompressed(resp)) return;
  const sample = sampleReader(cfg, req);
  // Outside MOS_DECISIONS_PERCENT (D4): the page as served.
  if (sample.inSample) decide(cfg, req, resp);
  // Last, so the decision neither forwards it as an origin cookie nor replaces it.
  const bucketCookie = sample.setCookie;
  if (bucketCookie !== null) resp.headers.append("set-cookie", bucketCookie);
});

function decide(cfg: Config, req: Request, resp: Response): void {
  // The page goes as raw bytes after the JSON line and never becomes a string.
  const page = resp.body;
  if (page === null) return;

  const path = req.path;
  const host = req.headers.get("host");
  const ua = req.headers.get("user-agent");
  const xff = req.headers.get("x-forwarded-for");
  const referer = req.headers.get("referer");
  const setCookies = resp.headers.getSetCookie();
  const sentIdentity = identityForDecision(cfg, req.cookies, setCookies);
  const reply = fetchDecisions(
    cfg,
    sentIdentity,
    resourceFor(path, buildResource(req, resp)),
    "https://" + (host === null ? "" : host) + req.url,
    ua,
    clientIpFrom(xff),
    referer,
    selectDecisionCookies(cfg.decisionCookiePatterns, req.cookies, setCookies),
    resp.status,
    page,
  );
  if (reply === null) return; // fail open: the page as served (D12)
  const decisions = reply.decisions;
  const streamedPage = reply.page;

  // The served page is transformed, so its byte ranges aren't the origin's. Before the
  // behaviour ops, as core, so a workflow can set them.
  resp.headers.delete("accept-ranges");
  resp.headers.delete("content-range");

  // Identity is persisted before the behaviour ops, matching the upstream stage order,
  // so a workflow's cookie of the same name overrides it. Only when core would set it.
  const identifier = decisions.identity.identifier;
  let anonCookie: string | null = null;
  if (shouldSetAnonCookie(cfg, req.cookies, setCookies, sentIdentity, identifier, decisions.identity.isAuthenticated)) {
    anonCookie = cfg.anonCookie + "=" + identifier + "; " + ANON_COOKIE_ATTRIBUTES;
    resp.headers.append("set-cookie", anonCookie);
  }

  // The transformed page follows the JSON line. A workflow's own body stays in the JSON, in
  // surfaceBehavior.http.body, and MOS sends no page with it.
  const behavior = compileHttpBehavior(decisions.surfaceBehavior.http);
  if (behavior !== null) {
    const status = applyHttpOps(behavior.ops, resp.headers);
    // A `headers` or `cookies` replacement keeps the anonymous cookie, unless the workflow set its own.
    if (anonCookie !== null && setCookieValue(resp.headers.getSetCookie(), cfg.anonCookie) === null) {
      resp.headers.append("set-cookie", anonCookie);
    }
    if (status != 0) resp.status = <u16>status;
    if (behavior.hasBody) resp.setBodyText(behavior.body);
    else if (streamedPage !== null) resp.body = streamedPage;
    // Core nulls the body whenever the final status cannot carry one.
    if (!statusAllowsBody(<i32>resp.status)) resp.setBodyText("");
  } else if (streamedPage !== null) {
    resp.body = streamedPage;
  }

  // The reader's copy is personal (D8). The cached page underneath it is untouched.
  resp.headers.set("cache-control", "private, no-store");
}
