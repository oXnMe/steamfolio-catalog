const GH_API = "https://api.github.com";

function getRepo(env) {
  const full = (env.GITHUB_REPO || "oXnMe/steamfolio-catalog").trim();
  const [owner, repo] = full.split("/");
  if (!owner || !repo) throw new Error("GITHUB_REPO 配置无效");
  return { owner, repo };
}

function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function decodeBase64Utf8(b64) {
  const bin = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function ghFetch(env, path, options = {}) {
  if (!env.GITHUB_TOKEN) {
    throw new Error("服务端尚未配置 GITHUB_TOKEN 环境变量");
  }
  const resp = await fetch(`${GH_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "SteamFolio-Catalog-Portal/1.0",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!resp.ok) {
    const msg = (data && data.message) || `GitHub API HTTP ${resp.status}`;
    throw new Error(msg);
  }
  return data;
}

export async function getRepoFile(env, filePath, ref = "main") {
  const { owner, repo } = getRepo(env);
  const data = await ghFetch(
    env,
    `/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(ref)}`
  );
  return {
    sha: data.sha,
    content: decodeBase64Utf8(data.content),
  };
}

export async function createBranchFromMain(env, branchName) {
  const { owner, repo } = getRepo(env);
  const ref = await ghFetch(env, `/repos/${owner}/${repo}/git/ref/heads/main`);
  const sha = ref.object.sha;
  await ghFetch(env, `/repos/${owner}/${repo}/git/refs`, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branchName}`, sha }),
  });
  return sha;
}

export async function commitFileOnBranch(env, { filePath, content, message, branch, sha }) {
  const { owner, repo } = getRepo(env);
  return ghFetch(env, `/repos/${owner}/${repo}/contents/${filePath}`, {
    method: "PUT",
    body: JSON.stringify({
      message,
      content: encodeBase64Utf8(content),
      branch,
      sha,
    }),
  });
}

export async function openPullRequest(env, { title, head, body }) {
  const { owner, repo } = getRepo(env);
  return ghFetch(env, `/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    body: JSON.stringify({
      title,
      head,
      base: "main",
      body,
    }),
  });
}

export function parseContribMetadata(body) {
  const m = String(body || "").match(/<!--\s*steamfolio-contrib:\s*(\{[\s\S]*?\})\s*-->/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

export async function listCommunityPullRequests(env, state = "open") {
  const { owner, repo } = getRepo(env);
  const prs = await ghFetch(
    env,
    `/repos/${owner}/${repo}/pulls?state=${encodeURIComponent(state)}&per_page=50&sort=created&direction=desc`
  );
  return prs.map((pr) => ({
    number: pr.number,
    title: pr.title,
    state: pr.state,
    merged: Boolean(pr.merged_at),
    html_url: pr.html_url,
    created_at: pr.created_at,
    head_ref: pr.head?.ref || "",
    body: pr.body || "",
    contrib: parseContribMetadata(pr.body),
  }));
}

export async function approveAndMergePr(env, prNumber, headRef) {
  const { owner, repo } = getRepo(env);
  const res = await ghFetch(env, `/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
    method: "PUT",
    body: JSON.stringify({ merge_method: "squash" }),
  });
  if (headRef && headRef.startsWith("contrib/")) {
    try {
      await ghFetch(env, `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(headRef)}`, {
        method: "DELETE",
      });
    } catch {
      // ignore branch cleanup failure
    }
  }
  return res;
}

export async function rejectAndClosePr(env, prNumber, reason, headRef) {
  const { owner, repo } = getRepo(env);
  if (reason && reason.trim()) {
    await ghFetch(env, `/repos/${owner}/${repo}/issues/${prNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: `审核未通过：${reason.trim()}` }),
    });
  }
  await ghFetch(env, `/repos/${owner}/${repo}/pulls/${prNumber}`, {
    method: "PATCH",
    body: JSON.stringify({ state: "closed" }),
  });
  if (headRef && headRef.startsWith("contrib/")) {
    try {
      await ghFetch(env, `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(headRef)}`, {
        method: "DELETE",
      });
    } catch {
      // ignore
    }
  }
}

export function sanitizeGithubProfileUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(s)) {
    return `https://github.com/${s}`;
  }
  const m = s.match(/^https?:\/\/(?:www\.)?github\.com\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\/?$/);
  return m ? `https://github.com/${m[1]}` : "";
}
