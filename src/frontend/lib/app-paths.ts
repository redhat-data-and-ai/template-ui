export function getAgentStorageScope(): string {
  const basePath = globalThis.window?.APP_DATA?.basePath;
  if (basePath && basePath !== '/') {
    const parts = basePath.replace(/^\/|\/$/g, '').split('/');
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  }
  const parts = globalThis.window?.location?.pathname?.split('/').filter(Boolean) ?? [];
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return '';
}

export function scopedStorageKey(base: string): string {
  const scope = getAgentStorageScope();
  return scope ? `${base}:${scope}` : base;
}

/** Equivalent to `value.replace(/\/+$/, '')` without regex backtracking. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

function normalizeBasePath(value: string | undefined): string {
  const trimmed = (value || '').trim();
  if (!trimmed || trimmed === '/') return '/';
  const normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return trimTrailingSlashes(normalized) || '/';
}

function normalizeSuffix(path: string): string {
  if (!path || path === '/') return '';
  return path.startsWith('/') ? path : `/${path}`;
}

export function getAppBasePath(): string {
  return normalizeBasePath(globalThis.window?.APP_DATA?.basePath);
}

export function buildAppPath(path: string): string {
  const basePath = getAppBasePath();
  const suffix = normalizeSuffix(path);
  if (basePath === '/') {
    return suffix || '/';
  }
  return `${basePath}${suffix}` || basePath;
}

export function getAgentApiBaseUrl(): string {
  const apiUrl = globalThis.window?.APP_DATA?.apiUrl;
  if (typeof apiUrl === 'string' && apiUrl.trim() !== '') {
    return trimTrailingSlashes(apiUrl);
  }
  return buildAppPath('/api/proxy/agent');
}

export function buildAgentApiUrl(path: string): string {
  return `${getAgentApiBaseUrl()}${normalizeSuffix(path)}`;
}
