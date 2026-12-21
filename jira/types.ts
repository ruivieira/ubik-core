/**
 * Jira wire types for the REST client in `jira.ts`.
 *
 * These are deliberately runtime-neutral: nothing here reads credentials or
 * the environment, and nothing here describes a particular caller's fields or
 * workflow. Callers that render issues their own way define their own
 * view shapes on top of `JiraRawIssue` and `JiraSearchPage`.
 */

/** Credentials and endpoint for one Jira instance. `user` may be empty for a PAT. */
export type JiraCredentials = {
  /** Validated origin, for example `https://jira.example.com`. Never a path. */
  url: string;
  user: string;
  token: string;
  /** PEM contents for a Jira behind a private CA; empty means the system store. */
  caBundle?: string;
};

/** One issue exactly as Jira returned it, for callers that need every field. */
export type JiraRawIssue = {
  key: string;
  id?: string;
  self?: string;
  fields: Record<string, unknown>;
  [key: string]: unknown;
};

export type JiraSearchInput = {
  jql: string;
  /** Maximum issues across all pages. Defaults to the client's page size. */
  limit?: number;
  /** Field IDs or names; defaults to a compact summary field set. */
  fields?: string[];
  signal?: AbortSignal;
};

/** The raw result of a JQL query, before any caller-side normalisation. */
export type JiraSearchPage = {
  jql: string;
  /** Base URL of the instance the query ran against. Not a secret. */
  baseUrl: string;
  /** Who the token authenticates as; shows which account was queried. */
  identity: string;
  endpoint: string;
  apiVersion: number;
  issues: JiraRawIssue[];
  total?: number;
  /** True when Jira has more matches than the page ceiling allowed. */
  truncated: boolean;
};

export type JiraIssueOptions = {
  fields?: string[];
  /** Jira expansions such as `changelog` or `renderedFields`. */
  expand?: string[];
  signal?: AbortSignal;
};

export type JiraCreateInput = {
  project: string;
  /** Issue type *name*, for example Task, Bug, or Story. */
  issueType: string;
  summary: string;
  /** Markdown-ish text. Converted to ADF on a Cloud instance. */
  description?: string;
  assignee?: string;
  priority?: string;
  /** Numeric Agile sprint ID, resolved to the instance's Sprint field. */
  sprint?: number;
  /** Extra fields by ID, already parsed from JSON by the caller. */
  fields?: Record<string, unknown>;
  signal?: AbortSignal;
};

export type JiraUpdateInput = {
  summary?: string;
  description?: string;
  assignee?: string;
  priority?: string;
  sprint?: number;
  fields?: Record<string, unknown>;
  signal?: AbortSignal;
};

/** One workflow transition as Jira reports it. */
export type JiraTransition = {
  id: string;
  name: string;
  /** The status the issue moves to, when Jira includes it. */
  to?: { id?: string; name?: string };
};

export type JiraTransitionInput = {
  /**
   * Transition id, or its name as Jira shows it ("In Progress", "Done").
   * A name is resolved against the transitions the issue actually offers, so a
   * workflow that renamed or removed one fails with the current list instead of
   * Jira's opaque 400.
   */
  transition: string | number;
  /** Fields to set as part of the transition, by id, already parsed from JSON. */
  fields?: Record<string, unknown>;
  /** A comment posted atomically with the transition. Markdown on Cloud. */
  comment?: string;
  signal?: AbortSignal;
};

export type JiraTransitionResult = {
  key: string;
  transition: JiraTransition;
  url: string;
};

export type JiraCommentInput = {
  /** Markdown-ish text. Converted to ADF on a Cloud instance. */
  body: string;
  signal?: AbortSignal;
};

export type JiraAddedComment = {
  id: string;
  /** Direct link to the comment. */
  url: string;
  raw: unknown;
};

export type JiraCreatedIssue = {
  key: string;
  id: string;
  url: string;
  /** Jira's own response body, for callers that want it verbatim. */
  raw: unknown;
};

export type JiraOptions = {
  url: string;
  user?: string;
  token: string;
  /** PEM contents, or a path the caller already read. */
  caBundle?: string;
  /**
   * Pin the REST version instead of detecting it. Detection asks
   * `/rest/api/2/serverInfo` and treats Cloud as v3 (ADF descriptions).
   */
  apiVersion?: 2 | 3;
  /** Field ID for Sprint, when the heuristic lookup should be skipped. */
  sprintField?: string;
  pageSize?: number;
  maxPages?: number;
  timeoutMs?: number;
  /** Injection point for tests; defaults to the global fetch (or a CA agent). */
  fetch?: JiraFetch;
};

/** The subset of fetch the client uses. */
export type JiraFetch = (url: string, init: RequestInit) => Promise<Response>;
