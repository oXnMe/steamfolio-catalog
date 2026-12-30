import { getSession, jsonResponse } from "../_lib/auth.js";
import {
  commitFileOnBranch,
  createBranchFromMain,
  getRepoFile,
  listCommunityPullRequests,
  openPullRequest,
  sanitizeGithubProfileUrl,
} from "../_lib/github.js";

function splitList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || "").trim()).filter(Boolean);
  }
  return String(raw || "")
    .split(/[\n,，、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function makeSlug(name, fallbackPrefix) {
  const ascii = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (ascii.length >= 2) return ascii.slice(0, 40);
  return `${fallbackPrefix}_${Date.now().toString(36)}`;
}

function uniqueMerge(base, extra) {
  const out = [...(Array.isArray(base) ? base : [])];
  for (const x of extra) {
    if (x && !out.some((e) => e.toLowerCase() === x.toLowerCase())) {
      out.push(x);
    }
  }
  return out;
}

export async function onRequestPost({ request, env }) {
  const user = await getSession(request, env);
  if (!user) {
    return jsonResponse({ error: "请先使用 Steam 登录后再提交修改" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "请求体不是合法 JSON" }, 400);
  }

  const kind = String(body.kind || "").trim();
  if (!["series", "studios", "subsidiary", "override", "blocklist"].includes(kind)) {
    return jsonResponse({ error: "不支持的提交类型" }, 400);
  }

  // Per-user open PR rate limit (max 5 open PRs for non-admins)
  if (!user.is_admin) {
    try {
      const openPrs = await listCommunityPullRequests(env, "open");
      const mine = openPrs.filter(
        (p) => p.contrib && String(p.contrib.steam_id64) === user.steam_id64
      );
      if (mine.length >= 5) {
        return jsonResponse(
          { error: "您当前已有 5 条待审核提交，请待管理员审核后再继续提交" },
          429
        );
      }
    } catch (e) {
      return jsonResponse({ error: `读取队列失败: ${e.message}` }, 502);
    }
  }

  const displayName = String(body.display_name || user.display_name || "").trim().slice(0, 40) || user.display_name;
  const githubUrl = sanitizeGithubProfileUrl(body.github_url);
  const showSteam = body.show_steam !== false;
  const note = String(body.note || "").trim().slice(0, 300);

  let targetFile = "";
  let prTitle = "";
  let summary = "";
  let updatedJsonText = "";
  let previewObj = {};

  try {
    if (kind === "series") {
      targetFile = "data/series.json";
      const file = await getRepoFile(env, targetFile);
      const list = JSON.parse(file.content);
      const name = String(body.name || "").trim();
      const aliases = splitList(body.aliases);
      const studios = splitList(body.studios);
      const strictStudio = Boolean(body.strict_studio);
      const priorityPrefix = Boolean(body.priority_prefix);
      if (!name) return jsonResponse({ error: "请填写系列规范名称（如 死亡搁浅 / Death Stranding）" }, 400);
      if (aliases.length === 0) return jsonResponse({ error: "请至少填写 1 个匹配别名/关键词" }, 400);

      const existing = list.find((s) => s.name.toLowerCase() === name.toLowerCase() || s.id === body.existing_id);
      if (existing) {
        existing.aliases = uniqueMerge(existing.aliases, aliases);
        if (studios.length > 0) existing.studios = uniqueMerge(existing.studios, studios);
        if (priorityPrefix) existing.priority_prefix = true;
        prTitle = `[系列补充] ${existing.name}`;
        summary = `为系列「${existing.name}」补充别名: ${aliases.join("、")}`;
        previewObj = { action: "update", entry: existing };
      } else {
        let sid = makeSlug(name.includes("/") ? name.split("/").pop() : name, "series");
        while (list.some((s) => s.id === sid)) sid = `${sid}_${Math.floor(Math.random() * 90 + 10)}`;
        const entry = {
          id: sid,
          name,
          pattern: "",
          aliases,
          studios,
          strict_studio: strictStudio,
          priority_prefix: priorityPrefix,
        };
        list.push(entry);
        prTitle = `[新增系列] ${name}`;
        summary = `新增系列「${name}」（别名: ${aliases.join("、")}）`;
        previewObj = { action: "add", entry };
      }
      updatedJsonText = JSON.stringify(list, null, 2) + "\n";

      const branch = `contrib/series-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await createBranchFromMain(env, branch);
      await commitFileOnBranch(env, {
        filePath: targetFile,
        content: updatedJsonText,
        message: prTitle,
        branch,
        sha: file.sha,
      });
      return await finalizePr(env, {
        prTitle,
        branch,
        kind,
        summary,
        note,
        previewObj,
        user,
        displayName,
        githubUrl,
        showSteam,
      });
    }

    if (kind === "studios") {
      targetFile = "data/studios.json";
      const file = await getRepoFile(env, targetFile);
      const list = JSON.parse(file.content);
      const name = String(body.name || "").trim();
      const aliases = splitList(body.aliases);
      const category = ["studio", "vn", "port"].includes(body.category) ? body.category : "studio";
      const curated = body.curated !== false && category !== "port";
      if (!name) return jsonResponse({ error: "请填写厂商规范名称（如 Yuzusoft / 柚子社）" }, 400);
      if (aliases.length === 0) return jsonResponse({ error: "请至少填写 1 个 Steam 商店厂商名/别名" }, 400);

      const existing = list.find((s) => s.name.toLowerCase() === name.toLowerCase() || s.id === body.existing_id);
      if (existing) {
        existing.aliases = uniqueMerge(existing.aliases, aliases);
        prTitle = `[厂商补充] ${existing.name}`;
        summary = `为厂商「${existing.name}」补充别名: ${aliases.join("、")}`;
        previewObj = { action: "update", entry: existing };
      } else {
        let sid = makeSlug(name.split("/")[0], "studio");
        while (list.some((s) => s.id === sid)) sid = `${sid}_${Math.floor(Math.random() * 90 + 10)}`;
        const entry = {
          id: sid,
          name,
          pattern: "",
          aliases,
          category,
          curated,
        };
        list.push(entry);
        prTitle = `[新增厂商] ${name}`;
        summary = `新增厂牌「${name}」（类型: ${category}，别名: ${aliases.join("、")}）`;
        previewObj = { action: "add", entry };
      }
      updatedJsonText = JSON.stringify(list, null, 2) + "\n";

      const branch = `contrib/studio-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await createBranchFromMain(env, branch);
      await commitFileOnBranch(env, {
        filePath: targetFile,
        content: updatedJsonText,
        message: prTitle,
        branch,
        sha: file.sha,
      });
      return await finalizePr(env, {
        prTitle,
        branch,
        kind,
        summary,
        note,
        previewObj,
        user,
        displayName,
        githubUrl,
        showSteam,
      });
    }

    if (kind === "subsidiary") {
      targetFile = "data/subsidiary_rules.json";
      const file = await getRepoFile(env, targetFile);
      const list = JSON.parse(file.content);
      const studio = String(body.studio || "").trim();
      const parent = String(body.parent || "").trim();
      const requirePub = Boolean(body.require_publisher_match);
      if (!studio || !parent) return jsonResponse({ error: "请同时填写子工作室名称与所属母公司名称" }, 400);

      const idx = list.findIndex((r) => r.studio.toLowerCase() === studio.toLowerCase());
      const rule = { studio, parent, require_publisher_match: requirePub };
      if (idx >= 0) list[idx] = rule;
      else list.push(rule);

      prTitle = `[母子公司] ${studio} → ${parent}`;
      summary = `设置旗下工作室归属：${studio} → ${parent}${requirePub ? "（仅母公司发行时归并）" : ""}`;
      previewObj = { action: idx >= 0 ? "update" : "add", rule };
      updatedJsonText = JSON.stringify(list, null, 2) + "\n";

      const branch = `contrib/sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await createBranchFromMain(env, branch);
      await commitFileOnBranch(env, {
        filePath: targetFile,
        content: updatedJsonText,
        message: prTitle,
        branch,
        sha: file.sha,
      });
      return await finalizePr(env, {
        prTitle,
        branch,
        kind,
        summary,
        note,
        previewObj,
        user,
        displayName,
        githubUrl,
        showSteam,
      });
    }

    if (kind === "override") {
      targetFile = "data/appid_overrides.json";
      const file = await getRepoFile(env, targetFile);
      const map = JSON.parse(file.content);
      const appId = String(body.app_id || "").trim();
      if (!/^\d{1,10}$/.test(appId)) {
        return jsonResponse({ error: "请输入有效的数字 Steam AppID" }, 400);
      }
      const series = String(body.series || "").trim() || null;
      const studios = splitList(body.studios);
      const isNsfw = body.is_nsfw === true ? true : body.is_nsfw === false ? false : null;
      const nonGameKind = String(body.non_game_kind || "").trim() || null;
      if (!series && studios.length === 0 && isNsfw === null && !nonGameKind) {
        return jsonResponse({ error: "请至少填写一项纠偏内容（系列 / 厂商 / R18 / 非游戏类型）" }, 400);
      }
      const entry = {};
      if (series) entry.series = series;
      if (studios.length > 0) entry.studios = studios;
      if (isNsfw !== null) entry.is_nsfw = isNsfw;
      if (nonGameKind) entry.non_game_kind = nonGameKind;
      if (note) entry.note = note;
      map[appId] = entry;

      prTitle = `[AppID 纠偏] #${appId}${body.game_name ? ` ${body.game_name}` : ""}`;
      summary = `AppID #${appId} 精准纠偏` + (series ? ` · 系列=${series}` : "") + (studios.length ? ` · 厂商=${studios.join("/")}` : "");
      previewObj = { app_id: appId, override: entry };
      updatedJsonText = JSON.stringify(map, null, 2) + "\n";

      const branch = `contrib/appid-${appId}-${Date.now().toString(36)}`;
      await createBranchFromMain(env, branch);
      await commitFileOnBranch(env, {
        filePath: targetFile,
        content: updatedJsonText,
        message: prTitle,
        branch,
        sha: file.sha,
      });
      return await finalizePr(env, {
        prTitle,
        branch,
        kind,
        summary,
        note,
        previewObj,
        user,
        displayName,
        githubUrl,
        showSteam,
      });
    }

    if (kind === "blocklist") {
      targetFile = "data/blocklists.json";
      const file = await getRepoFile(env, targetFile);
      const data = JSON.parse(file.content);
      const listType = body.list_type === "stem_blacklist" ? "stem_blacklist" : "franchise_blocklist";
      const val = String(body.value || "").trim().toLowerCase();
      if (!val || val.length < 2) {
        return jsonResponse({ error: "请输入需要屏蔽的假系列或泛化词" }, 400);
      }
      data[listType] = uniqueMerge(data[listType] || [], [val]);
      prTitle = `[黑名单] ${val}`;
      summary = `添加至 ${listType === "franchise_blocklist" ? "Steam 假系列黑名单" : "标题词干黑名单"}：${val}`;
      previewObj = { list_type: listType, value: val };
      updatedJsonText = JSON.stringify(data, null, 2) + "\n";

      const branch = `contrib/block-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      await createBranchFromMain(env, branch);
      await commitFileOnBranch(env, {
        filePath: targetFile,
        content: updatedJsonText,
        message: prTitle,
        branch,
        sha: file.sha,
      });
      return await finalizePr(env, {
        prTitle,
        branch,
        kind,
        summary,
        note,
        previewObj,
        user,
        displayName,
        githubUrl,
        showSteam,
      });
    }
  } catch (e) {
    return jsonResponse({ error: `提交失败: ${e.message}` }, 502);
  }
}

async function finalizePr(
  env,
  { prTitle, branch, kind, summary, note, previewObj, user, displayName, githubUrl, showSteam }
) {
  const contribMeta = {
    steam_id64: user.steam_id64,
    display_name: displayName,
    github_url: githubUrl,
    steam_url: user.steam_url,
    show_steam: showSteam,
    kind,
    summary,
    note,
    preview: previewObj,
  };

  const prBody = [
    `### 社区投稿摘要`,
    `- **类型**：\`${kind}\``,
    `- **内容**：${summary}`,
    note ? `- **补充说明**：${note}` : null,
    `- **提交者**：${displayName}（SteamID64: \`${user.steam_id64}\`）`,
    showSteam ? `- **Steam 主页**：${user.steam_url}` : null,
    githubUrl ? `- **GitHub 主页**：${githubUrl}` : null,
    "",
    "```json",
    JSON.stringify(previewObj, null, 2),
    "```",
    "",
    `<!-- steamfolio-contrib: ${JSON.stringify(contribMeta)} -->`,
  ]
    .filter((l) => l !== null)
    .join("\n");

  const pr = await openPullRequest(env, { title: prTitle, head: branch, body: prBody });
  return jsonResponse({
    ok: true,
    pr_number: pr.number,
    pr_url: pr.html_url,
    message: `已成功提交至审核队列（PR #${pr.number}），管理员审核通过后会自动合并并计入致谢榜！`,
  });
}
