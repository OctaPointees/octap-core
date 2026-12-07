/** The subset of the `cors` package's options used here. */
interface CorsOptions {
  origin: string;
  credentials?: boolean;
  exposedHeaders: string[];
}
type CorsDelegate = (
  request: { headers: { origin?: string } },
  callback: (error: Error | null, options: CorsOptions) => void,
) => void;

/** `CONSOLE_ORIGINS`: comma-separated origins, such as `https://dash.octap.biz,https://admin.octap.biz`. */
export function consoleOrigins(value: string | undefined): Set<string> {
  return new Set(
    (value ?? '')
      .split(',')
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  );
}

/**
 * CORS for every route (OCT-432). A console origin gets its own origin back with credentials, so its
 * requests carry the session cookie. Any other origin gets `*` without credentials, as before: a
 * browser then never sends the cookie, and never shows the answer to a request that sent one.
 */
export function consoleCors(value: string | undefined, exposedHeaders: string[]): CorsDelegate {
  const allowed = consoleOrigins(value);
  return (request, callback) => {
    const origin = request.headers.origin;
    const options: CorsOptions =
      origin && allowed.has(origin) ? { origin, credentials: true, exposedHeaders } : { origin: '*', exposedHeaders };
    callback(null, options);
  };
}
