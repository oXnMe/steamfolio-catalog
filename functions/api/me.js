import { getSession, jsonResponse } from "../_lib/auth.js";
import { listCommunityPullRequests } from "../_lib/github.js";

export async function onRequestGet({ request, env }) {
  const user = await getSession(request, env);
  if (!user) {
    return jsonResponse({ user: null, my_prs: [] });
  }

  let myPrs = [];
  if (env.GITHUB_TOKEN) {
    try {
      const prs = await listCommunityPullRequests(env, "all");
      myPrs = prs
        .filter((p) => p.contrib && String(p.contrib.steam_id64) === user.steam_id64)
        .slice(0, 15)
        .map((p) => ({
          number: p.number,
          title: p.title,
          state: p.merged ? "merged" : p.state,
          html_url: p.html_url,
          created_at: p.created_at,
          kind: p.contrib?.kind || "",
          summary: p.contrib?.summary || "",
        }));
    } catch {
      // ignore if GitHub token isn't configured yet in local preview
    }
  }

  return jsonResponse({ user, my_prs: myPrs });
}
