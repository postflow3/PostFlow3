import { getSession, makeOAuthState } from "../_lib/security.js";

const APP_ID = "1628313285604238";
const GRAPH_VERSION = "v23.0";

export async function onRequestGet({ request, env }) {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  const session = await getSession(request, env);
  if (!session) return new Response("Entre no PostFlow3 antes de conectar a Página do Facebook.", { status: 401, headers });
  const appId = env.META_APP_ID || env.INSTAGRAM_APP_ID || APP_ID;
  if (!(env.META_APP_SECRET || env.INSTAGRAM_APP_SECRET)) return new Response("Configure o App Secret da Meta no Cloudflare.", { status: 503, headers });
  const redirectUri = env.FACEBOOK_PAGE_REDIRECT_URI || new URL(request.url).origin + "/api/facebook-page-callback";
  const state = await makeOAuthState(env, session.userId);
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: "code",
    state,
    scope: "pages_show_list,pages_read_engagement,pages_manage_posts,business_management",
    auth_type: "rerequest"
  });
  return new Response(null, { status: 302, headers: { ...headers, Location: `https://www.facebook.com/${GRAPH_VERSION}/dialog/oauth?${params}` } });
}
