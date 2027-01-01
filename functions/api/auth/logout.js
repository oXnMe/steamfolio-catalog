import { checkSameOriginPost, clearSessionCookie, jsonResponse } from "../../_lib/auth.js";

export async function onRequestPost({ request }) {
  const csrfErr = checkSameOriginPost(request);
  if (csrfErr) return csrfErr;

  const url = new URL(request.url);
  return jsonResponse(
    { ok: true },
    200,
    { "Set-Cookie": clearSessionCookie(url.protocol === "https:") }
  );
}
