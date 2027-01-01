function detectInitialLang() {
  try {
    const saved = localStorage.getItem("sf_lang");
    if (saved && ["zh_cn", "zh_tw", "en"].includes(saved)) return saved;
  } catch {}
  const nav = (navigator.language || "zh-CN").toLowerCase();
  if (nav.startsWith("zh-tw") || nav.startsWith("zh-hk") || nav.startsWith("zh-hant")) return "zh_tw";
  if (!nav.startsWith("zh")) return "en";
  return "zh_cn";
}

const state = {
  lang: detectInitialLang(),
  catalog: null,
  meta: null,
  contributors: [],
  user: null,
  myPrs: [],
  adminPrs: [],
  activeTab: "browse",
  browseSub: "series",
  browseFilter: "all",
  submitKind: "series",
  prefill: null,
  graph: null,
  drawerStack: [],
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function t(key) {
  const dict = (window.SF_I18N && window.SF_I18N[state.lang]) || (window.SF_I18N && window.SF_I18N.zh_cn) || {};
  return dict[key] ?? key;
}

function displayEntryName(node) {
  if (!node) return "";
  if (node.i18n && node.i18n[state.lang]) return node.i18n[state.lang];
  return node.name || "";
}

function matchesAllLangNames(node, q) {
  if (!node || !q) return false;
  if (String(node.name || "").toLowerCase().includes(q)) return true;
  if (node.i18n) {
    for (const v of Object.values(node.i18n)) {
      if (String(v || "").toLowerCase().includes(q)) return true;
    }
  }
  return false;
}

function applyStaticI18n() {
  document.title = t("page_title");
  document.documentElement.lang = state.lang === "en" ? "en" : state.lang === "zh_tw" ? "zh-Hant" : "zh-CN";
  $$("[data-i18n]").forEach((el) => {
    const k = el.dataset.i18n;
    if (k) el.textContent = t(k);
  });
  $$("#lang-switcher .lang-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.lang === state.lang)
  );
  if ($("#browse-search")) $("#browse-search").placeholder = t("search_placeholder");
  if ($("#diag-appid")) $("#diag-appid").placeholder = t("diag_placeholder");
  if ($("#contrib-name")) $("#contrib-name").placeholder = t("contrib_name_ph");
  if ($("#contrib-note")) $("#contrib-note").placeholder = t("contrib_note_ph");
  const pipeCard = $("#logic-pipelines-card");
  if (pipeCard && typeof window.renderLogicPipelinesHtml === "function") {
    pipeCard.innerHTML = window.renderLogicPipelinesHtml(state.lang);
    pipeCard.querySelectorAll("[data-jump]").forEach((el) =>
      el.addEventListener("click", () => jumpTo(el.dataset.jump))
    );
  }
}

function setLang(lang) {
  if (!["zh_cn", "zh_tw", "en"].includes(lang)) return;
  state.lang = lang;
  try {
    localStorage.setItem("sf_lang", lang);
  } catch {}
  applyStaticI18n();
  renderAuth();
  if (state.catalog && state.graph) {
    updateKpiSubtitles();
    renderBrowseFilters();
    renderBrowse();
    renderContributors();
    if (state.drawerStack.length > 0) renderDetailDrawer();
  }
  renderSubmitFields();
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch {
    return "";
  }
}

function showToast(msg, isError = false) {
  const el = $("#toast-bar");
  el.textContent = msg;
  el.className = `toast ${isError ? "toast-err" : "toast-ok"}`;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), 6000);
}

/**
 * The client engine (Rust `regex`) treats `\b` / `\B` as Unicode word boundaries, whereas JS `\b`
 * only knows ASCII word characters. Rewrite them into lookarounds over Unicode letters/digits so the
 * diagnostic simulation agrees with the client on titles like `哈迪斯Hades` or `伊苏Ys`.
 */
const UNICODE_WORD_CLASS = "[\\p{L}\\p{N}_]";
const UNICODE_BOUNDARY = `(?:(?<!${UNICODE_WORD_CLASS})(?=${UNICODE_WORD_CLASS})|(?<=${UNICODE_WORD_CLASS})(?!${UNICODE_WORD_CLASS}))`;
const UNICODE_NO_BOUNDARY = `(?:(?<=${UNICODE_WORD_CLASS})(?=${UNICODE_WORD_CLASS})|(?<!${UNICODE_WORD_CLASS})(?!${UNICODE_WORD_CLASS}))`;

function emulateUnicodeBoundaries(src) {
  let out = "";
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "\\") {
      const nxt = src[i + 1] || "";
      if (!inClass && nxt === "b") {
        out += UNICODE_BOUNDARY;
        i++;
        continue;
      }
      if (!inClass && nxt === "B") {
        out += UNICODE_NO_BOUNDARY;
        i++;
        continue;
      }
      out += ch + nxt;
      i++;
      continue;
    }
    if (ch === "[" && !inClass) inClass = true;
    else if (ch === "]" && inClass) inClass = false;
    out += ch;
  }
  return out;
}

function escapeRegexLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mirror of the client's `build_combined_pattern`: `pattern | (?i)\b<ascii alias>\b | (?i)<cjk alias>`.
 */
function buildClientPattern(entry) {
  const parts = [];
  const p = String(entry.pattern || "").trim();
  if (p) parts.push(p);
  for (const alias of Array.isArray(entry.aliases) ? entry.aliases : []) {
    const a = alias.trim();
    if (!a) continue;
    const esc = escapeRegexLiteral(a);
    parts.push(/^[\x00-\x7F]+$/.test(a) ? `(?i)\\b${esc}\\b` : `(?i)${esc}`);
  }
  return parts.length === 0 ? "" : parts.length === 1 ? parts[0] : parts.join("|");
}

/**
 * Compile a Rust-style regex string safely for JS RegExp. Rust allows `(?i)` anywhere (the client's
 * combined pattern puts one before every alias branch); JS only accepts flags up front, so any `(?i)`
 * is stripped and applied to the whole expression. Every catalog pattern already starts with `(?i)`,
 * so this does not widen matching in practice.
 */
function compileCatalogRegex(pattern) {
  if (!pattern || typeof pattern !== "string") return null;
  let flags = "";
  let src = pattern.trim();
  if (src.includes("(?i)")) {
    flags = "i";
    src = src.split("(?i)").join("");
  }
  try {
    return new RegExp(emulateUnicodeBoundaries(src), flags + "u");
  } catch {
    return null;
  }
}

/**
 * Split bilingual display name like "生化危机 / Resident Evil" into primary & secondary parts.
 */
function splitDisplayName(name) {
  const parts = String(name || "").split(" / ");
  if (parts.length >= 2) {
    return { primary: parts[0].trim(), secondary: parts.slice(1).join(" / ").trim() };
  }
  return { primary: String(name || "").trim(), secondary: "" };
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

function unescapeSimpleTerm(str) {
  return String(str || "")
    .replace(/\\s[*+?]/g, " ")
    .replace(/\\s/g, " ")
    .replace(/\\([.\-'&:+!®™©])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function readablePreviewFromRaw(branch) {
  const raw = String(branch || "").trim();
  if (/100\\s\+\\w\+\\s\+cats/i.test(raw)) return "100 ... Cats / Hidden Cats";
  if (/\\d\{4\}/.test(raw)) {
    const base = unescapeSimpleTerm(raw.replace(/\\b|\^|\$/g, "").replace(/\\s\*\\d\{4\}/g, ""));
    return `${base} + ${t("lbl_year4")}`;
  }

  let s = raw;
  s = s.replace(/\\d\{4\}/g, ` ${t("lbl_year4")}`);
  s = s.replace(/\\d\+?/g, ` ${t("lbl_num")}`);
  s = s.replace(/\\w[*+]/g, ` ${t("lbl_sub")}`);
  s = s.replace(/\\b|\^|\$/g, "");
  s = s.replace(/\\s[*+?]/g, " ").replace(/\\s/g, " ");
  s = s.replace(/\\([.\-'&:+!])/g, "$1");
  s = s.replace(/\[[^\]]*\][?*+]?/g, " ");
  s = s.replace(/\(\?:[^)]+\)[?*+]?/g, "");
  s = s.replace(/\([^)]+\)[?*+]?/g, "");
  s = s.replace(/[\\?*+{}()[\]]/g, "");
  s = s.replace(/\s+/g, " ").trim();
  return s || raw;
}

/**
 * Losslessly decompose `pattern` + `aliases` into structured safe match items
 * (`contains`, `prefix`, `prefix_seq`, `exact`) plus any bespoke built-in `raw` branches.
 */
const SPECIAL_TOKENS = new Set(["__YEAR4__", "__CODE__", "__NUM__", "__WORD__", "__COLON__"]);
const SPECIAL_TOKEN_KEYS = {
  __YEAR4__: "tok_year4",
  __CODE__: "tok_code",
  __NUM__: "tok_num",
  __WORD__: "tok_word",
  __COLON__: "tok_colon",
};

function labelRuleToken(tok) {
  const key = SPECIAL_TOKEN_KEYS[tok];
  return key ? t(key) : tok;
}

function canonicalStem(stem, entry) {
  // Pattern stems are lower-cased literals ("doom", "tales of"); show the entry's own casing instead.
  const low = String(stem || "").toLowerCase().replace(/\s+/g, "");
  if (!low) return stem;
  const candidates = [entry?.i18n?.en, entry?.i18n?.zh_cn, entry?.name]
    .flatMap((s) => String(s || "").split(" / "))
    .map((s) => s.trim())
    .filter(Boolean);
  for (const c of candidates) {
    if (!c.toLowerCase().replace(/\s+/g, "").startsWith(low)) continue;
    let taken = 0;
    let out = "";
    for (const ch of c) {
      out += ch;
      if (!/\s/.test(ch) && ++taken >= low.length) break;
    }
    return out;
  }
  return stem;
}

function parseStemOrOptions(inner) {
  // Split top-level | inside an alternation group and map safe regex tokens to structured tokens
  const parts = splitTopLevelBranches(inner);
  const out = [];
  let allowBare = false;
  const push = (v) => {
    if (v && !out.includes(v)) out.push(v);
  };
  for (const p of parts) {
    const t = p.trim();
    if (!t) continue;
    if (t === "$") {
      allowBare = true;
    } else if (/^\[：:\]$|^\\s\*\[:：\]$/.test(t)) {
      push("__COLON__");
    } else if (/^\\s\*\\d\{4\}$|^\\d\{4\}$/.test(t)) {
      push("__YEAR4__");
    } else if (/^\\s\*\\d\{3,4\}$/.test(t)) {
      push("__CODE__");
    } else if (/^\\s\*\[IVX\\d\]\+?$|^\\s\*\[[0-9]+\]$|^\\s\*\\d\+?$/.test(t)) {
      push("__NUM__");
    } else if (/^\\s\+\\w\+$|^\\s\*\\w\*$/.test(t)) {
      push("__WORD__");
    } else {
      // Check nested [: \s]+(?:a|b|c)
      const nested = t.match(/^(?:\[:\\s\]\+|\\s\+)\(\?:([^()]+)\)$/);
      if (nested) {
        for (const sub of nested[1].split("|")) {
          const clean = unescapeSimpleTerm(sub);
          if (clean) push(clean);
        }
        continue;
      }
      const clean = unescapeSimpleTerm(t.replace(/^\\s[*+?]|\\b$/g, "").replace(/\\([()+])/g, "$1"));
      if (clean && !/[\\?*+{}[\]]/.test(clean.replace(/^\(1993\)$/, "1993").replace(/^\+ doom$/i, "doom"))) {
        push(clean);
      } else {
        return null;
      }
    }
  }
  return out.length || allowBare ? { options: out, allowBare } : null;
}

/**
 * Losslessly decompose `pattern` + `aliases` into structured safe match blocks
 * (`contains`, `prefix`, `prefix_seq`, `exact`, `stem_or`, `or_suffix`, `all_contains`)
 * plus fallback `rawBranches` if an unseen bespoke pattern appears.
 */
function decomposeEntryRules(pattern, aliases, entry = null) {
  const structured = [];
  const complexBlocks = [];
  const rawBranches = [];
  const seenStructured = new Set();

  const addStructured = (mode, term) => {
    const clean = String(term || "").trim();
    if (!clean) return;
    const key = `${mode}::${clean.toLowerCase()}`;
    if (!seenStructured.has(key)) {
      seenStructured.add(key);
      structured.push({ mode, term: clean });
    }
  };

  for (const a of Array.isArray(aliases) ? aliases : []) {
    addStructured("contains", a);
  }

  const hasMetaChars = (s) => /[\\?*+{}()[\]]/.test(s);
  const branches = splitTopLevelBranches(pattern);
  const seenAllContains = new Set();

  for (const branch of branches) {
    const b = branch.trim();
    if (!b) continue;

    // 1. Exact: ^term$
    if (b.startsWith("^") && b.endsWith("$")) {
      const inner = unescapeSimpleTerm(b.slice(1, -1).replace(/\\b/g, ""));
      if (inner && !hasMetaChars(inner)) {
        addStructured("exact", inner);
        continue;
      }
    }

    // 2. Prefix + sequence / colon (both hand-written and compiler-generated forms)
    const seqMatch = b.match(
      /^\^([^()[\]?*+{}|]+?)(?:\\b|\(\?:\[®™©\]\|\\b\))?(?:\\s\*\[IVX\\d\]|\(\?:\\s\*(?:\\d|\[IVX\\d\]\+?)\|(?:\[：:\]|\\s\*\[:：\])\|\$\))$/
    );
    if (seqMatch) {
      const term = unescapeSimpleTerm(seqMatch[1]);
      if (term && !hasMetaChars(term)) {
        addStructured("prefix_seq", term);
        continue;
      }
    }

    // 3. Prefix: ^term, ^term\b, ^term(?:[®™©]|\b)
    if (b.startsWith("^")) {
      const stripped = b
        .slice(1)
        .replace(/\(\?:\[®™©\]\|\\b\)$/, "")
        .replace(/\\b$/, "");
      const term = unescapeSimpleTerm(stripped);
      if (term && !hasMetaChars(term)) {
        addStructured("prefix", term);
        continue;
      }
    }

    // 4. Simple contains alternation: \b(a|b)\b or (?:a|b)
    const core = b.replace(/^\\b|\\b$/g, "").trim();
    const altMatch = core.match(/^\((?:\?:)?([^()[\]{}?+]+)\)$/);
    if (altMatch) {
      const subs = altMatch[1].split("|").map((x) => unescapeSimpleTerm(x));
      if (subs.length > 0 && subs.every((x) => x && !hasMetaChars(x))) {
        for (const sub of subs) addStructured("contains", sub);
        continue;
      }
    }

    // 5. Simple single contains term
    const single = unescapeSimpleTerm(core);
    if (single && !hasMetaChars(single)) {
      addStructured("contains", single);
      continue;
    }

    // 6. All-contains pair: \bA\b.*\bB\b
    const bothMatch = b.match(/^(.+?)\.\*(.+)$/);
    if (bothMatch) {
      const a = unescapeSimpleTerm(bothMatch[1].replace(/\\b/g, ""));
      const c = unescapeSimpleTerm(bothMatch[2].replace(/\\b/g, ""));
      if (a && c && !hasMetaChars(a) && !hasMetaChars(c)) {
        const pairKey = [a.toLowerCase(), c.toLowerCase()].sort().join("&&");
        if (!seenAllContains.has(pairKey)) {
          seenAllContains.add(pairKey);
          complexBlocks.push({ mode: "all_contains", terms: [a, c] });
        }
        continue;
      }
    }

    // 7. OR-prefix + fixed suffix: (?:空|零|碧|...)之轨迹
    const orSufMatch = b.match(/^(\^)?\(\?:([^()[\]?*+{}]+)\)([^()[\]?*+{}|]+)$/);
    if (orSufMatch) {
      const opts = orSufMatch[2].split("|").map((x) => unescapeSimpleTerm(x)).filter(Boolean);
      const suffix = unescapeSimpleTerm(orSufMatch[3]);
      if (opts.length > 0 && suffix && !hasMetaChars(suffix)) {
        complexBlocks.push({
          mode: "or_suffix",
          anchor_start: Boolean(orSufMatch[1]),
          options: opts,
          suffix,
        });
        continue;
      }
    }

    // 8. Stem + 4-digit year / 3-4 digit code / wildcard word: \banno\s*\d{4}, \banno\s*\d{3,4}, 纪元\s*\d{4}, \batelier\s+\w+, \bzup!\s*\w*
    const tokenSuffixMatch = b.match(/^(\^)?(?:\\b)?([^()[\]?*+{}|]+?)(\\s\*\\d\{4\}|\\s\*\\d\{3,4\}|\\s\+\\w\+|\\s\*\\w\*)(?:\\b)?$/);
    if (tokenSuffixMatch) {
      const stem = unescapeSimpleTerm(tokenSuffixMatch[2]);
      const tok = /\{3,4\}/.test(tokenSuffixMatch[3])
        ? "__CODE__"
        : tokenSuffixMatch[3].includes("4}")
          ? "__YEAR4__"
          : "__WORD__";
      if (stem && !hasMetaChars(stem)) {
        complexBlocks.push({
          mode: "stem_or",
          anchor_start: Boolean(tokenSuffixMatch[1]),
          stem,
          options: [tok],
        });
        continue;
      }
    }

    // 9. Stem + optional/required OR group:
    //    - \btales\s+of\s+(arise|berseria|...)\b
    //    - 东方(?:红魔乡|妖妖梦|...)
    //    - ^辐射(?:\s*[123476]|[：:]|避难所|新维加斯|$)
    //    - ^传送门(?:\s*[12])?$
    //    - ^portal(?:\s*[12]|\s+with\s+rtx|[:\s]+(?:...))?$
    //    - ^doom(?:\s*(?:ii|2|...))?$
    const stemOrMatch = b.match(/^(\^)?(?:\\b)?((?:[^()[\]?*+{}|]|\\s[*+?])+?)(?:\\s[*+])?\((?:\?:)?(.+)\)(\?)?(?:\\b|\$)?$/);
    if (stemOrMatch) {
      const anchorStart = Boolean(stemOrMatch[1]);
      const stem = unescapeSimpleTerm(stemOrMatch[2]);
      let inner = stemOrMatch[3];
      const optionalGroup = Boolean(stemOrMatch[4]);
      // Unwrap outer \s*(?:...) inside DOOM pattern
      const unwrapSpace = inner.match(/^\\s\*\(\?:(.+)\)$/);
      if (unwrapSpace) inner = unwrapSpace[1];
      const parsed = stem && !hasMetaChars(stem) ? parseStemOrOptions(inner) : null;
      if (parsed) {
        complexBlocks.push({
          mode: "stem_or",
          anchor_start: anchorStart,
          allow_bare: Boolean(optionalGroup || parsed.allowBare),
          stem,
          options: parsed.options,
        });
        continue;
      }
    }

    // 10. Fallback raw branch
    rawBranches.push({
      raw: b,
      label: readablePreviewFromRaw(b),
    });
  }

  // Group structured items into clean editable rows ordered by mode
  const modeOrder = ["contains", "prefix", "prefix_seq", "exact"];
  const editableRows = [];
  for (const mode of modeOrder) {
    const terms = structured.filter((x) => x.mode === mode).map((x) => x.term);
    if (terms.length > 0) {
      editableRows.push({ mode, terms });
    }
  }
  for (const blk of complexBlocks) {
    editableRows.push(blk);
  }

  const displayItems = [
    ...structured.map((x) => ({ ...x, term: canonicalStem(x.term, entry) })),
    ...complexBlocks.map((blk) => {
      if (blk.mode === "stem_or") {
        const preview = blk.options.slice(0, 3).map(labelRuleToken).join(" / ");
        const more = blk.options.length > 3 ? t("lbl_more").replace("{n}", String(blk.options.length)) : "";
        return {
          mode: blk.anchor_start ? "prefix" : "raw",
          term: preview ? `${canonicalStem(blk.stem, entry)} + ${preview}${more}` : canonicalStem(blk.stem, entry),
          raw: "",
        };
      }
      if (blk.mode === "or_suffix") {
        const preview = blk.options.slice(0, 4).join("/");
        return {
          mode: "raw",
          term: `${preview}${blk.options.length > 4 ? "…" : ""}${blk.suffix}`,
          raw: "",
        };
      }
      return {
        mode: "raw",
        term: (blk.terms || []).map((x) => canonicalStem(x, entry)).join(t("lbl_and")),
        raw: "",
      };
    }),
    ...rawBranches.map((r) => ({ mode: "raw", term: r.label, raw: r.raw })),
  ];

  const terms = [];
  const seenT = new Set();
  for (const item of displayItems) {
    const k = item.term.toLowerCase();
    if (item.term && !seenT.has(k)) {
      seenT.add(k);
      terms.push(item.term);
    }
  }

  return { structured, complexBlocks, rawBranches, editableRows, displayItems, terms };
}

/** Syntax-highlight a single regex branch (literals / anchors / classes / quantifiers / groups). */
function highlightRegex(src) {
  let out = "";
  let i = 0;
  const push = (cls, text) => {
    out += `<span class="${cls}">${esc(text)}</span>`;
  };
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      const nxt = src[i + 1] || "";
      push("bB^$".includes(nxt) ? "rx-anchor" : "dDwWsS".includes(nxt) ? "rx-class" : "rx-lit", ch + nxt);
      i += 2;
      continue;
    }
    if (ch === "^" || ch === "$") {
      push("rx-anchor", ch);
      i++;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?") {
      push("rx-quant", ch);
      i++;
      continue;
    }
    if (ch === "{") {
      const m = src.slice(i).match(/^\{\d+(?:,\d*)?\}/);
      if (m) {
        push("rx-quant", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") {
      const m = src.slice(i).match(/^\[(?:\\.|[^\]\\])*\]/);
      if (m) {
        push("rx-class", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "(") {
      const m = src.slice(i).match(/^\(\?[:=!<>]?(?:[a-z]+(?::|(?=\)))?)?|^\(/);
      if (m) {
        push("rx-group", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === ")") {
      push("rx-group", ch);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < src.length && !"\\^$*+?{[()|".includes(src[j])) j++;
    push("rx-lit", src.slice(i, j));
    i = j;
  }
  return out;
}

/**
 * Render a catalog regex as one line per top-level branch (the branches are OR-ed by `|`).
 */
function renderRegexHtml(pattern) {
  const raw = String(pattern || "").trim();
  const ignoreCase = raw.startsWith("(?i)");
  const branches = splitTopLevelBranches(ignoreCase ? raw.slice(4) : raw);
  if (branches.length === 0) return "";
  return `<div class="regex-block">
    <div class="regex-block-head">${ignoreCase ? `<span class="regex-flag" title="(?i)"><code>(?i)</code>${esc(t("regex_ignore_case"))}</span>` : ""}<span class="regex-branch-count">${esc(t("drawer_rules_count").replace("{n}", String(branches.length)))}</span></div>
    <ol class="regex-lines">
      ${branches
        .map(
          (b, i) =>
            `<li><span class="regex-ln">${i + 1}</span><code>${highlightRegex(b)}</code></li>`
        )
        .join("")}
    </ol>
  </div>`;
}

function renderRuleChip(item) {
  if (item.mode === "prefix") {
    return `<span class="chip chip-mode-prefix"><em class="mode-tag">${esc(t("mode_prefix"))}</em>${esc(item.term)}</span>`;
  }
  if (item.mode === "prefix_seq") {
    return `<span class="chip chip-mode-seq"><em class="mode-tag">${esc(t("mode_prefix_seq"))}</em>${esc(item.term)}</span>`;
  }
  if (item.mode === "exact") {
    return `<span class="chip chip-mode-exact"><em class="mode-tag">${esc(t("mode_exact"))}</em>${esc(item.term)}</span>`;
  }
  if (item.mode === "raw") {
    return `<span class="chip chip-mode-raw" title="${esc(item.raw || "")}"><em class="mode-tag">${esc(t("mode_raw"))}</em>${esc(item.term)}</span>`;
  }
  return `<span class="chip">${esc(item.term)}</span>`;
}

/**
 * Build bidirectional relational graph connecting Series <-> Studios <-> Parent Groups <-> AppID Overrides.
 */
function buildCatalogGraph(catalog) {
  const studioByName = new Map();
  const studioCompiled = [];
  const seriesByName = new Map();

  for (const st of catalog.studios || []) {
    const re = compileCatalogRegex(buildClientPattern(st));
    const parsed = decomposeEntryRules(st.pattern, st.aliases, st);
    const node = {
      ...st,
      _re: re,
      _terms: parsed.terms,
      _rules: parsed,
      _parentRule: null,
      _subsidiaries: [],
      _directSeries: [],
      _inheritedSeries: [],
      _overrides: [],
    };
    studioByName.set(st.name, node);
    studioCompiled.push(node);
  }

  // Helper: resolve any raw studio string (like "capcom", "ryu ga gotoku", "Firaxis Games") to a canonical studio node
  function resolveStudioNode(token) {
    const q = String(token || "").trim();
    if (!q) return null;
    if (studioByName.has(q)) return studioByName.get(q);
    const qLow = q.toLowerCase();

    for (const node of studioCompiled) {
      if (node.name.toLowerCase() === qLow) return node;
      if ((node.aliases || []).some((a) => a.toLowerCase() === qLow)) return node;
    }
    for (const node of studioCompiled) {
      if (node._re && node._re.test(q)) return node;
    }
    for (const node of studioCompiled) {
      const parts = node.name.toLowerCase().split(" / ");
      if (parts.some((p) => p === qLow || (qLow.length >= 4 && p.includes(qLow)))) {
        return node;
      }
    }
    return null;
  }

  // Link subsidiary rules -> studios & parent groups
  const parentGroupsMap = new Map();
  const subByLowName = new Map();
  for (const rule of catalog.subsidiary_rules || []) {
    subByLowName.set(rule.studio.toLowerCase(), rule);
    const parentNode = resolveStudioNode(rule.parent);
    const childNode = resolveStudioNode(rule.studio);
    if (childNode && !childNode._parentRule) {
      childNode._parentRule = rule;
    }
    if (parentNode) {
      parentNode._subsidiaries.push(rule);
    }
    if (!parentGroupsMap.has(rule.parent)) {
      parentGroupsMap.set(rule.parent, {
        parent: rule.parent,
        parentNode,
        unconditional: [],
        conditional: [],
        seriesSet: new Set(),
      });
    }
    const g = parentGroupsMap.get(rule.parent);
    if (rule.require_publisher_match) {
      g.conditional.push(rule);
    } else {
      g.unconditional.push(rule);
    }
  }

  // Build series nodes & link bidirectionally with studios + parent groups
  const seriesNodes = [];
  for (const sr of catalog.series || []) {
    const re = compileCatalogRegex(buildClientPattern(sr));
    const parsed = decomposeEntryRules(sr.pattern, sr.aliases, sr);
    const linkedStudios = [];
    const linkedStudioNames = new Set();
    const rawOnlyStudios = [];

    for (const tok of sr.studios || []) {
      const matchedNode = resolveStudioNode(tok);
      if (matchedNode) {
        if (!linkedStudioNames.has(matchedNode.name)) {
          linkedStudioNames.add(matchedNode.name);
          linkedStudios.push(matchedNode);
        }
      } else {
        // Also check if token matches a subsidiary rule name -> link to its parent!
        const subRule = subByLowName.get(tok.toLowerCase());
        if (subRule) {
          const pNode = resolveStudioNode(subRule.parent);
          if (pNode && !linkedStudioNames.has(pNode.name)) {
            linkedStudioNames.add(pNode.name);
            linkedStudios.push(pNode);
          }
        }
        rawOnlyStudios.push(tok);
      }
    }

    const sNode = {
      ...sr,
      _re: re,
      _terms: parsed.terms,
      _rules: parsed,
      _linkedStudios: linkedStudios,
      _rawOnlyStudios: rawOnlyStudios,
      _overrides: [],
    };
    seriesByName.set(sr.name, sNode);
    seriesNodes.push(sNode);

    for (const stNode of linkedStudios) {
      stNode._directSeries.push(sNode);
      if (stNode._parentRule) {
        const g = parentGroupsMap.get(stNode._parentRule.parent);
        if (g) g.seriesSet.add(sNode.name);
      }
      if (parentGroupsMap.has(stNode.name)) {
        parentGroupsMap.get(stNode.name).seriesSet.add(sNode.name);
      }
    }
  }

  // Propagate subsidiary series up to parent studio node (`_inheritedSeries`)
  for (const stNode of studioCompiled) {
    if (stNode._subsidiaries.length > 0) {
      const directSet = new Set(stNode._directSeries.map((s) => s.name));
      const inheritedSet = new Set();
      for (const subRule of stNode._subsidiaries) {
        const child = resolveStudioNode(subRule.studio);
        if (!child) continue;
        for (const sNode of child._directSeries) {
          if (!directSet.has(sNode.name) && !inheritedSet.has(sNode.name)) {
            inheritedSet.add(sNode.name);
            stNode._inheritedSeries.push(sNode);
          }
        }
      }
    }
  }

  // Attach AppID overrides to series & studios
  for (const [aid, ov] of Object.entries(catalog.appid_overrides || {})) {
    if (ov.series && seriesByName.has(ov.series)) {
      seriesByName.get(ov.series)._overrides.push({ app_id: aid, ...ov });
    }
    for (const st of ov.studios || []) {
      const stNode = resolveStudioNode(st);
      if (stNode) stNode._overrides.push({ app_id: aid, ...ov });
    }
  }

  const parentGroups = Array.from(parentGroupsMap.values())
    .map((g) => ({
      ...g,
      series: Array.from(g.seriesSet)
        .map((n) => seriesByName.get(n))
        .filter(Boolean),
    }))
    .sort(
      (a, b) =>
        b.unconditional.length +
        b.conditional.length -
        (a.unconditional.length + a.conditional.length)
    );

  return {
    studioByName,
    studioNodes: studioCompiled,
    seriesByName,
    seriesNodes,
    parentGroups,
    resolveStudioNode,
  };
}

function updateKpiSubtitles() {
  if (!state.graph) return;
  const linkedSeriesCount = state.graph.seriesNodes.filter((s) => s._linkedStudios.length > 0).length;
  const nicheCount = state.graph.studioNodes.filter((s) => s.category === "niche").length;
  const vnCount = state.graph.studioNodes.filter((s) => s.category === "vn").length;
  const gCount = state.graph.parentGroups.length;
  if (state.lang === "en") {
    $("#kpi-series-linked").textContent = `${linkedSeriesCount} linked to studios`;
    $("#kpi-studios-vn").textContent = `${nicheCount} niche · ${vnCount} VN studios`;
    $("#kpi-groups-count").textContent = `${gCount} publisher groups`;
  } else if (state.lang === "zh_tw") {
    $("#kpi-series-linked").textContent = `${linkedSeriesCount} 個已雙向關聯廠牌`;
    $("#kpi-studios-vn").textContent = `含 ${nicheCount} 家小眾 · ${vnCount} 家 VN 社團`;
    $("#kpi-groups-count").textContent = `涵蓋 ${gCount} 大遊戲集團`;
  } else {
    $("#kpi-series-linked").textContent = `${linkedSeriesCount} 个已双向关联厂牌`;
    $("#kpi-studios-vn").textContent = `含 ${nicheCount} 家小众 · ${vnCount} 家 VN 社团`;
    $("#kpi-groups-count").textContent = `涵盖 ${gCount} 大游戏集团`;
  }
}

async function loadPublicData() {
  const [catRes, metaRes, contribRes] = await Promise.all([
    fetch("/data/catalog.v1.json"),
    fetch("/data/catalog.meta.json"),
    fetch("/data/contributors.json"),
  ]);
  state.catalog = await catRes.json();
  state.meta = await metaRes.json();
  state.contributors = await contribRes.json();
  state.graph = buildCatalogGraph(state.catalog);

  $("#catalog-version").textContent = `v${state.meta.version}`;
  $("#kpi-series").textContent = state.catalog.series.length;
  $("#kpi-studios").textContent = state.catalog.studios.length;
  $("#kpi-subsidiaries").textContent = state.catalog.subsidiary_rules.length;
  $("#kpi-overrides").textContent = Object.keys(state.catalog.appid_overrides || {}).length;
  $("#kpi-contributors").textContent = state.contributors.length;

  updateKpiSubtitles();
  renderBrowseFilters();
  renderBrowse();
  renderContributors();
}

async function loadSession() {
  try {
    const res = await fetch("/api/me");
    if (!res.ok) return;
    const data = await res.json();
    state.user = data.user;
    state.myPrs = data.my_prs || [];
  } catch {
    state.user = null;
  }
  renderAuth();
  renderMyPrs();
  if (state.user?.is_admin) {
    $("#tab-admin-btn").classList.remove("hidden");
    loadAdminPrs();
  }
}

function renderAuth() {
  const area = $("#auth-area");
  const gate = $("#submit-login-gate");
  const submitBtn = $("#submit-btn");

  if (!state.user) {
    area.innerHTML = `<a href="/api/auth/steam" class="btn btn-primary btn-sm">${esc(t("steam_login"))}</a>`;
    gate.classList.remove("hidden");
    submitBtn.disabled = true;
    return;
  }

  gate.classList.add("hidden");
  submitBtn.disabled = false;
  if (!$("#contrib-name").value) {
    $("#contrib-name").value = state.user.display_name || "";
  }
  area.innerHTML = `
    <div class="user-chip" title="${esc(state.user.display_name)}">
      ${safeHttpUrl(state.user.avatar) ? `<img src="${esc(safeHttpUrl(state.user.avatar))}" alt="" referrerpolicy="no-referrer" />` : ""}
      <span class="user-chip-name">${esc(state.user.display_name)}</span>
      ${state.user.is_admin ? `<span class="badge badge-warn">${esc(t("admin_badge"))}</span>` : ""}
    </div>
    <button type="button" id="logout-btn" class="btn btn-ghost btn-sm">${esc(t("logout"))}</button>
  `;
  $("#logout-btn").addEventListener("click", async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    location.reload();
  });
}

function switchTab(tab) {
  state.activeTab = tab;
  $$(".nav-tab").forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `panel-${tab}`));
  if (tab === "admin" && state.user?.is_admin) {
    loadAdminPrs();
  }
}

function jumpTo(target) {
  if (target.includes(":")) {
    const [tab, sub] = target.split(":");
    switchTab(tab);
    if (tab === "browse" && sub) {
      state.browseSub = sub;
      state.browseFilter = "all";
      $$("#browse-subtabs .subtab").forEach((x) =>
        x.classList.toggle("active", x.dataset.sub === sub)
      );
      renderBrowseFilters();
      renderBrowse();
    }
  } else {
    switchTab(target);
  }
}

function renderBrowseFilters() {
  const bar = $("#browse-filters");
  let pills = [];
  if (state.browseSub === "series") {
    pills = [
      { id: "all", label: t("filter_all_series") },
      { id: "linked", label: t("filter_linked") },
      { id: "anchored", label: t("filter_anchored") },
      { id: "priority", label: t("filter_priority") },
      { id: "strict", label: t("filter_strict") },
    ];
  } else if (state.browseSub === "studios") {
    pills = [
      { id: "all", label: t("filter_all_studios") },
      { id: "aaa", label: t("cat_aaa") },
      { id: "indie", label: t("cat_indie") },
      { id: "niche", label: t("cat_niche") },
      { id: "vn", label: t("cat_vn") },
      { id: "with_series", label: t("filter_with_series") },
      { id: "parent", label: t("filter_parent") },
      { id: "port", label: t("cat_port") },
    ];
  }

  if (!pills.length) {
    bar.innerHTML = "";
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  bar.innerHTML = pills
    .map(
      (p) =>
        `<button type="button" class="filter-pill ${state.browseFilter === p.id ? "active" : ""}" data-filter="${p.id}">${esc(p.label)}</button>`
    )
    .join("");
  bar.querySelectorAll("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.browseFilter = btn.dataset.filter;
      renderBrowseFilters();
      renderBrowse();
    });
  });
}

function renderBrowse() {
  if (!state.catalog || !state.graph) return;
  const q = ($("#browse-search").value || "").trim().toLowerCase();
  const listEl = $("#browse-list");
  const metaEl = $("#browse-meta");
  listEl.classList.toggle("group-grid", state.browseSub === "subsidiaries");

  if (state.browseSub === "series") {
    const items = state.graph.seriesNodes.filter((s) => {
      if (state.browseFilter === "linked" && s._linkedStudios.length === 0) return false;
      if (
        state.browseFilter === "anchored" &&
        !s._rules.displayItems.some((x) => x.mode !== "contains")
      ) {
        return false;
      }
      if (state.browseFilter === "priority" && !s.priority_prefix) return false;
      if (state.browseFilter === "strict" && !s.strict_studio) return false;
      if (!q) return true;
      return (
        matchesAllLangNames(s, q) ||
        s._terms.some((t) => t.toLowerCase().includes(q)) ||
        s._linkedStudios.some((st) => matchesAllLangNames(st, q)) ||
        (s.studios || []).some((st) => st.toLowerCase().includes(q))
      );
    });
    metaEl.textContent =
      state.lang === "en"
        ? `Showing ${items.length} / ${state.graph.seriesNodes.length} curated franchises`
        : `显示 ${items.length} / ${state.graph.seriesNodes.length} 个权威系列`;
    listEl.innerHTML = items.length
      ? items
          .map((s) => {
            const { primary, secondary } = splitDisplayName(displayEntryName(s));
            const kwShown = s._rules.displayItems.slice(0, 5);
            const kwMore = s._rules.displayItems.length - kwShown.length;
            const stShown = s._linkedStudios.slice(0, 4);
            const stMore = s._linkedStudios.length - stShown.length;
            return `
            <article class="entry-card clickable" data-open-series="${esc(s.name)}">
              <div class="entry-head">
                <div class="entry-title-block">
                  <div class="entry-title">${esc(primary)}</div>
                  ${secondary ? `<div class="entry-subtitle">${esc(secondary)}</div>` : ""}
                </div>
                <div class="entry-badges">
                  ${s.priority_prefix ? `<span class="badge badge-cyan">${esc(t("badge_priority"))}</span>` : ""}
                  ${s.strict_studio ? `<span class="badge badge-warn">${esc(t("badge_strict"))}</span>` : ""}
                </div>
              </div>

              <div>
                <div class="section-mini-label">${esc(t("lbl_rules"))}</div>
                <div class="chip-row">
                  ${kwShown.map((item) => renderRuleChip(item)).join("")}
                  ${kwMore > 0 ? `<span class="chip chip-muted">+${kwMore}</span>` : ""}
                </div>
              </div>

              ${
                stShown.length || s._rawOnlyStudios.length
                  ? `<div>
                      <div class="section-mini-label">${esc(t("lbl_studios"))}</div>
                      <div class="chip-row">
                        ${stShown
                          .map(
                            (st) =>
                              `<button type="button" class="chip chip-link chip-studio" data-jump-studio="${esc(st.name)}">${esc(splitDisplayName(displayEntryName(st)).primary)}</button>`
                          )
                          .join("")}
                        ${stMore > 0 ? `<span class="chip chip-muted">+${stMore}</span>` : ""}
                        ${!stShown.length ? s._rawOnlyStudios.slice(0, 3).map((r) => `<span class="chip chip-muted">${esc(r)}</span>`).join("") : ""}
                      </div>
                    </div>`
                  : ""
              }

              <div class="entry-footer">
                <span>${
                  state.lang === "en"
                    ? s._linkedStudios.length
                      ? `${s._linkedStudios.length} linked studios`
                      : "General rule"
                    : s._linkedStudios.length
                    ? `已关联 ${s._linkedStudios.length} 家厂牌`
                    : "通用系列规则"
                }</span>
                <button type="button" class="link-inline" data-quick-series="${esc(s.name)}">${esc(t("lbl_edit"))}</button>
              </div>
            </article>`;
          })
          .join("")
      : `<div class="empty-hint">${state.lang === "en" ? "No matching franchises found." : "未找到匹配的系列规则，可在「提交纠偏」中申请新增。"}</div>`;

    bindBrowseCardEvents(listEl);
    return;
  }

  if (state.browseSub === "studios") {
    const items = state.graph.studioNodes.filter((st) => {
      const totalSeries = st._directSeries.length + st._inheritedSeries.length;
      const effCat = st.category === "studio" ? "aaa" : st.category;
      if (state.browseFilter === "aaa" && effCat !== "aaa") return false;
      if (state.browseFilter === "indie" && effCat !== "indie") return false;
      if (state.browseFilter === "niche" && effCat !== "niche") return false;
      if (state.browseFilter === "vn" && effCat !== "vn") return false;
      if (state.browseFilter === "port" && effCat !== "port") return false;
      if (state.browseFilter === "parent" && st._subsidiaries.length === 0) return false;
      if (state.browseFilter === "with_series" && totalSeries === 0) return false;
      if (!q) return true;
      return (
        matchesAllLangNames(st, q) ||
        st._terms.some((t) => t.toLowerCase().includes(q)) ||
        (st._parentRule && st._parentRule.parent.toLowerCase().includes(q)) ||
        st._subsidiaries.some((sub) => sub.studio.toLowerCase().includes(q)) ||
        st._directSeries.some((s) => matchesAllLangNames(s, q)) ||
        st._inheritedSeries.some((s) => matchesAllLangNames(s, q))
      );
    });
    metaEl.textContent =
      state.lang === "en"
        ? `Showing ${items.length} / ${state.graph.studioNodes.length} studios`
        : `显示 ${items.length} / ${state.graph.studioNodes.length} 家厂牌`;
    const catMeta = {
      aaa: { label: t("cat_aaa"), cls: "badge-blue" },
      indie: { label: t("cat_indie"), cls: "badge-ok" },
      niche: { label: t("cat_niche"), cls: "badge-indigo" },
      vn: { label: t("cat_vn"), cls: "badge-warn" },
      port: { label: t("cat_port"), cls: "badge-muted" },
      studio: { label: t("cat_aaa"), cls: "badge-blue" },
    };

    listEl.innerHTML = items.length
      ? items
          .map((st) => {
            const { primary, secondary } = splitDisplayName(displayEntryName(st));
            const cm = catMeta[st.category] || { label: t("cat_aaa"), cls: "badge-blue" };
            const allSeries = [...st._directSeries, ...st._inheritedSeries];
            const sShown = allSeries.slice(0, 4);
            const sMore = allSeries.length - sShown.length;

            return `
            <article class="entry-card clickable" data-open-studio="${esc(st.name)}">
              <div class="entry-head">
                <div class="entry-title-block">
                  <div class="entry-title">${esc(primary)}</div>
                  ${secondary ? `<div class="entry-subtitle">${esc(secondary)}</div>` : ""}
                </div>
                <div class="entry-badges">
                  <span class="badge ${cm.cls}">${esc(cm.label)}</span>
                </div>
              </div>

              ${
                st._parentRule || st._subsidiaries.length
                  ? `<div class="chip-row">
                      ${
                        st._parentRule
                          ? `<button type="button" class="chip chip-link chip-studio" data-jump-studio="${esc(st._parentRule.parent)}">${esc(t("lbl_parent_prefix"))}${esc(splitDisplayName(displayEntryName(state.graph.studioByName.get(st._parentRule.parent) || { name: st._parentRule.parent })).primary)}</button>`
                          : ""
                      }
                      ${
                        st._subsidiaries.length
                          ? `<span class="badge badge-indigo">${state.lang === "en" ? `${st._subsidiaries.length} studios` : `旗下 ${st._subsidiaries.length} 家工作室`}</span>`
                          : ""
                      }
                    </div>`
                  : ""
              }

              ${
                sShown.length
                  ? `<div>
                      <div class="section-mini-label">${esc(t("lbl_series"))} (${allSeries.length})</div>
                      <div class="chip-row">
                        ${sShown
                          .map(
                            (sr) =>
                              `<button type="button" class="chip chip-link" data-jump-series="${esc(sr.name)}">${esc(splitDisplayName(displayEntryName(sr)).primary)}</button>`
                          )
                          .join("")}
                        ${sMore > 0 ? `<span class="chip chip-muted">+${sMore}</span>` : ""}
                      </div>
                    </div>`
                  : `<div>
                      <div class="section-mini-label">${esc(t("lbl_rules"))}</div>
                      <div class="chip-row">
                        ${st._rules.displayItems.slice(0, 4).map((item) => renderRuleChip(item)).join("")}
                      </div>
                    </div>`
              }

              <div class="entry-footer">
                <span>${st.curated ? esc(t("lbl_curated_on")) : esc(t("lbl_curated_off"))}</span>
                <button type="button" class="link-inline" data-quick-studio="${esc(st.name)}">${esc(t("lbl_edit_studio"))}</button>
              </div>
            </article>`;
          })
          .join("")
      : `<div class="empty-hint">${state.lang === "en" ? "No matching studios found." : "未找到匹配的厂商规则，可在「提交纠偏」中申请新增。"}</div>`;

    bindBrowseCardEvents(listEl);
    return;
  }

  if (state.browseSub === "subsidiaries") {
    const groups = state.graph.parentGroups.filter((g) => {
      if (!q) return true;
      return (
        matchesAllLangNames(g.parentNode || { name: g.parent }, q) ||
        g.unconditional.some((r) => r.studio.toLowerCase().includes(q)) ||
        g.conditional.some((r) => r.studio.toLowerCase().includes(q)) ||
        g.series.some((s) => matchesAllLangNames(s, q))
      );
    });
    const totalRules = groups.reduce((acc, g) => acc + g.unconditional.length + g.conditional.length, 0);
    metaEl.textContent =
      state.lang === "en"
        ? `${groups.length} publisher groups · ${totalRules} subsidiary rules (solid: default merge; dashed: acquired, merged only when published by parent)`
        : `共 ${groups.length} 大游戏集团 · ${totalRules} 条母子公司归属规则（实线为默认归并，虚线为后期收购·仅母公司发行时归并）`;

    listEl.innerHTML = groups.length
      ? groups
          .map((g) => {
            const { primary, secondary } = splitDisplayName(displayEntryName(g.parentNode || { name: g.parent }));
            return `
            <article class="entry-card">
              <div class="entry-head">
                <div class="entry-title-block">
                  <div class="entry-title">
                    <button type="button" class="link-inline" style="color:var(--text-bright);font-weight:700;" data-jump-studio="${esc(g.parent)}">${esc(primary)}</button>
                  </div>
                  ${secondary ? `<div class="entry-subtitle">${esc(secondary)}</div>` : ""}
                </div>
                <span class="badge badge-indigo">旗下 ${g.unconditional.length + g.conditional.length} 家</span>
              </div>

              ${
                g.unconditional.length
                  ? `<div>
                      <div class="section-mini-label">默认归并工作室（客户端可勾选「独立列出」）</div>
                      <div class="chip-row">
                        ${g.unconditional
                          .map((r) => {
                            const hasNode = state.graph.studioByName.has(r.studio) || state.graph.resolveStudioNode(r.studio);
                            return hasNode
                              ? `<button type="button" class="chip chip-link chip-studio" data-jump-studio="${esc(hasNode.name)}">${esc(r.studio)}</button>`
                              : `<span class="chip">${esc(r.studio)}</span>`;
                          })
                          .join("")}
                      </div>
                    </div>`
                  : ""
              }

              ${
                g.conditional.length
                  ? `<div>
                      <div class="section-mini-label">后期收购（仅母公司发行时归并，保留早期独立归属）</div>
                      <div class="chip-row">
                        ${g.conditional
                          .map((r) => {
                            const hasNode = state.graph.studioByName.has(r.studio) || state.graph.resolveStudioNode(r.studio);
                            return hasNode
                              ? `<button type="button" class="chip chip-link chip-cond" data-jump-studio="${esc(hasNode.name)}">${esc(r.studio)}</button>`
                              : `<span class="chip chip-cond">${esc(r.studio)}</span>`;
                          })
                          .join("")}
                      </div>
                    </div>`
                  : ""
              }

              ${
                g.series.length
                  ? `<div>
                      <div class="section-mini-label">集团关联系列 / IP (${g.series.length})</div>
                      <div class="chip-row">
                        ${g.series
                          .slice(0, 8)
                          .map(
                            (sr) =>
                              `<button type="button" class="chip chip-link" data-jump-series="${esc(sr.name)}">${esc(splitDisplayName(sr.name).primary)}</button>`
                          )
                          .join("")}
                        ${g.series.length > 8 ? `<span class="chip chip-muted">+${g.series.length - 8}</span>` : ""}
                      </div>
                    </div>`
                  : ""
              }
            </article>`;
          })
          .join("")
      : `<div class="empty-hint">未找到匹配的母子公司归属记录</div>`;

    bindBrowseCardEvents(listEl);
    return;
  }

  if (state.browseSub === "overrides") {
    const entries = Object.entries(state.catalog.appid_overrides || {}).filter(([aid, ov]) => {
      if (!q) return true;
      return (
        aid.includes(q) ||
        String(ov.series || "").toLowerCase().includes(q) ||
        (ov.studios || []).some((s) => s.toLowerCase().includes(q)) ||
        String(ov.note || "").toLowerCase().includes(q)
      );
    });
    metaEl.textContent = `共 ${entries.length} 条单作 AppID 精准纠偏（优先级高于自动元数据与词典）`;
    listEl.innerHTML = entries.length
      ? entries
          .map(
            ([aid, ov]) => `
        <article class="entry-card">
          <div class="entry-head">
            <div class="entry-title">AppID #${esc(aid)}</div>
            <div class="entry-badges">
              <button type="button" class="badge badge-cyan" style="cursor:pointer" data-diag-appid="${esc(aid)}">诊断</button>
              <a href="https://store.steampowered.com/app/${esc(aid)}/" target="_blank" rel="noopener" class="badge badge-blue">Steam 商店</a>
            </div>
          </div>
          <div class="chip-row">
            ${ov.series ? `<button type="button" class="chip chip-link" data-jump-series="${esc(ov.series)}">系列：${esc(ov.series)}</button>` : ""}
            ${(ov.studios || []).map((s) => `<button type="button" class="chip chip-link chip-studio" data-jump-studio="${esc(s)}">厂商：${esc(s)}</button>`).join("")}
            ${ov.is_nsfw === false ? `<span class="badge badge-ok">强制全年龄</span>` : ""}
            ${ov.is_nsfw === true ? `<span class="badge badge-danger">标记 R18</span>` : ""}
            ${ov.non_game_kind ? `<span class="badge badge-muted">类型：${esc(ov.non_game_kind)}</span>` : ""}
          </div>
          ${ov.note ? `<div class="muted">${esc(ov.note)}</div>` : ""}
        </article>`
          )
          .join("")
      : `<div class="empty-hint">当前暂无 AppID 精准纠偏记录，遇到单作分类偏差欢迎点击上方「提交纠偏」补充。</div>`;

    bindBrowseCardEvents(listEl);
    return;
  }

  if (state.browseSub === "blocklists") {
    const fr = (state.catalog.franchise_blocklist || []).filter((x) => !q || x.toLowerCase().includes(q));
    const st = (state.catalog.stem_blacklist || []).filter((x) => !q || x.toLowerCase().includes(q));
    metaEl.textContent = `假系列黑名单 ${fr.length} 项 · 泛化词干黑名单 ${st.length} 项`;
    listEl.innerHTML = `
      <article class="entry-card">
        <div class="entry-head">
          <div class="entry-title">Steam 假系列 / 发行商主页黑名单</div>
          <span class="badge badge-warn">${fr.length} 项</span>
        </div>
        <p class="muted">拦截部分发行商把自家商店主页误填为 Steam Franchise 的噪声标签（如 <code>505 Games Official</code>），防止把完全无关的游戏混入同一个系列。</p>
        <div class="chip-row">${fr.map((x) => `<span class="chip">${esc(x)}</span>`).join("")}</div>
      </article>
      <article class="entry-card">
        <div class="entry-head">
          <div class="entry-title">泛化标题词干黑名单</div>
          <span class="badge badge-muted">${st.length} 项</span>
        </div>
        <p class="muted">拦截过于宽泛的英文/中文标题前缀词干（如 <code>hidden object</code>、<code>dark</code>），防止兜底标题聚类误把风马牛不相及的作品强行成组。</p>
        <div class="chip-row">${st.map((x) => `<span class="chip">${esc(x)}</span>`).join("")}</div>
      </article>`;
  }
}

function bindBrowseCardEvents(root) {
  root.querySelectorAll("[data-jump-studio]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openDetailDrawer("studio", btn.dataset.jumpStudio, true);
    });
  });
  root.querySelectorAll("[data-jump-series]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openDetailDrawer("series", btn.dataset.jumpSeries, true);
    });
  });
  root.querySelectorAll("[data-open-series]").forEach((card) => {
    card.addEventListener("click", () => openDetailDrawer("series", card.dataset.openSeries, true));
  });
  root.querySelectorAll("[data-open-studio]").forEach((card) => {
    card.addEventListener("click", () => openDetailDrawer("studio", card.dataset.openStudio, true));
  });
  root.querySelectorAll("[data-quick-series]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openEditSeriesForm(btn.dataset.quickSeries);
    });
  });
  root.querySelectorAll("[data-quick-studio]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openEditStudioForm(btn.dataset.quickStudio);
    });
  });
  root.querySelectorAll("[data-diag-appid]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      switchTab("logic");
      $("#diag-appid").value = btn.dataset.diagAppid;
      runDiagnostic(btn.dataset.diagAppid);
    });
  });
}

/* ==================== Slide-over Relationship Detail Drawer ==================== */

function openDetailDrawer(kind, name, resetStack = false) {
  if (!state.graph) return;
  if (resetStack) {
    state.drawerStack = [{ kind, name }];
  } else {
    state.drawerStack.push({ kind, name });
  }
  renderDetailDrawer();
  $("#drawer-backdrop").classList.remove("hidden");
  $("#detail-drawer").classList.remove("hidden");
  document.body.style.overflow = "hidden";
}

function closeDetailDrawer() {
  state.drawerStack = [];
  $("#drawer-backdrop").classList.add("hidden");
  $("#detail-drawer").classList.add("hidden");
  document.body.style.overflow = "";
}

function renderDetailDrawer() {
  const cur = state.drawerStack[state.drawerStack.length - 1];
  if (!cur) return;

  const backBtn = $("#drawer-back-btn");
  backBtn.classList.toggle("hidden", state.drawerStack.length <= 1);
  const body = $("#drawer-body");

  if (cur.kind === "series") {
    const s = state.graph.seriesByName.get(cur.name);
    if (!s) {
      closeDetailDrawer();
      return;
    }
    $("#drawer-kind-badge").textContent = state.lang === "en" ? "Franchise Details" : "系列 / IP 详情";
    $("#drawer-kind-badge").className = "badge badge-cyan";
    const { primary, secondary } = splitDisplayName(displayEntryName(s));
    const i18nBadges = s.i18n
      ? `<div class="chip-row" style="margin-top:6px;">
          <span class="chip chip-muted">简：${esc(s.i18n.zh_cn || s.name)}</span>
          <span class="chip chip-muted">繁：${esc(s.i18n.zh_tw || s.name)}</span>
          <span class="chip chip-muted">EN：${esc(s.i18n.en || s.name)}</span>
        </div>`
      : "";

    body.innerHTML = `
      <div>
        <h2 class="drawer-title" id="drawer-title">${esc(primary)}</h2>
        ${secondary ? `<div class="drawer-subtitle">${esc(secondary)}</div>` : ""}
        ${i18nBadges}
        <div class="chip-row" style="margin-top:10px;">
          <span class="badge badge-blue">ID: ${esc(s.id)}</span>
          ${s.priority_prefix ? `<span class="badge badge-cyan">${esc(t("badge_priority"))}</span>` : ""}
          ${s.strict_studio ? `<span class="badge badge-warn">${esc(t("badge_strict"))}</span>` : `<span class="badge badge-muted">${state.lang === "en" ? "Standard check" : "标准系列校验"}</span>`}
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">
          <span>${esc(t("drawer_rules_title"))}</span>
          <span>${esc(t("drawer_rules_count").replace("{n}", String(s._rules.displayItems.length)))}</span>
        </div>
        <div class="chip-row">
          ${s._rules.displayItems.map((item) => renderRuleChip(item)).join("") || `<span class="muted">${esc(t("drawer_rules_none"))}</span>`}
        </div>
        ${
          s.pattern
            ? `<details class="regex-details">
                <summary>${esc(t("drawer_rules_regex"))}</summary>
                ${renderRegexHtml(s.pattern)}
              </details>`
            : ""
        }
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">
          <span>关联厂商 / 厂牌（点击可跳转）</span>
          <span>${s._linkedStudios.length} 家</span>
        </div>
        <div class="chip-row">
          ${
            s._linkedStudios.length
              ? s._linkedStudios
                  .map(
                    (st) =>
                      `<button type="button" class="chip chip-link chip-studio" data-drawer-studio="${esc(st.name)}">${esc(st.name)}</button>`
                  )
                  .join("")
              : `<span class="muted">未限定到特定规范厂牌</span>`
          }
        </div>
        ${
          s._rawOnlyStudios.length
            ? `<div style="margin-top:4px;">
                <div class="section-mini-label">附加开发/发行关键词（用于交叉校验防误收）</div>
                <div class="chip-row">${s._rawOnlyStudios.map((r) => `<span class="chip chip-muted">${esc(r)}</span>`).join("")}</div>
              </div>`
            : ""
        }
      </div>

      ${
        s._overrides.length
          ? `<div class="drawer-section">
              <div class="drawer-section-title"><span>指向本系列的 AppID 纠偏</span><span>${s._overrides.length} 条</span></div>
              <div class="chip-row">
                ${s._overrides.map((ov) => `<span class="chip">#${esc(ov.app_id)} ${ov.note ? `· ${esc(ov.note)}` : ""}</span>`).join("")}
              </div>
            </div>`
          : ""
      }

      <div class="form-actions">
        <button type="button" class="btn btn-primary btn-sm" id="drawer-edit-btn">补充别名 / 提交纠错</button>
      </div>
    `;

    body.querySelectorAll("[data-drawer-studio]").forEach((btn) => {
      btn.addEventListener("click", () => openDetailDrawer("studio", btn.dataset.drawerStudio, false));
    });
    $("#drawer-edit-btn").addEventListener("click", () => {
      closeDetailDrawer();
      openEditSeriesForm(s.name);
    });
    return;
  }

  if (cur.kind === "studio") {
    const st = state.graph.studioByName.get(cur.name) || state.graph.resolveStudioNode(cur.name);
    if (!st) {
      closeDetailDrawer();
      return;
    }
    $("#drawer-kind-badge").textContent = state.lang === "en" ? "Studio Details" : "厂商 / 厂牌详情";
    $("#drawer-kind-badge").className = "badge badge-indigo";
    const { primary, secondary } = splitDisplayName(displayEntryName(st));
    const catLabel = {
      aaa: t("cat_aaa"),
      indie: t("cat_indie"),
      niche: t("cat_niche"),
      vn: t("cat_vn"),
      port: t("cat_port"),
      studio: t("cat_aaa"),
    };
    const allSeries = [...st._directSeries, ...st._inheritedSeries];
    const i18nBadges = st.i18n
      ? `<div class="chip-row" style="margin-top:6px;">
          <span class="chip chip-muted">简：${esc(st.i18n.zh_cn || st.name)}</span>
          <span class="chip chip-muted">繁：${esc(st.i18n.zh_tw || st.name)}</span>
          <span class="chip chip-muted">EN：${esc(st.i18n.en || st.name)}</span>
        </div>`
      : "";

    body.innerHTML = `
      <div>
        <h2 class="drawer-title" id="drawer-title">${esc(primary)}</h2>
        ${secondary ? `<div class="drawer-subtitle">${esc(secondary)}</div>` : ""}
        ${i18nBadges}
        <div class="chip-row" style="margin-top:10px;">
          <span class="badge badge-indigo">${esc(catLabel[st.category] || "厂牌")}</span>
          <span class="badge ${st.curated ? "badge-ok" : "badge-muted"}">${st.curated ? "精选模式默认展示" : "精选模式默认隐藏"}</span>
          ${
            st._parentRule
              ? `<button type="button" class="chip chip-link chip-studio" data-drawer-studio="${esc(st._parentRule.parent)}">母公司：${esc(st._parentRule.parent)}</button>`
              : ""
          }
        </div>
      </div>

      ${
        st._subsidiaries.length
          ? `<div class="drawer-section">
              <div class="drawer-section-title">
                <span>旗下工作室（母子公司族谱）</span>
                <span>${st._subsidiaries.length} 家</span>
              </div>
              <div class="chip-row">
                ${st._subsidiaries
                  .map((r) => {
                    const child = state.graph.resolveStudioNode(r.studio);
                    const cls = r.require_publisher_match ? "chip-cond" : "chip-studio";
                    const tip = r.require_publisher_match ? "（仅母公司发行时归并）" : "";
                    return child
                      ? `<button type="button" class="chip chip-link ${cls}" data-drawer-studio="${esc(child.name)}" title="${esc(tip)}">${esc(r.studio)}${r.require_publisher_match ? " *" : ""}</button>`
                      : `<span class="chip ${r.require_publisher_match ? "chip-cond" : ""}" title="${esc(tip)}">${esc(r.studio)}${r.require_publisher_match ? " *" : ""}</span>`;
                  })
                  .join("")}
              </div>
              <div class="muted" style="font-size:11.5px;">带 * 虚线标签表示后期收购工作室，仅在由母公司发行时归并。</div>
            </div>`
          : ""
      }

      <div class="drawer-section">
        <div class="drawer-section-title">
          <span>关联系列 / IP（点击可跳转）</span>
          <span>${allSeries.length} 个</span>
        </div>
        <div class="chip-row">
          ${
            allSeries.length
              ? allSeries
                  .map(
                    (sr) =>
                      `<button type="button" class="chip chip-link" data-drawer-series="${esc(sr.name)}">${esc(sr.name)}</button>`
                  )
                  .join("")
              : `<span class="muted">暂无直接绑定的权威系列（该厂牌下所有游戏仍会归入 [厂商] 分类）</span>`
          }
        </div>
      </div>

      <div class="drawer-section">
        <div class="drawer-section-title">
          <span>Steam 原名 / 识别规则</span>
          <span>${esc(t("drawer_rules_count").replace("{n}", String(st._rules.displayItems.length)))}</span>
        </div>
        <div class="chip-row">
          ${st._rules.displayItems.map((item) => renderRuleChip(item)).join("")}
        </div>
        ${
          st.pattern
            ? `<details class="regex-details">
                <summary>${esc(t("drawer_rules_regex"))}</summary>
                ${renderRegexHtml(st.pattern)}
              </details>`
            : ""
        }
      </div>

      <div class="form-actions">
        <button type="button" class="btn btn-primary btn-sm" id="drawer-edit-btn">补充厂商别名</button>
      </div>
    `;

    body.querySelectorAll("[data-drawer-studio]").forEach((btn) => {
      btn.addEventListener("click", () => openDetailDrawer("studio", btn.dataset.drawerStudio, false));
    });
    body.querySelectorAll("[data-drawer-series]").forEach((btn) => {
      btn.addEventListener("click", () => openDetailDrawer("series", btn.dataset.drawerSeries, false));
    });
    $("#drawer-edit-btn").addEventListener("click", () => {
      closeDetailDrawer();
      openEditStudioForm(st.name);
    });
  }
}

/* ==================== Client Classification Simulator ==================== */

function simulateClientClassification(data) {
  const cat = state.catalog;
  const g = state.graph;
  if (!cat || !g) return null;

  const appidStr = String(data.app_id);
  const st = data.steam;
  const wd = data.wikidata?.data || null;
  const vn = data.vndb?.data || null;

  const titles = [st?.english_name, st?.name, vn?.title, vn?.alttitle].filter(Boolean);
  const creatorsRaw = [
    ...(st?.developers || []),
    ...(st?.publishers || []),
    ...(vn?.developers || []),
  ];
  const creatorsLow = creatorsRaw.map((x) => x.toLowerCase());

  // 1. Series simulation
  let seriesResult = null;
  let seriesStage = "未命中系列规则（若库中同词干 ≥ 2 作将走阶段 ⑥ 标题词干聚类）";
  let seriesSuppressedNote = "";
  let seriesHit = null;

  const ov = (cat.appid_overrides || {})[appidStr];
  if (ov?.series) {
    seriesResult = ov.series;
    seriesStage = "阶段 ① AppID 精准纠偏（最高优先级）";
  }

  // Stage 2: priority_prefix
  if (!seriesResult) {
    for (const sr of g.seriesNodes) {
      if (!sr.priority_prefix) continue;
      const prefixes = (sr.aliases || []).filter(Boolean);
      for (const title of titles) {
        const hit = prefixes.some((al) => {
          const re = /^[\x00-\x7F]+$/.test(al)
            ? compileCatalogRegex(`(?i)^${escapeRegexLiteral(al)}(?:[®™©]|\\b)`)
            : compileCatalogRegex(`(?i)^${escapeRegexLiteral(al)}`);
          return Boolean(re) && re.test(title.trim());
        });
        if (hit) {
          seriesResult = sr.name;
          seriesStage = "阶段 ② 联名优先前缀命中";
          if (wd?.series?.length) {
            seriesSuppressedNote = `已自动压制外部元数据标签：${wd.series.join(" / ")}`;
          }
          break;
        }
      }
      if (seriesResult) break;
    }
  }

  // Identify which alias / pattern branch of `sr` matched `text` (mirrors the client's combined pattern).
  const describeSeriesHit = (sr, text) => {
    for (const a of sr.aliases || []) {
      const s = String(a || "").trim();
      if (!s) continue;
      const re = compileCatalogRegex(
        /^[\x00-\x7F]+$/.test(s) ? `(?i)\\b${escapeRegexLiteral(s)}\\b` : `(?i)${escapeRegexLiteral(s)}`
      );
      if (re && re.test(text)) return { kind: "alias", term: s };
    }
    const body = String(sr.pattern || "").trim().replace(/^\(\?i\)/, "");
    for (const b of splitTopLevelBranches(body)) {
      const re = compileCatalogRegex(`(?i)${b}`);
      if (!re || !re.test(text)) continue;
      const item = decomposeEntryRules(`(?i)${b}`, [], sr).displayItems[0];
      return { kind: "rule", term: item?.term || readablePreviewFromRaw(b), raw: b };
    }
    return null;
  };

  const matchKnownSeries = (text, fromStructured) => {
    for (const sr of g.seriesNodes) {
      const hitRegex = sr._re && sr._re.test(text);
      if (!hitRegex) continue;
      if (!fromStructured && sr.strict_studio && sr.studios?.length) {
        const okStudio = sr.studios.some((kw) =>
          creatorsLow.some((c) => c.includes(kw.toLowerCase()))
        );
        if (!okStudio) continue;
      }
      return { name: sr.name, hit: describeSeriesHit(sr, text) };
    }
    return null;
  };

  // Stage 3: Wikidata
  if (!seriesResult) {
    const extSeries = [...(wd?.series || [])];
    const blockSet = new Set((cat.franchise_blocklist || []).map((x) => x.toLowerCase()));
    for (const cand of extSeries) {
      if (blockSet.has(cand.toLowerCase())) continue;
      const mapped = matchKnownSeries(cand, true);
      seriesResult = mapped ? mapped.name : cand;
      if (mapped) seriesHit = mapped.hit;
      seriesStage = mapped
        ? "阶段 ③ Wikidata 权威系列 → 映射为双语规范名"
        : "阶段 ③ Wikidata 权威系列";
      break;
    }
  }

  // Stage 4: Series dictionary + studio cross-check
  if (!seriesResult) {
    for (const title of titles) {
      const hit = matchKnownSeries(title, false);
      if (hit) {
        seriesResult = hit.name;
        seriesHit = hit.hit;
        seriesStage = "阶段 ④ 社区系列词典 + 厂商交叉校验命中";
        break;
      }
    }
  }

  // 2. Studios simulation
  const pubNorms = (st?.publishers || []).map((p) => g.resolveStudioNode(p)?.name || p);
  const studioTrace = [];
  const finalStudios = new Set();

  for (const raw of [...(st?.developers || []), ...(st?.publishers || [])]) {
    const matched = g.resolveStudioNode(raw);
    if (!matched) {
      studioTrace.push({ raw, canonical: raw, curated: false, mergedTo: null });
      continue;
    }
    let mergedTo = null;
    if (matched._parentRule) {
      if (!matched._parentRule.require_publisher_match) {
        mergedTo = matched._parentRule.parent;
      } else if (pubNorms.includes(matched._parentRule.parent)) {
        mergedTo = matched._parentRule.parent;
      }
    }
    const effective = mergedTo || matched.name;
    if (matched.curated) finalStudios.add(effective);
    studioTrace.push({
      raw,
      canonical: matched.name,
      curated: matched.curated,
      category: matched.category,
      mergedTo,
    });
  }

  // 3. R18 / All-ages simulation (matches src/categorizer.rs detect_nsfw_reason)
  let nsfwLabel = "全年龄 / 常规分级（不隔离）";
  let nsfwTone = "ok";
  let nsfwReason = "Steam 商店无成人色情描述符（Descriptor 3）";
  if (ov?.is_nsfw === false) {
    nsfwLabel = "全年龄（AppID 纠偏锁定）";
    nsfwReason = "命中 appid_overrides.is_nsfw = false";
  } else if (ov?.is_nsfw === true) {
    nsfwLabel = "R18 / 成人内容（AppID 纠偏）";
    nsfwTone = "warn";
    nsfwReason = "命中 appid_overrides.is_nsfw = true";
  } else if (st?.has_adult_only_descriptor) {
    nsfwLabel = "R18 / 成人内容";
    nsfwTone = "warn";
    nsfwReason = "Steam 商店含官方成人色情描述符（Descriptor 3）";
  } else if (wd?.has_eroge && st?.has_sexual_descriptor) {
    nsfwLabel = "R18 / 成人内容";
    nsfwTone = "warn";
    nsfwReason = `Steam 含性内容描述符 (${st.content_descriptor_ids.join(", ")}) 且 Wikidata 标有 eroge`;
  } else if (wd?.has_eroge && st) {
    nsfwLabel = "全年龄（已保护，不隔离）";
    nsfwTone = "ok";
    nsfwReason = "Wikidata 标有 eroge，但 Steam 商店版无性内容描述符，按新版策略不强行隔离";
  } else if (st?.has_sexual_descriptor) {
    nsfwLabel = "常规分级（默认不隔离）";
    nsfwTone = "ok";
    nsfwReason = `含常规裸露/性内容描述符 (${st.content_descriptor_ids.join(", ")})，仅在同时具备高权重 R18 核心标签时才隔离`;
  }

  return {
    seriesResult,
    seriesStage,
    seriesHit,
    seriesSuppressedNote,
    finalStudios: Array.from(finalStudios),
    studioTrace,
    nsfwLabel,
    nsfwTone,
    nsfwReason,
  };
}

function renderSourceBadge(status) {
  if (status === "ok") return `<span class="badge badge-ok">命中</span>`;
  if (status === "blocked") return `<span class="badge badge-warn">防护跳过</span>`;
  if (status === "not_found") return `<span class="badge badge-muted">未收录</span>`;
  if (status === "timeout") return `<span class="badge badge-warn">超时</span>`;
  return `<span class="badge badge-muted">跳过</span>`;
}

async function runDiagnostic(appidInput) {
  const appid = String(appidInput ?? $("#diag-appid").value).trim();
  if (!/^\d+$/.test(appid)) {
    showToast("请输入纯数字 Steam AppID", true);
    return;
  }
  const out = $("#diag-output");
  out.classList.remove("hidden");
  out.innerHTML = `<div class="muted">正在并行查询 Steam 商店、Wikidata 与 VNDB，并模拟客户端规则...</div>`;

  try {
    const res = await fetch(`/api/lookup?appid=${encodeURIComponent(appid)}`);
    const data = await res.json();
    if (!res.ok) {
      out.innerHTML = `<div class="muted">${esc(data.error || "查询失败")}</div>`;
      return;
    }

    const sim = simulateClientClassification(data);
    const st = data.steam;
    const wd = data.wikidata;
    const vn = data.vndb;

    out.innerHTML = `
      <div class="diag-banner">
        ${safeHttpUrl(st?.header_image) ? `<img class="diag-cover" src="${esc(safeHttpUrl(st.header_image))}" alt="" />` : ""}
        <div style="flex:1;min-width:220px;">
          <div class="diag-title">${esc(st?.name || vn?.data?.title || `AppID #${appid}`)}</div>
          ${st?.english_name && st.english_name !== st.name ? `<div class="diag-en-title">${esc(st.english_name)}</div>` : ""}
          <div class="chip-row" style="margin-top:8px;">
            <span class="badge badge-blue">AppID #${esc(appid)}</span>
            ${st?.release_date ? `<span class="badge badge-muted">${esc(st.release_date)}</span>` : ""}
            <a href="https://store.steampowered.com/app/${esc(appid)}/" target="_blank" rel="noopener" class="badge badge-cyan">Steam 商店 ↗</a>
            ${safeHttpUrl(data.pcgamingwiki_url) ? `<a href="${esc(safeHttpUrl(data.pcgamingwiki_url))}" target="_blank" rel="noopener" class="badge badge-indigo">PCGamingWiki ↗</a>` : ""}
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" id="diag-to-override">觉得不对？一键提交纠偏</button>
      </div>

      ${
        sim
          ? `<div class="diag-verdict-grid">
              <div class="verdict-card ${sim.seriesResult ? "verdict-hit" : ""}">
                <div class="verdict-label">模拟 [系列 / IP] 归类</div>
                <div class="verdict-value">${esc(sim.seriesResult || "暂不归入已知系列")}</div>
                <div class="verdict-reason">${esc(sim.seriesStage)}${sim.seriesSuppressedNote ? `<br/>${esc(sim.seriesSuppressedNote)}` : ""}</div>
                ${
                  sim.seriesHit
                    ? `<div class="verdict-hit-rule"><span class="mode-tag">${esc(t(sim.seriesHit.kind === "alias" ? "regex_alias_prefix" : "diag_hit_rule"))}</span>${esc(sim.seriesHit.term)}</div>`
                    : ""
                }
              </div>
              <div class="verdict-card ${sim.finalStudios.length ? "verdict-hit" : ""}">
                <div class="verdict-label">模拟 [厂商]（精选模式）</div>
                <div class="verdict-value">${esc(sim.finalStudios.join(" · ") || "未命中精选厂牌")}</div>
                <div class="verdict-reason">
                  ${
                    sim.studioTrace.length
                      ? sim.studioTrace
                          .slice(0, 3)
                          .map((tr) =>
                            tr.mergedTo
                              ? `${esc(tr.raw)} → ${esc(tr.canonical)} → ${esc(tr.mergedTo)}（默认归并）`
                              : tr.curated
                              ? `${esc(tr.raw)} → ${esc(tr.canonical)}`
                              : `${esc(tr.raw)}（非精选）`
                          )
                          .join("<br/>")
                      : "无厂商信息"
                  }
                </div>
              </div>
              <div class="verdict-card ${sim.nsfwTone === "warn" ? "verdict-warn" : ""}">
                <div class="verdict-label">R18 / 全年龄判定</div>
                <div class="verdict-value">${esc(sim.nsfwLabel)}</div>
                <div class="verdict-reason">${esc(sim.nsfwReason)}</div>
              </div>
            </div>`
          : ""
      }

      <div class="sources-grid">
        <div class="source-card">
          <div class="source-head">
            <span class="source-name">Steam Store API</span>
            ${renderSourceBadge(st ? "ok" : "not_found")}
          </div>
          ${
            st
              ? `<div><strong>开发商：</strong>${esc((st.developers || []).join(" / ") || "-")}</div>
                 <div><strong>发行商：</strong>${esc((st.publishers || []).join(" / ") || "-")}</div>
                 <div><strong>题材：</strong>${esc((st.genres || []).join(" / ") || "-")}</div>
                 <div><strong>内容描述符 ID：</strong>${esc((st.content_descriptor_ids || []).join(", ") || "无")}</div>`
              : `<div class="muted">未查询到公开商店数据（可能已下架或锁区）</div>`
          }
        </div>

        <div class="source-card">
          <div class="source-head">
            <span class="source-name">Wikidata（SPARQL）</span>
            ${renderSourceBadge(wd?.status)}
          </div>
          ${
            wd?.data
              ? `<div><strong>词条：</strong><a href="${esc(safeHttpUrl(wd.data.url))}" target="_blank" rel="noopener">${esc(wd.data.qid)} ↗</a></div>
                 <div><strong>官方系列 / IP：</strong>${esc((wd.data.series || []).join(" / ") || "未标注")}</div>
                 <div><strong>题材：</strong>${esc((wd.data.genres || []).slice(0, 6).join(" / ") || "-")}</div>
                 ${wd.data.has_eroge ? `<div class="badge badge-warn" style="width:fit-content;">含 eroge 标注（全年龄商店版将自动保护）</div>` : ""}`
              : `<div class="muted">Wikidata 暂未关联此 Steam AppID（P1733）</div>`
          }
        </div>

        <div class="source-card">
          <div class="source-head">
            <span class="source-name">VNDB（视觉小说数据库）</span>
            ${renderSourceBadge(vn?.status)}
          </div>
          ${
            vn?.data
              ? `<div><strong>条目：</strong><a href="${esc(safeHttpUrl(vn.data.url))}" target="_blank" rel="noopener">${esc(vn.data.vn_id)} · ${esc(vn.data.title)} ↗</a></div>
                 <div><strong>原名：</strong>${esc(vn.data.alttitle || "-")}</div>
                 <div><strong>社团 / 制作商：</strong>${esc((vn.data.developers || []).join(" / ") || "-")} ${vn.data.minage != null ? `· 分级 ${vn.data.minage}+` : ""}</div>`
              : `<div class="muted">非视觉小说或 VNDB 尚未关联此 Steam 链接</div>`
          }
        </div>
      </div>
    `;

    $("#diag-to-override").addEventListener("click", () => {
      state.prefill = {
        kind: "override",
        app_id: appid,
        game_name: st?.name || vn?.data?.title || "",
      };
      setSubmitKind("override");
      switchTab("submit");
    });
  } catch (e) {
    out.innerHTML = `<div class="muted">诊断查询失败：${esc(e.message)}</div>`;
  }
}

/* ==================== Submit Form & Sidebar Lookup ==================== */

function buildSeriesPrefill(name) {
  const s = state.graph?.seriesByName.get(name);
  if (!s) return { kind: "series", name };
  return {
    kind: "series",
    is_existing: true,
    existing_id: s.id,
    name: s.name,
    name_zh_tw: s.i18n?.zh_tw || "",
    name_en: s.i18n?.en || "",
    studios: (s.studios || []).join(", "),
    strict_studio: Boolean(s.strict_studio),
    priority_prefix: Boolean(s.priority_prefix),
    editable_rows: s._rules.editableRows.length ? s._rules.editableRows : [{ mode: "contains", terms: "" }],
    raw_branches: s._rules.rawBranches || [],
  };
}

function buildStudioPrefill(name) {
  const st = state.graph?.studioByName.get(name) || state.graph?.resolveStudioNode(name);
  if (!st) return { kind: "studios", name };
  const rawCat = st.category === "studio" ? "aaa" : st.category || "indie";
  return {
    kind: "studios",
    is_existing: true,
    existing_id: st.id,
    name: st.name,
    name_zh_tw: st.i18n?.zh_tw || "",
    name_en: st.i18n?.en || "",
    category: rawCat,
    curated: st.curated !== false,
    editable_rows: st._rules.editableRows.length ? st._rules.editableRows : [{ mode: "contains", terms: "" }],
    raw_branches: st._rules.rawBranches || [],
  };
}

function createRawKeepMarkup(rawBranches) {
  if (!Array.isArray(rawBranches) || rawBranches.length === 0) return "";
  return `
    <div class="raw-keep-box">
      <div class="section-mini-label" style="margin:0;color:#93c5fd;">原有内置复合规则（默认保留，取消勾选可删除）</div>
      ${rawBranches
        .map(
          (r) => `
        <label class="raw-keep-item">
          <input type="checkbox" class="raw-keep-chk" value="${esc(r.raw)}" checked />
          <span>${esc(r.label)}</span>
          <code title="${esc(r.raw)}">${esc(r.raw)}</code>
        </label>`
        )
        .join("")}
    </div>`;
}

function collectKeptRawPatterns() {
  const out = [];
  $$(".raw-keep-chk:checked").forEach((el) => {
    if (el.value) out.push(el.value);
  });
  return out;
}

function createRuleBuilderMarkup(allowSeq, placeholder) {
  return `
    <div class="rule-builder" id="rule-builder" data-allow-seq="${allowSeq ? "1" : "0"}" data-placeholder="${esc(placeholder)}">
      <div id="rule-rows" class="rule-builder"></div>
      <div class="rule-builder-foot">
        <button type="button" id="add-rule-row-btn" class="btn btn-secondary btn-sm">+ 添加一条匹配规则</button>
        <span class="muted" style="font-size:11.5px;">输入关键词后按回车、逗号或点「+ 或 / + 且」即可添加分支，零手写正则</span>
      </div>
      <div id="rule-preview" class="rule-preview-box hidden"></div>
    </div>`;
}

function normalizeRuleRowObj(r) {
  if (!r || typeof r !== "object") return { mode: "contains", terms: [] };
  const mode = r.mode || "contains";
  const toArr = (v) =>
    Array.isArray(v)
      ? v.map((x) => String(x || "").trim()).filter(Boolean)
      : String(v || "")
          .split(/[\n,，、]+/)
          .map((x) => x.trim())
          .filter(Boolean);
  if (mode === "stem_or") {
    return {
      mode: "stem_or",
      anchor_start: Boolean(r.anchor_start),
      allow_bare: Boolean(r.allow_bare),
      stem: String(r.stem || "").trim(),
      options: toArr(r.options),
    };
  }
  if (mode === "or_suffix") {
    return {
      mode: "or_suffix",
      anchor_start: Boolean(r.anchor_start),
      options: toArr(r.options),
      suffix: String(r.suffix || "").trim(),
    };
  }
  if (mode === "all_contains") {
    return { mode: "all_contains", terms: toArr(r.terms) };
  }
  return { mode, terms: toArr(r.terms) };
}

function initRuleBuilder(initialRows = [{ mode: "contains", terms: [] }]) {
  const builder = $("#rule-builder");
  if (!builder) return;
  const rowsBox = $("#rule-rows");
  const previewBox = $("#rule-preview");
  const allowSeq = builder.dataset.allowSeq === "1";
  const defaultPlaceholder = builder.dataset.placeholder || "输入词条后回车或点「+ 或」";

  let rowModels = (Array.isArray(initialRows) && initialRows.length ? initialRows : [{ mode: "contains", terms: [] }]).map(
    normalizeRuleRowObj
  );

  // Store accessor on builder DOM element so collectRuleRows() always reads live state
  builder._getRows = () => rowModels;

  function renderTokenEditor(container, items, joinType, placeholder, allowSpecialTokens, onChange) {
    container.innerHTML = "";
    const editor = document.createElement("div");
    editor.className = "token-editor";

    const joinLabel = joinType === "and" ? "且" : "或";
    const joinCls = joinType === "and" ? "token-join-and" : "token-join-or";

    function redraw() {
      editor.innerHTML = "";
      items.forEach((tok, idx) => {
        if (idx > 0) {
          const j = document.createElement("span");
          j.className = `token-join ${joinCls}`;
          j.textContent = joinLabel;
          editor.appendChild(j);
        }
        const pill = document.createElement("span");
        const isSpec = SPECIAL_TOKENS.has(tok);
        pill.className = `token-pill ${isSpec ? "token-special" : ""}`;
        pill.innerHTML = `<span>${esc(labelRuleToken(tok))}</span>`;
        const del = document.createElement("button");
        del.type = "button";
        del.className = "token-pill-del";
        del.textContent = "×";
        del.title = "移除";
        del.addEventListener("click", (e) => {
          e.stopPropagation();
          items.splice(idx, 1);
          redraw();
          onChange();
        });
        pill.appendChild(del);
        editor.appendChild(pill);
      });

      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "token-inline-input";
      inp.placeholder = items.length ? `继续输入并按回车插入「${joinLabel}」...` : placeholder;

      const commitInput = () => {
        const raw = inp.value.trim();
        if (!raw) return false;
        const parts = raw
          .split(/[\n,，、|｜]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        let added = false;
        for (const p of parts) {
          if (!items.some((x) => x.toLowerCase() === p.toLowerCase())) {
            items.push(p);
            added = true;
          }
        }
        inp.value = "";
        if (added) {
          redraw();
          onChange();
        }
        return added;
      };

      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === "," || e.key === "，" || e.key === "|") {
          e.preventDefault();
          commitInput();
          editor.querySelector(".token-inline-input")?.focus();
        } else if (e.key === "Backspace" && !inp.value && items.length > 0) {
          items.pop();
          redraw();
          onChange();
          editor.querySelector(".token-inline-input")?.focus();
        }
      });
      inp.addEventListener("blur", () => commitInput());
      editor.appendChild(inp);
      editor._commit = commitInput;
    }

    editor.addEventListener("click", () => {
      editor.querySelector(".token-inline-input")?.focus();
    });
    redraw();
    container.appendChild(editor);

    // Quick toolbar for "+ 或" / "+ 且" and safe preset tokens
    const tb = document.createElement("div");
    tb.className = "token-toolbar";

    const addOpBtn = document.createElement("button");
    addOpBtn.type = "button";
    addOpBtn.className = "token-quick-btn btn-op";
    addOpBtn.textContent = `+ ${joinLabel}`;
    addOpBtn.addEventListener("click", () => {
      if (editor._commit) editor._commit();
      editor.querySelector(".token-inline-input")?.focus();
    });
    tb.appendChild(addOpBtn);

    if (allowSpecialTokens) {
      const presets = ["__YEAR4__", "__CODE__", "__NUM__", "__WORD__", "__COLON__"].map((code) => [
        code,
        `+ ${t(SPECIAL_TOKEN_KEYS[code])}`,
      ]);
      for (const [code, label] of presets) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "token-quick-btn";
        b.textContent = label;
        b.addEventListener("click", () => {
          if (editor._commit) editor._commit();
          if (!items.includes(code)) {
            items.push(code);
            redraw();
            onChange();
          }
        });
        tb.appendChild(b);
      }
    }
    container.appendChild(tb);
  }

  function updatePreview() {
    const rows = collectRuleRows();
    const pills = [];
    for (const r of rows) {
      if (r.mode === "stem_or" && r.stem && (r.options.length || r.allow_bare)) {
        const opts = r.options.map(labelRuleToken).join(" 或 ");
        const bareTxt = r.allow_bare ? `（或单独匹配「${r.stem}」本身）` : "";
        pills.push(`${r.anchor_start ? "开头" : ""}「${r.stem}」${opts ? ` + (${opts})` : ""}${bareTxt}`);
      } else if (r.mode === "or_suffix" && r.suffix && r.options.length) {
        pills.push(`(${r.options.join(" 或 ")}) +「${r.suffix}」`);
      } else if (r.mode === "all_contains" && r.terms.length >= 2) {
        pills.push(`同时包含：${r.terms.join(" 且 ")}`);
      } else if (Array.isArray(r.terms) && r.terms.length) {
        const lbl =
          r.mode === "prefix"
            ? "开头"
            : r.mode === "prefix_seq"
            ? "开头+序号"
            : r.mode === "exact"
            ? "精确"
            : "包含";
        pills.push(`${lbl}：${r.terms.join(" 或 ")}`);
      }
    }
    if (!pills.length) {
      previewBox.classList.add("hidden");
      previewBox.innerHTML = "";
      return;
    }
    previewBox.classList.remove("hidden");
    previewBox.innerHTML = `
      <div><strong>本次提交将生效的匹配逻辑（预览）：</strong></div>
      <div class="chip-row">
        ${pills.map((p) => `<span class="chip">${esc(p)}</span>`).join("")}
      </div>`;
  }

  function renderAllRows() {
    rowsBox.innerHTML = "";
    rowModels.forEach((model, idx) => {
      const card = document.createElement("div");
      card.className = "rule-card";

      const head = document.createElement("div");
      head.className = "rule-card-head";
      const headLeft = document.createElement("div");
      headLeft.className = "rule-card-head-left";

      const sel = document.createElement("select");
      sel.className = "select rule-mode";
      sel.setAttribute("aria-label", "匹配模式");
      const modeOptions = [
        ["contains", "包含匹配（默认 · 词间为「或」）"],
        ["prefix", "标题开头匹配（词间为「或」）"],
        ...(allowSeq ? [["prefix_seq", "标题开头 + 序号/冒号"]] : []),
        ["exact", "精确全名匹配"],
        ...(allowSeq ? [["stem_or", "主词 + 「或」后缀白名单"]] : []),
        ...(allowSeq ? [["or_suffix", "「或」前缀白名单 + 固定后缀"]] : []),
        ["all_contains", "同时包含多个词（且）"],
      ];
      sel.innerHTML = modeOptions
        .map(([val, text]) => `<option value="${val}" ${model.mode === val ? "selected" : ""}>${esc(text)}</option>`)
        .join("");

      sel.addEventListener("change", () => {
        const nextMode = sel.value;
        const prevTokens = model.terms || model.options || [];
        if (nextMode === "stem_or") {
          rowModels[idx] = {
            mode: "stem_or",
            anchor_start: Boolean(model.anchor_start),
            allow_bare: Boolean(model.allow_bare),
            stem: model.stem || prevTokens[0] || "",
            options: model.options || prevTokens.slice(1),
          };
        } else if (nextMode === "or_suffix") {
          rowModels[idx] = {
            mode: "or_suffix",
            anchor_start: Boolean(model.anchor_start),
            options: model.options || prevTokens,
            suffix: model.suffix || "",
          };
        } else if (nextMode === "all_contains") {
          rowModels[idx] = { mode: "all_contains", terms: prevTokens };
        } else {
          rowModels[idx] = { mode: nextMode, terms: prevTokens };
        }
        renderAllRows();
        updatePreview();
      });
      headLeft.appendChild(sel);

      if (model.mode === "stem_or" || model.mode === "or_suffix") {
        const anch = document.createElement("label");
        anch.className = "rule-anchor-lbl";
        anch.innerHTML = `<input type="checkbox" ${model.anchor_start ? "checked" : ""} /><span>仅限标题开头</span>`;
        anch.querySelector("input").addEventListener("change", (e) => {
          model.anchor_start = e.target.checked;
          updatePreview();
        });
        headLeft.appendChild(anch);
      }
      if (model.mode === "stem_or") {
        const bare = document.createElement("label");
        bare.className = "rule-anchor-lbl";
        bare.title = "勾选后，无任何后缀的主词本身（如初代 Portal、DOOM、辐射）也会命中";
        bare.innerHTML = `<input type="checkbox" ${model.allow_bare ? "checked" : ""} /><span>允许无后缀（单独匹配主词本身）</span>`;
        bare.querySelector("input").addEventListener("change", (e) => {
          model.allow_bare = e.target.checked;
          updatePreview();
        });
        headLeft.appendChild(bare);
      }

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "rule-remove-btn";
      delBtn.title = "删除整条规则";
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        if (rowModels.length > 1) {
          rowModels.splice(idx, 1);
        } else {
          rowModels[0] = { mode: "contains", terms: [] };
        }
        renderAllRows();
        updatePreview();
      });

      head.appendChild(headLeft);
      head.appendChild(delBtn);
      card.appendChild(head);

      // Body depending on rule mode
      if (model.mode === "stem_or") {
        const line = document.createElement("div");
        line.className = "rule-compose-line";

        const colStem = document.createElement("div");
        colStem.className = "rule-part-col";
        colStem.innerHTML = `<span class="rule-part-lbl">主词（如 Tales of / 东方 / 纪元）</span>`;
        const stemInp = document.createElement("input");
        stemInp.type = "text";
        stemInp.className = "input";
        stemInp.value = model.stem || "";
        stemInp.placeholder = "例如：Tales of";
        stemInp.addEventListener("input", () => {
          model.stem = stemInp.value.trim();
          updatePreview();
        });
        colStem.appendChild(stemInp);

        const plus = document.createElement("div");
        plus.className = "rule-plus-badge";
        plus.textContent = "+";

        const colOpts = document.createElement("div");
        colOpts.className = "rule-part-col grow";
        colOpts.innerHTML = `<span class="rule-part-lbl">紧跟以下任一后缀（或）</span>`;
        const optWrap = document.createElement("div");
        optWrap.className = "rule-builder";
        renderTokenEditor(optWrap, model.options, "or", "输入副标题后按回车，如 arise, berseria...", true, updatePreview);
        colOpts.appendChild(optWrap);

        line.appendChild(colStem);
        line.appendChild(plus);
        line.appendChild(colOpts);
        card.appendChild(line);
      } else if (model.mode === "or_suffix") {
        const line = document.createElement("div");
        line.className = "rule-compose-line";

        const colOpts = document.createElement("div");
        colOpts.className = "rule-part-col grow";
        colOpts.innerHTML = `<span class="rule-part-lbl">以下任一前缀（或）</span>`;
        const optWrap = document.createElement("div");
        optWrap.className = "rule-builder";
        renderTokenEditor(optWrap, model.options, "or", "如 空, 零, 碧, 闪...", false, updatePreview);
        colOpts.appendChild(optWrap);

        const plus = document.createElement("div");
        plus.className = "rule-plus-badge";
        plus.textContent = "+";

        const colSuf = document.createElement("div");
        colSuf.className = "rule-part-col";
        colSuf.innerHTML = `<span class="rule-part-lbl">固定后缀</span>`;
        const sufInp = document.createElement("input");
        sufInp.type = "text";
        sufInp.className = "input";
        sufInp.value = model.suffix || "";
        sufInp.placeholder = "例如：之轨迹";
        sufInp.addEventListener("input", () => {
          model.suffix = sufInp.value.trim();
          updatePreview();
        });
        colSuf.appendChild(sufInp);

        line.appendChild(colOpts);
        line.appendChild(plus);
        line.appendChild(colSuf);
        card.appendChild(line);
      } else if (model.mode === "all_contains") {
        const wrap = document.createElement("div");
        wrap.className = "rule-builder";
        renderTokenEditor(wrap, model.terms, "and", "输入必须同时出现的 2 个词，如 Key, Visual Arts", false, updatePreview);
        card.appendChild(wrap);
      } else {
        const wrap = document.createElement("div");
        wrap.className = "rule-builder";
        const ph =
          model.mode === "prefix"
            ? "如 如龙, DOOM（输入后按回车插入「或」）"
            : model.mode === "prefix_seq"
            ? "如 文明, 战地, 杀手（匹配 文明6 / 文明：太空）"
            : model.mode === "exact"
            ? "如 Metro, EA（仅精确匹配完整名称）"
            : defaultPlaceholder;
        renderTokenEditor(wrap, model.terms, "or", ph, false, updatePreview);
        card.appendChild(wrap);
      }

      rowsBox.appendChild(card);
    });
  }

  renderAllRows();
  updatePreview();
  $("#add-rule-row-btn").addEventListener("click", () => {
    rowModels.push({ mode: "contains", terms: [] });
    renderAllRows();
    updatePreview();
  });
}

function collectRuleRows() {
  // Commit any in-progress text in inline token inputs before reading
  $$("#rule-rows .token-editor").forEach((ed) => {
    if (typeof ed._commit === "function") ed._commit();
  });
  const builder = $("#rule-builder");
  const raw = builder && typeof builder._getRows === "function" ? builder._getRows() : [];
  return raw.filter((r) => {
    if (r.mode === "stem_or") return r.stem && ((Array.isArray(r.options) && r.options.length > 0) || Boolean(r.allow_bare));
    if (r.mode === "or_suffix") return r.suffix && Array.isArray(r.options) && r.options.length > 0;
    if (r.mode === "all_contains") return Array.isArray(r.terms) && r.terms.length >= 2;
    return Array.isArray(r.terms) && r.terms.length > 0;
  });
}

function openEditSeriesForm(name) {
  state.prefill = buildSeriesPrefill(name);
  setSubmitKind("series");
  switchTab("submit");
}

function openEditStudioForm(name) {
  state.prefill = buildStudioPrefill(name);
  setSubmitKind("studios");
  switchTab("submit");
}

function setSubmitKind(kind) {
  state.submitKind = kind;
  $$("#submit-kind-tabs .subtab").forEach((b) =>
    b.classList.toggle("active", b.dataset.kind === kind)
  );
  renderSubmitFields();
}

function renderSubmitFields() {
  const box = $("#submit-dynamic-fields");
  const pre = state.prefill && state.prefill.kind === state.submitKind ? state.prefill : {};
  state.prefill = null;

  if (state.submitKind === "series") {
    const isExisting = Boolean(pre.is_existing);
    box.innerHTML = `
      <input type="hidden" id="f-existing-id" value="${esc(pre.existing_id || "")}" />
      <input type="hidden" id="f-replace-existing" value="${isExisting ? "1" : ""}" />
      ${
        isExisting
          ? `<div class="callout callout-info" style="margin-bottom:4px;">
              <div>
                <strong>正在编辑已有系列（已将原规则完整回填至下方）</strong>
                <p>你可以直接修改关键词、切换「包含 / 开头 / 开头+序号 / 精确」模式、删除或新增规则，也可增删关联厂商与校验开关。</p>
              </div>
            </div>`
          : ""
      }
      <label class="field">
        <span><strong>系列规范名称（简体中文 / 默认主名）*</strong>（输入已有系列名将自动回填原规则进入编辑模式）</span>
        <input id="f-name" class="input" required value="${esc(pre.name || "")}" placeholder="例如：死亡搁浅 / Death Stranding" />
      </label>
      <div class="form-row-2">
        <label class="field">
          <span>繁體中文展示名（可选，如港台常用译名）</span>
          <input id="f-name-tw" class="input" value="${esc(pre.name_zh_tw || "")}" placeholder="例如：惡靈古堡 / Resident Evil" />
        </label>
        <label class="field">
          <span>English Display Name（可选）</span>
          <input id="f-name-en" class="input" value="${esc(pre.name_en || "")}" placeholder="e.g. Resident Evil" />
        </label>
      </div>
      <div class="field">
        <span><strong>${isExisting ? "匹配规则（已回填，可直接修改、切换模式或删除）*" : "匹配规则 *"}</strong></span>
        ${createRuleBuilderMarkup(true, "例如：Death Stranding, 死亡搁浅, 死亡擱淺")}
      </div>
      ${createRawKeepMarkup(pre.raw_branches)}
      <label class="field">
        <span>关联开发商 / 发行商（逗号分隔，可增删；开启严格校验时必填）</span>
        <input id="f-studios" class="input" value="${esc(pre.studios || "")}" placeholder="例如：Kojima Productions, 505 Games" />
      </label>
      <label class="checkbox-row">
        <input type="checkbox" id="f-strict-studio" ${pre.strict_studio ? "checked" : ""} />
        <span><strong>严格厂商交叉校验</strong>（像「传说 / Tales」「巫师 / Witcher」等易重名系列，勾选后必须同时命中上方关联厂商才归入）</span>
      </label>
      <label class="checkbox-row">
        <input type="checkbox" id="f-priority-prefix" ${pre.priority_prefix ? "checked" : ""} />
        <span>标题前缀联名优先（如 LEGO / 乐高开头优先归入本系列）</span>
      </label>`;

    initRuleBuilder(pre.editable_rows || [{ mode: "contains", terms: "" }]);
    const nameEl = $("#f-name");
    nameEl.addEventListener("change", () => {
      const val = nameEl.value.trim();
      if (!val || !state.graph) return;
      const match = state.graph.seriesNodes.find(
        (s) => s.name.toLowerCase() === val.toLowerCase()
      );
      if (match && match.id !== $("#f-existing-id").value) {
        state.prefill = buildSeriesPrefill(match.name);
        renderSubmitFields();
      }
    });
    return;
  }

  if (state.submitKind === "studios") {
    const isExisting = Boolean(pre.is_existing);
    const curCat = pre.category === "studio" ? "aaa" : pre.category || "indie";
    const curCurated = pre.curated !== undefined ? Boolean(pre.curated) : curCat !== "port";
    box.innerHTML = `
      <input type="hidden" id="f-existing-id" value="${esc(pre.existing_id || "")}" />
      <input type="hidden" id="f-replace-existing" value="${isExisting ? "1" : ""}" />
      ${
        isExisting
          ? `<div class="callout callout-info" style="margin-bottom:4px;">
              <div>
                <strong>正在编辑已有厂牌（已将原规则完整回填至下方）</strong>
                <p>你可以直接修改或删除原有识别词、切换匹配模式，或调整厂牌类别与精选展示设置。</p>
              </div>
            </div>`
          : ""
      }
      <label class="field">
        <span><strong>厂商规范名称（简体中文 / 默认主名）*</strong>（输入已有厂牌名将自动回填原规则进入编辑模式）</span>
        <input id="f-name" class="input" required value="${esc(pre.name || "")}" placeholder="例如：Kairosoft / 开罗" />
      </label>
      <div class="form-row-2">
        <label class="field">
          <span>繁體中文展示名（可选）</span>
          <input id="f-name-tw" class="input" value="${esc(pre.name_zh_tw || "")}" placeholder="例如：Kairosoft / 開羅" />
        </label>
        <label class="field">
          <span>English Display Name（可选）</span>
          <input id="f-name-en" class="input" value="${esc(pre.name_en || "")}" placeholder="e.g. Kairosoft" />
        </label>
      </div>
      <div class="field">
        <span><strong>${isExisting ? "Steam 厂商匹配规则（已回填，可直接修改或删除）*" : "Steam 开发商 / 发行商匹配规则 *"}</strong></span>
        ${createRuleBuilderMarkup(false, "例如：Yuzusoft, YUZUSOFT, Yuzusoft SOUR, 柚子社")}
      </div>
      ${createRawKeepMarkup(pre.raw_branches)}
      <div class="form-row-2">
        <label class="field">
          <span>厂牌类别</span>
          <select id="f-category" class="select">
            <option value="aaa" ${curCat === "aaa" ? "selected" : ""}>主流大厂 / 发行巨头（如 Capcom、Sony、Valve）</option>
            <option value="indie" ${curCat === "indie" ? "selected" : ""}>知名独立 / 精品工作室（如 Team Cherry、Klei）</option>
            <option value="niche" ${curCat === "niche" ? "selected" : ""}>垂直小众 / 特色厂牌（如开罗、锈湖、Zachtronics）</option>
            <option value="vn" ${curCat === "vn" ? "selected" : ""}>Galgame / 视觉小说社团（如柚子社、Key）</option>
            <option value="port" ${curCat === "port" ? "selected" : ""}>跨平台移植商（不进精选模式）</option>
          </select>
        </label>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" id="f-curated" ${curCurated ? "checked" : ""} />
        <span>在客户端「精选厂牌」模式下默认展示（移植商建议取消勾选）</span>
      </label>`;

    initRuleBuilder(pre.editable_rows || [{ mode: "contains", terms: "" }]);
    const catEl = $("#f-category");
    const curEl = $("#f-curated");
    catEl.addEventListener("change", () => {
      if (catEl.value === "port") curEl.checked = false;
      else curEl.checked = true;
    });
    const nameEl = $("#f-name");
    nameEl.addEventListener("change", () => {
      const val = nameEl.value.trim();
      if (!val || !state.graph) return;
      const match = state.graph.studioNodes.find(
        (s) => s.name.toLowerCase() === val.toLowerCase()
      );
      if (match && match.id !== $("#f-existing-id").value) {
        state.prefill = buildStudioPrefill(match.name);
        renderSubmitFields();
      }
    });
    return;
  }

  if (state.submitKind === "subsidiary") {
    box.innerHTML = `
      <div class="form-row-2">
        <label class="field">
          <span><strong>子工作室规范名 *</strong></span>
          <input id="f-studio" class="input" required placeholder="例如：Firaxis Games" />
        </label>
        <label class="field">
          <span><strong>所属母公司名称 *</strong></span>
          <input id="f-parent" class="input" required placeholder="例如：2K" />
        </label>
      </div>
      <label class="checkbox-row">
        <input type="checkbox" id="f-req-pub" />
        <span>属于后期收购工作室（仅当母公司为该游戏发行商时才归并，保留早期独立作品归属）</span>
      </label>`;
    return;
  }

  if (state.submitKind === "override") {
    box.innerHTML = `
      <div class="form-row-2">
        <label class="field">
          <span><strong>Steam AppID *</strong></span>
          <input id="f-appid" class="input" required value="${esc(pre.app_id || "")}" placeholder="例如：1850570" />
        </label>
        <label class="field">
          <span>游戏名（仅作 PR 标题参考，可选）</span>
          <input id="f-gamename" class="input" value="${esc(pre.game_name || "")}" placeholder="例如：DEATH STRANDING DIRECTOR'S CUT" />
        </label>
      </div>
      <div class="form-row-2">
        <label class="field">
          <span>强制指定所属系列（可选）</span>
          <input id="f-series" class="input" placeholder="例如：死亡搁浅 / Death Stranding" />
        </label>
        <label class="field">
          <span>补充 / 指定规范厂商（可选，逗号分隔）</span>
          <input id="f-studios" class="input" placeholder="例如：Yuzusoft / 柚子社" />
        </label>
      </div>
      <div class="form-row-2">
        <label class="field">
          <span>R18 / 全年龄纠偏（可选）</span>
          <select id="f-nsfw" class="select">
            <option value="">不修改（沿用自动判定）</option>
            <option value="false">强制标记为全年龄（不进 R18 隔离）</option>
            <option value="true">强制标记为 R18 / 成人内容</option>
          </select>
        </label>
        <label class="field">
          <span>非游戏类型纠偏（可选）</span>
          <select id="f-nongame" class="select">
            <option value="">不修改</option>
            <option value="game">强制视为正式游戏</option>
            <option value="tool_software">软件 / 工具</option>
            <option value="media">原声带 / 视频 / 美术集</option>
            <option value="demo_beta">试玩版 / 测试服</option>
          </select>
        </label>
      </div>`;
    return;
  }

  if (state.submitKind === "blocklist") {
    box.innerHTML = `
      <label class="field">
        <span>黑名单类型</span>
        <select id="f-list-type" class="select">
          <option value="franchise_blocklist">Steam 假系列 / 发行商主页（如 505 Games Official）</option>
          <option value="stem_blacklist">泛化标题词干（如 hidden object）</option>
        </select>
      </label>
      <label class="field">
        <span><strong>要屏蔽的词条 *</strong></span>
        <input id="f-value" class="input" required placeholder="输入 Steam franchise 名称或泛化词" />
      </label>`;
  }
}

async function handleSubmit(ev) {
  ev.preventDefault();
  if (!state.user) {
    showToast("请先使用 Steam 登录", true);
    return;
  }
  const payload = {
    kind: state.submitKind,
    display_name: $("#contrib-name").value.trim(),
    github_url: $("#contrib-github").value.trim(),
    show_steam: $("#contrib-show-steam").checked,
    note: $("#contrib-note").value.trim(),
  };

  if (state.submitKind === "series") {
    payload.existing_id = $("#f-existing-id")?.value || "";
    payload.replace_existing = $("#f-replace-existing")?.value === "1";
    payload.kept_raw_patterns = collectKeptRawPatterns();
    payload.name = $("#f-name").value.trim();
    payload.name_zh_tw = ($("#f-name-tw")?.value || "").trim();
    payload.name_en = ($("#f-name-en")?.value || "").trim();
    payload.rules = collectRuleRows();
    payload.studios = $("#f-studios").value;
    payload.strict_studio = $("#f-strict-studio").checked;
    payload.priority_prefix = $("#f-priority-prefix").checked;
  } else if (state.submitKind === "studios") {
    payload.existing_id = $("#f-existing-id")?.value || "";
    payload.replace_existing = $("#f-replace-existing")?.value === "1";
    payload.kept_raw_patterns = collectKeptRawPatterns();
    payload.name = $("#f-name").value.trim();
    payload.name_zh_tw = ($("#f-name-tw")?.value || "").trim();
    payload.name_en = ($("#f-name-en")?.value || "").trim();
    payload.rules = collectRuleRows();
    payload.category = $("#f-category").value;
    payload.curated = $("#f-curated").checked;
  } else if (state.submitKind === "subsidiary") {
    payload.studio = $("#f-studio").value.trim();
    payload.parent = $("#f-parent").value.trim();
    payload.require_publisher_match = $("#f-req-pub").checked;
  } else if (state.submitKind === "override") {
    payload.app_id = $("#f-appid").value.trim();
    payload.game_name = $("#f-gamename").value.trim();
    payload.series = $("#f-series").value.trim();
    payload.studios = $("#f-studios").value;
    const nsfw = $("#f-nsfw").value;
    if (nsfw === "true") payload.is_nsfw = true;
    if (nsfw === "false") payload.is_nsfw = false;
    payload.non_game_kind = $("#f-nongame").value;
  } else if (state.submitKind === "blocklist") {
    payload.list_type = $("#f-list-type").value;
    payload.value = $("#f-value").value.trim();
  }

  const btn = $("#submit-btn");
  btn.disabled = true;
  btn.textContent = "提交中...";
  try {
    const res = await fetch("/api/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || "提交失败", true);
    } else {
      showToast(data.message || "提交成功！");
      renderSubmitFields();
      $("#contrib-note").value = "";
      loadSession();
    }
  } catch (e) {
    showToast(`网络异常: ${e.message}`, true);
  } finally {
    btn.disabled = !state.user;
    btn.textContent = "提交至审核队列";
  }
}

async function handleLookup() {
  const appid = ($("#lookup-appid").value || "").trim();
  if (!/^\d+$/.test(appid)) {
    showToast("请输入纯数字 Steam AppID", true);
    return;
  }
  const box = $("#lookup-result");
  box.classList.remove("hidden");
  box.innerHTML = `<div class="muted">正在并行查询 Steam、Wikidata 与 VNDB...</div>`;
  try {
    const res = await fetch(`/api/lookup?appid=${encodeURIComponent(appid)}`);
    const data = await res.json();
    if (!res.ok) {
      box.innerHTML = `<div class="muted">${esc(data.error || "查询失败")}</div>`;
      return;
    }
    const st = data.steam;
    const wd = data.wikidata?.data;
    const vn = data.vndb?.data;
    const sim = simulateClientClassification(data);

    box.innerHTML = `
      ${safeHttpUrl(st?.header_image) ? `<img class="lookup-cover" src="${esc(safeHttpUrl(st.header_image))}" alt="" />` : ""}
      ${st ? `<div><strong>Steam：</strong>${esc(st.name)} (#${appid})</div>
        <div>开发商：${esc((st.developers || []).join(" / ") || "-")}</div>
        <div>发行商：${esc((st.publishers || []).join(" / ") || "-")}</div>` : ""}
      ${wd ? `<div class="divider"></div>
        <div><strong>Wikidata (${esc(wd.qid)})：</strong>系列 ${esc((wd.series || []).join(" / ") || "无")}</div>` : ""}
      ${vn ? `<div class="divider"></div>
        <div><strong>VNDB (${esc(vn.vn_id)})：</strong>${esc(vn.title)} · 社团 ${esc((vn.developers || []).join(" / ") || "-")}</div>` : ""}
      ${sim ? `<div class="divider"></div>
        <div><strong>当前模拟归类：</strong>${esc(sim.seriesResult || "未命中系列")} / ${esc(sim.finalStudios.join("、") || "非精选厂")}</div>` : ""}
      <div class="form-actions">
        <button type="button" id="fill-override-btn" class="btn btn-secondary btn-sm">填入纠偏表单</button>
        <button type="button" id="open-full-diag-btn" class="btn btn-ghost btn-sm">查看完整诊断</button>
      </div>
    `;
    $("#fill-override-btn").addEventListener("click", () => {
      state.prefill = { kind: "override", app_id: appid, game_name: st?.name || vn?.title || "" };
      setSubmitKind("override");
    });
    $("#open-full-diag-btn").addEventListener("click", () => {
      switchTab("logic");
      $("#diag-appid").value = appid;
      runDiagnostic(appid);
    });
  } catch (e) {
    box.innerHTML = `<div class="muted">查询失败: ${esc(e.message)}</div>`;
  }
}

function renderMyPrs() {
  const el = $("#my-prs-list");
  if (!state.user) {
    el.innerHTML = `<div class="empty-hint">登录后可查看您的提交记录</div>`;
    return;
  }
  if (!state.myPrs.length) {
    el.innerHTML = `<div class="empty-hint">暂无提交记录</div>`;
    return;
  }
  const stBadge = {
    open: `<span class="badge badge-warn">审核中</span>`,
    merged: `<span class="badge badge-ok">已采纳</span>`,
    closed: `<span class="badge badge-danger">已关闭</span>`,
  };
  el.innerHTML = state.myPrs
    .map(
      (p) => `
    <div class="pr-mini-item">
      <div class="entry-head">
        ${safeHttpUrl(p.html_url) ? `<a href="${esc(safeHttpUrl(p.html_url))}" target="_blank" rel="noopener"><strong>#${Number(p.number)} ${esc(p.title)}</strong></a>` : `<strong>#${Number(p.number)} ${esc(p.title)}</strong>`}
        ${stBadge[p.state] || ""}
      </div>
      ${p.summary ? `<div class="muted">${esc(p.summary)}</div>` : ""}
    </div>`
    )
    .join("");
}

function renderContributors() {
  const el = $("#contributors-list");
  if (!state.contributors.length) {
    el.innerHTML = `<div class="empty-hint">暂无已采纳的社区贡献记录，欢迎成为第一位贡献者！</div>`;
    return;
  }
  el.innerHTML = state.contributors
    .map((c, idx) => {
      const rankCls = idx === 0 ? "rank-1" : idx === 1 ? "rank-2" : idx === 2 ? "rank-3" : "";
      const bd = c.breakdown || {};
      const chips = [
        bd.series ? `系列 ×${bd.series}` : "",
        bd.studios ? `厂商 ×${bd.studios}` : "",
        bd.subsidiary ? `母子公司 ×${bd.subsidiary}` : "",
        bd.override ? `AppID纠偏 ×${bd.override}` : "",
        bd.blocklist ? `黑名单 ×${bd.blocklist}` : "",
      ].filter(Boolean);
      return `
      <div class="contrib-row">
        <div class="contrib-left">
          <div class="rank-pill ${rankCls}">#${idx + 1}</div>
          <div>
            <div class="entry-title">${esc(c.display_name || "Steam 玩家")}</div>
            <div class="chip-row" style="margin-top:4px;">
              ${chips.map((x) => `<span class="chip">${esc(x)}</span>`).join("")}
            </div>
          </div>
        </div>
        <div class="chip-row" style="align-items:center;">
          <span class="badge badge-ok">已采纳 ${Number(c.accepted_count || 0)} 次</span>
          ${safeHttpUrl(c.github_url) ? `<a href="${esc(safeHttpUrl(c.github_url))}" target="_blank" rel="noopener" class="btn btn-ghost btn-sm">GitHub</a>` : ""}
          ${safeHttpUrl(c.steam_url) && c.show_steam !== false ? `<a href="${esc(safeHttpUrl(c.steam_url))}" target="_blank" rel="noopener" class="btn btn-ghost btn-sm">Steam</a>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

async function loadAdminPrs() {
  const el = $("#admin-prs-list");
  el.innerHTML = `<div class="empty-hint">加载待审核队列...</div>`;
  try {
    const res = await fetch("/api/admin/prs");
    const data = await res.json();
    if (!res.ok) {
      el.innerHTML = `<div class="empty-hint">${esc(data.error || "加载失败")}</div>`;
      return;
    }
    state.adminPrs = data.prs || [];
    $("#admin-badge").textContent = state.adminPrs.length;
    if (!state.adminPrs.length) {
      el.innerHTML = `<div class="empty-hint">当前没有待审核的社区提交</div>`;
      return;
    }
    el.innerHTML = state.adminPrs
      .map((pr) => {
        const c = pr.contrib || {};
        return `
        <div class="pr-card" id="admin-pr-${pr.number}">
          <div class="entry-head">
            <div>
              <div class="entry-title">#${pr.number} ${esc(pr.title)}</div>
              <div class="muted" style="margin-top:2px;">
                提交者：${esc(c.display_name || "GitHub PR")}
                ${safeHttpUrl(c.steam_url) ? `· <a href="${esc(safeHttpUrl(c.steam_url))}" target="_blank" rel="noopener">Steam</a>` : ""}
                ${safeHttpUrl(c.github_url) ? `· <a href="${esc(safeHttpUrl(c.github_url))}" target="_blank" rel="noopener">GitHub</a>` : ""}
                ${safeHttpUrl(pr.html_url) ? `· <a href="${esc(safeHttpUrl(pr.html_url))}" target="_blank" rel="noopener">查看 GitHub Diff</a>` : ""}
              </div>
            </div>
            <span class="badge badge-blue">${esc(c.kind || "PR")}</span>
          </div>
          ${c.summary ? `<div>${esc(c.summary)}</div>` : ""}
          ${c.note ? `<div class="muted">说明：${esc(c.note)}</div>` : ""}
          ${c.preview ? `<pre class="pr-preview">${esc(JSON.stringify(c.preview, null, 2))}</pre>` : ""}
          <div class="form-actions">
            <button type="button" class="btn btn-ok btn-sm" data-review="approve" data-pr="${pr.number}" data-ref="${esc(pr.head_ref)}">通过并合并</button>
            <button type="button" class="btn btn-danger btn-sm" data-review="reject" data-pr="${pr.number}" data-ref="${esc(pr.head_ref)}">驳回</button>
          </div>
        </div>`;
      })
      .join("");

    el.querySelectorAll("[data-review]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const action = btn.dataset.review;
        const prNumber = Number(btn.dataset.pr);
        const headRef = btn.dataset.ref;
        let reason = "";
        if (action === "reject") {
          reason = prompt("请输入驳回原因（可选，将留言至 PR）：") || "";
        }
        btn.disabled = true;
        try {
          const res = await fetch("/api/admin/review", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ pr_number: prNumber, action, head_ref: headRef, reason }),
          });
          const out = await res.json();
          if (!res.ok) {
            showToast(out.error || "操作失败", true);
            btn.disabled = false;
          } else {
            showToast(out.message);
            loadAdminPrs();
          }
        } catch (e) {
          showToast(`请求失败: ${e.message}`, true);
          btn.disabled = false;
        }
      });
    });
  } catch (e) {
    el.innerHTML = `<div class="empty-hint">加载失败: ${esc(e.message)}</div>`;
  }
}

function initEvents() {
  $$("#lang-switcher .lang-btn").forEach((b) =>
    b.addEventListener("click", () => setLang(b.dataset.lang))
  );
  $("#brand-home").addEventListener("click", (e) => {
    e.preventDefault();
    switchTab("browse");
  });
  $$(".nav-tab").forEach((b) =>
    b.addEventListener("click", () => switchTab(b.dataset.tab))
  );
  $$("[data-jump]").forEach((el) =>
    el.addEventListener("click", () => jumpTo(el.dataset.jump))
  );
  $$("#browse-subtabs .subtab").forEach((b) =>
    b.addEventListener("click", () => {
      state.browseSub = b.dataset.sub;
      state.browseFilter = "all";
      $$("#browse-subtabs .subtab").forEach((x) => x.classList.toggle("active", x === b));
      renderBrowseFilters();
      renderBrowse();
    })
  );
  $("#browse-search").addEventListener("input", renderBrowse);
  $$("#submit-kind-tabs .subtab").forEach((b) =>
    b.addEventListener("click", () => setSubmitKind(b.dataset.kind))
  );
  $("#submit-form").addEventListener("submit", handleSubmit);
  $("#reset-form-btn").addEventListener("click", () => {
    renderSubmitFields();
    $("#contrib-note").value = "";
  });
  $("#lookup-btn").addEventListener("click", handleLookup);
  $("#lookup-appid").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleLookup();
    }
  });
  $("#diag-run-btn").addEventListener("click", () => runDiagnostic());
  $("#diag-appid").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      runDiagnostic();
    }
  });
  $$("[data-sample-appid]").forEach((btn) =>
    btn.addEventListener("click", () => {
      $("#diag-appid").value = btn.dataset.sampleAppid;
      runDiagnostic(btn.dataset.sampleAppid);
    })
  );
  $("#refresh-admin-btn").addEventListener("click", loadAdminPrs);

  // Drawer controls
  $("#drawer-close-btn").addEventListener("click", closeDetailDrawer);
  $("#drawer-backdrop").addEventListener("click", closeDetailDrawer);
  $("#drawer-back-btn").addEventListener("click", () => {
    if (state.drawerStack.length > 1) {
      state.drawerStack.pop();
      renderDetailDrawer();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && state.drawerStack.length > 0) {
      closeDetailDrawer();
    }
  });

  if (new URLSearchParams(location.search).get("auth_error")) {
    showToast("Steam 登录验证失败，请重试", true);
    history.replaceState({}, "", "/");
  }
}

applyStaticI18n();
initEvents();
renderSubmitFields();
loadPublicData();
loadSession();
