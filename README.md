# ubik-core

Core runtime utilities shared across ubik projects, published to npm as
`@ruivieira/ubik-core` for Node (>= 18) and Bun. An ES module package with
TypeScript types, licensed AGPL-3.0-or-later.

## Installation

```sh
npm install @ruivieira/ubik-core
# or
bun add @ruivieira/ubik-core
```

Everything is exported from the package root, and each module is also available
as a narrow subpath import (`@ruivieira/ubik-core/process/run`,
`@ruivieira/ubik-core/git/github`, and so on — see the `exports` map in
`package.json`).

## Modules

### Paths — `paths.ts`

- `expandHomePath(path, home?)` — expand a leading `~` or `~/` without touching
  the rest of the path. Paths like `/abs/~/path` or `relative~/path` are
  returned unchanged, and no whitespace trimming is done, so callers that accept
  configured paths trim before calling.

```ts
import { expandHomePath } from "@ruivieira/ubik-core";

expandHomePath("~/Sync/code"); // /home/you/Sync/code
```

### Process execution — `process/run.ts`, `process/node-run.ts`

- `run(runner, command, args, options)` — execute a command through an injected
  `CommandRunner`, normalizing failures into a thrown error.
- `commandDetail(result)` and `commandFailureMessage(command, args, result)` —
  format failed command output and default failure messages.
- `nodeCommandRunner(options)` — a `CommandRunner` backed by Node's
  `child_process.spawn`, with bounded output capture (the last
  `NODE_COMMAND_STREAM_LIMIT` bytes per stream by default, 64 KiB), `AbortSignal`
  termination, and optional stdin input.
- Supporting types: `CommandResult`, `CommandRunner`, `CommandExecOptions`,
  `RunOptions`, `CommandOutputHandler`, `CommandOutputStream`,
  `NodeCommandRunnerOptions`.

```ts
import { nodeCommandRunner, run } from "@ruivieira/ubik-core";
// or narrowly:
import { run } from "@ruivieira/ubik-core/process/run";

const runner = nodeCommandRunner();
const { stdout } = await run(runner, "git", ["status", "--short"]);
```

### Git helpers — `git/run.ts`

The one way the git modules run git: a shared environment, a throwing wrapper
for the steps that must succeed, and a result-shaped wrapper for the probes
whose failure is an answer. `Git` is a namespace, not a client: every
operation is static and takes the `CommandRunner` it should use, so the caller
owns the transport and the tests supply a fake.

- `Git.environment()` — the environment every git command here runs with:
  `GIT_TERMINAL_PROMPT=0` turns a would-be credential hang into a fast failure,
  and `GIT_PAGER`/`PAGER` keep captured output unpagged.
- `Git.run(runner, args, options)` — run git and return its stdout; a non-zero
  exit throws.
- `Git.try(runner, args, options)` — run git keeping the exit status instead
  of throwing, returning a `GitResult` (`ok`, `code`, `stdout`, `stderr`); a
  spawn failure is a failed command, not an exception.
- `Git.pathExists(path)` — `lstat`-based existence probe that only swallows
  `ENOENT`.
- `Git.isPlainBranchName(branch)` — rejects branch names that could be
  mistaken for options or ranges (leading `-`, internal whitespace, `..`,
  untrimmed input).

```ts
import { Git } from "@ruivieira/ubik-core";

const stdout = await Git.run(runner, ["status", "--short"], { cwd: repo });
const head = await Git.try(runner, ["rev-parse", "HEAD"], { cwd: repo });
```

### GitHub — `git/github.ts`

`Github` is a namespace, not a client: every operation is static and takes the
`CommandRunner` it should use, so the caller owns the transport and the tests
supply a fake. All GitHub access goes through the `gh` CLI, so it requires an
authenticated `gh`. It is read-only against GitHub — nothing here mutates a
repository or a pull request. Git commands inside it go through `Git.run`.

- `Github.parsePullRequest(value)` — parse a GitHub pull-request URL or
  `OWNER/REPOSITORY#NUMBER` shorthand into a `PullRequest`.
- `Github.createPullRequestClonePlan(runner, pullRequest, signal?, rootPath?)` —
  read the pull request's authoritative metadata via `gh pr view` and mint its
  checkout paths (checkout, diff, and metadata files), producing a
  `PullRequestClonePlan`.
- `Github.clonePullRequest(runner, plan, signal?, options?)` — clone the planned
  checkout, verify the checked-out commit is the pull request's head, and save
  the diff and metadata beside it; supports progress and output callbacks.
- `Github.prQueue(runner, options?, signal?)` — fetch the authenticated user's
  open review queue (review requests plus authored pull requests with
  unresolved threads) through `gh` search, returning `GithubPrQueueResult`
  with per-item `sourceQueue`, unresolved-thread counts, activity
  (`active`/`stale`/`unknown`) and explicit `coverage` describing any
  truncation; `reviewRequestedOnly` skips the authored-PR lookups.

Supporting types: `PullRequest`, `PullRequestMetadata`, `PullRequestClonePlan`,
`GithubPrActivity`, `GithubPrQueueItem`, `GithubPrQueueCoverage`,
`GithubPrQueueResult`, `GithubPrQueueOptions`.

### Jira — `jira/jira.ts`

A pure TypeScript Jira REST client. A caller says *what* it wants (a JQL
search, an issue, a mutation) and the client owns the parts that are easy to
get wrong: which auth scheme the instance accepts (bearer first, then basic;
the probe also reveals who the token belongs to), which search endpoint a
Cloud or Data Center instance serves (`/rest/api/3/search/jql` with
`nextPageToken` paging, falling back to `/rest/api/2/search` with `startAt`),
and the ADF-versus-string description difference between REST v3 and v2.

Unlike `Git` and `Github`, `Jira` is a stateful client, not a static namespace:
it caches the auth scheme and REST version it negotiated, so a session costs
one probe instead of one per call. It is built for subclassing — the request
pipeline (`request`, `json`, `ensureSession`, `failure`) is `protected`, the
credentials are private, and nothing in the class describes a particular
caller's fields, projects, or workflow.

- `new Jira(options)` — one client per credential set; `close()` releases a
  private-CA agent when one was created.
- `search(input)` — run a JQL query, returning a raw `JiraSearchPage` capped
  at the limit, with `total` and a `truncated` flag.
- `getIssue`, `getEditMeta`, `getCreateMeta`, `getTransitions`,
  `listAttachments` — reads.
- `createIssue`, `updateIssue`, `transitionIssue`, `addComment`,
  `listTransitions`, `resolveTransition` — writes; transitions resolve by id,
  name, or unique name prefix, and a transition comment travels in the same
  request so the issue is never left half-moved.
- `validateJiraBaseUrl(raw)` — reject a base URL that embeds credentials, a
  path, or plain http off loopback; return its origin.
- `resolveJiraConfigFromEnv(env?)` — read the `JIRA_URL`/`JIRA_USER`/
  `JIRA_TOKEN` convention, with `JIRA_CA_BUNDLE` for a Jira behind a private
  CA.
- `parseJiraCliConfig(text)` — translate a jira-cli `config.yml` into
  credentials, or null; never runs the CLI or prints the file.
- `toAdfDocument(markdown)` — the ADF body a Cloud instance needs.
- `JiraError` — a failure carrying an HTTP `status` and a non-secret `hint`.

The token appears only in an Authorization header: it is never returned,
logged, embedded in an error message, or written to disk.

```ts
import { Jira, resolveJiraConfigFromEnv } from "@ruivieira/ubik-core";
// or narrowly:
import { Jira } from "@ruivieira/ubik-core/jira";

const credentials = await resolveJiraConfigFromEnv();
const jira = new Jira(credentials);
const page = await jira.search({ jql: "project = MYPROJ ORDER BY updated DESC" });
```

Supporting types: `JiraOptions`, `JiraCredentials`, `JiraSearchInput`,
`JiraSearchPage`, `JiraRawIssue`, `JiraIssueOptions`, `JiraCreateInput`,
`JiraUpdateInput`, `JiraTransition`, `JiraTransitionInput`,
`JiraTransitionResult`, `JiraCommentInput`, `JiraAddedComment`,
`JiraCreatedIssue`, `JiraFetch` (in `jira/types.ts`).

### Container image inspection types — `containers/types.ts`

The single home for the interfaces describing container image references and
registry inspection results, shared by every project that inspects images in a
container registry. The central type is `InspectResult`: an `ImageMetadata`
when the image `exists` (with digest, manifest kind, platform, config, layers,
or child manifests for an index), or a `MissingImage` with the failing `status`
and `message`. Also `ImageReference`, `LayerMetadata`, `InspectImageInput`,
`InspectionFailure`, and `InspectionOutcome`.

## Development

```sh
npm install
npm test
npm run typecheck
```

`npm test` builds `dist/` with `tsc` and runs the tests against the built
JavaScript (`node --test tests/*.test.mjs`). `npm publish` rebuilds
automatically through `prepublishOnly`.
