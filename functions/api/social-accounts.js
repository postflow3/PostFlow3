import { getSession, userKey, decryptJson } from "../_lib/security.js";
import { listSocialAccounts, removeSocialAccount, getSocialAccount } from "../_lib/social-accounts.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "Faça login novamente no PostFlow3." }, 401);
  if (!env.POSTFLOW3_KV && !env.POSTFLOW3_DB) return json({ error: "Armazenamento não configurado." }, 503);
  try {
    const accounts = await listSocialAccounts(env, session.userId);
    // Include legacy single-account connections created before multi-account support.
    for (const platform of (env.POSTFLOW3_KV ? ["instagram", "youtube"] : [])) {
      const legacy = await env.POSTFLOW3_KV.get(userKey(session.userId, platform + "-owner"));
      if (!legacy) continue;
      let data;
      try {
        data = await decryptJson(env, legacy);
      } catch { continue; }
      const accountId = platform === "instagram" ? String(data.user_id || "") : String(data.channel_id || "primary");
      if (!accountId || accounts.some(a => a.platform === platform && String(a.accountId) === accountId)) continue;
      accounts.push({
        accountId, platform,
        username: String(data.username || data.channel_title || (accountId === "primary" ? "Canal principal" : "")),
        connectedAt: new Date(Number(data.saved_at || Date.now())).toISOString(),
        legacy: true
      });
    }
    for (const item of accounts) {
      if (item.platform !== "instagram") continue;
      try {
        const tokens = await getSocialAccount(env, session.userId, "instagram", String(item.accountId));
        item.facebookPageConnected = Boolean(tokens?.facebook_page_id);
        item.facebookPageName = String(tokens?.facebook_page_name || "");
        item.facebookPageTokenAvailable = Boolean(tokens?.facebook_page_access_token);
        item.facebookPageId = String(tokens?.facebook_page_id || "");
      } catch (error) {
        item.facebookPageConnected = false;
        item.facebookPageName = "";
        item.facebookPageLookupError = String(error?.message || "Falha ao consultar vínculo salvo.").slice(0, 180);
      }
    }
    return json({ accounts });
  } catch {
    return json({ error: "Não foi possível carregar as contas conectadas." }, 500);
  }
}

export async function onRequestDelete({ request, env }) {
  const session = await getSession(request, env);
  if (!session) return json({ error: "Faça login novamente no PostFlow3." }, 401);
  if (!env.POSTFLOW3_KV && !env.POSTFLOW3_DB) return json({ error: "Armazenamento não configurado." }, 503);
  try {
    const input = await request.json();
    await removeSocialAccount(env, session.userId, String(input.platform || ""), String(input.accountId || ""));
    return json({ removed: true });
  } catch (error) {
    return json({ error: String(error?.message || "Não foi possível remover a conta.").slice(0, 200) }, 400);
  }
}
