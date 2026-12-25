import dns from 'dns/promises';
import net from 'net';

export interface ExtractedPageLink {
  text: string;
  url: string;
}

export interface FetchedWebPage {
  url: string;
  finalUrl: string;
  title: string;
  description: string;
  content: string;
  links: ExtractedPageLink[];
  embedAllowed: boolean;
  fetchedAt: string;
}

function isPrivateIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::1' || norm === '::' || norm.startsWith('fc') || norm.startsWith('fd')) {
      return true;
    }
    if (norm.startsWith('fe80:')) return true;
    if (norm.startsWith('::ffff:')) {
      return isPrivateIp(norm.slice('::ffff:'.length));
    }
    return false;
  }
  return true;
}

export async function validateSafePublicUrl(rawUrl: string): Promise<URL> {
  let candidate = rawUrl.trim();
  if (!candidate) {
    throw new Error('Please enter a valid URL.');
  }
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS web pages are allowed.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Local or private addresses are blocked for security.');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error('Private IP addresses are blocked for security.');
    }
    return parsed;
  }

  try {
    const resolved = await dns.lookup(host, { all: true });
    if (!resolved.length || resolved.some((r) => isPrivateIp(r.address))) {
      throw new Error('This domain resolves to a private network address and cannot be accessed.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('private network')) throw err;
    throw new Error('Could not resolve that website address.');
  }

  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function extractTagText(html: string, regex: RegExp): string {
  const m = html.match(regex);
  if (!m?.[1]) return '';
  return decodeHtmlEntities(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

export async function fetchWebPage(rawUrl: string): Promise<FetchedWebPage> {
  const safeUrl = await validateSafePublicUrl(rawUrl);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);

  let res: Response;
  try {
    res = await fetch(safeUrl.toString(), {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; RINBrowserReader/1.0)',
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
      },
    });
  } catch {
    throw new Error('Website did not respond in time.');
  } finally {
    clearTimeout(timeout);
  }

  // Re-validate final redirect target against SSRF
  const finalUrlObj = await validateSafePublicUrl(res.url || safeUrl.toString());

  const xfo = (res.headers.get('x-frame-options') || '').toLowerCase();
  const csp = (res.headers.get('content-security-policy') || '').toLowerCase();
  const embedAllowed =
    !xfo.includes('deny') &&
    !xfo.includes('sameorigin') &&
    !csp.includes('frame-ancestors \'none\'') &&
    !csp.includes('frame-ancestors \'self\'');

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const rawBody = (await res.text()).slice(0, 650_000);

  if (contentType.includes('text/plain')) {
    return {
      url: safeUrl.toString(),
      finalUrl: finalUrlObj.toString(),
      title: finalUrlObj.hostname,
      description: '',
      content: rawBody.slice(0, 12_000),
      links: [],
      embedAllowed,
      fetchedAt: new Date().toISOString(),
    };
  }

  const title =
    extractTagText(rawBody, /<title[^>]*>([\s\S]*?)<\/title>/i) || finalUrlObj.hostname;

  const descMatch =
    rawBody.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
    rawBody.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i);
  const description = descMatch?.[1] ? decodeHtmlEntities(descMatch[1].trim()) : '';

  // Extract safe clickable links
  const links: ExtractedPageLink[] = [];
  const seen = new Set<string>();
  const linkRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(rawBody)) !== null && links.length < 36) {
    const rawHref = match[1].trim();
    const label = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
    if (!label || label.length < 2 || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) {
      continue;
    }
    try {
      const resolved = new URL(rawHref, finalUrlObj.toString());
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
      if (seen.has(resolved.toString())) continue;
      seen.add(resolved.toString());
      links.push({ text: label.slice(0, 90), url: resolved.toString() });
    } catch {
      // skip invalid href
    }
  }

  // Strip script, style, svg, nav, noscript before extracting readable text
  const cleanedHtml = rawBody
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<\/?(p|div|br|li|h1|h2|h3|h4|tr|section|article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = decodeHtmlEntities(cleanedHtml)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 2)
    .slice(0, 260)
    .join('\n\n')
    .slice(0, 14_000);

  return {
    url: safeUrl.toString(),
    finalUrl: finalUrlObj.toString(),
    title,
    description,
    content: text || 'No readable text content found on this page. You can open it directly in a new external window.',
    links,
    embedAllowed,
    fetchedAt: new Date().toISOString(),
  };
}
