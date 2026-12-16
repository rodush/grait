/** GitHub REST API endpoint used when `GITHUB_API_URL` is unset. */
export const DEFAULT_API_URL = "https://api.github.com";

/** Media type and pinned API version that every GitHub REST API request sends. */
export const DEFAULT_HEADERS = Object.freeze({
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2026-03-10",
});

export class GitHub {
  /**
   * Creates an authenticated client for the configured GitHub API endpoint.
   * @param {string} token GitHub API token.
   * @param {{fetcher: (function((string|URL|Request), RequestInit=):Promise.<Response>)=, apiUrl: string=}} [options] Request implementation and API URL.
   * @returns {GitHub} Initialized API client.
   */
  constructor(
    token,
    { fetcher = fetch, apiUrl = process.env.GITHUB_API_URL || DEFAULT_API_URL } = {},
  ) {
    if (!token) throw new Error("A GitHub token is required");
    this.token = token;
    this.fetcher = fetcher;
    this.apiUrl = apiUrl.replace(/\/$/, "");
  }

  /**
   * Sends an authenticated GitHub API request and returns its response.
   * @param {string} path API endpoint path.
   * @param {{method: string=, body: object=, binary: boolean=}} [options] Request method, payload, and response mode.
   * @returns {Promise<*>} Parsed JSON, binary response, or null for a no-content response.
   */
  async request(path, { method = "GET", body, binary = false } = {}) {
    const response = await this.fetcher(`${this.apiUrl}/${path.replace(/^\//, "")}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...DEFAULT_HEADERS,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      // Never log response bodies or request headers: they can contain private data.
      const error = new Error(`GitHub ${method} ${path.split("?")[0]} returned ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return binary
      ? Buffer.from(await response.arrayBuffer())
      : response.status === 204
        ? null
        : response.json();
  }

  /**
   * Retrieves all pages of results from a GitHub API endpoint.
   * @param {string} path API endpoint path.
   * @param {string} [key] Response property containing the page array.
   * @returns {Promise<object[]>} Combined results from all pages.
   */
  async list(path, key) {
    const values = [];
    for (let page = 1; page <= 1000; page++) {
      const separator = path.includes("?") ? "&" : "?";
      const response = await this.request(`${path}${separator}per_page=100&page=${page}`);
      const batch = key ? response[key] : response;
      if (!Array.isArray(batch)) throw new Error(`Invalid paginated response for ${path}`);
      values.push(...batch);
      if (batch.length < 100) return values;
    }
    throw new Error(`Pagination limit reached for ${path}`);
  }

  /**
   * Sends an authenticated GitHub GraphQL request.
   * @param {string} query GraphQL query document.
   * @param {object} [variables={}] GraphQL variables.
   * @returns {Promise<object>} GraphQL data object.
   */
  async graphql(query, variables = {}) {
    const response = await this.request("graphql", { method: "POST", body: { query, variables } });
    if (response.errors?.length || !response.data)
      throw new Error("GitHub GraphQL returned an incomplete result");
    return response.data;
  }
}
