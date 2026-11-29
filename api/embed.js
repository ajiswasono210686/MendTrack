const fs = require('fs');
const path = require('path');

const DEFAULT_SUPABASE_URL = 'https://ncobbhceczfpxosgszwz.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5jb2JiaGNlY3pmcHhvc2dzend6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTUwMDIwMTMsImV4cCI6MjExMDU3ODAxM30.ubndmziwjFh2hfxCG3PYrGxnnddYnhXwHYPGC_3MSao';

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;
const VALID_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VALID_WILDCARD_HOST_RE = /^\*\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const FETCH_TIMEOUT_MS = 4000;

let cachedEmbedHtml = null;

function readEmbedHtml() {
  if (cachedEmbedHtml !== null) return cachedEmbedHtml;
  const htmlPath = path.join(process.cwd(), 'embed.html');
  cachedEmbedHtml = fs.readFileSync(htmlPath, 'utf8');
  return cachedEmbedHtml;
}

function extractSlug(req) {
  const fromQuery = req && req.query && typeof req.query.slug === 'string' ? req.query.slug : '';
  if (fromQuery) {
    const clean = fromQuery.trim().toLowerCase();
    return SLUG_REGEX.test(clean) ? clean : '';
  }
  const rawUrl = String((req && req.url) || '');
  const pathname = rawUrl.split('?')[0] || '';
  const match = /^\/embed\/([^/]+)\/?$/i.exec(pathname);
  if (match && match[1]) {
    const clean = decodeURIComponent(match[1]).trim().toLowerCase();
    return SLUG_REGEX.test(clean) ? clean : '';
  }
  return '';
}

function sanitizeOrigin(raw) {
  const input = String(raw || '').trim().toLowerCase();
  if (!input || input.length > 200 || /[\s;"'<>\\]/.test(input)) return null;

  if (input.startsWith('https://*.')) {
    const rest = input.slice('https://'.length);
    const parts = rest.split(':');
    if (parts.length > 2) return null;
    const [hostPart, portPart] = parts;
    if (!VALID_WILDCARD_HOST_RE.test(hostPart)) return null;
    if (portPart !== undefined) {
      if (!/^\d{1,5}$/.test(portPart)) return null;
      const portNum = Number(portPart);
      if (portNum < 1 || portNum > 65535) return null;
      return `https://${hostPart}:${portNum}`;
    }
    return `https://${hostPart}`;
  }

  try {
    const parsed = new URL(input);
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname && parsed.pathname !== '/') return null;
    if (parsed.search || parsed.hash) return null;

    if (parsed.protocol === 'https:') {
      if (!VALID_HOSTNAME_RE.test(parsed.hostname)) return null;
      return parsed.origin.toLowerCase();
    }

    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.origin.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeOriginsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const list = [];
  for (const item of rawList) {
    const clean = sanitizeOrigin(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      list.push(clean);
      if (list.length >= 20) break;
    }
  }
  return list;
}

function buildFrameAncestorsCsp(configResult) {
  if (!configResult || configResult.invalidSlug || configResult.found === false) {
    return "frame-ancestors 'none'";
  }
  if (configResult.upstreamError) {
    // Fail closed to same-origin when upstream config lookup times out.
    return "frame-ancestors 'self'";
  }

  const embed = configResult.embed && typeof configResult.embed === 'object' ? configResult.embed : {};
  if (!embed.enabled) {
    return "frame-ancestors 'self'";
  }

  const allowed = sanitizeOriginsList(embed.allowed_domains);
  if (embed.allow_all_https) {
    const localOrigins = allowed.filter((o) => o.startsWith('http://localhost') || o.startsWith('http://127.0.0.1'));
    const sources = ["'self'", 'https:', ...localOrigins];
    return `frame-ancestors ${sources.join(' ')}`;
  }

  if (allowed.length === 0) {
    // Fail-closed default: external sites are blocked until at least one domain is whitelisted.
    return "frame-ancestors 'self'";
  }

  return `frame-ancestors 'self' ${allowed.join(' ')}`;
}

async function fetchTenantEmbedConfig(slug) {
  const supabaseUrl = String(process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim().replace(/\/+$/, '');
  const anonKey = String(process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
  const endpoint = `${supabaseUrl}/functions/v1/public-tracker`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: anonKey,
        Authorization: `Bearer ${anonKey}`,
      },
      body: JSON.stringify({ action: 'embed_config', slug }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return { upstreamError: true };
    }

    const data = await response.json();
    if (!data || typeof data !== 'object') {
      return { upstreamError: true };
    }
    return data;
  } catch {
    return { upstreamError: true };
  } finally {
    clearTimeout(timer);
  }
}

async function handler(req, res) {
  const method = String((req && req.method) || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.status(405).send('Method Not Allowed');
    return;
  }

  const slug = extractSlug(req);
  let configResult;
  if (!slug) {
    configResult = { invalidSlug: true, found: false };
  } else {
    configResult = await fetchTenantEmbedConfig(slug);
  }

  const csp = buildFrameAncestorsCsp(configResult);

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (method === 'HEAD') {
    res.status(200).end();
    return;
  }

  try {
    const html = readEmbedHtml();
    res.status(200).send(html);
  } catch {
    res.status(500).send('<!DOCTYPE html><html lang="en"><body>Embed shell unavailable.</body></html>');
  }
}

handler._helpers = {
  extractSlug,
  sanitizeOrigin,
  sanitizeOriginsList,
  buildFrameAncestorsCsp,
};

module.exports = handler;
