/**
 * Pure TypeScript Jira REST client.
 *
 * A caller says *what* it wants (a JQL search, an issue, a mutation) and this
 * module owns the parts that are easy to get wrong: which auth scheme the
 * instance accepts, which search endpoint a Cloud or Data Center instance
 * serves, pagination, and the ADF versus string description difference
 * between REST v3 and v2.
 *
 * `Jira` is a stateful client, not a static namespace like `Git`: it caches
 * the auth scheme and REST version it negotiated for the credentials it was
 * built with, so a session costs one probe instead of one per call. The
 * transport and every request helper a subclass might need are `protected`,
 * and nothing in the class describes a particular caller's fields, projects,
 * or workflow — subclass it to add those.
 *
 * Contract
 * --------
 * input   an explicit endpoint and credential in `JiraOptions`, or
 *         `resolveJiraConfigFromEnv()` for the JIRA_URL/JIRA_USER/JIRA_TOKEN
 *         convention. Nothing here reads files beyond an optional CA bundle,
 *         shells out, or imports a harness SDK.
 * output  either a value, or a thrown `JiraError` carrying an HTTP status the
 *         caller can answer with and a non-secret `hint` for the operator.
 * secrets the token appears only in an Authorization header. It is never
 *         returned, logged, embedded in an error message, or written to disk.
 *
 * API version: `serverInfo` decides. A Cloud instance (`deploymentType:
 * "Cloud"`, or a 1000.x version) serves REST v3 and needs ADF descriptions; a
 * Data Center instance serves v2 and takes wiki-markup strings.
 */

import { readFile } from "node:fs/promises";
import { Agent, fetch as undiciFetch } from "undici";
import type { RequestInfo as UndiciRequestInfo, RequestInit as UndiciRequestInit } from "undici";
import { parse as parseYaml } from "yaml";
import type {
  JiraAddedComment,
  JiraCommentInput,
  JiraCreateInput,
  JiraCreatedIssue,
  JiraCredentials,
  JiraFetch,
  JiraIssueOptions,
  JiraOptions,
  JiraRawIssue,
  JiraSearchInput,
  JiraSearchPage,
  JiraTransition,
  JiraTransitionInput,
  JiraTransitionResult,
  JiraUpdateInput,
} from "./types.ts";

export type {
  JiraAddedComment,
  JiraCommentInput,
  JiraCreateInput,
  JiraCreatedIssue,
  JiraCredentials,
  JiraFetch,
  JiraIssueOptions,
  JiraOptions,
  JiraRawIssue,
  JiraSearchInput,
  JiraSearchPage,
  JiraTransition,
  JiraTransitionInput,
  JiraTransitionResult,
  JiraUpdateInput,
} from "./types.ts";

const PROBE_PATH = "/rest/api/2/myself";
const SERVER_INFO_PATH = "/rest/api/2/serverInfo";

// Cloud removed the classic search paths (they answer 410); Data Center never
// had /search/jql. Try the new endpoint first, fall back on 404/405/410.
const SEARCH_ENDPOINTS = [
  { version: 3, path: "/rest/api/3/search/jql" },
  { version: 2, path: "/rest/api/2/search" },
] as const;

// A compact summary field set, so a search that asks for no particular fields
// still returns something readable. Callers that render more ask for more.
const DEFAULT_SEARCH_FIELDS = ["summary", "status", "priority", "issuetype", "assignee", "updated", "labels", "project"];

// Cloud caps maxResults at 100 per page; one page size keeps a single request
// shape for both products.
const DEFAULT_PAGE_SIZE = 100;

// A guard against a nextPageToken loop that never terminates, not a limit an
// operator is expected to hit: 20 pages is 2000 issues.
const DEFAULT_MAX_PAGES = 20;

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_JQL_LENGTH = 4_000;
const MAX_ERROR_BODY = 300;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

/** A failure the caller can render: `status` for HTTP, `hint` for the operator. */
export class JiraError extends Error {
  readonly status: number;
  readonly hint?: string;

  constructor(message: string, status: number, hint?: string) {
    super(message);
    this.name = "JiraError";
    this.status = status;
    this.hint = hint;
  }
}

type AuthScheme = "bearer" | "basic";
type Session = { scheme: AuthScheme; identity: string; version: 2 | 3 };
type RequestOptions = { method?: "GET" | "POST" | "PUT"; scheme?: AuthScheme; body?: unknown; signal?: AbortSignal };

function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] ?? "").trim();
}

/**
 * Reject a value that looks like an unexpanded reference: `JIRA_URL=${JIRA_URL}`
 * in a dotenv file arrives literally.
 */
function assertResolved(env: NodeJS.ProcessEnv, name: string, value: string): string {
  if (value.includes("${")) {
    throw new JiraError(`${name} did not resolve in the environment`, 503, `Set ${name} to its real value and retry.`);
  }
  return value;
}

/**
 * Validate a Jira base URL and return its origin.
 *
 * Credentials ride on every request, so plain http is only tolerated on
 * loopback (a local stub), and a URL carrying a path, query, fragment, or
 * embedded credentials is rejected rather than silently rewritten.
 */
export function validateJiraBaseUrl(raw: string, name = "JIRA_URL"): string {
  if (!raw) {
    throw new JiraError(
      `${name} is not set`,
      503,
      `Export ${name} (for example https://jira.example.com) where this runs.`,
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new JiraError(`${name} is not an absolute URL: ${raw}`, 503, "Use the Jira base URL, e.g. https://jira.example.com");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new JiraError(`${name} must be http or https`, 503, "Use the Jira base URL, e.g. https://jira.example.com");
  }
  if (url.search || url.hash) {
    throw new JiraError(`${name} must not carry a query or fragment`, 503, "Use the base URL only; REST paths are appended to it.");
  }
  if (url.username || url.password) {
    throw new JiraError(`${name} must not embed credentials`, 503, "Put the token in JIRA_TOKEN and the user in JIRA_USER.");
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new JiraError(`${name} must not carry a path: ${url.pathname}`, 503, "Use the base URL only; REST paths are appended to it.");
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new JiraError(
      `Refusing to send credentials over plain http to ${url.hostname}`,
      503,
      "Use https, or point the URL at a loopback address for a local stub.",
    );
  }

  return url.origin;
}

/**
 * Read the JIRA_URL/JIRA_USER/JIRA_TOKEN credential convention from an
 * environment, with an optional `JIRA_CA_BUNDLE` PEM file.
 *
 * `JIRA_CA_BUNDLE` is read here rather than inside the client because a path is
 * a host concern; the contents are handed to the client as `caBundle`.
 */
export async function resolveJiraConfigFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<JiraCredentials> {
  const url = validateJiraBaseUrl(assertResolved(env, "JIRA_URL", readEnv(env, "JIRA_URL")));
  const token = assertResolved(env, "JIRA_TOKEN", readEnv(env, "JIRA_TOKEN"));
  const user = assertResolved(env, "JIRA_USER", readEnv(env, "JIRA_USER"));
  if (!token) {
    throw new JiraError(
      "JIRA_TOKEN is not set",
      503,
      "Export JIRA_TOKEN (an API token or personal access token) where this runs, then retry.",
    );
  }

  const caPath = readEnv(env, "JIRA_CA_BUNDLE");
  let caBundle: string | undefined;
  if (caPath) {
    try {
      caBundle = await readFile(caPath, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new JiraError(`JIRA_CA_BUNDLE could not be read: ${reason}`, 503, "Point JIRA_CA_BUNDLE at a readable PEM bundle, or unset it.");
    }
  }

  return { url, user, token, caBundle };
}

/**
 * Read a jira-cli configuration (`~/.config/.jira/.config.yml`).
 *
 * jira-cli is a separate tool; this only translates the three keys a Jira
 * client needs, and returns null when they are not all present. It never runs
 * the CLI and never prints the file.
 */
export function parseJiraCliConfig(text: string): { url: string; user: string; token: string } | null {
  let document: unknown;
  try {
    document = parseYaml(text);
  } catch {
    return null;
  }
  if (!document || typeof document !== "object") return null;

  const record = document as Record<string, unknown>;
  const server = typeof record.server === "string" ? record.server.trim() : "";
  const login = typeof record.login === "string" ? record.login.trim() : "";
  const token = typeof record.token === "string" ? record.token.trim() : "";
  if (!server || !token) return null;

  let url: string;
  try {
    url = validateJiraBaseUrl(server, "The jira-cli server");
  } catch {
    return null;
  }
  return { url, user: login, token };
}

/** Jira's own message when the response carries one, else the body's head. */
async function describeResponse(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  const messages: string[] = [];
  try {
    const payload = JSON.parse(text) as { errorMessages?: unknown; errors?: unknown };
    if (Array.isArray(payload.errorMessages)) {
      messages.push(...payload.errorMessages.filter((item): item is string => typeof item === "string"));
    }
    if (payload.errors && typeof payload.errors === "object") {
      for (const [field, value] of Object.entries(payload.errors as Record<string, unknown>)) {
        messages.push(`${field}: ${String(value)}`);
      }
    }
  } catch {
    // Not JSON; fall through to the raw excerpt.
  }
  const detail = messages.join("; ") || text.slice(0, MAX_ERROR_BODY).replace(/\s+/g, " ").trim();
  return `HTTP ${response.status}: ${detail || "(empty response)"}`;
}

function identityOf(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  for (const key of ["emailAddress", "name", "displayName", "accountId", "key"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function nested(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function createCaFetch(pem: string): { fetch: JiraFetch; close: () => Promise<void> } {
  const dispatcher = new Agent({ connect: { ca: pem } });
  return {
    fetch: (input, init) =>
      undiciFetch(input as UndiciRequestInfo, { ...init, dispatcher } as UndiciRequestInit) as unknown as Promise<Response>,
    close: () => dispatcher.close(),
  };
}

/** A description is a string on v2 and an ADF document on v3. */
export function toAdfDocument(markdown: string): Record<string, unknown> {
  const blocks: Record<string, unknown>[] = [];

  for (const block of markdown.replace(/\r\n/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n").filter((line) => line.trim().length > 0);
    if (lines.length === 0) continue;

    if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
      blocks.push({
        type: "bulletList",
        content: lines.map((line) => ({
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: line.replace(/^\s*[-*]\s+/, "") }] }],
        })),
      });
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(lines[0]);
    if (heading && lines.length === 1) {
      blocks.push({
        type: "heading",
        attrs: { level: heading[1].length },
        content: [{ type: "text", text: heading[2] }],
      });
      continue;
    }

    blocks.push({ type: "paragraph", content: [{ type: "text", text: lines.join("\n") }] });
  }

  return { type: "doc", version: 1, content: blocks };
}

function validateIssueKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) throw new JiraError("An issue key is required", 400, "Pass a key such as PROJ-123.");
  if (!ISSUE_KEY.test(trimmed)) {
    throw new JiraError(`Not a Jira issue key: ${trimmed}`, 400, "Use the PROJECT-123 form.");
  }
  return trimmed;
}

/**
 * One Jira instance: auth negotiation, endpoint choice, reads, and writes.
 *
 * Subclasses extend it with caller-specific behaviour — their own view shapes,
 * their own field conventions — on top of the `protected` request pipeline.
 * The credentials stay private: a subclass adds behaviour, not access to the
 * token.
 */
export class Jira {
  readonly baseUrl: string;
  private readonly user: string;
  private readonly token: string;
  protected readonly pageSize: number;
  protected readonly maxPages: number;
  protected readonly timeoutMs: number;
  protected readonly sprintField?: string;
  protected readonly fetchImpl: JiraFetch;
  private readonly closeDispatcher?: () => Promise<void>;
  protected session: Session | null = null;
  protected readonly pinnedVersion?: 2 | 3;

  constructor(options: JiraOptions) {
    this.baseUrl = validateJiraBaseUrl(options.url);
    this.user = (options.user ?? "").trim();
    this.token = options.token;
    this.sprintField = options.sprintField?.trim() || undefined;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pinnedVersion = options.apiVersion;

    if (options.fetch) {
      this.fetchImpl = options.fetch;
    } else if (options.caBundle) {
      const ca = createCaFetch(options.caBundle);
      this.fetchImpl = ca.fetch;
      this.closeDispatcher = ca.close;
    } else {
      this.fetchImpl = (input, init) => fetch(input, init);
    }
  }

  /** Release a private CA agent; harmless when the default fetch is in use. */
  async close(): Promise<void> {
    await this.closeDispatcher?.();
  }

  protected authHeader(scheme: AuthScheme): string {
    if (scheme === "bearer") return `Bearer ${this.token}`;
    return `Basic ${Buffer.from(`${this.user}:${this.token}`, "utf8").toString("base64")}`;
  }

  /** One REST request against the configured instance, with the shared timeout. */
  protected async request(path: string, options: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.scheme) headers.Authorization = this.authHeader(options.scheme);
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    try {
      return await this.fetchImpl(this.baseUrl + path, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal ?? AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error instanceof JiraError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new JiraError(`Could not reach ${this.baseUrl}: ${reason}`, 502, "Check the Jira URL and that this host can reach it.");
    }
  }

  /** The response body as a JSON object, or a JiraError when it is not one. */
  protected async json(response: Response, path: string): Promise<unknown> {
    const payload = (await response.json().catch(() => null)) as unknown;
    if (payload === null || typeof payload !== "object") {
      throw new JiraError(`The response from ${path} is not a JSON object`, 502);
    }
    return payload;
  }

  /**
   * Which auth scheme Jira accepts, who the token belongs to, and which REST
   * version the instance serves.
   *
   * Bearer first: a Data Center personal access token is only accepted as a
   * Bearer token, while Cloud accepts basic and would otherwise mask a bad
   * basic credential as an auth error on the real query.
   */
  protected async ensureSession(signal?: AbortSignal): Promise<Session> {
    if (this.session) return this.session;

    const failures: string[] = [];
    for (const scheme of ["bearer", "basic"] as const) {
      if (scheme === "basic" && !this.user) {
        failures.push("basic: no user configured");
        continue;
      }
      const response = await this.request(PROBE_PATH, { scheme, signal });
      if (response.status === 200) {
        const identity = identityOf(await response.json().catch(() => null));
        const version = this.pinnedVersion ?? (await this.detectVersion(signal));
        this.session = { scheme, identity, version };
        return this.session;
      }
      if (response.status === 401 || response.status === 403) {
        failures.push(`${scheme}: HTTP ${response.status}`);
        continue;
      }
      throw new JiraError(
        `GET ${PROBE_PATH} failed: ${await describeResponse(response)}`,
        502,
        "Check that the URL is the Jira base URL and that its REST API is reachable.",
      );
    }

    throw new JiraError(
      `Jira rejected the credentials (${failures.join(", ")})`,
      502,
      "Check the token, and the user for an API token; a Data Center personal access token needs bearer auth, which is tried first.",
    );
  }

  /** Ask `serverInfo` whether this instance serves REST v3 (Cloud) or v2. */
  protected async detectVersion(signal?: AbortSignal): Promise<2 | 3> {
    const response = await this.request(SERVER_INFO_PATH, { signal });
    if (response.status !== 200) return 2;
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!payload) return 2;
    if (text(payload.deploymentType).toLowerCase() === "cloud") return 3;
    return /^1000\./.test(text(payload.version)) ? 3 : 2;
  }

  /** Who the configured credentials authenticate as. */
  async identity(): Promise<string> {
    return (await this.ensureSession()).identity;
  }

  /** The REST version in use: 3 for Cloud (ADF descriptions), 2 for Data Center. */
  async apiVersion(): Promise<2 | 3> {
    return (await this.ensureSession()).version;
  }

  /**
   * Page through one search endpoint, or return null when this instance does
   * not serve it so the caller can try the other one.
   */
  protected async fetchPages(
    session: Session,
    endpoint: { version: 2 | 3; path: string },
    input: JiraSearchInput,
    limit: number,
  ): Promise<{ issues: JiraRawIssue[]; total?: number; truncated: boolean } | null> {
    const issues: JiraRawIssue[] = [];
    const fields = input.fields?.length ? input.fields : DEFAULT_SEARCH_FIELDS;
    let total: number | undefined;
    let truncated = false;
    let pages = 0;
    let startAt = 0;
    let nextPageToken = "";

    while (issues.length < limit && pages < this.maxPages) {
      const body: Record<string, unknown> = {
        jql: input.jql,
        maxResults: Math.min(limit - issues.length, this.pageSize),
        fields,
      };
      if (endpoint.version === 3) {
        if (nextPageToken) body.nextPageToken = nextPageToken;
      } else {
        body.startAt = startAt;
      }

      const response = await this.request(endpoint.path, { method: "POST", scheme: session.scheme, body, signal: input.signal });
      if ([404, 405, 410].includes(response.status)) return null;

      if (response.status !== 200) {
        const detail = await describeResponse(response);
        if (response.status === 400) {
          throw new JiraError(`The JQL query failed: ${detail}`, 400, "Check the query syntax and field names.");
        }
        if (response.status === 401 || response.status === 403) {
          this.session = null;
          throw new JiraError(
            `Jira refused the request: ${detail}`,
            502,
            "Check the token and the account's permissions; it may have expired.",
          );
        }
        throw new JiraError(`Jira returned ${detail}`, 502, "Retry the query; if it repeats, check the Jira instance.");
      }

      const payload = (await this.json(response, endpoint.path)) as Record<string, unknown>;
      pages += 1;

      const batch = Array.isArray(payload.issues) ? (payload.issues as JiraRawIssue[]) : [];
      issues.push(...batch.filter((issue) => Boolean(issue) && typeof issue === "object"));
      if (typeof payload.total === "number") total = payload.total;

      if (batch.length === 0) {
        truncated = false;
        break;
      }
      if (endpoint.version === 3) {
        nextPageToken = typeof payload.nextPageToken === "string" ? payload.nextPageToken : "";
        const more = Boolean(nextPageToken) && payload.isLast !== true;
        truncated = more && issues.length >= limit;
        if (!more) break;
      } else {
        startAt = (typeof payload.startAt === "number" ? payload.startAt : startAt) + batch.length;
        const more = total === undefined || startAt < total;
        truncated = more && issues.length >= limit;
        if (!more) break;
      }
    }

    return { issues, total, truncated };
  }

  /** Run a JQL query and return the raw issues, capped at the limit. */
  async search(input: JiraSearchInput): Promise<JiraSearchPage> {
    const jql = input.jql.trim();
    if (!jql) {
      throw new JiraError("A JQL query is required", 400, "Enter a query, for example: project = MYPROJ ORDER BY updated DESC");
    }
    if (jql.length > MAX_JQL_LENGTH) {
      throw new JiraError(`The JQL query is longer than ${MAX_JQL_LENGTH} characters`, 400);
    }

    const limit = Math.min(Math.max(Math.trunc(input.limit ?? this.pageSize), 1), this.pageSize * this.maxPages);
    const session = await this.ensureSession(input.signal);

    // Prefer the endpoint that worked last time, then the other one.
    const ordered = session.version === 3 ? [...SEARCH_ENDPOINTS] : [SEARCH_ENDPOINTS[1], SEARCH_ENDPOINTS[0]];
    const unsupported: string[] = [];

    for (const endpoint of ordered) {
      const pages = await this.fetchPages(session, endpoint, { ...input, jql }, limit);
      if (!pages) {
        unsupported.push(`${endpoint.path} (not served here)`);
        continue;
      }
      session.version = endpoint.version;
      return {
        jql,
        baseUrl: this.baseUrl,
        identity: session.identity,
        endpoint: endpoint.path,
        apiVersion: endpoint.version,
        issues: pages.issues.slice(0, limit),
        total: pages.total,
        truncated: pages.truncated || (pages.total !== undefined && pages.issues.length < pages.total),
      };
    }

    throw new JiraError(
      `No search endpoint answered: ${unsupported.join(", ")}`,
      502,
      "Cloud serves /rest/api/3/search/jql and Data Center serves /rest/api/2/search; check the Jira URL.",
    );
  }

  /** Read one issue exactly as Jira returns it. */
  async getIssue(key: string, options: JiraIssueOptions = {}): Promise<JiraRawIssue> {
    const issueKey = validateIssueKey(key);
    const session = await this.ensureSession(options.signal);
    const query = new URLSearchParams();
    if (options.fields?.length) query.set("fields", options.fields.join(","));
    if (options.expand?.length) query.set("expand", options.expand.join(","));
    const queryString = query.toString();
    const path = `/rest/api/${session.version}/issue/${encodeURIComponent(issueKey)}${queryString ? `?${queryString}` : ""}`;

    const response = await this.request(path, { scheme: session.scheme, signal: options.signal });
    if (response.status === 404) throw new JiraError(`Jira issue ${issueKey} was not found`, 404, "Check the key and that the account can see the issue.");
    if (response.status !== 200) throw await this.failure(response, path);
    return (await this.json(response, path)) as JiraRawIssue;
  }

  /** The field definitions this issue allows on edit. */
  async getEditMeta(key: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const issueKey = validateIssueKey(key);
    const session = await this.ensureSession(signal);
    const path = `/rest/api/${session.version}/issue/${encodeURIComponent(issueKey)}/editmeta`;
    const response = await this.request(path, { scheme: session.scheme, signal });
    if (response.status !== 200) throw await this.failure(response, path);
    return (await this.json(response, path)) as Record<string, unknown>;
  }

  /** Create metadata for one project and issue type ID. */
  async getCreateMeta(project: string, issueTypeId: string, signal?: AbortSignal): Promise<unknown> {
    const session = await this.ensureSession(signal);
    const path = `/rest/api/${session.version}/issue/createmeta/${encodeURIComponent(project)}/issuetypes/${encodeURIComponent(issueTypeId)}`;
    const response = await this.request(path, { scheme: session.scheme, signal });
    if (response.status !== 200) throw await this.failure(response, path);
    return this.json(response, path);
  }

  /** The workflow transitions currently available to the account. */
  async getTransitions(key: string, signal?: AbortSignal): Promise<unknown> {
    const issueKey = validateIssueKey(key);
    const session = await this.ensureSession(signal);
    const path = `/rest/api/${session.version}/issue/${encodeURIComponent(issueKey)}/transitions`;
    const response = await this.request(path, { scheme: session.scheme, signal });
    if (response.status !== 200) throw await this.failure(response, path);
    return this.json(response, path);
  }

  /** Attachment metadata for one issue. */
  async listAttachments(key: string, signal?: AbortSignal): Promise<unknown[]> {
    const issue = await this.getIssue(key, { fields: ["attachment"], signal });
    const attachments = issue.fields?.attachment;
    return Array.isArray(attachments) ? attachments : [];
  }

  /** Turn a non-2xx response into the JiraError this client throws. */
  protected async failure(response: Response, path: string): Promise<JiraError> {
    const detail = await describeResponse(response);
    if (response.status === 400) {
      return new JiraError(`Jira rejected the request to ${path}: ${detail}`, 400, "Check field names, values, and the issue's edit screen.");
    }
    if (response.status === 401 || response.status === 403) {
      this.session = null;
      return new JiraError(
        `Jira refused the request to ${path}: ${detail}`,
        502,
        "Check the token and the account's permissions; it may have expired.",
      );
    }
    if (response.status === 404) {
      return new JiraError(`Jira returned 404 for ${path}`, 404, "The issue or endpoint does not exist on this instance.");
    }
    return new JiraError(`Jira returned ${detail}`, 502, "Retry; if it repeats, check the Jira instance.");
  }

  /** Find a field ID by its display name, scoped to what this project allows. */
  protected async createFieldId(project: string, issueType: string, fieldName: string, signal?: AbortSignal): Promise<string | undefined> {
    const session = await this.ensureSession(signal);
    const wanted = fieldName.trim().toLowerCase();
    const byName = (fields: Record<string, unknown>): string | undefined =>
      Object.entries(fields ?? {}).find(([, definition]) =>
        text((definition as Record<string, unknown> | null)?.name).toLowerCase() === wanted)?.[0];

    if (session.version === 3) {
      const listPath = `/rest/api/3/issue/createmeta/${encodeURIComponent(project)}/issuetypes`;
      const listResponse = await this.request(listPath, { scheme: session.scheme, signal });
      if (listResponse.status !== 200) return undefined;
      const list = (await listResponse.json().catch(() => null)) as { values?: Array<Record<string, unknown>> } | null;
      const match = (list?.values ?? []).find((item) => text(item.name).toLowerCase() === issueType.toLowerCase());
      const id = text(match?.id);
      if (!id) return undefined;
      const meta = (await this.getCreateMeta(project, id, signal)) as { fields?: Record<string, unknown> };
      return byName(meta?.fields ?? {});
    }

    const query = new URLSearchParams({ projectKeys: project, expand: "projects.issuetypes.fields" });
    const path = `/rest/api/2/issue/createmeta?${query}`;
    const response = await this.request(path, { scheme: session.scheme, signal });
    if (response.status !== 200) return undefined;
    const payload = (await response.json().catch(() => null)) as {
      projects?: Array<{ issuetypes?: Array<Record<string, unknown>> }>;
    } | null;
    const types = payload?.projects?.[0]?.issuetypes ?? [];
    const match = types.find((item) => text(item.name).toLowerCase() === issueType.toLowerCase());
    return byName((match?.fields as Record<string, unknown> | undefined) ?? {});
  }

  /** Find a field ID on this issue's edit screen by its display name. */
  protected async editFieldId(key: string, fieldName: string, signal?: AbortSignal): Promise<string | undefined> {
    const meta = await this.getEditMeta(key, signal);
    const fields = (meta.fields && typeof meta.fields === "object" ? meta.fields : {}) as Record<string, unknown>;
    const wanted = fieldName.trim().toLowerCase();
    return Object.entries(fields).find(([, definition]) =>
      text((definition as Record<string, unknown> | null)?.name).toLowerCase() === wanted)?.[0];
  }

  private async sprintFieldId(
    where: { create: { project: string; issueType: string } } | { edit: { key: string } },
    signal?: AbortSignal,
  ): Promise<string> {
    if (this.sprintField) return this.sprintField;
    const found = "create" in where
      ? await this.createFieldId(where.create.project, where.create.issueType, "Sprint", signal)
      : await this.editFieldId(where.edit.key, "Sprint", signal);
    if (!found) {
      throw new JiraError(
        "The Sprint field could not be resolved on this instance",
        400,
        "Pass sprintField in the Jira options with the field ID (for example customfield_10020) and retry.",
      );
    }
    return found;
  }

  /** A description body in the instance's format: ADF on v3, text on v2. */
  protected descriptionValue(description: string): unknown {
    const trimmed = description.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && parsed.type === "doc") return parsed;
      } catch {
        // Not ADF; treat it as text.
      }
    }
    return this.session?.version === 3 ? toAdfDocument(description) : description;
  }

  /** Cloud account IDs are opaque hex (or org-scoped `org:uuid`); anything else needs a lookup. */
  protected looksLikeAccountId(value: string): boolean {
    return /^[0-9a-f]{24,32}$/i.test(value) || /^\d+:[0-9a-f-]{36}$/i.test(value);
  }

  /**
   * The assignee shape differs: v2 identifies by name, v3 by account ID. On v3 a
   * user name or email is resolved through the assignable-user search so callers
   * can pass what they have; a Cloud account ID passes through untouched.
   */
  protected async assigneeValue(assignee: string, project: string, signal?: AbortSignal): Promise<Record<string, string>> {
    if (this.session?.version !== 3) return { name: assignee };
    if (this.looksLikeAccountId(assignee)) return { accountId: assignee };

    const path = `/rest/api/3/user/assignable/search?project=${encodeURIComponent(project)}&query=${encodeURIComponent(assignee)}`;
    const response = await this.request(path, { scheme: this.session.scheme, signal });
    if (response.status !== 200) throw await this.failure(response, path);
    const payload = (await response.json().catch(() => null)) as unknown;
    const users = Array.isArray(payload) ? payload : [];
    const normalized = assignee.toLowerCase();
    const byKey = (key: string) =>
      users.find((user) => {
        if (!user || typeof user !== "object") return false;
        return text((user as Record<string, unknown>)[key]).toLowerCase() === normalized;
      });
    const match = byKey("emailAddress") ?? byKey("name") ?? byKey("displayName") ?? users[0];
    const accountId = match && typeof match === "object" ? text((match as Record<string, unknown>).accountId) : "";
    if (!accountId) {
      throw new JiraError(
        `Could not resolve assignee '${assignee}' in project ${project}: no matching assignable user`,
        400,
        "Use a Cloud account ID, or check the user exists and can be assigned issues in the project.",
      );
    }
    return { accountId };
  }

  /** Create one issue and return its key and browser URL. */
  async createIssue(input: JiraCreateInput): Promise<JiraCreatedIssue> {
    const session = await this.ensureSession(input.signal);
    const project = input.project.trim();
    const issueType = input.issueType.trim();
    const summary = input.summary.trim();
    if (!project) throw new JiraError("A project key is required", 400);
    if (!issueType) throw new JiraError("An issue type is required", 400);
    if (!summary) throw new JiraError("A summary is required", 400);

    const fields: Record<string, unknown> = {
      project: { key: project },
      issuetype: { name: issueType },
      summary,
      ...(input.fields ?? {}),
    };
    if (input.description !== undefined) fields.description = this.descriptionValue(input.description);
    if (input.assignee !== undefined) fields.assignee = await this.assigneeValue(input.assignee, project, input.signal);
    if (input.priority !== undefined) fields.priority = { name: input.priority };
    if (input.sprint !== undefined) {
      fields[await this.sprintFieldId({ create: { project, issueType } }, input.signal)] = input.sprint;
    }

    const path = `/rest/api/${session.version}/issue`;
    const response = await this.request(path, { method: "POST", scheme: session.scheme, body: { fields }, signal: input.signal });
    if (response.status !== 201 && response.status !== 200) throw await this.failure(response, path);

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const key = text(payload?.key);
    if (!key) throw new JiraError("Jira created the issue but returned no key", 502, "Check Jira for the new issue before retrying.");
    return { key, id: text(payload?.id), url: `${this.baseUrl}/browse/${encodeURIComponent(key)}`, raw: payload };
  }

  /** Update one issue's fields. */
  async updateIssue(key: string, input: JiraUpdateInput): Promise<void> {
    const issueKey = validateIssueKey(key);
    const session = await this.ensureSession(input.signal);

    const fields: Record<string, unknown> = { ...(input.fields ?? {}) };
    if (input.summary !== undefined) fields.summary = input.summary;
    if (input.description !== undefined) fields.description = this.descriptionValue(input.description);
    if (input.assignee !== undefined) fields.assignee = await this.assigneeValue(input.assignee, issueKey.split("-")[0], input.signal);
    if (input.priority !== undefined) fields.priority = { name: input.priority };
    if (input.sprint !== undefined) fields[await this.sprintFieldId({ edit: { key: issueKey } }, input.signal)] = input.sprint;

    if (Object.keys(fields).length === 0) throw new JiraError("At least one field is required to update an issue", 400);

    const path = `/rest/api/${session.version}/issue/${encodeURIComponent(issueKey)}`;
    const response = await this.request(path, { method: "PUT", scheme: session.scheme, body: { fields }, signal: input.signal });
    if (response.status !== 204 && response.status !== 200) throw await this.failure(response, path);
  }

  /**
   * The transitions this issue offers, as a typed list.
   *
   * `getTransitions` returns Jira's raw envelope; callers that need to pick one
   * get the id, name and destination status here, with malformed entries
   * dropped rather than guessed at.
   */
  async listTransitions(key: string, signal?: AbortSignal): Promise<JiraTransition[]> {
    const raw = (await this.getTransitions(key, signal)) as { transitions?: unknown } | null;
    const entries = Array.isArray(raw?.transitions) ? raw.transitions : [];
    return entries.flatMap((entry): JiraTransition[] => {
      if (!entry || typeof entry !== "object") return [];
      const value = entry as Record<string, unknown>;
      const id = text(value.id);
      const name = text(value.name);
      if (!id || !name) return [];
      const raw = value.to && typeof value.to === "object" ? (value.to as Record<string, unknown>) : undefined;
      const toId = text(raw?.id);
      const toName = text(raw?.name);
      // Only what Jira actually sent: an absent status id is not an empty one.
      const to = toId || toName ? { ...(toId ? { id: toId } : {}), ...(toName ? { name: toName } : {}) } : undefined;
      return [{ id, name, ...(to ? { to } : {}) }];
    });
  }

  /**
   * Resolve a transition name or id against what this issue currently offers.
   *
   * An exact id wins; then an exact name (case-insensitive); then a unique
   * prefix of a name. Anything else fails with the available list, because the
   * alternative is Jira's "Transition id 31 is not valid for this issue".
   */
  async resolveTransition(key: string, transition: string | number, signal?: AbortSignal): Promise<JiraTransition> {
    const wanted = String(transition).trim();
    if (!wanted) throw new JiraError("A transition is required", 400, "Pass an id or a name such as Done.");

    const available = await this.listTransitions(key, signal);
    if (available.length === 0) {
      throw new JiraError(
        "This issue offers no transitions to this account",
        409,
        "The workflow may be closed, or the account may lack the permission to move it.",
      );
    }

    const byId = available.find((entry) => entry.id === wanted);
    if (byId) return byId;

    const lower = wanted.toLowerCase();
    const byName = available.filter((entry) => entry.name.toLowerCase() === lower);
    const candidates =
      byName.length > 0 ? byName : available.filter((entry) => entry.name.toLowerCase().startsWith(lower));

    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      throw new JiraError(
        byName.length > 0
          ? `More than one transition is called "${wanted}"`
          : `More than one transition matches "${wanted}"`,
        400,
        `Pass an id instead: ${candidates.map((entry) => `${entry.id} (${entry.name})`).join(", ")}.`,
      );
    }

    throw new JiraError(
      `No transition called "${wanted}" is available for ${validateIssueKey(key)}`,
      400,
      `Available: ${available.map((entry) => `${entry.name} [${entry.id}]`).join(", ")}.`,
    );
  }

  /**
   * Move an issue through its workflow.
   *
   * The comment, when given, travels in the same request: a transition that
   * succeeded and a comment that failed would leave the issue in a state nobody
   * asked for.
   */
  async transitionIssue(key: string, input: JiraTransitionInput): Promise<JiraTransitionResult> {
    const issueKey = validateIssueKey(key);
    const session = await this.ensureSession(input.signal);
    const transition = await this.resolveTransition(issueKey, input.transition, input.signal);

    const body: Record<string, unknown> = { transition: { id: transition.id } };
    if (input.fields && Object.keys(input.fields).length > 0) body.fields = input.fields;
    if (input.comment !== undefined) {
      body.update = { comment: [{ add: { body: this.descriptionValue(input.comment) } }] };
    }

    const path = `/rest/api/${session.version}/issue/${encodeURIComponent(issueKey)}/transitions`;
    const response = await this.request(path, { method: "POST", scheme: session.scheme, body, signal: input.signal });
    if (response.status !== 204 && response.status !== 200) throw await this.failure(response, path);

    return { key: issueKey, transition, url: `${this.baseUrl}/browse/${encodeURIComponent(issueKey)}` };
  }

  /** Add one comment to an issue. */
  async addComment(key: string, input: JiraCommentInput): Promise<JiraAddedComment> {
    const issueKey = validateIssueKey(key);
    const body = input.body.trim();
    if (!body) throw new JiraError("A comment body is required", 400);

    const session = await this.ensureSession(input.signal);
    const path = `/rest/api/${session.version}/issue/${encodeURIComponent(issueKey)}/comment`;
    const response = await this.request(path, {
      method: "POST",
      scheme: session.scheme,
      body: { body: this.descriptionValue(body) },
      signal: input.signal,
    });
    if (response.status !== 201 && response.status !== 200) throw await this.failure(response, path);

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const id = text(payload?.id);
    if (!id) throw new JiraError("Jira accepted the comment but returned no id", 502, "Check the issue before retrying.");
    return {
      id,
      url: `${this.baseUrl}/browse/${encodeURIComponent(issueKey)}?focusedCommentId=${encodeURIComponent(id)}`,
      raw: payload,
    };
  }
}
