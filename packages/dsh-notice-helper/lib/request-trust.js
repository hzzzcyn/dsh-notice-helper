/**
 * Request trust fence for the /dsh-notice-helper route (0.12.0).
 *
 * Semantics mirror the DSH kernel fence
 * (@deepseek-ai/dsh-client-connection src/api-request-trust.ts,
 * isTrustedApiRequest) but are re-implemented here standalone: this module
 * imports nothing at all (URL is a global), so the package keeps its
 * zero-runtime-dependency rule and never reaches into host internals.
 *
 * Three fences, checked in order:
 *   1. Host (every request, DNS-rebinding defense): the Host header must be
 *      present and name the loopback, an extra authority from
 *      DSH_NOTICE_TRUST_HOSTS, or the web server's declared origin authority.
 *      There is no marker shortcut: a plain-HTTP browser read sends neither
 *      Origin nor Fetch-Metadata, so Host is the one header rebinding cannot
 *      forge.
 *   2. sec-fetch-site: an explicit `cross-site` marker is refused regardless
 *      of anything else.
 *   3. Origin: when a browser attaches an Origin it must name exactly the
 *      Host authority (same-origin). An absent Origin passes — curl, node
 *      clients and the DSH desktop IPC bridge send none. The opaque `null`
 *      origin (sandboxed iframes, file: pages) is refused.
 *
 * checkRequestTrust never throws: every parse failure is a `trusted: false`
 * verdict, so a malformed request can never take the route down. Like the
 * kernel fence, this decides request shape only; it never establishes
 * identity.
 */

const HTTP_SCHEME = 'http:';

/**
 * One header value from a Node incoming-headers object or a Headers-like
 * instance. Lookup is case-insensitive and never throws.
 */
function readHeader(headers, name) {
  try {
    if (headers === undefined || headers === null) return undefined;
    if (typeof headers.get === 'function') {
      const value = headers.get(name);
      if (typeof value === 'string') return value;
      if (value === null) return undefined;
    }
    const key = String(name).toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === key && typeof v === 'string') return v;
    }
  } catch {
    // fall through: unreadable headers are untrusted, not fatal
  }
  return undefined;
}

/** WHATWG URL of a bare authority (`host` / `host:port`), or undefined. */
function parseAuthority(authority, scheme = HTTP_SCHEME) {
  try {
    // http: is a WHATWG "special scheme": parsing yields a non-empty
    // hostname or throws.
    return new URL(`${scheme}//${authority}`);
  } catch {
    return undefined;
  }
}

/** localhost, `[::1]`, or any IPv4 address in 127.0.0.0/8 (brackets kept). */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  return parts.length === 4
    && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * Canonical form of a parsed entry: `hostname` when no port was written,
 * else `hostname:port`. A port counts as explicit when either special scheme
 * parses it (`:80` / `:443` stay explicit), matching the kernel fence.
 */
function canonicalAuthority(entry, entryUrl) {
  let otherPort = '';
  try {
    otherPort = new URL(`${entryUrl.protocol === 'http:' ? 'https:' : 'http:'}//${entry}`).port;
  } catch {
    otherPort = '';
  }
  const port = entryUrl.port !== '' ? entryUrl.port : otherPort;
  return port === '' ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}

/**
 * Whether the request authority matches one extra-host entry. An entry with
 * an explicit port matches that exact authority; a port-less entry matches
 * the hostname on any port. Both sides compare through URL normalization, so
 * case never decides trust and IPv6 brackets survive. Entries that parsing
 * would rewrite (user@host, paths, queries, percent-encoding) are refused:
 * the escape hatch grants bare host[:port] authorities, nothing else.
 */
function isTrustedAuthority(hostUrl, entries, protocol) {
  return entries.some((entry) => {
    if (!/^[A-Za-z0-9._\-\[\]:]+$/.test(entry)) return false;
    const entryUrl = parseAuthority(entry, protocol);
    if (entryUrl === undefined) return false;
    return canonicalAuthority(entry, entryUrl) === entryUrl.hostname
      ? entryUrl.hostname === hostUrl.hostname
      : entryUrl.host === hostUrl.host;
  });
}

/** `host[:port]` of the declared origin URL, or undefined when unusable. */
function declaredOriginAuthority(origin) {
  if (typeof origin !== 'string' || origin.trim() === '') return undefined;
  try {
    const url = new URL(origin.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url.host;
  } catch {
    return undefined;
  }
}

/**
 * Whether the verbatim Origin header names the same authority as the (already
 * fence-accepted) Host, compared under the Origin's own http(s) scheme so
 * default ports normalize consistently. Any other scheme (file:, ftp:) fails
 * here rather than matching by hostname alone.
 */
function isSameAuthorityOrigin(originHeader, host) {
  let originUrl;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  const scheme = originUrl.protocol === 'https:'
    ? 'https:'
    : originUrl.protocol === 'http:' ? 'http:' : undefined;
  if (scheme === undefined) return false;
  const hostUrl = parseAuthority(host, scheme);
  return hostUrl !== undefined && originUrl.host === hostUrl.host;
}

/** Sandboxed iframes / file: pages send the opaque origin literal `null`. */
function isOpaqueOrigin(value) {
  return value.trim().toLowerCase() === 'null';
}

/** `A,B,C` string or array -> trimmed entry list; anything else is ignored. */
function normalizeExtraHosts(value) {
  try {
    if (typeof value === 'string') {
      return value.split(',').map((part) => part.trim()).filter((part) => part !== '');
    }
    if (Array.isArray(value)) {
      return value
        .map((part) => (typeof part === 'string' ? part.trim() : ''))
        .filter((part) => part !== '');
    }
  } catch {
    // fall through
  }
  return [];
}

/**
 * Decide whether one request may reach the route handler.
 * @param req - anything shaped like a Node request (only `headers` is read;
 *   a bare headers object is also accepted).
 * @param options.origin - the web server's declared origin
 *   (ctx.webServer.getOrigin()); may be null.
 * @param options.extraHosts - DSH_NOTICE_TRUST_HOSTS value (comma-separated
 *   string) or a list of `host` / `host:port` entries.
 * @returns `{ trusted: true }` or
 *   `{ trusted: false, fence: 'host' | 'cross-site' | 'origin' }`.
 */
export function checkRequestTrust(req, options = {}) {
  try {
    const headers = req && typeof req === 'object'
      ? (req.headers !== undefined ? req.headers : req)
      : undefined;
    const declared = declaredOriginAuthority(options?.origin);
    const extraHosts = normalizeExtraHosts(options?.extraHosts);

    // Fence 1 — Host (DNS rebinding): every request must carry a Host that
    // names this server.
    const host = readHeader(headers, 'host');
    if (typeof host !== 'string' || host.trim() === '') return { trusted: false, fence: 'host' };
    const hostUrl = parseAuthority(host.trim(), HTTP_SCHEME);
    if (hostUrl === undefined) return { trusted: false, fence: 'host' };
    if (!isLoopbackHostname(hostUrl.hostname)
      && !isTrustedAuthority(hostUrl, extraHosts, HTTP_SCHEME)
      && (declared === undefined || hostUrl.host !== declared)) {
      return { trusted: false, fence: 'host' };
    }

    // Fence 2 — Fetch Metadata: an explicit cross-site marker is refused
    // regardless of Origin.
    const site = readHeader(headers, 'sec-fetch-site');
    if (typeof site === 'string' && site.trim().toLowerCase() === 'cross-site') {
      return { trusted: false, fence: 'cross-site' };
    }

    // Fence 3 — Origin: same-origin only. No Origin header passes; the
    // opaque `null` and any foreign authority fail.
    const originHeader = readHeader(headers, 'origin');
    if (originHeader === undefined) return { trusted: true };
    if (isOpaqueOrigin(originHeader)) return { trusted: false, fence: 'origin' };
    return isSameAuthorityOrigin(originHeader, host.trim())
      ? { trusted: true }
      : { trusted: false, fence: 'origin' };
  } catch {
    // Any unexpected input shape is untrusted, never a crash.
    return { trusted: false, fence: 'host' };
  }
}
