/**
 * Strict SVG sanitizer and SHA-256 content-hash helper for offline draw.io rendering.
 */

const CONTENT_HASH_HEX_LEN = 32;

const DISALLOWED_TAGS = new Set([
    'script',
    'iframe',
    'object',
    'embed',
    'link',
    'meta',
    'base',
    'audio',
    'video',
]);

const URL_ATTRS = new Set([
    'href',
    'xlink:href',
    'src',
    'action',
    'formaction',
    'poster',
    'background',
]);

const EXTERNAL_CSS_URL_RE = /url\(\s*(['"]?)\s*(?!#|data:image\/)[^)]*\1\s*\)/gi;
const CSS_IMPORT_RE = /@import\b[^;]*;?/gi;

function isSafeUrlAttrValue(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) return true;
    // Allow internal SVG fragment refs (#id) and safe raster/svg data URIs only.
    if (trimmed.startsWith('#')) return true;
    if (/^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,/i.test(trimmed)) {
        return true;
    }
    return false;
}

function sanitizeStyleText(css: string): string {
    return css.replace(CSS_IMPORT_RE, '').replace(EXTERNAL_CSS_URL_RE, 'none');
}

/**
 * Sanitize an SVG string produced by draw.io before turning it into a data URI.
 * Removes scripts, event handlers, foreign active embeds, and all external URLs.
 */
export function sanitizeDrawioSvg(rawSvg: string): string {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawSvg, 'image/svg+xml');
    const parseErr = doc.getElementsByTagName('parsererror');
    if (parseErr.length > 0 || !doc.documentElement) {
        throw new Error('Invalid SVG produced by draw.io viewer');
    }
    const root = doc.documentElement;
    if (root.localName.toLowerCase() !== 'svg') {
        throw new Error('Draw.io output root element is not <svg>');
    }

    const toRemove: Element[] = [];
    const walk = (el: Element) => {
        const tag = el.localName.toLowerCase();
        if (DISALLOWED_TAGS.has(tag)) {
            toRemove.push(el);
            return;
        }

        if (tag === 'style' && el.textContent) {
            el.textContent = sanitizeStyleText(el.textContent);
        }

        // Snapshot attributes since we may remove some while iterating.
        const attrs = Array.from(el.attributes);
        for (const attr of attrs) {
            const nameLower = attr.name.toLowerCase();
            if (nameLower.startsWith('on')) {
                el.removeAttribute(attr.name);
                continue;
            }
            if (URL_ATTRS.has(nameLower) || nameLower.endsWith(':href')) {
                if (!isSafeUrlAttrValue(attr.value)) {
                    el.removeAttribute(attr.name);
                }
                continue;
            }
            if (nameLower === 'style') {
                const cleaned = sanitizeStyleText(attr.value);
                if (cleaned !== attr.value) {
                    el.setAttribute(attr.name, cleaned);
                }
            }
        }

        for (const child of Array.from(el.children)) {
            walk(child);
        }
    };

    walk(root);
    for (const node of toRemove) {
        node.parentNode?.removeChild(node);
    }

    if (!root.getAttribute('xmlns')) {
        root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    }

    return new XMLSerializer().serializeToString(root);
}

/**
 * Compute Pamet's 32-char lowercase SHA-256 hex prefix for *bytes*.
 * Returns null if Web Crypto subtle digest is unavailable in this environment.
 */
export async function computeContentHashHex(bytes: Uint8Array): Promise<string | null> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
        return null;
    }
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await subtle.digest('SHA-256', copy.buffer);
    const arr = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < arr.length && hex.length < CONTENT_HASH_HEX_LEN; i++) {
        hex += arr[i].toString(16).padStart(2, '0');
    }
    return hex.slice(0, CONTENT_HASH_HEX_LEN);
}
