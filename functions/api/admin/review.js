import { checkSameOriginPost, getSession, jsonResponse } from "../../_lib/auth.js";
import { approveAndMergePr, rejectAndClosePr } from "../../_lib/github.js";

export async function onRequestPost({ request, env }) {
  const csrfErr = checkSameOriginPost(request);
  if (csrfErr) return csrfErr;

  const user = await getSession(request, env);
  if (!user || !user.is_admin) {
    return jsonResponse({ error: "仅管理员可执行审核操作" }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "请求体格式错误" }, 400);
  }

  const prNumber = Number(body.pr_number);
  const action = String(body.action || "").trim();
  const headRef = String(body.head_ref || "").trim();
  const reason = String(body.reason || "").trim();

  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return jsonResponse({ error: "无效的 PR 编号" }, 400);
  }

  try {
    if (action === "approve") {
      await approveAndMergePr(env, prNumber, headRef);
      return jsonResponse({
        ok: true,
        message: `PR #${prNumber} 已通过并合并，GitHub Actions 将自动打包新版知识库并刷新致谢榜！`,
      });
    }
    if (action === "reject") {
      await rejectAndClosePr(env, prNumber, reason, headRef);
      return jsonResponse({
        ok: true,
        message: `PR #${prNumber} 已驳回并关闭。`,
      });
    }
    return jsonResponse({ error: "无效的操作类型（仅支持 approve / reject）" }, 400);
  } catch (e) {
    return jsonResponse({ error: `审核操作失败: ${e.message}` }, 502);
  }
}
