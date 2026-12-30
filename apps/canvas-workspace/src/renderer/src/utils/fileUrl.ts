// Chromium blocks `file://` URLs loaded from renderer pages, so we serve
// local image/file bytes through the custom `pulse-canvas://` scheme that
// the Electron main process registers. See src/main/index.ts.
const SCHEME = 'pulse-canvas://local';

const encodeAbsolutePath = (absPath: string): string => {
  const normalized = absPath.replace(/\\/g, '/');
  const isWindowsDrivePath = /^[a-zA-Z]:\//.test(normalized);
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;

  return withLeadingSlash
    .split('/')
    .map((segment, index) => {
      if (isWindowsDrivePath && index === 1 && /^[a-zA-Z]:$/.test(segment)) {
        return segment;
      }
      return encodeURIComponent(segment);
    })
    .join('/');
};

let webFileUrlResolver: ((filePath: string) => string) | null = null;

/** Registers a Web-host resolver that maps workspace paths to authenticated HTTP URLs. */
export const setWebFileUrlResolver = (resolver: ((filePath: string) => string) | null): void => {
  webFileUrlResolver = resolver;
};

export const toFileUrl = (filePath: string): string => {
  const value = filePath.trim();
  if (!value) return '';
  if (/^(?:https?:|data:|blob:)/i.test(value)) return value;
  if (webFileUrlResolver) {
    return webFileUrlResolver(value);
  }
  if (value.startsWith(`${SCHEME}/`) || value.startsWith('pulse-canvas://remote/')) return value;

  if (value.startsWith('pulse-remote:///')) {
    const rest = value.slice('pulse-remote:///'.length).replace(/^\/+/, '');
    const encoded = rest
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
    return `pulse-canvas://remote/${encoded}`;
  }

  // Migrate legacy `file://` URLs persisted in markdown notes or returned
  // by older tool calls — decode the percent-encoded absolute path and
  // re-emit it under the custom scheme.
  if (/^file:\/\//i.test(value)) {
    const raw = value.slice('file://'.length);
    let decoded = raw;
    try {
      decoded = decodeURI(raw);
    } catch {
      // fall through with the raw form
    }
    return `${SCHEME}${encodeAbsolutePath(decoded)}`;
  }

  return `${SCHEME}${encodeAbsolutePath(value)}`;
};

const decodePathSegments = (pathname: string): string => {
  const decoded = pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
  return /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded;
};

/** Recovers the local filesystem path from a `pulse-canvas://local/...` or `file://...` URL. */
export const fromLocalFileUrl = (url: string): string | null => {
  const value = url.trim();
  if (!value) return null;
  if (value.startsWith(`${SCHEME}/`)) {
    const withoutQuery = value.slice(SCHEME.length).split(/[?#]/, 1)[0];
    return withoutQuery ? decodePathSegments(withoutQuery) : null;
  }
  if (/^file:\/\//i.test(value)) {
    const withoutQuery = value.slice('file://'.length).split(/[?#]/, 1)[0];
    if (!withoutQuery) return null;
    return decodePathSegments(withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`);
  }
  return null;
};

