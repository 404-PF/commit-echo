export function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * Appends `path` to the base URL's pathname, keeping any query string intact.
 * Throws if a `query` key already exists in the base URL with a different value.
 */
export function buildEndpoint(baseUrl: string, path: string, query?: URLSearchParams): string {
  const url = new URL(baseUrl);
  url.pathname = trimTrailingSlashes(url.pathname) + path;
  query?.forEach((value, key) => {
    const existingValues = url.searchParams.getAll(key);
    if (existingValues.some((existing) => existing !== value)) {
      throw new Error(`Base URL query parameter "${key}" conflicts with the value required by this request`);
    }
    url.searchParams.set(key, value);
  });
  return url.toString();
}
