/** SonarQube Cloud API client: Bearer auth, pagination, retries. */

export interface SonarIssue {
  readonly key: string;
  readonly rule: string;
  readonly component: string;
  readonly line?: number;
  readonly message: string;
  readonly severity?: string;
  readonly type?: string;
}

export interface SonarPr {
  readonly key: string;
  readonly commit?: { readonly sha?: string };
  readonly analysisDate?: string;
  readonly status?: { readonly qualityGateStatus?: string };
}

interface IssuesPage {
  readonly total: number;
  readonly p: number;
  readonly ps: number;
  readonly issues: readonly SonarIssue[];
}

export type FetchFn = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

export interface SonarClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchFn?: FetchFn;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly pageSize?: number;
}

const SEARCH_LIMIT = 10_000;
const RETRYABLE = (status: number): boolean => status === 429 || status >= 500;

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class SonarClient {
  private readonly fetchFn: FetchFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly pageSize: number;

  constructor(private readonly opts: SonarClientOptions) {
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
    this.sleep = opts.sleep ?? defaultSleep;
    this.maxRetries = opts.maxRetries ?? 4;
    this.pageSize = opts.pageSize ?? 500;
  }

  private async getJson(url: string): Promise<unknown> {
    const headers = { Authorization: `Bearer ${this.opts.token}` };
    for (let attempt = 0; ; attempt++) {
      const res = await this.tryFetch(url, headers, attempt);
      if (res === undefined) continue;
      if (res.ok) return res.json();
      if (!RETRYABLE(res.status) || attempt >= this.maxRetries) {
        throw new Error(`Sonar request failed: HTTP ${res.status} for ${url.split('?')[0]}`);
      }
      await this.sleep(2 ** attempt * 500);
    }
  }

  /** Returns undefined after a network error that should be retried. */
  private async tryFetch(url: string, headers: Record<string, string>, attempt: number): Promise<Response | undefined> {
    try {
      return await this.fetchFn(url, { headers });
    } catch (err) {
      if (attempt >= this.maxRetries) throw err;
      await this.sleep(2 ** attempt * 500);
      return undefined;
    }
  }

  private pageUrl(project: string, page: number, extra: string): string {
    const base = this.opts.baseUrl.replace(/\/$/, '');
    const q = `componentKeys=${encodeURIComponent(project)}&resolved=false&ps=${this.pageSize}&p=${page}${extra}`;
    return `${base}/api/issues/search?${q}`;
  }

  private async fetchPages(project: string, extra: string): Promise<{ issues: SonarIssue[]; total: number }> {
    const issues: SonarIssue[] = [];
    let total = 0;
    for (let page = 1; ; page++) {
      const data = (await this.getJson(this.pageUrl(project, page, extra))) as IssuesPage;
      total = data.total;
      issues.push(...data.issues);
      if (data.issues.length === 0 || issues.length >= total || issues.length >= SEARCH_LIMIT) break;
    }
    return { issues, total };
  }

  /** Open issues on one pull request's analysis. */
  async fetchOpenPrIssues(project: string, pullRequest: number): Promise<SonarIssue[]> {
    return (await this.fetchPages(project, `&pullRequest=${pullRequest}`)).issues;
  }

  async listPullRequests(project: string): Promise<SonarPr[]> {
    const base = this.opts.baseUrl.replace(/\/$/, '');
    const data = (await this.getJson(`${base}/api/project_pull_requests/list?project=${encodeURIComponent(project)}`)) as {
      pullRequests?: SonarPr[];
    };
    return data.pullRequests ?? [];
  }

  /** Quality gate status (OK / ERROR / ...) of a pull request's analysis. */
  async pullRequestGate(project: string, pullRequest: number): Promise<string> {
    const base = this.opts.baseUrl.replace(/\/$/, '');
    const url = `${base}/api/qualitygates/project_status?projectKey=${encodeURIComponent(project)}&pullRequest=${pullRequest}`;
    const data = (await this.getJson(url)) as { projectStatus?: { status?: string } };
    return data.projectStatus?.status ?? 'NONE';
  }

  /** Fetch every open issue. Past the 10k API cap, split by rule so nothing is silently missed. */
  async fetchAllOpenIssues(project: string): Promise<SonarIssue[]> {
    const first = await this.fetchPages(project, '');
    if (first.total <= SEARCH_LIMIT) return first.issues;
    return this.fetchSplitByRule(project);
  }

  private async fetchSplitByRule(project: string): Promise<SonarIssue[]> {
    const base = this.opts.baseUrl.replace(/\/$/, '');
    const facets = (await this.getJson(
      `${base}/api/issues/search?componentKeys=${encodeURIComponent(project)}&resolved=false&ps=1&facets=rules`,
    )) as { facets: { property: string; values: { val: string }[] }[] };
    const rules = facets.facets.find((f) => f.property === 'rules')?.values ?? [];
    const byKey = new Map<string, SonarIssue>();
    for (const rule of rules) {
      const part = await this.fetchPages(project, `&rules=${encodeURIComponent(rule.val)}`);
      for (const issue of part.issues) byKey.set(issue.key, issue);
    }
    return [...byKey.values()];
  }
}
