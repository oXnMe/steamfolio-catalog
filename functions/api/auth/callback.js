import {
  clearOAuthNonceCookie,
  createSessionCookie,
  verifyOAuthNonce,
  verifySteamOpenId,
} from "../../_lib/auth.js";

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))\\s*</${tag}>`, "i");
  const m = xml.match(re);
  if (!m) return "";
  return String(m[1] ?? m[2] ?? "").trim();
}

async function fetchSteamProfile(steamId64, apiKey) {
  let displayName = "";
  let avatar = "";

  // 1. Primary: Steam Web API GetPlayerSummaries (fast JSON, requires STEAM_WEB_API_KEY)
  if (apiKey) {
    try {
      const apiUrl = `https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/?key=${encodeURIComponent(
        apiKey
      )}&steamids=${steamId64}`;
      const resp = await fetch(apiUrl, {
        headers: { "User-Agent": "SteamFolio-Catalog/1.0" },
      });
      if (resp.ok) {
        const data = await resp.json();
        const player = data?.response?.players?.[0];
        if (player) {
          if (player.personaname) displayName = String(player.personaname).trim();
          if (player.avatarmedium || player.avatar) {
            avatar = String(player.avatarmedium || player.avatar).trim();
          }
        }
      }
    } catch {
      // Fall through to public Steam XML fallback
    }
  }

  // 2. Fallback: Public Steam Community XML profile (works keyless & reliably from CF edge)
  if (!displayName || !avatar) {
    try {
      const xmlResp = await fetch(
        `https://steamcommunity.com/profiles/${steamId64}/?xml=1`,
        { headers: { "User-Agent": "SteamFolio-Catalog/1.0" } }
      );
      if (xmlResp.ok) {
        const xml = await xmlResp.text();
        // Slice before <groups> so we only read the player's own avatar, never a group avatar
        const headXml = xml.split("<groups>")[0] || xml;
        if (!displayName) {
          displayName = extractXmlTag(headXml, "steamID");
        }
        if (!avatar) {
          avatar =
            extractXmlTag(headXml, "avatarMedium") ||
            extractXmlTag(headXml, "avatarIcon") ||
            extractXmlTag(headXml, "avatarFull");
        }
      }
    } catch {
      // Keep default fallback
    }
  }

  return {
    displayName: displayName || `Steam_${steamId64.slice(-4)}`,
    avatar,
  };
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";
  const clearNonce = clearOAuthNonceCookie(isHttps);

  const failRedirect = (code) => {
    const headers = new Headers({
      Location: `${url.origin}/?auth_error=${code}`,
      "Cache-Control": "no-store",
    });
    headers.append("Set-Cookie", clearNonce);
    return new Response(null, { status: 302, headers });
  };

  if (!verifyOAuthNonce(request, url.searchParams.get("nonce"))) {
    return failRedirect("nonce");
  }

  const steamId64 = await verifySteamOpenId(url.searchParams);
  if (!steamId64) {
    return failRedirect("1");
  }

  const { displayName, avatar } = await fetchSteamProfile(steamId64, env.STEAM_WEB_API_KEY);

  let cookie;
  try {
    cookie = await createSessionCookie(
      { steam_id64: steamId64, display_name: displayName, avatar },
      env,
      isHttps
    );
  } catch {
    return failRedirect("config");
  }

  const headers = new Headers({
    Location: `${url.origin}/`,
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", cookie);
  headers.append("Set-Cookie", clearNonce);
  return new Response(null, { status: 302, headers });
}
