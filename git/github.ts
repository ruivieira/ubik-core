import { access, mkdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { run, type CommandOutputHandler, type CommandRunner } from "@ruivieira/ubik-core";
import { runGit } from "./run.ts";

/**
 * Identifies a GitHub pull request using its repository coordinates and
 * canonical web URL.
 */
export type PullRequest = {
  /** GitHub account or organization that owns the repository. */
  owner: string;
  /** GitHub repository name, without the owner prefix. */
  repository: string;
  /** Positive pull-request number within the repository. */
  number: number;
  /** Canonical URL in the form `https://github.com/{owner}/{repository}/pull/{number}`. */
  url: string;
};

export type GithubPrActivity = "active" | "stale" | "unknown";

export type GithubPrQueueItem = {
  repository: string;
  number: number;
  title: string;
  url: string;
  sourceQueue: Array<"review-request" | "authored-with-unresolved-threads">;
  unresolvedThreadCount: number;
  activity: GithubPrActivity;
  isDraft: boolean;
  updatedAt: string;
};

export type GithubPrQueueCoverage = {
  complete: boolean;
  pagesFetched: number;
  limit: number;
  gaps: string[];
};

export type GithubPrQueueResult = {
  viewer: { login: string };
  retrievedAt: string;
  pullRequests: GithubPrQueueItem[];
  coverage: GithubPrQueueCoverage;
};

export type GithubPrQueueOptions = {
  limit?: number;
  staleDays?: number;
  /** Skip authored-PR and unresolved-thread lookups; return only assigned review requests. */
  reviewRequestedOnly?: boolean;
};


export type PullRequestMetadata = {
  number: number;
  title?: string;
  url: string;
  baseRefName?: string;
  baseRefOid: string;
  headRefOid: string;
};

export type PullRequestClonePlan = {
  pullRequest: PullRequest;
  metadata: PullRequestMetadata;
  checkoutPath: string;
  diffPath: string;
  metadataPath: string;
};

/** An `OWNER/REPOSITORY` pair, already split and validated. */
type RepositoryName = { owner: string; name: string };

/** A pull request as `gh search prs` reports it. */
type SearchPr = {
  repository?: string | { nameWithOwner?: string };
  number: number;
  title?: string;
  url?: string;
  isDraft?: boolean;
  updatedAt?: string;
};

type ThreadResponse = {
  data?: {
    repository?: {
      pullRequest?: {
        reviewThreads?: {
          nodes?: Array<{ isResolved?: boolean }>;
          pageInfo?: { hasNextPage?: boolean };
        };
      };
    };
  };
  errors?: Array<{ message?: string }>;
};

/**
 * GitHub pull-request behaviour shared by the Pi tools: reference parsing, an
 * isolated checkout of an exact PR head, and the authenticated user's review
 * queue.
 *
 * The class is a namespace, not a client: every operation is static and takes
 * the `CommandRunner` it should use, so the caller owns the transport and the
 * tests supply a fake. Read-only against GitHub — nothing here mutates a
 * repository or a pull request.
 */
export class Github {
  /** One GitHub owner or repository name component: alphanumeric first, then dots, dashes, underscores. */
  private static readonly NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

  private static readonly THREAD_QUERY = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      reviewThreads(first:100) {
        nodes { isResolved }
        pageInfo { hasNextPage }
      }
    }
  }
}`;

  private constructor() {}

  /**
   * Parse a GitHub pull-request URL or `OWNER/REPOSITORY#NUMBER` shorthand.
   *
   * @throws {Error} If the value is not a valid GitHub pull-request reference.
   */
  static parsePullRequest(value: string): PullRequest {
    const input = value.trim();
    const url = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(input);
    const shorthand = /^([^/\s]+)\/([^/#\s]+)#(\d+)$/.exec(input);
    const match = url ?? shorthand;
    if (!match) {
      throw new Error("Expected a GitHub PR URL or OWNER/REPO#NUMBER.");
    }

    const [, owner, repository, numberText] = match;
    const number = Number(numberText);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error("The pull-request number must be a positive integer.");
    }
    if (!Github.NAME_PATTERN.test(owner) || !Github.NAME_PATTERN.test(repository)) {
      throw new Error("Invalid GitHub owner or repository name.");
    }

    return {
      owner,
      repository,
      number,
      url: `https://github.com/${owner}/${repository}/pull/${number}`,
    };
  }

  /**
   * Read the pull request's authoritative metadata and mint its checkout paths.
   *
   * @throws {Error} If GitHub returns unreadable or incomplete metadata.
   */
  static async createPullRequestClonePlan(
    runner: CommandRunner,
    pullRequest: PullRequest,
    signal?: AbortSignal,
    rootPath = "/tmp/pr-clones",
  ): Promise<PullRequestClonePlan> {
    const fullName = Github.qualifiedName(Github.repositoryOf(pullRequest));
    const metadata = await Github.ghJson<PullRequestMetadata>(
      runner,
      [
        "pr",
        "view",
        pullRequest.url,
        "--repo",
        fullName,
        "--json",
        "number,title,url,baseRefName,baseRefOid,headRefOid",
      ],
      `reading metadata for ${fullName}#${pullRequest.number}`,
      signal,
    );
    if (
      metadata.number !== pullRequest.number ||
      metadata.baseRefOid.length === 0 ||
      metadata.headRefOid.length === 0
    ) {
      throw new Error("GitHub returned incomplete pull-request metadata.");
    }

    const token = randomBytes(8).toString("hex");
    const checkoutPath = join(rootPath, `${pullRequest.owner}-${pullRequest.repository}-pr${pullRequest.number}-${token}`);
    return {
      pullRequest,
      metadata,
      checkoutPath,
      diffPath: join(checkoutPath, `pr-${pullRequest.number}.diff`),
      metadataPath: join(checkoutPath, `pr-${pullRequest.number}-metadata.json`),
    };
  }

  /**
   * Clone the planned checkout, verify it is the planned head, and save the diff
   * and metadata beside it.
   *
   * @throws {Error} If the checked-out commit is not the pull request's head.
   */
  static async clonePullRequest(
    runner: CommandRunner,
    plan: PullRequestClonePlan,
    signal?: AbortSignal,
    options: { onProgress?: (message: string) => void; onOutput?: CommandOutputHandler } = {},
  ): Promise<void> {
    const { pullRequest, metadata, checkoutPath, diffPath, metadataPath } = plan;
    const fullName = Github.qualifiedName(Github.repositoryOf(pullRequest));
    await mkdir(join(checkoutPath, ".."), { recursive: true });
    await mkdir(checkoutPath);
    options.onProgress?.(`Cloning ${fullName}...`);
    await runGit(
      runner,
      ["clone", "--progress", `https://github.com/${fullName}.git`, checkoutPath],
      { signal, onOutput: options.onOutput },
    );
    options.onProgress?.(`Checking out PR #${pullRequest.number} at its exact head...`);
    await Github.gh(runner, ["pr", "checkout", pullRequest.url, "--repo", fullName, "--detach"], signal, checkoutPath);
    options.onProgress?.("Verifying checked-out commit...");
    const checkedOutHead = (await runGit(runner, ["rev-parse", "HEAD"], { signal, cwd: checkoutPath })).trim();
    if (checkedOutHead !== metadata.headRefOid) {
      throw new Error(`Checkout head ${checkedOutHead} does not match PR head ${metadata.headRefOid}.`);
    }
    if (metadata.baseRefName) {
      options.onProgress?.(`Fetching base branch ${metadata.baseRefName}...`);
      await runGit(
        runner,
        ["fetch", "--progress", "origin", "--", metadata.baseRefName],
        { signal, cwd: checkoutPath, onOutput: options.onOutput },
      );
    }

    options.onProgress?.("Saving pull request diff and metadata...");
    const diff = await Github.gh(runner, ["pr", "diff", pullRequest.url, "--repo", fullName], signal);
    await writeFile(diffPath, diff, "utf8");
    await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    await access(checkoutPath);
    await access(diffPath);
    await access(metadataPath);
  }

  /** Fetch the authenticated user's open GitHub review queue without mutating GitHub. */
  static async prQueue(
    runner: CommandRunner,
    options: GithubPrQueueOptions = {},
    signal?: AbortSignal,
  ): Promise<GithubPrQueueResult> {
    const limit = options.limit ?? 100;
    const staleDays = options.staleDays ?? 14;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("limit must be an integer between 1 and 1000.");
    if (!Number.isInteger(staleDays) || staleDays < 1) throw new Error("staleDays must be a positive integer.");

    const viewer = await Github.ghJson<{ login?: string }>(
      runner,
      ["api", "user"],
      "identifying the authenticated user",
      signal,
    );
    if (!viewer.login) throw new Error("GitHub returned no authenticated login.");

    const requested = await Github.search(runner, viewer.login, "review-requested", limit, signal);
    const authored = options.reviewRequestedOnly
      ? { items: [] as SearchPr[], truncated: false }
      : await Github.search(runner, viewer.login, "author", limit, signal);
    const gaps: string[] = [];
    if (requested.truncated) gaps.push(`review-requested search reached the limit of ${limit}`);
    if (authored.truncated) gaps.push(`authored search reached the limit of ${limit}`);

    const records = new Map<string, {
      repository: RepositoryName;
      pr: SearchPr;
      queues: Set<GithubPrQueueItem["sourceQueue"][number]>;
    }>();
    for (const [items, queue] of [[requested.items, "review-request"], [authored.items, "authored-with-unresolved-threads"]] as const) {
      for (const pr of items) {
        const repository = Github.parseRepositoryName(Github.searchResultRepository(pr.repository));
        const key = `${Github.qualifiedName(repository)}#${pr.number}`;
        const current = records.get(key) ?? { repository, pr, queues: new Set() };
        current.queues.add(queue);
        records.set(key, current);
      }
    }

    const pullRequests: GithubPrQueueItem[] = [];
    for (const { repository, pr, queues } of records.values()) {
      const fullName = Github.qualifiedName(repository);
      const threads = options.reviewRequestedOnly || !queues.has("authored-with-unresolved-threads")
        ? { count: 0, truncated: false }
        : await Github.unresolvedThreads(runner, repository, pr.number, signal);
      if (threads.truncated) gaps.push(`review threads for ${fullName}#${pr.number} exceeded 100 threads`);
      const sourceQueue = [...queues].filter((queue) => queue === "review-request" || threads.count > 0);
      if (sourceQueue.length === 0) continue;
      pullRequests.push({
        repository: fullName,
        number: pr.number,
        title: pr.title!,
        url: pr.url!,
        sourceQueue,
        unresolvedThreadCount: threads.count,
        activity: Github.activity(pr.updatedAt, staleDays),
        isDraft: pr.isDraft === true,
        updatedAt: pr.updatedAt!,
      });
    }

    return {
      viewer: { login: viewer.login },
      retrievedAt: new Date().toISOString(),
      pullRequests,
      coverage: { complete: gaps.length === 0, pagesFetched: 1, limit, gaps },
    };
  }

  /** Run `gh` and return its stdout; a non-zero exit throws from `run`. */
  private static async gh(
    runner: CommandRunner,
    args: string[],
    signal?: AbortSignal,
    cwd?: string,
  ): Promise<string> {
    return (await run(runner, "gh", args, signal, cwd)).stdout;
  }

  /** Run a `gh` command and parse its JSON body, naming the step the body came from. */
  private static async ghJson<T>(
    runner: CommandRunner,
    args: string[],
    description: string,
    signal?: AbortSignal,
    cwd?: string,
  ): Promise<T> {
    return Github.parseJson<T>(await Github.gh(runner, args, signal, cwd), description);
  }

  /** Parse a `gh` JSON response, naming the step that produced the unreadable body. */
  private static parseJson<T>(text: string, description: string): T {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`GitHub returned invalid JSON while ${description}.`);
    }
  }

  /**
   * Split and validate an `OWNER/REPOSITORY` name as GitHub states it.
   *
   * @throws {Error} If the value is not exactly one owner and one repository.
   */
  private static parseRepositoryName(fullName: string): RepositoryName {
    const separator = fullName.indexOf("/");
    const owner = separator > 0 ? fullName.slice(0, separator) : "";
    const name = separator > 0 ? fullName.slice(separator + 1) : "";
    if (!Github.NAME_PATTERN.test(owner) || !Github.NAME_PATTERN.test(name)) {
      throw new Error(`Invalid GitHub repository name: ${fullName}`);
    }
    return { owner, name };
  }

  /** The `{ owner, name }` view of a parsed pull request. */
  private static repositoryOf(pullRequest: PullRequest): RepositoryName {
    return { owner: pullRequest.owner, name: pullRequest.repository };
  }

  /** Render a repository the way `gh` expects it: `OWNER/REPOSITORY`. */
  private static qualifiedName(repository: RepositoryName): string {
    return `${repository.owner}/${repository.name}`;
  }

  /** The repository name of a search result, whichever shape `gh` used. */
  private static searchResultRepository(value: SearchPr["repository"]): string {
    if (typeof value === "string") return value;
    if (value?.nameWithOwner) return value.nameWithOwner;
    throw new Error("GitHub returned a pull request without a repository name.");
  }

  private static normalizeSearchResult(value: SearchPr): SearchPr {
    if (!Number.isInteger(value.number) || !value.title || !value.url || !value.updatedAt) {
      throw new Error("GitHub returned an incomplete pull request record.");
    }
    return value;
  }

  private static async search(
    runner: CommandRunner,
    login: string,
    filter: "review-requested" | "author",
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ items: SearchPr[]; truncated: boolean }> {
    const found = await Github.ghJson<SearchPr[]>(
      runner,
      [
        "search",
        "prs",
        filter === "author" ? "--author" : "--review-requested",
        login,
        "--state",
        "open",
        "--limit",
        String(limit),
        "--json",
        "repository,number,title,url,isDraft,updatedAt",
      ],
      `searching ${filter} pull requests`,
      signal,
    );
    const items = found.map(Github.normalizeSearchResult);
    return { items, truncated: items.length >= limit };
  }

  private static async unresolvedThreads(
    runner: CommandRunner,
    repository: RepositoryName,
    number: number,
    signal?: AbortSignal,
  ): Promise<{ count: number; truncated: boolean }> {
    const fullName = Github.qualifiedName(repository);
    const response = await Github.ghJson<ThreadResponse>(
      runner,
      [
        "api",
        "graphql",
        "-f",
        `query=${Github.THREAD_QUERY}`,
        "-F",
        `owner=${repository.owner}`,
        "-F",
        `name=${repository.name}`,
        "-F",
        `number=${number}`,
      ],
      `checking review threads for ${fullName}#${number}`,
      signal,
    );
    if (response.errors?.length) throw new Error(`GitHub GraphQL error: ${response.errors.map((error) => error.message ?? "unknown error").join("; ")}`);
    const threads = response.data?.repository?.pullRequest?.reviewThreads;
    if (!threads) throw new Error(`GitHub returned no review-thread data for ${fullName}#${number}.`);
    return {
      count: (threads.nodes ?? []).filter((thread) => thread.isResolved !== true).length,
      truncated: threads.pageInfo?.hasNextPage === true,
    };
  }

  private static activity(updatedAt: string | undefined, staleDays: number): GithubPrQueueItem["activity"] {
    if (!updatedAt) return "unknown";
    const updated = Date.parse(updatedAt);
    if (!Number.isFinite(updated)) return "unknown";
    return Date.now() - updated > staleDays * 24 * 60 * 60 * 1000 ? "stale" : "active";
  }
}
