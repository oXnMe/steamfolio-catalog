import { createOAuthNonce } from "../../_lib/auth.js";

export async function onRequestGet({ request }) {
  const url = new URL(request.url);
  const origin = url.origin;
  const isHttps = url.protocol === "https:";
  const { nonce, cookie } = createOAuthNonce(isHttps);

  const params = new URLSearchParams({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "checkid_setup",
    "openid.return_to": `${origin}/api/auth/callback?nonce=${encodeURIComponent(nonce)}`,
    "openid.realm": `${origin}/`,
    "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
    "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
  });
  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://steamcommunity.com/openid/login?${params.toString()}`,
      "Set-Cookie": cookie,
      "Cache-Control": "no-store",
    },
  });
}
