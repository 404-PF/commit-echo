export function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Appends `path` to the base URL's pathname, keeping any query string intact. */
export function buildEndpoint(baseUrl: string, path: string, query?: URLSearchParams): string {
  const url = new URL(baseUrl);
  url.pathname = trimTrailingSlashes(url.pathname) + path;
  query?.forEach((value, key) => url.searchParams.set(key, value));
  return url.toString();
}
