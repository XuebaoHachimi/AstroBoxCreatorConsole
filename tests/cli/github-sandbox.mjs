// In-memory GitHub REST contract. No child process, local git writes or network.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { blob, githubClient, upstream } from "../../cli/github.mjs";

const hash = value => createHash("sha1").update(JSON.stringify(value)).digest("hex");
const missing = () => { throw Object.assign(new Error("HTTP 404"), { status: 404 }); };

export function sandbox(owner) {
  const repos = new Map(), refs = new Map(), trees = new Map(), commits = new Map(), objects = new Map();
  const writes = [], calls = [], pulls = [];
  const fork = owner + "/AstroBox-Repo";
  function tree(entries) {
    const sha = hash(entries);
    trees.set(sha, entries);
    return sha;
  }
  function commit(message, tree, parent) {
    const sha = hash([message, tree, parent]);
    commits.set(sha, { sha, message, tree: { sha: tree }, parents: parent ? [{ sha: parent }] : [] });
    return sha;
  }
  function addRepo(full_name, description, parent) {
    const record = {
      id: repos.size + 1, full_name, description, private: false, default_branch: "main", topics: [],
      permissions: { push: true }, fork: !!parent, parent: parent && { full_name: parent },
    };
    repos.set(full_name, record);
    const initial = parent ? refs.get(parent + "/main") : commit("Initial commit", tree([
      { path: "README.md", type: "blob", mode: "100644", sha: hash(description) },
    ]));
    refs.set(full_name + "/main", initial);
    return record;
  }
  addRepo(upstream, "upstream");
  addRepo(fork, "fork", upstream);
  const base = refs.get(upstream + "/main");

  function handler(method, path, body) {
    if (path === "user") return { login: owner };
    if (path === "user/repos" && method === "POST") {
      assert.equal(body.private, false);
      assert.equal(body.auto_init, true);
      assert.ok(!repos.has(owner + "/" + body.name));
      return addRepo(owner + "/" + body.name, body.description);
    }
    const [, repo, route = ""] = path.match(/^repos\/([^/]+\/[^/]+)(?:\/(.*))?$/);
    const data = repos.get(repo);
    if (!data) return missing();
    if (!route && method === "GET") return data;
    if (!route && method === "PATCH") return Object.assign(data, body);
    if (route === "topics" && method === "PUT") return Object.assign(data, { topics: body.names });
    if (route === "forks" && method === "POST") return addRepo(fork, "fork", upstream);
    if (route.startsWith("git/ref/heads/") && method === "GET") {
      const sha = refs.get(repo + "/" + route.slice("git/ref/heads/".length));
      return sha ? { object: { sha } } : missing();
    }
    if (route.startsWith("git/trees/") && method === "GET") {
      const ref = route.slice("git/trees/".length).split("?")[0];
      const sha = commits.get(ref)?.tree.sha ?? ref;
      return trees.has(sha) ? { sha, tree: trees.get(sha), truncated: false } : missing();
    }
    if (route.startsWith("git/commits/") && method === "GET") {
      return commits.get(route.slice("git/commits/".length)) ?? missing();
    }
    if (route === "git/blobs" && method === "POST") {
      assert.equal(body.encoding, "base64");
      const { sha, bytes } = blob("", Buffer.from(body.content, "base64"));
      objects.set(sha, bytes);
      return { sha };
    }
    if (route === "git/trees" && method === "POST") {
      const root = trees.get(body.base_tree);
      assert.ok(root);
      const next = new Map(root.map(row => [row.path, row]));
      for (const row of body.tree) {
        assert.ok(objects.has(row.sha));
        next.set(row.path, row);
      }
      return { sha: tree([...next.values()]) };
    }
    if (route === "git/commits" && method === "POST") {
      assert.equal(body.parents.length, 1);
      assert.ok(commits.has(body.parents[0]));
      assert.ok(trees.has(body.tree));
      return { sha: commit(body.message, body.tree, body.parents[0]) };
    }
    if (route.startsWith("git/refs/heads/") && method === "PATCH") {
      assert.equal(body.force, false);
      const key = repo + "/" + route.slice("git/refs/heads/".length);
      assert.equal(refs.get(key), commits.get(body.sha).parents[0].sha);
      refs.set(key, body.sha);
      return { object: { sha: body.sha } };
    }
    if (route === "git/refs" && method === "POST") {
      const key = repo + "/" + body.ref.replace(/^refs\/heads\//, "");
      assert.ok(!refs.has(key));
      assert.ok(commits.has(body.sha));
      refs.set(key, body.sha);
      return { object: { sha: body.sha } };
    }
    if (route.startsWith("compare/") && method === "GET") {
      const [before, after] = route.slice(8).split("?")[0].split("...");
      const base = trees.get(commits.get(before).tree.sha);
      const tip = trees.get(commits.get(after).tree.sha);
      const files = tip.filter(f => !base.some(x => x.path === f.path && x.sha === f.sha));
      return { total_commits: 1, files: files.map(f => ({ filename: f.path, sha: f.sha, status: "added" })) };
    }
    if (route.startsWith("commits/") && method === "GET") {
      const ref = route.slice("commits/".length).split("?")[0];
      const found = [...commits.keys()].filter(key => key.startsWith(ref));
      return found.length === 1 ? commits.get(found[0]) : missing();
    }
    if (route.startsWith("git/blobs/") && method === "GET") {
      const sha = route.slice("git/blobs/".length);
      const bytes = objects.get(sha);
      if (!bytes) return missing();
      return { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
    }
    if (route.startsWith("contents/") && method === "GET") {
      const [path, search] = route.slice("contents/".length).split("?");
      const ref = new URLSearchParams(search).get("ref");
      const found = [...commits.keys()].filter(key => key.startsWith(ref));
      if (found.length !== 1) return missing();
      const files = trees.get(commits.get(found[0]).tree.sha);
      const file = files.find(f => f.path === path);
      if (!file) return missing();
      return { path, type: "file", ...handler("GET", "repos/" + repo + "/git/blobs/" + file.sha) };
    }
    if (route.startsWith("pulls?") && method === "GET") {
      const key = new URLSearchParams(route.split("?")[1]).get("head");
      return pulls.filter(p => p.head.label === key);
    }
    if (route === "pulls" && method === "POST") {
      assert.equal(repo, upstream);
      const branch = body.head.split(":")[1];
      const number = pulls.length + 100;
      const pr = { number, title: body.title, body: body.body, state: "open", user: { login: owner },
        html_url: "https://github.com/" + upstream + "/pull/" + number,
        head: { label: body.head, ref: branch, sha: refs.get(fork + "/" + branch), repo: { full_name: fork } },
        base: { ref: body.base, repo: { full_name: upstream } } };
      pulls.push(pr);
      return pr;
    }
    if (route.startsWith("pulls/") && method === "GET") return pulls.find(p => route === "pulls/" + p.number) ?? missing();
    throw new Error("意外的 GitHub 请求 " + method + " " + path);
  }
  const api = githubClient(true, async (args, input) => {
    const method = args[args.indexOf("--method") + 1];
    const path = args.at(-1), body = input && JSON.parse(input);
    if (input) assert.ok(args.includes("--input") && !args.includes(input));
    calls.push([method, path, body]);
    if (method !== "GET") writes.push([method, path, body]);
    return structuredClone(handler(method, path, body));
  });
  return { api, repos, refs, trees, commits, objects, writes, calls, pulls, fork, base };
}
