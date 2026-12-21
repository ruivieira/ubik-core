import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  Jira,
  JiraError,
  parseJiraCliConfig,
  resolveJiraConfigFromEnv,
  toAdfDocument,
  validateJiraBaseUrl,
} from "../dist/jira/jira.js";

const BASE = "https://jira.example.com";

// A Cloud account ID in the shape Jira Cloud uses (24 hex chars), so the
// client passes it through untouched instead of resolving it through the
// assignable-user search.
const CLOUD_ACCOUNT_ID = randomBytes(12).toString("hex");
// The org-scoped form (`orgId:uuid`) Jira Cloud also accepts as an account ID.
const ORG_SCOPED_ACCOUNT_ID = `${randomInt(10000, 99999)}:${randomUUID()}`;

/** A fetch stub: records calls and answers from a routing table. */
function stubFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const path = url.slice(BASE.length);
    const authorization = init.headers?.Authorization ?? "";
    calls.push({ path, method: init.method ?? "GET", authorization, body: init.body ? JSON.parse(init.body) : undefined });
    for (const [match, handler] of routes) {
      if (typeof match === "string" ? path === match : match.test(path)) {
        const result = typeof handler === "function" ? handler({ path, init, authorization, body: calls.at(-1).body }) : handler;
        if (result instanceof Error) throw result;
        const status = result.status ?? 200;
        const payload = result.body === undefined ? null : JSON.stringify(result.body);
        return new Response(status === 204 ? null : payload ?? "", {
          status,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({ errorMessages: [`unrouted ${path}`] }), { status: 500 });
  };
  return { fetch, calls };
}

function client(routes, options = {}) {
  const stub = stubFetch(routes);
  return { jira: new Jira({ url: BASE, user: "me@example.com", token: "secret-token", fetch: stub.fetch, ...options }), calls: stub.calls };
}

function issue(key, fields) {
  return { key, id: key.replace(/\D/g, ""), fields };
}

const SELF = { path: "/rest/api/2/myself", value: { status: 200, body: { name: "me", emailAddress: "me@example.com" } } };

test("base URL validation rejects credentials, paths, plain http, and empty values", () => {
  assert.equal(validateJiraBaseUrl("https://jira.example.com/"), "https://jira.example.com");
  assert.equal(validateJiraBaseUrl("http://localhost:8080"), "http://localhost:8080");

  for (const bad of ["", "not-a-url", "ftp://x", "https://x/path", "https://x?q=1", "https://u:p@x", "http://example.com"]) {
    assert.throws(() => validateJiraBaseUrl(bad), JiraError, bad);
  }
});

test("environment resolution requires a token and never echoes it", async () => {
  await assert.rejects(
    () => resolveJiraConfigFromEnv({ JIRA_URL: BASE }),
    (error) => error instanceof JiraError && error.message === "JIRA_TOKEN is not set" && !error.message.includes("secret-token"),
  );
  await assert.rejects(
    () => resolveJiraConfigFromEnv({ JIRA_URL: "${JIRA_URL}", JIRA_TOKEN: "t" }),
    (error) => error instanceof JiraError && error.message.includes("did not resolve"),
  );

  const config = await resolveJiraConfigFromEnv({ JIRA_URL: `${BASE}/`, JIRA_USER: "me@example.com", JIRA_TOKEN: "secret-token" });
  assert.deepEqual(config, { url: BASE, user: "me@example.com", token: "secret-token", caBundle: undefined });
});

test("jira-cli config translation requires server and token and validates the URL", () => {
  assert.deepEqual(parseJiraCliConfig("server: https://jira.example.com\nlogin: me@example.com\ntoken: abc\n"), {
    url: "https://jira.example.com",
    user: "me@example.com",
    token: "abc",
  });
  assert.equal(parseJiraCliConfig("server: https://jira.example.com\n"), null);
  assert.equal(parseJiraCliConfig("server: http://example.com\ntoken: abc\n"), null);
  assert.equal(parseJiraCliConfig("not: [valid"), null);
});

test("auth prefers bearer and falls back to basic only for auth failures", async () => {
  const { jira, calls } = client([
    [SELF.path, ({ authorization }) => (authorization.startsWith("Bearer ") ? { status: 401 } : SELF.value)],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0", deploymentType: "Server" } }],
  ]);

  assert.equal(await jira.identity(), "me@example.com");
  assert.deepEqual(calls.filter((call) => call.authorization).map((call) => call.authorization.split(" ")[0]), ["Bearer", "Basic"]);
  assert.equal(calls[1].authorization, `Basic ${Buffer.from("me@example.com:secret-token").toString("base64")}`);
});

test("search falls back from the removed Cloud endpoint and paginates with tokens", async () => {
  const { jira, calls } = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0", deploymentType: "Server" } }],
    ["/rest/api/3/search/jql", { status: 410 }],
    ["/rest/api/2/search", ({ body }) => ({
      body: {
        startAt: body.startAt,
        total: 3,
        issues: body.startAt === 0
          ? [issue("MYPROJ-1", { summary: "one" }), issue("MYPROJ-2", { summary: "two" })]
          : [issue("MYPROJ-3", { summary: "three" })],
      },
    })],
  ], { pageSize: 2 });

  const page = await jira.search({ jql: "project = MYPROJ", limit: 3 });
  assert.equal(page.endpoint, "/rest/api/2/search");
  assert.equal(page.apiVersion, 2);
  assert.equal(page.issues.length, 3);
  assert.equal(page.total, 3);
  assert.equal(page.truncated, false);
  assert.equal(calls.filter((call) => call.path === "/rest/api/2/search").length, 2);
});

test("a truncated search says so and a bad JQL is rejected before any request", async () => {
  const { jira, calls } = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    ["/rest/api/2/search", ({ body }) => ({
      body: { startAt: body.startAt, total: 10, issues: [issue("A-1", {}), issue("A-2", {})] },
    })],
  ], { pageSize: 2 });

  const page = await jira.search({ jql: "project = A", limit: 2 });
  assert.equal(page.truncated, true);
  assert.equal(page.issues.length, 2);

  const before = calls.length;
  await assert.rejects(() => jira.search({ jql: "   " }), (error) => error instanceof JiraError && error.status === 400);
  assert.equal(calls.length, before);
});

test("a v2 instance receives a string description, a v3 instance an ADF document", async () => {
  const server = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    ["/rest/api/2/search", { body: { total: 0, issues: [] } }],
    ["/rest/api/2/issue", { status: 201, body: { id: "1", key: "A-1" } }],
  ]);
  await server.jira.search({ jql: "project = A", limit: 1 });
  const created = await server.jira.createIssue({ project: "A", issueType: "Task", summary: "s", description: "# Title\n\n- one\n- two" });
  assert.equal(created.key, "A-1");
  assert.equal(created.url, `${BASE}/browse/A-1`);
  const body = server.calls.find((call) => call.path === "/rest/api/2/issue" && call.method === "POST").body;
  assert.equal(body.fields.description, "# Title\n\n- one\n- two");
  assert.deepEqual(body.fields.issuetype, { name: "Task" });

  const cloud = client([
    [SELF.path, { body: { name: "me", accountId: "acc-1" } }],
    ["/rest/api/2/serverInfo", { body: { version: "1000.2.3", deploymentType: "cloud" } }],
    ["/rest/api/3/search/jql", { body: { total: 0, issues: [], isLast: true } }],
    ["/rest/api/3/issue", { status: 201, body: { id: "2", key: "B-2" } }],
  ]);
  await cloud.jira.search({ jql: "project = B", limit: 1 });
  await cloud.jira.createIssue({ project: "B", issueType: "Task", summary: "s", description: "one\n\ntwo", assignee: CLOUD_ACCOUNT_ID });
  const cloudBody = cloud.calls.find((call) => call.path === "/rest/api/3/issue" && call.method === "POST").body;
  assert.equal(cloudBody.fields.description.type, "doc");
  assert.equal(cloudBody.fields.description.version, 1);
  assert.equal(cloudBody.fields.description.content.length, 2);
  assert.deepEqual(cloudBody.fields.assignee, { accountId: CLOUD_ACCOUNT_ID });
  assert.equal(cloud.calls.find((call) => call.path === "/rest/api/3/issue").authorization.startsWith("Bearer "), true);

  // The org-scoped form also passes through without an assignable-user lookup.
  await cloud.jira.createIssue({ project: "B", issueType: "Task", summary: "s", assignee: ORG_SCOPED_ACCOUNT_ID });
  const orgScopedBody = cloud.calls.filter((call) => call.path === "/rest/api/3/issue" && call.method === "POST").at(-1).body;
  assert.deepEqual(orgScopedBody.fields.assignee, { accountId: ORG_SCOPED_ACCOUNT_ID });
});

test("ADF conversion handles headings, bullet lists, and empty input", () => {
  assert.deepEqual(toAdfDocument("## Heading"), {
    type: "doc",
    version: 1,
    content: [{ type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Heading" }] }],
  });
  assert.equal(toAdfDocument("- a\n- b").content[0].type, "bulletList");
  assert.deepEqual(toAdfDocument("   "), { type: "doc", version: 1, content: [] });
});

test("sprint assignment resolves the field by name and fails loudly when it cannot", async () => {
  const routes = [
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    ["/rest/api/2/issue/createmeta?projectKeys=A&expand=projects.issuetypes.fields", {
      body: { projects: [{ issuetypes: [{ id: "10001", name: "Task", fields: { customfield_10500: { name: "Sprint" } } }] }] },
    }],
    ["/rest/api/2/issue", { status: 201, body: { id: "1", key: "A-1" } }],
  ];
  const resolved = client(routes);
  await resolved.jira.createIssue({ project: "A", issueType: "Task", summary: "s", sprint: 42 });
  const body = resolved.calls.find((call) => call.path === "/rest/api/2/issue" && call.method === "POST").body;
  assert.equal(body.fields.customfield_10500, 42);

  const unresolvable = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    ["/rest/api/2/issue/createmeta.*", { body: { projects: [{ issuetypes: [{ id: "10001", name: "Task", fields: {} }] }] } }],
  ]);
  await assert.rejects(
    () => unresolvable.jira.createIssue({ project: "A", issueType: "Task", summary: "s", sprint: 42 }),
    (error) => error instanceof JiraError && error.hint.includes("sprintField"),
  );

  const configured = client(routes, { sprintField: "customfield_10020" });
  await configured.jira.createIssue({ project: "A", issueType: "Task", summary: "s", sprint: 7 });
  const configuredBody = configured.calls.find((call) => call.path === "/rest/api/2/issue" && call.method === "POST").body;
  assert.equal(configuredBody.fields.customfield_10020, 7);
});

test("edits send a PUT and an unchanged edit is rejected before any request", async () => {
  const { jira, calls } = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    ["/rest/api/2/issue/A-1", { status: 204, body: undefined }],
  ]);

  await jira.updateIssue("A-1", { summary: "New" });
  const put = calls.find((call) => call.method === "PUT");
  assert.equal(put.path, "/rest/api/2/issue/A-1");
  assert.deepEqual(put.body, { fields: { summary: "New" } });

  const before = calls.length;
  await assert.rejects(() => jira.updateIssue("A-1", {}), (error) => error instanceof JiraError && error.status === 400);
  await assert.rejects(() => jira.updateIssue("not a key", { summary: "x" }), (error) => error instanceof JiraError && error.status === 400);
  assert.equal(calls.length, before);
});

test("a 401 during a read clears the session and reports an auth hint without the token", async () => {
  let probed = 0;
  const { jira } = client([
    [SELF.path, () => {
      probed += 1;
      return { status: probed === 1 ? 200 : 401, body: { name: "me" } };
    }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    [/^\/rest\/api\/2\/issue\/A-1/, { status: 401 }],
  ]);

  await assert.rejects(
    () => jira.getIssue("A-1", { fields: ["summary"] }),
    (error) => error instanceof JiraError && error.status === 502 && !JSON.stringify(error).includes("secret-token"),
  );
  assert.equal(probed, 1, "one successful probe created the session");

  // The failed read dropped the session, so the next call negotiates again
  // instead of reusing a credential Jira already rejected.
  await assert.rejects(() => jira.getIssue("A-1", { fields: ["summary"] }), (error) => error instanceof JiraError);
  assert.ok(probed > 1, "a rejected session is negotiated again");
});

test("issue reads build the fields and expand query and reject a non-key", async () => {
  const { jira, calls } = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    [/^\/rest\/api\/2\/issue\/A-1\?/, { body: issue("A-1", { summary: "s" }) }],
  ]);

  const raw = await jira.getIssue("A-1", { fields: ["summary", "parent"], expand: ["changelog"] });
  assert.equal(raw.fields.summary, "s");
  assert.equal(calls.at(-1).path, "/rest/api/2/issue/A-1?fields=summary%2Cparent&expand=changelog");

  await assert.rejects(() => jira.getIssue("A1"), (error) => error instanceof JiraError && error.status === 400);
});

test("transitions resolve by id, by name and by prefix, and refuse ambiguity", async () => {
  const transitions = {
    body: {
      transitions: [
        { id: "11", name: "Start Review", to: { id: "3", name: "In Review" } },
        { id: "21", name: "Start Work", to: { id: "4", name: "In Progress" } },
        { id: "31", name: "Done", to: { id: "10000", name: "Closed" } },
        { id: "99" },
      ],
    },
  };
  const server = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    [/^\/rest\/api\/2\/issue\/A-1\/transitions$/, transitions],
  ]);

  // A malformed entry (no name) is dropped rather than surfaced as a choice.
  assert.deepEqual((await server.jira.listTransitions("A-1")).map((entry) => entry.id), ["11", "21", "31"]);

  assert.equal((await server.jira.resolveTransition("A-1", "done")).id, "31");
  assert.equal((await server.jira.resolveTransition("A-1", 31)).id, "31");
  assert.equal((await server.jira.resolveTransition("A-1", "DONE")).id, "31");
  // A unique prefix is enough when only one transition matches it.
  assert.equal((await server.jira.resolveTransition("A-1", "Don")).id, "31");

  await assert.rejects(server.jira.resolveTransition("A-1", "Start"), (error) => {
    assert.match(error.message, /More than one transition matches "Start"/);
    assert.match(error.hint, /11 \(Start Review\), 21 \(Start Work\)/);
    return true;
  });
  await assert.rejects(server.jira.resolveTransition("A-1", "Reopen"), (error) => {
    assert.match(error.message, /No transition called "Reopen"/);
    assert.match(error.hint, /Available: Start Review \[11\], Start Work \[21\], Done \[31\]/);
    return true;
  });
});

test("a transition sends the id, the fields and an atomic comment, in the instance's format", async () => {
  const transitions = { body: { transitions: [{ id: "31", name: "Done", to: { name: "Closed" } }] } };
  const server = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    [/^\/rest\/api\/2\/issue\/A-1\/transitions$/, transitions],
  ]);

  const moved = await server.jira.transitionIssue("A-1", {
    transition: "Done",
    fields: { resolution: { name: "Fixed" } },
    comment: "Fixed on main.",
  });
  assert.deepEqual(moved, {
    key: "A-1",
    transition: { id: "31", name: "Done", to: { name: "Closed" } },
    url: `${BASE}/browse/A-1`,
  });

  const post = server.calls.find((call) => call.method === "POST");
  assert.equal(post.path, "/rest/api/2/issue/A-1/transitions");
  assert.deepEqual(post.body.transition, { id: "31" });
  assert.deepEqual(post.body.fields, { resolution: { name: "Fixed" } });
  assert.deepEqual(post.body.update, { comment: [{ add: { body: "Fixed on main." } }] });

  const cloud = client([
    [SELF.path, { body: { name: "me", accountId: "acc-1" } }],
    ["/rest/api/2/serverInfo", { body: { version: "1000.2.3", deploymentType: "cloud" } }],
    [/^\/rest\/api\/3\/issue\/B-2\/transitions$/, transitions],
  ]);
  await cloud.jira.transitionIssue("B-2", { transition: "31", comment: "## Fixed\n\n- on main" });
  const cloudPost = cloud.calls.find((call) => call.method === "POST");
  assert.equal(cloudPost.path, "/rest/api/3/issue/B-2/transitions");
  assert.equal(cloudPost.body.update.comment[0].add.body.type, "doc");
  // No fields were asked for, so none are sent.
  assert.equal("fields" in cloudPost.body, false);
});

test("a comment is posted as text on v2 and ADF on v3, and an empty one never leaves", async () => {
  const server = client([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    [/^\/rest\/api\/2\/issue\/A-1\/comment$/, { status: 201, body: { id: "10001" } }],
  ]);

  const added = await server.jira.addComment("A-1", { body: "Checked the fix." });
  assert.equal(added.id, "10001");
  assert.equal(added.url, `${BASE}/browse/A-1?focusedCommentId=10001`);
  const post = server.calls.find((call) => call.method === "POST");
  assert.deepEqual(post.body, { body: "Checked the fix." });

  const before = server.calls.length;
  await assert.rejects(server.jira.addComment("A-1", { body: "  " }), JiraError);
  assert.equal(server.calls.length, before, "an empty comment must not reach Jira");

  const cloud = client([
    [SELF.path, { body: { name: "me", accountId: "acc-1" } }],
    ["/rest/api/2/serverInfo", { body: { version: "1000.2.3", deploymentType: "cloud" } }],
    [/^\/rest\/api\/3\/issue\/B-2\/comment$/, { status: 201, body: { id: "10002" } }],
  ]);
  await cloud.jira.addComment("B-2", { body: "one\n\ntwo" });
  const cloudBody = cloud.calls.find((call) => call.method === "POST").body;
  assert.equal(cloudBody.body.type, "doc");
  assert.equal(cloudBody.body.content.length, 2);
});

test("the class is extensible: a subclass inherits the pipeline and adds its own method", async () => {
  class SubJira extends Jira {
    async firstKey(jql) {
      const page = await this.search({ jql, limit: 1 });
      return page.issues[0]?.key ?? null;
    }
  }

  const stub = stubFetch([
    [SELF.path, { body: { name: "me" } }],
    ["/rest/api/2/serverInfo", { body: { version: "9.12.0" } }],
    ["/rest/api/2/search", { body: { total: 1, issues: [issue("A-1", { summary: "s" })] } }],
  ]);
  const sub = new SubJira({ url: BASE, user: "me@example.com", token: "secret-token", fetch: stub.fetch });

  assert.ok(sub instanceof Jira);
  assert.equal(await sub.firstKey("project = A"), "A-1");
});
