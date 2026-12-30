import { getSession, jsonResponse } from "../../_lib/auth.js";
import { listCommunityPullRequests } from "../../_lib/github.js";

export async function onRequestGet({ request, env }) {
  const user = await getSession(request, env);
  if (!user || !user.is_admin) {
    return jsonResponse({ error: "仅管理员可访问审核队列" }, 403);
  }
  try {
    const prs = await listCommunityPullRequests(env, "open");
    return jsonResponse({ prs });
  } catch (e) {
    return jsonResponse({ error: `读取待审核 PR 失败: ${e.message}` }, 502);
  }
}
