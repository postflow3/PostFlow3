import { getSession, verifyStateCookie } from "../_lib/security.js";
import { saveSocialAccount } from "../_lib/social-accounts.js";
const GRAPH_VERSION = "v23.0";
const GRAPH = "https://graph.facebook.com/" + GRAPH_VERSION;
function page(title, message, success = false) {
  const safe = value => String(value).replace(/[&<>"]/g, "");
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(title)} — PostFlow3</title><body style="font:16px system-ui;max-width:640px;margin:12vh auto;padding:24px;background:#06152b;color:#edf5ff"><h1>${safe(title)}</h1><p>${safe(message)}</p><p><a style="color:#70b7ff" href="/">Voltar ao PostFlow3</a></p><script>if(${success}){try{if(window.opener)window.opener.postMessage({type:"postflow3-facebook-connected"},window.location.origin)}catch(e){}}</script></body></html>`;
}
async function graphGet(path, params) {
  const url = new URL(GRAPH + "/" + String(path).replace(/^\\/+/, ""));
  for (const [key, value] of Object.entries(params || {})) if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(String(data.error?.message || "A Meta recusou a consulta das Páginas.").slice(0, 220));
  return data;
}
export async function onRequestGet({ request, env }) {
  const url = new URL(request.url), p = url.searchParams;
  const headers = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Set-Cookie": "pf3_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/api; Max-Age=0" };
  const respond = (title, message, status = 400, success = false) => new Response(page(title, message, success), { status, headers });
  if (!env.POSTFLOW3_DB) return respond("Armazenamento não configurado", "O banco D1 do PostFlow3 não está disponível.", 503);
  if (p.has("error")) return respond("Autorização cancelada", "O Facebook não autorizou o acesso. Volte ao PostFlow3 e tente novamente.");
  const code = p.get("code"), state = p.get("state");
  if (!code || !state) return respond("Retorno inválido", "O Facebook não enviou o código de autorização.");
  const session = await getSession(request, env);
  if (!session) return respond("Sessão expirada", "Entre novamente no PostFlow3 e repita a conexão.", 401);
  if (!(await verifyStateCookie(request, env, state, session.userId))) return respond("Validação de segurança falhou", "Inicie a conexão novamente.", 401);
  try {
    const appId = env.META_APP_ID || env.INSTAGRAM_APP_ID || "1628313285604238";
    const appSecret = env.META_APP_SECRET || env.INSTAGRAM_APP_SECRET;
    if (!appSecret) return respond("Configuração incompleta", "Configure o App Secret da Meta no Cloudflare Pages.", 503);
    const redirectUri = env.FACEBOOK_REDIRECT_URI || url.origin + "/api/facebook-callback";
    const tokenUrl = new URL(GRAPH + "/oauth/access_token");
    tokenUrl.search = new URLSearchParams({ client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code }).toString();
    const tokenResponse = await fetch(tokenUrl, { headers: { Accept: "application/json" } });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) throw new Error(tokenData.error?.message || "Não foi possível obter autorização do Facebook.");
    let userToken = tokenData.access_token;
    let expiresIn = Number(tokenData.expires_in || 0);
    try {
      const longUrl = new URL(GRAPH + "/oauth/access_token");
      longUrl.search = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: appId, client_secret: appSecret, fb_exchange_token: userToken }).toString();
      const longResponse = await fetch(longUrl);
      const longData = await longResponse.json().catch(() => ({}));
      if (longResponse.ok && longData.access_token) { userToken = longData.access_token; expiresIn = Number(longData.expires_in || expiresIn); }
    } catch {}
    const pages = await graphGet("me/accounts", { fields: "id,name,access_token,category,fan_count", limit: 100, access_token: userToken });
    const list = Array.isArray(pages.data) ? pages.data : [];
    if (!list.length) return respond("Nenhuma Página disponível", "O Facebook não retornou Páginas para este perfil. Confira se você tem acesso à Página e autorizou pages_show_list.");
    let saved = 0;
    for (const item of list) {
      if (!item?.id || !item?.access_token) continue;
      const expiry = expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;
      await saveSocialAccount(env, session.userId, "facebook", String(item.id), String(item.name || "Página do Facebook"), {
        access_token: String(item.access_token), page_id: String(item.id), page_name: String(item.name || "Página do Facebook"),
        category: String(item.category || ""), fan_count: Number.isFinite(Number(item.fan_count)) ? Number(item.fan_count) : null,
        expiry_date: expiry || null, saved_at: Date.now()
      });
      saved++;
    }
    if (!saved) return respond("Não foi possível conectar as Páginas", "A Meta listou as Páginas, mas não forneceu tokens de acesso. Revise as permissões pages_show_list e pages_read_engagement.");
    return respond("Facebook conectado!", saved === 1 ? "1 Página do Facebook foi conectada separadamente do Instagram." : saved + " Páginas do Facebook foram conectadas separadamente do Instagram.", 200, true);
  } catch (error) {
    console.error("PostFlow3 Facebook OAuth callback failed", String(error?.message || error).slice(0, 220));
    return respond("Falha ao conectar Facebook", String(error?.message || "Erro desconhecido").slice(0, 220), 502);
  }
}
