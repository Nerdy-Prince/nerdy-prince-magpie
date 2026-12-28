// ---------------------------------------------------------------------------
// Local / VPN endpoint policy.
//
// Pure helpers shared by the service worker and tests. A port number alone is
// never evidence for or against a media source: a local CDN can legitimately
// serve video on 127.0.0.1:8333, and a proxy/VPN control plane can listen on
// 127.0.0.1:1080. The decision is based on scheme, host class, content type,
// path shape, caller evidence and an explicit user allowlist of exact
// endpoints. No device port scanning or global proxy changes live here.
// ---------------------------------------------------------------------------

export const VPN_STATUS = Object.freeze({
  UNKNOWN: "unknown",
});

const CONTROL_PATH_RE = /(?:^|\/)(?:api|v1|v2|vpn|proxy|pac|clash|mihomo|sing-box|singbox|xray|v2ray|wireguard|tailscale|zerotier|health|status|metrics|kill[-_]?switch|config|settings|subscription)(?:\/|$)/i;

/** True when the URL uses loopback/private/link-local addressing. */
export function isLocalAddress(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    return false;
  }
  return isLocalHost(u.hostname);
}

export function isLocalHost(hostRaw) {
  let host = String(hostRaw || "").trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  // IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (mapped) host = mapped[1];
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map((n) => Number(n));
    if (parts.some((n) => n < 0 || n > 255)) return false;
    const [a, b] = parts;
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  // IPv6 loopback / unique-local / link-local
  const clean = host.replace(/%.*$/, "");
  if (clean === "::1" || clean === "0:0:0:0:0:0:0:1") return true;
  if (/^f[cd][0-9a-f]{0,2}:/i.test(clean) || /^fe[89ab][0-9a-f]:/i.test(clean)) return true;
  return false;
}

/** Normalize a user exception (URL or origin+path) to a comparable key. */
export function endpointKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.origin}${path}`;
  } catch {
    return "";
  }
}

/** Exact endpoint (origin+path) or URL prefix match against user exceptions. */
export function isAllowlistedEndpoint(rawUrl, exceptions = []) {
  const key = endpointKey(rawUrl);
  if (!key) return false;
  for (const entry of Array.isArray(exceptions) ? exceptions : []) {
    const allow = endpointKey(entry);
    if (!allow) continue;
    if (key === allow) return true;
    // Allow a trailing slash prefix when the user explicitly wrote a folder.
    try {
      const eu = new URL(String(entry).trim());
      const u = new URL(String(rawUrl));
      if (eu.pathname.endsWith("/") && u.origin === eu.origin && u.pathname.startsWith(eu.pathname)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function sanitizeExceptions(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const key = endpointKey(raw);
    if (!key) continue;
    if (!out.includes(key)) out.push(key);
  }
  return out.slice(0, 100);
}

function isMediaContentType(contentType) {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!ct) return false;
  return (
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    /apple\.mpegurl|x-mpegurl|mpegurl|dash\+xml|mp2t|iso\.segment/i.test(ct)
  );
}

function isDefinitelyNonMediaContentType(contentType) {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!ct) return false;
  if (isMediaContentType(ct)) return false;
  // octet-stream is ambiguous (many media servers use it) so it is not a veto.
  if (ct === "application/octet-stream" || ct.startsWith("application/vnd.apple")) return false;
  return /^(text\/|application\/(?:json|javascript|x-javascript|xml|xhtml\+xml|pdf)|image\/)/i.test(ct);
}

/**
 * Decide whether a URL observed in a tab is an acceptable media candidate.
 *
 * @param {string} rawUrl
 * @param {object} [opts]
 *   contentType: response header MIME when available
 *   hasMediaExtension: URL path has a known media extension
 *   evidence: "network-media" | "dom-media" | "link" | "overlay" | "unknown"
 *   exceptions: exact user endpoints allowed for local sources
 * @returns {{allowed:boolean, reason:string, local:boolean}}
 */
export function evaluateMediaEndpoint(rawUrl, opts = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || ""));
  } catch {
    return { allowed: false, reason: "invalid-url", local: false };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { allowed: false, reason: "unsupported-scheme", local: false };
  }
  const local = isLocalHost(u.hostname);
  const contentType = String(opts.contentType || "");
  const hasMediaExt = opts.hasMediaExtension === true;
  const controlPath = CONTROL_PATH_RE.test(u.pathname);

  if (!local) {
    // Remote endpoints keep the existing classifier's verdict; known proxy
    // control-plane paths are rejected only when they carry no media evidence.
    if (controlPath && isDefinitelyNonMediaContentType(contentType)) {
      return { allowed: false, reason: "control-plane", local: false };
    }
    return { allowed: true, reason: "remote", local: false };
  }

  if (isAllowlistedEndpoint(rawUrl, opts.exceptions)) {
    return { allowed: true, reason: "user-exception", local: true };
  }
  if (isMediaContentType(contentType)) {
    return { allowed: true, reason: "media-content-type", local: true };
  }
  if (isDefinitelyNonMediaContentType(contentType)) {
    return { allowed: false, reason: "non-media-content-type", local: true };
  }
  if (controlPath) {
    return { allowed: false, reason: "local-control-plane", local: true };
  }
  const evidence = String(opts.evidence || "");
  if (hasMediaExt) {
    // A local URL whose path has a real media extension and does not look like
    // a control-plane API is accepted (a local CDN/fixture server is valid).
    return { allowed: true, reason: "local-media-path", local: true };
  }
  if (evidence === "network-media" || evidence === "dom-media") {
    return { allowed: true, reason: `local-${evidence}`, local: true };
  }
  // No positive media evidence on a local address: do not pollute the UI with
  // arbitrary localhost ports/services.
  return { allowed: false, reason: "local-no-media-evidence", local: true };
}

/** Honest status for the VPN/proxy feature: we do not inspect system ports. */
export function networkStatus() {
  return {
    ok: true,
    vpn: VPN_STATUS.UNKNOWN,
    reason: "Magpie does not scan local ports or read the browser/system proxy configuration; VPN/proxy state is unknown.",
    checkedAt: Date.now(),
  };
}
