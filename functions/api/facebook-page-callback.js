import { getSession, verifyStateCookie } from "../_lib/security.js";
import { listSocialAccounts, getSocialAccount, saveSocialAccount } from "../_lib/social-accounts.js";

const GRAPH_VERSION = "v23.0";
const GRAPH = "https://graph.facebook.com/" + GRAPH_VERSION;

function html(title, message, status = 200) {
  const safe = value => String(value).replace(/[&<>"]/g, "");
  return new Response(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(title)} — PostFlow3</title><body style="font:16px system-ui;max-width:640px;margin:12vh auto;padding:24px;color:#171735"><h1>${safe(title)}</h1><p>${safe(message)}</p><p><a href="/">Voltar ao PostFlow3</a></p><script>try{if(window.opener)window.opener.postMessage({type:"postflow3-facebook-page-connected"},window.location.origin)}catch(e){}</script></body></html>`, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
async function graphGet(path, params) {
  const url = new URL(GRAPH + "/" + String(path).replace(/^\/+/, ""));
  for (const [key, value] of Object.entries(params || {})) if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(data.error?.message || "A Meta recusou a solicitação.").slice(0, 220));
  return data;
}
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url), p = url.searchParams;
  if (p.has("error")) return html("Autorização cancelada", "A Meta não autorizou o acesso à Página. Tente novamente.");
  const code = p.get("code"), state = p.get("state");
  if (!code || !state) return html("Retorno inválido", "A Meta não enviou o código de autorização.", 400);
  const session = await getSession(request, env);
  if (!session || !(await verifyStateCookie(request, env, state, session.userId))) return html("Sessão ou validação expirada", "Entre novamente no PostFlow3 e inicie a conexão outra vez.", 401);
  try {
    const appId = env.META_APP_ID || "1628313285604238";
    const appSecret = env.META_APP_SECRET || env.INSTAGRAM_APP_SECRET;
    const redirectUri = env.FACEBOOK_PAGE_REDIRECT_URI || url.origin + "/api/facebook-page-callback";
    const tokenUrl = new URL(GRAPH + "/oauth/access_token");
    tokenUrl.search = new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }).toString();
    const tokenResponse = await fetch(tokenUrl);
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) throw new Error(tokenData.error?.message || "Não foi possível obter o token do Facebook.");
    let userAccessToken = tokenData.access_token;
    try {
      const longUrl = new URL(GRAPH + "/oauth/access_token");
      longUrl.search = new URLSearchParams({
        grant_type: "fb_exchange_token", client_id: appId, client_secret: appSecret,
        fb_exchange_token: tokenData.access_token
      }).toString();
      const longResponse = await fetch(longUrl);
      const longData = await longResponse.json().catch(() => ({}));
      if (longResponse.ok && longData.access_token) userAccessToken = longData.access_token;
    } catch {}
    const pages = await graphGet("me/accounts", {
      fields: "id,name,access_token,instagram_business_account{id,username,followers_count,media_count}",
      limit: 100,
      access_token: userAccessToken
    });
    const linked = (pages.data || []).filter(page => page.id && page.access_token && page.instagram_business_account?.id);
    if (!linked.length) return html("Nenhuma Página vinculada", "Não encontrei uma Página do Facebook com Instagram profissional vinculado e acesso concedido. Confira o vínculo no Meta Business Suite e tente novamente.", 422);
    const existing = await listSocialAccounts(env, session.userId);
    let saved = 0;
    for (const page of linked) {
      const ig = page.instagram_business_account;
      const account = await getSocialAccount(env, session.userId, "instagram", String(ig.id));
      if (!account) continue;
      await saveSocialAccount(env, session.userId, "instagram", String(ig.id), account.username || ig.username || "", {
        ...account,
        facebook_page_id: String(page.id),
        facebook_page_name: String(page.name || ""),
        facebook_page_access_token: String(page.access_token),
        facebook_permissions_connected_at: Date.now()
      });
      saved++;
    }
    if (!saved) {
      const known = existing.filter(item => item.platform === "instagram").map(item => item.username || item.accountId).join(", ");
      return html("Instagram não encontrado no PostFlow3", "A Meta encontrou a Página, mas ela não corresponde a uma conta Instagram já conectada neste usuário. Contas atuais: " + (known || "nenhuma") + ". Conecte primeiro o Instagram correto.", 422);
    }
    return html("Facebook conectado!", saved === 1 ? "A Página do Facebook foi vinculada à conta Instagram. Novas publicações do Instagram poderão ser enviadas também para essa Página." : saved + " Páginas vinculadas às contas Instagram correspondentes.");
  } catch (error) {
    console.error("PostFlow3 Facebook Page OAuth callback failed", String(error?.message || error).slice(0, 220));
    return html("Falha ao conectar Facebook", String(error?.message || "Erro desconhecido").slice(0, 220), 502);
  }
}
