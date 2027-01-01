const COOKIE_NAME = "sf_session";
const OAUTH_NONCE_COOKIE = "sf_oauth_nonce";
const SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 days
const OAUTH_NONCE_TTL_SEC = 600; // 10 minutes
const MIN_SECRET_LEN = 16;

function base64UrlEncode(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function getCookieValue(request, name) {
  const cookieHeader = request.headers.get("Cookie") || "";
  const match = cookieHeader
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${name}=`));
  return match ? match.slice(name.length + 1) : "";
}

function getConfiguredSecret(env) {
  const secret = String(env?.SESSION_SECRET || "").trim();
  if (secret.length < MIN_SECRET_LEN) return null;
  return secret;
}

async function hmacBytes(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return new Uint8Array(sig);
}

async function hmacSign(secret, message) {
  return base64UrlEncode(await hmacBytes(secret, message));
}

export async function makeAnonSteamKey(steamId64, env) {
  const secret = getConfiguredSecret(env);
  if (!secret || !steamId64) return "";
  const digest = await hmacBytes(secret, `steamfolio-anon:${steamId64}`);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += digest[i].toString(16).padStart(2, "0");
  }
  return `anon_${hex}`;
}

export function createOAuthNonce(isHttps) {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  const nonce = Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  const parts = [
    `${OAUTH_NONCE_COOKIE}=${nonce}`,
    "Path=/api/auth/callback",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${OAUTH_NONCE_TTL_SEC}`,
  ];
  if (isHttps) parts.push("Secure");
  return { nonce, cookie: parts.join("; ") };
}

export function clearOAuthNonceCookie(isHttps) {
  const parts = [
    `${OAUTH_NONCE_COOKIE}=`,
    "Path=/api/auth/callback",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function verifyOAuthNonce(request, queryNonce) {
  const cookieNonce = getCookieValue(request, OAUTH_NONCE_COOKIE);
  const q = String(queryNonce || "").trim();
  if (!cookieNonce || !q || cookieNonce.length < 16) return false;
  return timingSafeEqualStr(cookieNonce, q);
}

export function checkSameOriginPost(request) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) {
    return jsonResponse({ error: "跨站请求已被拦截（Origin 不匹配）" }, 403);
  }
  const fetchSite = (request.headers.get("Sec-Fetch-Site") || "").toLowerCase();
  if (fetchSite === "cross-site") {
    return jsonResponse({ error: "跨站请求已被拦截" }, 403);
  }
  return null;
}

export function isAdminSteamId(env, steamId64) {
  if (!steamId64 || !env.ADMIN_STEAM_IDS) return false;
  const set = new Set(
    String(env.ADMIN_STEAM_IDS)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  return set.has(String(steamId64));
}

export async function createSessionCookie(payload, env, isHttps) {
  const secret = getConfiguredSecret(env);
  if (!secret) {
    throw new Error("SESSION_SECRET 未配置或长度不足，拒绝签发会话");
  }
  const body = { ...payload, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC };
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(body)));
  const sig = await hmacSign(secret, encoded);
  const token = `${encoded}.${sig}`;
  const parts = [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookie(isHttps) {
  const parts = [`${COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export async function getSession(request, env) {
  const secret = getConfiguredSecret(env);
  if (!secret) return null;

  const token = getCookieValue(request, COOKIE_NAME);
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;

  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await hmacSign(secret, encoded);
  if (!timingSafeEqualStr(sig, expected)) return null;

  try {
    const raw = new TextDecoder().decode(base64UrlDecode(encoded));
    const data = JSON.parse(raw);
    if (!data.steam_id64 || !data.exp || data.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      steam_id64: String(data.steam_id64),
      display_name: String(data.display_name || `Steam_${String(data.steam_id64).slice(-4)}`),
      avatar: String(data.avatar || ""),
      steam_url: `https://steamcommunity.com/profiles/${data.steam_id64}`,
      is_admin: isAdminSteamId(env, data.steam_id64),
    };
  } catch {
    return null;
  }
}

export async function verifySteamOpenId(params) {
  if (params.get("openid.mode") !== "id_res") return null;
  const claimed = params.get("openid.claimed_id") || "";
  const idMatch = claimed.match(/^https?:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/);
  if (!idMatch) return null;

  const verifyBody = new URLSearchParams();
  for (const [k, v] of params.entries()) {
    verifyBody.set(k, v);
  }
  verifyBody.set("openid.mode", "check_authentication");

  const resp = await fetch("https://steamcommunity.com/openid/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: verifyBody.toString(),
  });
  if (!resp.ok) return null;
  const text = await resp.text();
  if (!/is_valid\s*:\s*true/i.test(text)) return null;
  return idMatch[1];
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}
