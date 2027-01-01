import {
  checkSameOriginPost,
  getSession,
  jsonResponse,
  makeAnonSteamKey,
} from "../_lib/auth.js";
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

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAsciiText(str) {
  return /^[\x00-\x7F]+$/.test(str);
}

function compileSafeOptionToken(tok) {
  if (tok === "__YEAR4__") return "\\s*\\d{4}";
  if (tok === "__NUM__") return "\\s*[IVX\\d]+";
  if (tok === "__WORD__") return "\\s+\\w+";
  if (tok === "__COLON__") return "\\s*[:：]";
  if (tok === "__COLON_OR_END__") return "[：:]|$";
  if (tok === "__END__") return "$";
  if (tok === "__CODE__") return "\\s*\\d{3,4}";
  const esc = escapeRegex(tok).replace(/\s+/g, "\\s+");
  return isAsciiText(tok) ? `\\s*${esc}\\b` : esc;
}

function labelSafeOptionToken(tok) {
  if (tok === "__YEAR4__") return "[4位年份]";
  if (tok === "__NUM__") return "[数字/序号]";
  if (tok === "__WORD__") return "[任意副标题]";
  if (tok === "__COLON__") return "[冒号]";
  if (tok === "__COLON_OR_END__") return "[冒号/结尾]";
  if (tok === "__END__") return "[无后缀]";
  if (tok === "__CODE__") return "[3-4位编号]";
  return tok;
}

/**
 * Compile user-selected structured matching rules into:
 * - `aliases`: plain `contains` terms (client compiles with `\b` / case-insensitive automatically)
 * - `patternParts`: safe, non-backtracking regex fragments for `prefix`, `prefix_seq`, `exact`,
 *   `stem_or`, `or_suffix`, and `all_contains`
 * - `descriptions`: human-readable summary labels for PR review
 */
function compileStructuredRules(rawRules, fallbackAliases, allowSeq = true) {
  const aliases = [];
  const patternParts = [];
  const descriptions = [];

  const pushUnique = (arr, val) => {
    if (val && !arr.some((x) => x.toLowerCase() === val.toLowerCase())) {
      arr.push(val);
    }
  };

  const rows = Array.isArray(rawRules) ? rawRules : [];
  for (const row of rows) {
    const mode = String(row?.mode || "contains").trim();

    if (mode === "stem_or") {
      const stem = String(row?.stem || "").trim();
      const opts = splitList(row?.options || []);
      const anchorStart = Boolean(row?.anchor_start);
      const allowBare = Boolean(row?.allow_bare);
      if (!stem || (opts.length === 0 && !allowBare)) continue;
      const stemEsc = escapeRegex(stem).replace(/\s+/g, "\\s+");
      const stemPrefix = anchorStart
        ? `^${stemEsc}`
        : isAsciiText(stem)
        ? `\\b${stemEsc}`
        : stemEsc;

      const compiledOpts = [];
      for (const o of opts) {
        const c = compileSafeOptionToken(o);
        if (c && !compiledOpts.includes(c)) compiledOpts.push(c);
      }

      let frag;
      if (compiledOpts.length === 0 && allowBare) {
        frag = `^${stemEsc}$`;
      } else {
        const allPlainAscii =
          !allowBare &&
          isAsciiText(stem) &&
          opts.every((o) => !o.startsWith("__") && isAsciiText(o));
        if (allPlainAscii) {
          const alts = opts.map((o) => escapeRegex(o).replace(/\s+/g, "\\s+")).join("|");
          frag = `${stemPrefix}\\s+(?:${alts})\\b`;
        } else {
          const groupParts = [...compiledOpts];
          if (allowBare && !groupParts.includes("$")) groupParts.push("$");
          frag =
            groupParts.length === 1
              ? `${stemPrefix}${groupParts[0]}`
              : `${stemPrefix}(?:${groupParts.join("|")})`;
        }
      }
      pushUnique(patternParts, frag);
      if (opts.length === 0 && allowBare) {
        descriptions.push(`精确「${stem}」`);
      } else {
        const previewOpts = opts.slice(0, 4).map(labelSafeOptionToken).join(" 或 ");
        const bareNote = allowBare ? "，或单独匹配主词" : "";
        descriptions.push(
          `${anchorStart ? "开头" : ""}「${stem}」+ (${previewOpts}${opts.length > 4 ? " 等" : ""})${bareNote}`
        );
      }
      continue;
    }

    if (mode === "or_suffix") {
      const suffix = String(row?.suffix || "").trim();
      const opts = splitList(row?.options || []);
      const anchorStart = Boolean(row?.anchor_start);
      if (!suffix || opts.length === 0) continue;
      const alts = opts.map((o) => escapeRegex(o).replace(/\s+/g, "\\s+")).join("|");
      const sufEsc = escapeRegex(suffix).replace(/\s+/g, "\\s+");
      const frag = `${anchorStart ? "^" : ""}(?:${alts})${sufEsc}`;
      pushUnique(patternParts, frag);
      const previewOpts = opts.slice(0, 4).join(" 或 ");
      descriptions.push(`(${previewOpts}${opts.length > 4 ? " 等" : ""}) + 「${suffix}」`);
      continue;
    }

    if (mode === "all_contains") {
      const terms = splitList(row?.terms || []);
      if (terms.length < 2) continue;
      const a = terms[0];
      const b = terms[1];
      const aEsc = isAsciiText(a)
        ? `\\b${escapeRegex(a).replace(/\s+/g, "\\s*")}\\b`
        : escapeRegex(a);
      const bEsc = isAsciiText(b)
        ? `\\b${escapeRegex(b).replace(/\s+/g, "\\s*")}\\b`
        : escapeRegex(b);
      pushUnique(patternParts, `${aEsc}.*${bEsc}`);
      pushUnique(patternParts, `${bEsc}.*${aEsc}`);
      descriptions.push(`同时包含「${a}」且「${b}」`);
      continue;
    }

    const terms = splitList(row?.terms || "");
    for (const term of terms) {
      const esc = escapeRegex(term);
      const ascii = isAsciiText(term);
      if (mode === "prefix") {
        const frag = ascii ? `^${esc}(?:[®™©]|\\b)` : `^${esc}`;
        pushUnique(patternParts, frag);
        descriptions.push(`开头「${term}」`);
      } else if (mode === "prefix_seq" && allowSeq) {
        const frag = ascii
          ? `^${esc}(?:[®™©]|\\b)(?:\\s*[IVX\\d]+|\\s*[:：]|$)`
          : `^${esc}(?:\\s*[IVX\\d]+|[：:]|$)`;
        pushUnique(patternParts, frag);
        descriptions.push(`开头+序号「${term}」`);
      } else if (mode === "exact") {
        const frag = `^${esc}$`;
        pushUnique(patternParts, frag);
        descriptions.push(`精确「${term}」`);
      } else {
        pushUnique(aliases, term);
        descriptions.push(`包含「${term}」`);
      }
    }
  }

  for (const term of splitList(fallbackAliases)) {
    pushUnique(aliases, term);
    descriptions.push(`包含「${term}」`);
  }

  return { aliases, patternParts, descriptions };
}

function mergePatternFragments(existingPattern, newParts) {
  if (!newParts.length) return String(existingPattern || "");
  const raw = String(existingPattern || "").trim();
  const body = raw.startsWith("(?i)") ? raw.slice(4) : raw;
  const parts = body ? [body] : [];
  for (const frag of newParts) {
    if (frag && !parts.includes(frag) && !body.includes(frag)) {
      parts.push(frag);
    }
  }
  return parts.length ? `(?i)${parts.join("|")}` : "";
}

function splitTopLevelBranches(pattern) {
  const raw = String(pattern || "").trim();
  if (!raw) return [];
  const p = raw.replace(/^\(\?[a-z]+\)/, "");
  const parts = [];
  let depth = 0;
  let cur = "";
  let escaped = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "|" && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/**
 * Security guard: only permit retaining raw pattern branches that already existed verbatim
 * in the original catalog entry — never accept arbitrary user-supplied regexes.
 */
function filterWhitelistedRawBranches(existingPattern, requestedRaw) {
  const allowed = new Set(splitTopLevelBranches(existingPattern));
  const out = [];
  for (const item of Array.isArray(requestedRaw) ? requestedRaw : []) {
    const s = String(item || "").trim();
    if (s && allowed.has(s) && !out.includes(s)) {
      out.push(s);
    }
  }
  return out;
}

const VALID_STUDIO_CATEGORIES = ["aaa", "indie", "niche", "vn", "port"];
const STUDIO_CATEGORY_LABELS = {
  aaa: "主流大厂",
  indie: "精品独立",
  niche: "垂直小众",
  vn: "Galgame / VN",
  port: "跨平台移植商",
};

function buildI18nObject(name, body, prevI18n) {
  const prev = prevI18n && typeof prevI18n === "object" ? prevI18n : {};
  const zhCn = String(body.name_zh_cn || name || prev.zh_cn || "").trim();
  const zhTw = String(body.name_zh_tw ?? prev.zh_tw ?? "").trim() || zhCn;
  let en = String(body.name_en ?? prev.en ?? "").trim();
  if (!en) {
    if (zhCn.includes(" / ")) {
      const parts = zhCn.split(" / ").map((p) => p.trim());
      en = parts.find((p) => /^[\x00-\x7FéÉ·・'’\-.:!& ]+$/.test(p)) || zhCn;
    } else {
      en = zhCn;
    }
  }
  return { zh_cn: zhCn, zh_tw: zhTw, en };
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_NAME_LEN = 120;
const MAX_NOTE_LEN = 300;
const MAX_RULE_ROWS = 25;
const MAX_ITEMS_PER_LIST = 60;
const MAX_TERM_LEN = 120;

function sanitizeInlineMarkdown(str, maxLen = 200) {
  return String(str || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[`<>]/g, "")
    .replace(/--/g, "—")
    .trim()
    .slice(0, maxLen);
}

function validateSubmissionBounds(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "请求体必须为 JSON 对象";
  }
  for (const field of ["name", "name_zh_cn", "name_zh_tw", "name_en", "studio", "parent", "series", "value"]) {
    if (body[field] !== undefined && String(body[field]).length > MAX_NAME_LEN) {
      return `字段 ${field} 超过最大长度限制（${MAX_NAME_LEN} 字符）`;
    }
  }
  if (body.note !== undefined && String(body.note).length > MAX_NOTE_LEN * 2) {
    return `补充说明超过最大长度限制`;
  }
  if (Array.isArray(body.rules)) {
    if (body.rules.length > MAX_RULE_ROWS) {
      return `匹配规则条数不能超过 ${MAX_RULE_ROWS} 条`;
    }
    for (const row of body.rules) {
      if (!row || typeof row !== "object") continue;
      if (String(row.stem || "").length > MAX_TERM_LEN || String(row.suffix || "").length > MAX_TERM_LEN) {
        return `规则主词或后缀超过最大长度限制（${MAX_TERM_LEN} 字符）`;
      }
      const list = Array.isArray(row.terms)
        ? row.terms
        : Array.isArray(row.options)
        ? row.options
        : splitList(row.terms || row.options || "");
      if (list.length > MAX_ITEMS_PER_LIST) {
        return `单条规则内词项数量不能超过 ${MAX_ITEMS_PER_LIST} 项`;
      }
      if (list.some((x) => String(x || "").length > MAX_TERM_LEN)) {
        return `规则内单个词项不能超过 ${MAX_TERM_LEN} 字符`;
      }
    }
  }
  for (const listField of ["aliases", "studios", "keep_raw_branches"]) {
    if (body[listField] !== undefined) {
      const items = splitList(body[listField]);
      if (items.length > MAX_ITEMS_PER_LIST) {
        return `字段 ${listField} 条目数不能超过 ${MAX_ITEMS_PER_LIST} 项`;
      }
      if (items.some((x) => x.length > MAX_TERM_LEN * 2)) {
        return `字段 ${listField} 存在过长条目`;
      }
    }
  }
  return null;
}

export async function onRequestPost({ request, env }) {
  const csrfErr = checkSameOriginPost(request);
  if (csrfErr) return csrfErr;

  const user = await getSession(request, env);
  if (!user) {
    return jsonResponse({ error: "请先使用 Steam 登录后再提交修改" }, 401);
  }

  let rawText;
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse({ error: "无法读取请求体" }, 400);
  }
  if (rawText.length > MAX_BODY_BYTES) {
    return jsonResponse({ error: "提交内容过大，请精简后重试" }, 413);
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return jsonResponse({ error: "请求体不是合法 JSON" }, 400);
  }

  const boundsErr = validateSubmissionBounds(body);
  if (boundsErr) {
    return jsonResponse({ error: boundsErr }, 400);
  }

  const kind = String(body.kind || "").trim();
  if (!["series", "studios", "subsidiary", "override", "blocklist"].includes(kind)) {
    return jsonResponse({ error: "不支持的提交类型" }, 400);
  }

  const anonId = await makeAnonSteamKey(user.steam_id64, env);

  // Per-user open PR rate limit (max 5 open PRs for non-admins)
  if (!user.is_admin) {
    try {
      const openPrs = await listCommunityPullRequests(env, "open");
      const mine = openPrs.filter((p) => {
        const sid = String(p.contrib?.steam_id64 || "");
        return sid && (sid === user.steam_id64 || (anonId && sid === anonId));
      });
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

  const displayName =
    sanitizeInlineMarkdown(body.display_name || user.display_name || "", 40) ||
    sanitizeInlineMarkdown(user.display_name, 40) ||
    "Steam 玩家";
  const githubUrl = sanitizeGithubProfileUrl(body.github_url);
  const showSteam = body.show_steam !== false;
  const note = sanitizeInlineMarkdown(body.note || "", MAX_NOTE_LEN);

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
      const { aliases, patternParts, descriptions } = compileStructuredRules(
        body.rules,
        body.aliases,
        true
      );
      const studios = splitList(body.studios);
      const strictStudio = Boolean(body.strict_studio);
      const priorityPrefix = Boolean(body.priority_prefix);
      if (!name) return jsonResponse({ error: "请填写系列规范名称（如 死亡搁浅 / Death Stranding）" }, 400);
      const existing = list.find((s) => s.name.toLowerCase() === name.toLowerCase() || (body.existing_id && s.id === body.existing_id));
      if (existing) {
        const replaceExisting = Boolean(body.replace_existing);
        const beforeSnapshot = JSON.stringify(existing);
        const beforeAliases = [...(existing.aliases || [])];
        const beforePattern = String(existing.pattern || "");
        const beforeStudios = [...(existing.studios || [])];
        const prevStrict = Boolean(existing.strict_studio);
        const prevPriority = Boolean(existing.priority_prefix);

        const changes = [];
        if (replaceExisting) {
          const keptRaw = filterWhitelistedRawBranches(beforePattern, body.kept_raw_patterns);
          const nextPattern = mergePatternFragments("", [...keptRaw, ...patternParts]);
          const nextAliases = aliases;
          if (nextAliases.length === 0 && !nextPattern) {
            return jsonResponse({ error: "请至少保留或填写 1 条匹配规则" }, 400);
          }
          if (
            JSON.stringify(nextAliases) !== JSON.stringify(beforeAliases) ||
            nextPattern !== beforePattern
          ) {
            existing.aliases = nextAliases;
            existing.pattern = nextPattern;
            changes.push(
              descriptions.length
                ? `调整匹配规则（${descriptions.slice(0, 6).join("、")}${descriptions.length > 6 ? " 等" : ""}）`
                : "调整匹配规则"
            );
          }
          const nextStudios = uniqueMerge([], studios);
          if (JSON.stringify(nextStudios) !== JSON.stringify(beforeStudios)) {
            existing.studios = nextStudios;
            changes.push(
              nextStudios.length ? `关联厂商设为: ${nextStudios.join("、")}` : "清空关联厂商"
            );
          }
        } else {
          if (aliases.length > 0) {
            existing.aliases = uniqueMerge(existing.aliases, aliases);
            if (existing.aliases.length > beforeAliases.length) {
              changes.push(`补充别名: ${aliases.join("、")}`);
            }
          }
          if (patternParts.length > 0) {
            const mergedPat = mergePatternFragments(beforePattern, patternParts);
            if (mergedPat !== beforePattern) {
              existing.pattern = mergedPat;
              changes.push(`新增限定规则: ${descriptions.filter((d) => !d.startsWith("包含")).join("、")}`);
            }
          }
          if (studios.length > 0) {
            existing.studios = uniqueMerge(existing.studios, studios);
            if (existing.studios.length > beforeStudios.length) {
              changes.push(`补充厂商: ${studios.join("、")}`);
            }
          }
        }

        if (typeof body.strict_studio === "boolean" && body.strict_studio !== prevStrict) {
          existing.strict_studio = body.strict_studio;
          changes.push(`严格厂商校验: ${body.strict_studio ? "开启" : "关闭"}`);
        }
        if (existing.strict_studio && (!existing.studios || existing.studios.length === 0)) {
          return jsonResponse({ error: "开启「严格厂商交叉校验」时请同时保留或填写关联开发商/发行商" }, 400);
        }
        if (typeof body.priority_prefix === "boolean" && body.priority_prefix !== prevPriority) {
          existing.priority_prefix = body.priority_prefix;
          changes.push(`联名优先前缀: ${body.priority_prefix ? "开启" : "关闭"}`);
        }
        if (body.name_zh_tw !== undefined || body.name_en !== undefined) {
          const nextI18n = buildI18nObject(existing.name, body, existing.i18n);
          if (JSON.stringify(nextI18n) !== JSON.stringify(existing.i18n || {})) {
            existing.i18n = nextI18n;
            changes.push(`三语名称（繁: ${nextI18n.zh_tw} / EN: ${nextI18n.en}）`);
          }
        }

        if (changes.length === 0 || JSON.stringify(existing) === beforeSnapshot) {
          return jsonResponse({ error: "未检测到相对现有规则的新变更（请修改匹配规则、厂商或校验选项）" }, 400);
        }

        prTitle = `[系列修改] ${existing.name}`;
        summary = `更新系列「${existing.name}」：${changes.join(" · ")}`;
        previewObj = { action: "update", entry: existing };
      } else {
        if (aliases.length === 0 && patternParts.length === 0) {
          return jsonResponse({ error: "新增系列请至少填写 1 条匹配关键词或限定规则" }, 400);
        }
        if (strictStudio && studios.length === 0) {
          return jsonResponse({ error: "开启「严格厂商交叉校验」时请同时填写关联开发商或发行商" }, 400);
        }
        let sid = makeSlug(name.includes("/") ? name.split("/").pop() : name, "series");
        while (list.some((s) => s.id === sid)) sid = `${sid}_${Math.floor(Math.random() * 90 + 10)}`;
        const entry = {
          id: sid,
          name,
          i18n: buildI18nObject(name, body, null),
          pattern: mergePatternFragments("", patternParts),
          aliases,
          studios,
          strict_studio: strictStudio,
          priority_prefix: priorityPrefix,
        };
        list.push(entry);
        prTitle = `[新增系列] ${name}`;
        summary = `新增系列「${name}」（规则: ${descriptions.join("、")}${strictStudio ? " · 严格厂商校验" : ""}${priorityPrefix ? " · 联名优先" : ""}）`;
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
      const { aliases, patternParts, descriptions } = compileStructuredRules(
        body.rules,
        body.aliases,
        false
      );
      const rawCat = body.category === "studio" ? "aaa" : String(body.category || "").trim();
      const category = VALID_STUDIO_CATEGORIES.includes(rawCat) ? rawCat : "indie";
      const curated = body.curated !== false && category !== "port";
      if (!name) return jsonResponse({ error: "请填写厂商规范名称（如 Yuzusoft / 柚子社）" }, 400);

      const existing = list.find((s) => s.name.toLowerCase() === name.toLowerCase() || (body.existing_id && s.id === body.existing_id));
      if (existing) {
        const replaceExisting = Boolean(body.replace_existing);
        const beforeSnapshot = JSON.stringify(existing);
        const beforeAliases = [...(existing.aliases || [])];
        const beforePattern = String(existing.pattern || "");
        const changes = [];

        if (replaceExisting) {
          const keptRaw = filterWhitelistedRawBranches(beforePattern, body.kept_raw_patterns);
          const nextPattern = mergePatternFragments("", [...keptRaw, ...patternParts]);
          const nextAliases = aliases;
          if (nextAliases.length === 0 && !nextPattern) {
            return jsonResponse({ error: "请至少保留或填写 1 条厂牌匹配规则" }, 400);
          }
          if (
            JSON.stringify(nextAliases) !== JSON.stringify(beforeAliases) ||
            nextPattern !== beforePattern
          ) {
            existing.aliases = nextAliases;
            existing.pattern = nextPattern;
            changes.push(
              descriptions.length
                ? `调整匹配规则（${descriptions.slice(0, 6).join("、")}${descriptions.length > 6 ? " 等" : ""}）`
                : "调整匹配规则"
            );
          }
        } else {
          if (aliases.length > 0) {
            existing.aliases = uniqueMerge(existing.aliases, aliases);
            if (existing.aliases.length > beforeAliases.length) {
              changes.push(`补充别名: ${aliases.join("、")}`);
            }
          }
          if (patternParts.length > 0) {
            const mergedPat = mergePatternFragments(beforePattern, patternParts);
            if (mergedPat !== beforePattern) {
              existing.pattern = mergedPat;
              changes.push(`新增限定规则: ${descriptions.filter((d) => !d.startsWith("包含")).join("、")}`);
            }
          }
        }
        if (rawCat && VALID_STUDIO_CATEGORIES.includes(rawCat) && rawCat !== existing.category) {
          existing.category = rawCat;
          changes.push(`类别调整为: ${STUDIO_CATEGORY_LABELS[rawCat] || rawCat}`);
        }
        if (typeof body.curated === "boolean" && body.curated !== Boolean(existing.curated)) {
          existing.curated = body.curated;
          changes.push(`精选展示: ${body.curated ? "开启" : "关闭"}`);
        }
        if (body.name_zh_tw !== undefined || body.name_en !== undefined) {
          const nextI18n = buildI18nObject(existing.name, body, existing.i18n);
          if (JSON.stringify(nextI18n) !== JSON.stringify(existing.i18n || {})) {
            existing.i18n = nextI18n;
            changes.push(`三语名称（繁: ${nextI18n.zh_tw} / EN: ${nextI18n.en}）`);
          }
        }
        if (changes.length === 0 || JSON.stringify(existing) === beforeSnapshot) {
          return jsonResponse({ error: "未检测到相对现有厂商的新变更（请修改匹配规则或调整类别/精选设置）" }, 400);
        }
        prTitle = `[厂商修改] ${existing.name}`;
        summary = `更新厂商「${existing.name}」：${changes.join(" · ")}`;
        previewObj = { action: "update", entry: existing };
      } else {
        if (aliases.length === 0 && patternParts.length === 0) {
          return jsonResponse({ error: "新增厂商请至少填写 1 条 Steam 商店厂商名或匹配规则" }, 400);
        }
        let sid = makeSlug(name.split("/")[0], "studio");
        while (list.some((s) => s.id === sid)) sid = `${sid}_${Math.floor(Math.random() * 90 + 10)}`;
        const entry = {
          id: sid,
          name,
          i18n: buildI18nObject(name, body, null),
          pattern: mergePatternFragments("", patternParts),
          aliases,
          category,
          curated,
        };
        list.push(entry);
        prTitle = `[新增厂商] ${name}`;
        summary = `新增厂牌「${name}」（类别: ${STUDIO_CATEGORY_LABELS[category] || category}，规则: ${descriptions.join("、")}）`;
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
  const safeSummary = sanitizeInlineMarkdown(summary, 300);
  const safeNote = sanitizeInlineMarkdown(note, MAX_NOTE_LEN);
  const safeDisplay = sanitizeInlineMarkdown(displayName, 40) || "Steam 玩家";
  const publicIdentity = showSteam
    ? user.steam_id64
    : (await makeAnonSteamKey(user.steam_id64, env)) || "anon_unknown";

  const contribMeta = {
    steam_id64: publicIdentity,
    display_name: safeDisplay,
    github_url: githubUrl,
    steam_url: showSteam ? user.steam_url : "",
    show_steam: showSteam,
    kind,
    summary: safeSummary,
    note: safeNote,
    preview: previewObj,
  };

  // Prevent HTML comment breakout (`-->`) inside embedded JSON metadata
  const safeMetaJson = JSON.stringify(contribMeta)
    .replace(/-->/g, "--\\u003e")
    .replace(/<!--/g, "\\u003c!--");

  const prBody = [
    `### 社区投稿摘要`,
    `- **类型**：\`${kind}\``,
    `- **内容**：${safeSummary}`,
    safeNote ? `- **补充说明**：${safeNote}` : null,
    showSteam
      ? `- **提交者**：${safeDisplay}（SteamID64: \`${user.steam_id64}\`）`
      : `- **提交者**：${safeDisplay}（已隐藏 Steam 主页）`,
    showSteam ? `- **Steam 主页**：${user.steam_url}` : null,
    githubUrl ? `- **GitHub 主页**：${githubUrl}` : null,
    "",
    "```json",
    JSON.stringify(previewObj, null, 2).replace(/```/g, "'''"),
    "```",
    "",
    `<!-- steamfolio-contrib: ${safeMetaJson} -->`,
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
