/** Query parameters, bound by ClickHouse itself (`{name:Type}` in the query), never spliced in. */
export type ClickHouseParams = Record<string, string | number>;

export interface ClickHouseConfig {
  url: string;
  database: string;
  user?: string;
  password?: string;
  /** Per request; a stuck ClickHouse fails the request instead of holding it. */
  timeoutMs?: number;
}

/** ClickHouse answered with an error, or didn't answer in time. */
export class ClickHouseError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ClickHouseError';
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * ClickHouse over its HTTP interface (OCT-76), with the global `fetch` like every other outbound
 * call. Values only ever reach ClickHouse as bound parameters (`param_<name>`); table and column
 * names are fixed in the calling code. Rows go in and come out as JSONEachRow.
 */
export class ClickHouseClient {
  private readonly timeoutMs: number;
  private readonly base: URL;
  private readonly user?: string;
  private readonly password?: string;

  /** A user and password in the URL (`http://user:pass@host:8123`) are sent as headers instead. */
  constructor(private readonly config: ClickHouseConfig) {
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.base = new URL(config.url);
    this.user = config.user || decodeURIComponent(this.base.username) || undefined;
    this.password = config.password || decodeURIComponent(this.base.password) || undefined;
    this.base.username = '';
    this.base.password = '';
  }

  /** A statement with no result (`CREATE`, ...). `withoutDatabase` for `CREATE DATABASE` itself. */
  async command(query: string, params: ClickHouseParams = {}, withoutDatabase = false): Promise<void> {
    await this.request(query, params, undefined, withoutDatabase);
  }

  /** The rows of a `SELECT`. */
  async query<T>(query: string, params: ClickHouseParams = {}): Promise<T[]> {
    const text = await this.request(`${query}\nFORMAT JSONEachRow`, params);
    return text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as T);
  }

  /** Inserts rows into `table`; nothing is sent for none. */
  async insert(table: string, rows: readonly Record<string, unknown>[]): Promise<void> {
    if (rows.length === 0) return;
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new ClickHouseError(`Invalid table name: ${table}`);
    const body = rows.map((row) => JSON.stringify(row)).join('\n');
    await this.request(`INSERT INTO ${table} FORMAT JSONEachRow`, {}, body);
  }

  private async request(
    query: string,
    params: ClickHouseParams,
    body?: string,
    withoutDatabase = false,
  ): Promise<string> {
    const url = new URL(this.base);
    if (!withoutDatabase) url.searchParams.set('database', this.config.database);
    // Numbers as JSON numbers, not quoted strings; every figure here fits in a double.
    url.searchParams.set('output_format_json_quote_64bit_integers', '0');
    for (const [name, value] of Object.entries(params)) url.searchParams.set(`param_${name}`, String(value));
    const headers: Record<string, string> = {};
    if (this.user) headers['X-ClickHouse-User'] = this.user;
    if (this.password) headers['X-ClickHouse-Key'] = this.password;
    // The statement goes in the URL and the rows in the body for an insert; otherwise the body is the statement.
    if (body !== undefined) url.searchParams.set('query', query);
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: body ?? query,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ClickHouseError(`ClickHouse unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    if (!response.ok)
      throw new ClickHouseError(`ClickHouse ${response.status}: ${text.slice(0, 500)}`, response.status);
    return text;
  }
}
