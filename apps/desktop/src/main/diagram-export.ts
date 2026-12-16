import { BridgeError } from './faults';
import { rendererPath } from './paths';

export const MAX_PNG_BYTES = 16 * 1024 * 1024;
export const MAX_PNG_BASE64_CHARS = Math.ceil(MAX_PNG_BYTES / 3) * 4 + 64;
export const MAX_SVG_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_HTML_BYTES = 8 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DATA_URI_PREFIX = /^data:image\/png;base64,/iu;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/u;
const SAFE_DATA_IMAGE_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/iu;
const SAFE_DATA_FONT_URI_RE = /^data:font\/(?:woff|woff2|ttf|otf);base64,[A-Za-z0-9+/=\s]+$/iu;

const STANDARD_XMLNS_RE =
  /^https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace|2000\/xmlns\/?|1999\/xhtml|2001\/XMLSchema(?:-instance)?)\/?$/iu;
const VALID_XMLNS_ATTR_RE =
  /\bxmlns(?::[A-Za-z0-9_-]+)?\s*=\s*(?:"https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace|2000\/xmlns\/?|1999\/xhtml|2001\/XMLSchema(?:-instance)?)\/?"|'https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink|XML\/1998\/namespace|2000\/xmlns\/?|1999\/xhtml|2001\/XMLSchema(?:-instance)?)\/?')/giu;

const FORBIDDEN_TAG_NAMES = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'frame',
  'frameset',
  'portal',
]);

const URI_ATTR_NAMES = new Set([
  'src',
  'href',
  'xlink:href',
  'action',
  'formaction',
  'poster',
  'data',
  'codebase',
  'cite',
  'background',
  'srcset',
  'ping',
  'dynsrc',
  'lowsrc',
  'manifest',
  'profile',
]);

const ANIMATION_VALUE_ATTR_NAMES = new Set(['from', 'to', 'values', 'by']);

export const PRINT_PDF_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; script-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/giu, (match, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    switch ((named as string).toLowerCase()) {
      case 'colon': return ':';
      case 'tab': return '\t';
      case 'newline': return '\n';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'lt': return '<';
      case 'gt': return '>';
      case 'amp': return '&';
      default: return match;
    }
  });
}

function stripAsciiControlAndSpace(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) out += input[i];
  }
  return out;
}

function decodeCssEscapes(input: string): string {
  return input.replace(/\\([0-9a-f]{1,6})\s?/giu, (match, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function isSafeUriValue(rawValue: string): boolean {
  const decoded = decodeHtmlEntities(rawValue).trim();
  if (decoded.length === 0) return true;
  const compact = stripAsciiControlAndSpace(decoded);
  if (compact.length === 0) return true;
  if (/(?:javascript|vbscript):/iu.test(compact)) return false;
  if (/https?:\/\//iu.test(compact)) return false;
  if (/^(?:file|ftp|ws|wss|blob|filesystem):/iu.test(compact)) return false;
  if (compact.startsWith('//')) return false;
  if (/^data:/iu.test(compact)) {
    return SAFE_DATA_IMAGE_URI_RE.test(decoded);
  }
  return true;
}

function isSafeSrcsetValue(rawValue: string): boolean {
  const decoded = decodeHtmlEntities(rawValue);
  for (const part of decoded.split(',')) {
    const candidate = part.trim().split(/\s+/u)[0] ?? '';
    if (candidate && !isSafeUriValue(candidate)) return false;
  }
  return true;
}

function isSafeCssUrl(rawUrl: string): boolean {
  const trimmed = decodeCssEscapes(decodeHtmlEntities(rawUrl)).trim().replace(/^['"]|['"]$/gu, '').trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith('#')) return !/[\s<>'"]/u.test(trimmed);
  const compact = stripAsciiControlAndSpace(trimmed);
  if (/(?:javascript|vbscript):/iu.test(compact)) return false;
  if (/https?:\/\//iu.test(compact)) return false;
  if (/^(?:file|ftp|ws|wss|blob|filesystem):/iu.test(compact)) return false;
  if (compact.startsWith('//')) return false;
  if (/^data:/iu.test(compact)) {
    return SAFE_DATA_IMAGE_URI_RE.test(trimmed) || SAFE_DATA_FONT_URI_RE.test(trimmed);
  }
  return false;
}

function validateSafeCss(css: string, label: string): void {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, ' ');
  const normalized = decodeCssEscapes(decodeHtmlEntities(withoutComments));
  const compact = stripAsciiControlAndSpace(normalized);
  if (
    /@import\b/iu.test(normalized) ||
    /expression\s*\(/iu.test(normalized) ||
    /-moz-binding\s*:/iu.test(normalized) ||
    /behavior\s*:/iu.test(normalized) ||
    /(?:javascript|vbscript):/iu.test(compact)
  ) {
    throw new BridgeError('BAD_PARAMS', `${label}包含不安全的样式指令。`);
  }
  const urlRe = /url\s*\(([^)]*)\)/giu;
  let match = urlRe.exec(normalized);
  while (match !== null) {
    if (!isSafeCssUrl(match[1])) {
      throw new BridgeError('BAD_PARAMS', `${label}包含禁止的外链或不安全资源地址。`);
    }
    match = urlRe.exec(normalized);
  }
  if (/https?:\/\//iu.test(compact)) {
    throw new BridgeError('BAD_PARAMS', `${label}包含禁止的外部 HTTP(S) 链接。`);
  }
}

interface ParsedAttr {
  name: string;
  value: string;
}

function parseTagAttributes(body: string): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  const len = body.length;
  while (i < len) {
    while (i < len && (/[\s/]/u.test(body[i]))) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/u.test(body[i])) i++;
    const name = body.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/u.test(body[i])) i++;
    let value = '';
    if (i < len && body[i] === '=') {
      i++;
      while (i < len && /\s/u.test(body[i])) i++;
      if (i < len && (body[i] === '"' || body[i] === "'")) {
        const quote = body[i++];
        const valStart = i;
        while (i < len && body[i] !== quote) i++;
        value = body.slice(valStart, i);
        if (i < len && body[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/u.test(body[i])) i++;
        value = body.slice(valStart, i);
      }
    }
    attrs.push({ name, value });
  }
  return attrs;
}

function scanMarkupSecurity(markup: string, mode: 'svg' | 'html', label: string): void {
  const len = markup.length;
  let i = 0;
  while (i < len) {
    const lt = markup.indexOf('<', i);
    if (lt === -1) break;
    // HTML/XML comments
    if (markup.startsWith('<!--', lt)) {
      const endComment = markup.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new BridgeError('BAD_PARAMS', `${label}包含未闭合的注释。`);
      }
      i = endComment + 3;
      continue;
    }
    // CDATA sections
    if (markup.startsWith('<![CDATA[', lt)) {
      const endCdata = markup.indexOf(']]>', lt + 9);
      if (endCdata === -1) {
        throw new BridgeError('BAD_PARAMS', `${label}包含未闭合的 CDATA 块。`);
      }
      i = endCdata + 3;
      continue;
    }
    // Processing instructions (<?xml ...?>) or DOCTYPE (<!DOCTYPE ...>)
    if (markup[lt + 1] === '?' || markup[lt + 1] === '!') {
      const endDecl = markup.indexOf('>', lt + 2);
      if (endDecl === -1) {
        throw new BridgeError('BAD_PARAMS', `${label}包含未闭合的声明标签。`);
      }
      const decl = markup.slice(lt, endDecl + 1);
      if (/<!\s*(?:entity|doctype\b[^>]*\b(?:system|public)\b)/iu.test(decl)) {
        throw new BridgeError('BAD_PARAMS', `${label}包含禁止的外部实体或 DTD 声明。`);
      }
      i = endDecl + 1;
      continue;
    }

    // Only '<tag' or '</tag' starts a markup tag; plain-text '< 5' or 'a < b' is not a tag.
    if (lt + 1 >= len || !/^[A-Za-z/]/u.test(markup[lt + 1])) {
      i = lt + 1;
      continue;
    }

    // Regular opening/closing tag: locate closing '>' respecting quotes
    let j = lt + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = markup[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    const rawInside = markup.slice(lt + 1, j);
    const isClosing = rawInside.startsWith('/');
    const nameSlice = isClosing ? rawInside.slice(1).trimStart() : rawInside;
    const tagMatch = /^([A-Za-z][A-Za-z0-9:_-]*)/u.exec(nameSlice);
    if (!tagMatch) {
      i = lt + 1;
      continue;
    }
    const tagName = tagMatch[1].toLowerCase();
    const localTagName = tagName.includes(':') ? tagName.slice(tagName.indexOf(':') + 1) : tagName;

    if (FORBIDDEN_TAG_NAMES.has(tagName) || FORBIDDEN_TAG_NAMES.has(localTagName)) {
      throw new BridgeError('BAD_PARAMS', `${label}包含禁止的标签 <${tagName}>。`);
    }

    if (!isClosing) {
      const attrBody = nameSlice.slice(tagMatch[0].length);
      const attrs = parseTagAttributes(attrBody);
      for (const attr of attrs) {
        const attrName = attr.name.toLowerCase();
        if (/^on\w+$/iu.test(attrName)) {
          throw new BridgeError('BAD_PARAMS', `${label}包含禁止的事件属性 ${attr.name}。`);
        }
        if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
          const ns = decodeHtmlEntities(attr.value).trim();
          if (!STANDARD_XMLNS_RE.test(ns)) {
            throw new BridgeError('BAD_PARAMS', `${label}包含不受支持的外部 XML 命名空间。`);
          }
          continue;
        }
        if (tagName === 'meta' && attrName === 'http-equiv') {
          throw new BridgeError('BAD_PARAMS', `${label}包含禁止的 meta http-equiv 指令。`);
        }
        if (tagName === 'link' && (attrName === 'href' || attrName === 'src')) {
          throw new BridgeError('BAD_PARAMS', `${label}禁止通过 link 标签加载外部资源。`);
        }
        if (attrName === 'style') {
          validateSafeCss(attr.value, label);
          continue;
        }
        if (attrName === 'srcset') {
          if (!isSafeSrcsetValue(attr.value)) {
            throw new BridgeError('BAD_PARAMS', `${label}包含禁止的外部 srcset 资源地址。`);
          }
          continue;
        }
        if (URI_ATTR_NAMES.has(attrName) || ANIMATION_VALUE_ATTR_NAMES.has(attrName)) {
          if (!isSafeUriValue(attr.value)) {
            throw new BridgeError('BAD_PARAMS', `${label}包含禁止的外部链接或脚本协议。`);
          }
          continue;
        }
        const decodedVal = decodeHtmlEntities(attr.value);
        const compactVal = stripAsciiControlAndSpace(decodedVal);
        if (/(?:javascript|vbscript):/iu.test(compactVal) || /data:text\/html/iu.test(compactVal)) {
          throw new BridgeError('BAD_PARAMS', `${label}包含禁止的脚本协议。`);
        }
        if (mode === 'svg' && /https?:\/\//iu.test(decodedVal)) {
          throw new BridgeError('BAD_PARAMS', `${label}包含禁止的外部 HTTP(S) 链接。`);
        }
      }

      // Inspect <style>...</style> content
      if (localTagName === 'style' && !rawInside.trimEnd().endsWith('/')) {
        const closeMatch = /<\/\s*(?:[A-Za-z0-9_-]+:)?style\s*>/iu.exec(markup.slice(j + 1));
        if (!closeMatch) {
          throw new BridgeError('BAD_PARAMS', `${label}包含未闭合的 style 标签。`);
        }
        const cssBody = markup.slice(j + 1, j + 1 + closeMatch.index);
        validateSafeCss(cssBody, label);
        i = j + 1 + closeMatch.index + closeMatch[0].length;
        continue;
      }
    }

    i = j < len ? j + 1 : len;
  }
}

export function decodeAndValidatePng(data: string): Buffer {
  if (typeof data !== 'string' || data.length === 0 || data.includes('\0')) {
    throw new BridgeError('BAD_PARAMS', 'PNG 图像数据无效。');
  }
  const trimmed = data.trim();
  const withoutPrefix = PNG_DATA_URI_PREFIX.test(trimmed)
    ? trimmed.replace(PNG_DATA_URI_PREFIX, '')
    : trimmed;
  const payload = withoutPrefix.replace(/[ \t\r\n]+/gu, '');
  if (
    payload.length === 0 ||
    payload.length % 4 !== 0 ||
    payload.length > Math.ceil(MAX_PNG_BYTES / 3) * 4 ||
    !BASE64_BODY_RE.test(payload)
  ) {
    throw new BridgeError('BAD_PARAMS', 'PNG 图像 Base64 编码无效或超过 16 MiB 限制。');
  }
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length < PNG_MAGIC.length || bytes.length > MAX_PNG_BYTES) {
    throw new BridgeError('BAD_PARAMS', 'PNG 图像大小无效或超过 16 MiB 限制。');
  }
  if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new BridgeError('BAD_PARAMS', 'PNG 图像魔数校验失败，必须是合法 PNG 数据。');
  }
  return bytes;
}

export function validateAndEncodeSvg(data: string): Buffer {
  if (typeof data !== 'string' || data.length === 0 || data.includes('\0')) {
    throw new BridgeError('BAD_PARAMS', 'SVG 图像数据无效。');
  }
  const bytes = Buffer.from(data, 'utf8');
  if (bytes.length === 0 || bytes.length > MAX_SVG_BYTES) {
    throw new BridgeError('BAD_PARAMS', 'SVG 图像大小超过 8 MiB 限制。');
  }
  if (!/<svg(?=[\s/>])/iu.test(data)) {
    throw new BridgeError('BAD_PARAMS', 'SVG 图像缺少 <svg> 根元素。');
  }
  if (/<\s*\/?\s*script\b/iu.test(data)) {
    throw new BridgeError('BAD_PARAMS', 'SVG 图像禁止包含 <script> 标签。');
  }
  const compactDecoded = stripAsciiControlAndSpace(decodeHtmlEntities(data));
  if (/(?:javascript|vbscript):/iu.test(compactDecoded)) {
    throw new BridgeError('BAD_PARAMS', 'SVG 图像禁止包含脚本协议。');
  }
  scanMarkupSecurity(data, 'svg', 'SVG 图像');
  const withoutValidXmlns = data.replace(VALID_XMLNS_ATTR_RE, '');
  if (/https?:\/\//iu.test(withoutValidXmlns) || /https?:\/\//iu.test(decodeHtmlEntities(withoutValidXmlns))) {
    throw new BridgeError('BAD_PARAMS', 'SVG 图像禁止包含外部 HTTP(S) 链接。');
  }
  return bytes;
}

export function isSafeSvgMarkup(data: string): boolean {
  try {
    validateAndEncodeSvg(data);
    return true;
  } catch {
    return false;
  }
}

export function sanitizePrintHtml(html: string): string {
  if (typeof html !== 'string' || html.length === 0 || html.includes('\0')) {
    throw new BridgeError('BAD_PARAMS', 'PDF 导出 HTML 内容无效。');
  }
  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength === 0 || byteLength > MAX_PDF_HTML_BYTES) {
    throw new BridgeError('BAD_PARAMS', 'PDF 导出 HTML 大小超过 8 MiB 限制。');
  }
  if (/<\s*\/?\s*(?:script|iframe|object|embed|applet|base|frame|frameset|portal)(?=[\s/>]|$)/iu.test(html)) {
    throw new BridgeError('BAD_PARAMS', 'PDF 导出 HTML 包含禁止的脚本或嵌入标签。');
  }
  scanMarkupSecurity(html, 'html', 'PDF 导出 HTML');
  return html;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

export function buildPrintHtmlDocument(html: string, title: string): string {
  const safeHtml = sanitizePrintHtml(html);
  const safeTitle = escapeHtml(title.trim() || 'RelayDock Export');
  const cspTag = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PRINT_PDF_CSP}">`;
  const headMatch = /<head(?:\s[^>]*)?>/iu.exec(safeHtml);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    const hasTitle = /<title(?:\s[^>]*)?>/iu.test(safeHtml);
    const titleTag = hasTitle ? '' : `<title>${safeTitle}</title>`;
    return `${safeHtml.slice(0, insertAt)}${cspTag}${titleTag}${safeHtml.slice(insertAt)}`;
  }
  const htmlMatch = /<html(?:\s[^>]*)?>/iu.exec(safeHtml);
  if (htmlMatch) {
    const insertAt = htmlMatch.index + htmlMatch[0].length;
    return `${safeHtml.slice(0, insertAt)}<head>${cspTag}<title>${safeTitle}</title></head>${safeHtml.slice(insertAt)}`;
  }
  return `<!DOCTYPE html><html lang="zh-CN"><head>${cspTag}<title>${safeTitle}</title></head><body>${safeHtml}</body></html>`;
}

export function isPrintRequestAllowed(
  allowedFilePaths: ReadonlySet<string>,
  url: string,
  resourceType: string,
): boolean {
  if (resourceType === 'mainFrame') {
    const local = rendererPath(url);
    return Boolean(local && allowedFilePaths.has(local));
  }
  if (resourceType === 'image') {
    return SAFE_DATA_IMAGE_URI_RE.test(url);
  }
  if (resourceType === 'font') {
    return SAFE_DATA_FONT_URI_RE.test(url);
  }
  return false;
}
