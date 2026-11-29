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
    const appId = env.META_APP_ID || env.INSTAGRAM_APP_ID || "1628313285604238";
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
    // First use the user token only to enumerate Pages and obtain each Page token.
    // Instagram/Page relationship fields are then read with that Page's own token.
    const pages = await graphGet("me/accounts", {
      fields: "id,name,access_token,tasks",
      limit: 100,
      access_token: userAccessToken
    });
    // Business-owned Pages may not appear in /me/accounts even when the
    // person has full business-asset access. Discover businesses and their
    // owned Pages as a second, explicit source.
    const pageMap = new Map();
    for (const page of (Array.isArray(pages.data) ? pages.data : [])) {
      if (page?.id) pageMap.set(String(page.id), page);
    }
    let businesses = [];
    try {
      const businessData = await graphGet("me/businesses", {
        fields: "id,name",
        limit: 100,
        access_token: userAccessToken
      });
      businesses = Array.isArray(businessData.data) ? businessData.data : [];
    } catch (businessError) {
      console.warn("PostFlow3 could not enumerate Meta businesses", String(businessError?.message || businessError).slice(0, 180));
    }
    for (const business of businesses) {
      if (!business?.id) continue;
      for (const edge of ["owned_pages", "client_pages"]) {
        try {
          const businessPages = await graphGet(String(business.id) + "/" + edge, {
            fields: "id,name,access_token,tasks",
            limit: 100,
            access_token: userAccessToken
          });
          for (const page of (Array.isArray(businessPages.data) ? businessPages.data : [])) {
            if (page?.id && !pageMap.has(String(page.id))) pageMap.set(String(page.id), page);
          }
        } catch (businessPagesError) {
          console.warn("PostFlow3 could not read Meta business Page edge", edge, String(businessPagesError?.message || businessPagesError).slice(0, 180));
        }
      }
    }
    const pageList = Array.from(pageMap.values());
    const linked = [];
    for (const page of pageList) {
      if (!page.id || !page.access_token) continue;
      let pageDetails = {};
      try {
        pageDetails = await graphGet(String(page.id), {
          fields: "instagram_business_account{id,username,followers_count,media_count},connected_instagram_account{id,username,followers_count,media_count},connected_page_backed_instagram_account{id,username,followers_count,media_count}",
          access_token: page.access_token
        });
      } catch (detailsError) {
        // Older Page/API configurations may not expose every relationship field.
        for (const field of ["instagram_business_account", "connected_instagram_account", "connected_page_backed_instagram_account"]) {
          try {
            const one = await graphGet(String(page.id), {
              fields: field + "{id,username,followers_count,media_count}",
              access_token: page.access_token
            });
            if (one[field]) pageDetails[field] = one[field];
          } catch {}
        }
      }
      const ig = pageDetails.instagram_business_account || pageDetails.connected_instagram_account || pageDetails.connected_page_backed_instagram_account || null;
      if (ig?.id) linked.push({ page, ig });
    }
    const existing = await listSocialAccounts(env, session.userId);
    if (!linked.length) {
      const visiblePages = pageList.map(page => String(page.name || "Página sem nome")).slice(0, 8).join(", ");
      return html("Página encontrada, Instagram não identificado", visiblePages
        ? "O Facebook liberou estas Páginas: " + visiblePages + ". Porém, a Meta não retornou a conta profissional do Instagram vinculada. Confira em Configurações da Página → Contas vinculadas → Instagram e confirme que o perfil TutuquinhaTV está conectado."
        : "A Meta não retornou nenhuma Página para este perfil do Facebook. Confira o acesso à Página e tente novamente.", 422);
    }
    // Prefer the exact Page requested by the owner. Never silently overwrite
    // the saved connection with another Page returned by Meta.
    // Match by the verified Page ID, not by name: the Business Suite
    // contains similarly named Pages and names are not unique identifiers.
    const desiredPageId = "1444635955401826";
    const selectedLinked = linked.filter(item => String(item.page.id) === desiredPageId);
    if (!selectedLinked.length) {
      const available = pageList.map(page => String(page.name || "Página sem nome") + " (ID " + String(page.id || "?") + ")");
      const linkedAvailable = linked.map(item => String(item.page.name || "Página sem nome") + " (ID " + String(item.page.id || "?") + ")");
      return html("Página Tutuquinha Tv não encontrada", "Não alterei o vínculo atual. Páginas disponíveis no Facebook: " +
        (available.join(", ") || "nenhuma") + ". Páginas com Instagram profissional vinculado: " +
        (linkedAvailable.join(", ") || "nenhuma") +
        ". A Página alvo é a ID 1444635955401826. Entre no perfil com acesso total e confira se a permissão business_management foi autorizada no Facebook.", 422);
    }
    let saved = 0;
    for (const item of selectedLinked) {
      const { page, ig } = item;
      const byId = await getSocialAccount(env, session.userId, "instagram", String(ig.id));
      const accountSummary = existing.find(item => item.platform === "instagram" && String(item.accountId) === String(ig.id));
      const instagramAccounts = existing.filter(item => item.platform === "instagram");
      const normalizeUsername = value => String(value || "").trim().replace(/^@/, "").toLowerCase();
      const byUsername = !byId && normalizeUsername(ig.username)
        ? instagramAccounts.find(item => normalizeUsername(item.username) === normalizeUsername(ig.username))
        : null;
      // If Meta omits the Page-linked username and this PostFlow3 user has exactly
      // one Instagram connection, safely associate that sole account. Never guess
      // between multiple connected Instagram accounts.
      const soleAccount = !byId && !byUsername && !normalizeUsername(ig.username) && instagramAccounts.length === 1
        ? instagramAccounts[0]
        : null;
      const matched = byUsername || soleAccount;
      const account = byId || (matched ? await getSocialAccount(env, session.userId, "instagram", String(matched.accountId)) : null);
      if (!account) continue;
      const instagramAccountId = String(accountSummary?.accountId || matched?.accountId || ig.id);
      await saveSocialAccount(env, session.userId, "instagram", instagramAccountId, account.username || ig.username || "", {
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
      const linkedNames = linked.map(item => item.ig.username ? "@" + String(item.ig.username) : "identificador " + String(item.ig.id).slice(-6)).join(", ");
      return html("Instagram não encontrado no PostFlow3", "A Meta encontrou a Página e o Instagram vinculado (" + (linkedNames || "nome não informado") + "), mas não foi possível associá-lo às contas deste usuário. Contas conectadas no PostFlow3: " + (known || "nenhuma") + ". Confira se os nomes dos perfis correspondem.", 422);
    }
    return html("Facebook conectado!", saved === 1 ? "A Página do Facebook foi vinculada à conta Instagram. Novas publicações do Instagram poderão ser enviadas também para essa Página." : saved + " Páginas vinculadas às contas Instagram correspondentes.");
  } catch (error) {
    console.error("PostFlow3 Facebook Page OAuth callback failed", String(error?.message || error).slice(0, 220));
    return html("Falha ao conectar Facebook", String(error?.message || "Erro desconhecido").slice(0, 220), 502);
  }
}
