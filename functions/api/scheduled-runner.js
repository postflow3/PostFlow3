import { userKey } from "../_lib/security.js";
import { kv } from "../_lib/kv.js";
import { getSocialAccount, updateSocialAccountTokens } from "../_lib/social-accounts.js";

const instagramGraphBase = account => account.api_base || "https://graph.instagram.com/v23.0";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const due = post => post.publicationMode === "immediate" || !post.scheduledAt || new Date(post.scheduledAt).getTime() <= Date.now();
const hasPlatform = (post, platform) => Array.isArray(post.platforms) ? post.platforms.includes(platform) : platform === "YouTube" ? Boolean(post.youtubeVideoId) : Boolean(post.instagramVideoKey);
const youtubeCheckReady = post => {
  const checked = Date.parse(post.youtubeCheckedAt || "");
  return !Number.isFinite(checked) || Date.now() - checked >= 5 * 60 * 1000;
};
const facebookRetryReady = post => {
  if (post.facebookStatus !== "failed") return true;
  const error = String(post.facebookError || "").toLowerCase();
  const attempted = Date.parse(post.facebookAttemptedAt || "");
  // Retry at a bounded interval, including after the user grants Page permissions.
  // This lets a previously failed post recover automatically after Facebook is connected.
  return !Number.isFinite(attempted) || Date.now() - attempted >= 10 * 60 * 1000;
};
const instagramRetryReady = post => {
  if (post.instagramStatus !== "failed") return true;
  // Do not hammer Meta every 10 minutes for account/app access blocks or permission errors.
  // The user can still explicitly retry from the UI after fixing the Meta configuration.
  const error = String(post.instagramError || "").toLowerCase();
  const needsManualFix = /api access blocked|permission|permissions|permiss[aã]o|permiss[oõ]es|access denied|not authorized|unauthorized|account is disabled|conta.*bloquead|unsupported get request/.test(error);
  if (needsManualFix) return false;
  const attempted = Date.parse(post.instagramAttemptedAt || "");
  return !Number.isFinite(attempted) || Date.now() - attempted >= 10 * 60 * 1000;
};

async function googleAccessToken(env, userId, accountId = "") {
  let tokens = await getSocialAccount(env, userId, "youtube", accountId);
  if (!tokens) throw new Error("Conecte novamente a conta YouTube selecionada.");
  const expiry = Number(tokens.expiry_date || ((tokens.saved_at || 0) + Number(tokens.expires_in || 0) * 1000));
  if (tokens.access_token && expiry > Date.now() + 60_000) return tokens.access_token;
  if (!tokens.refresh_token) throw new Error("A conexão Google não tem token de renovação.");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: tokens.refresh_token, grant_type: "refresh_token" })
  });
  const refreshed = await response.json().catch(() => ({}));
  if (!response.ok || !refreshed.access_token) throw new Error(refreshed.error_description || "O Google não renovou a autorização.");
  tokens = { ...tokens, ...refreshed, refresh_token: tokens.refresh_token, expiry_date: Date.now() + Number(refreshed.expires_in || 3600) * 1000, saved_at: Date.now() };
  await updateSocialAccountTokens(env, userId, "youtube", accountId, tokens);
  return tokens.access_token;
}

async function instagramSignature(env, key) {
  if (!env.POSTFLOW3_SESSION_SECRET) throw new Error("A assinatura segura do vídeo não está configurada.");
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.POSTFLOW3_SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode("instagram-media:" + key)));
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function publishInstagramStep({ request, env, userId, post }) {
  const videoKey = String(post.instagramVideoKey || "");
  if (!new RegExp("^instagram-media/" + userId + "/[0-9a-f-]{36}$", "i").test(videoKey)) throw new Error("O vídeo salvo para o Instagram não foi encontrado.");
  const account = await getSocialAccount(env, userId, "instagram", String(post.instagramAccountId || ""));
  if (!account) throw new Error("Conecte novamente a conta Instagram selecionada.");
  if (!account.access_token || !account.user_id) throw new Error("A conexão do Instagram está incompleta.");
  let creationId = post.instagramCreationId;
  if (!creationId) {
    const requestHost = new URL(request.url).hostname;
    const mediaOrigin = requestHost === "postflow3.pages.dev" ? "https://postflow3.pages.dev" : "https://cloudflare-migration.postflow3.pages.dev";
    const mediaUrl = new URL("/api/instagram-media", mediaOrigin);
    mediaUrl.searchParams.set("key", videoKey);
    mediaUrl.searchParams.set("sig", await instagramSignature(env, videoKey));
    const response = await fetch(instagramGraphBase(account) + "/" + encodeURIComponent(account.user_id) + "/media", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(post.instagramMediaType === "IMAGE" ? { media_type: "IMAGE", image_url: mediaUrl.toString(), caption: String(post.description || "").slice(0, 2200), access_token: account.access_token } : { media_type: "REELS", video_url: mediaUrl.toString(), caption: String(post.description || "").slice(0, 2200), access_token: account.access_token })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.id) throw new Error(data.error?.message || "O Instagram recusou criar a publicação.");
    creationId = data.id;
    post.instagramCreationId = creationId;
    post.instagramStatus = "processing";
    post.instagramAttemptedAt = new Date().toISOString();
    await kv(env).put(userKey(userId, "post:" + post.id), JSON.stringify(post));
  }

  // Image containers are published directly; the asynchronous status polling is for Reels/video.
  if (post.instagramMediaType !== "IMAGE") {
    post.instagramCheckedAt = new Date().toISOString();
    const statusUrl = new URL(instagramGraphBase(account) + "/" + encodeURIComponent(creationId));
    statusUrl.searchParams.set("fields", "status_code,status,error_message");
    statusUrl.searchParams.set("access_token", account.access_token);
    const statusResponse = await fetch(statusUrl);
    const statusData = await statusResponse.json().catch(() => ({}));
    if (!statusResponse.ok) {
      post.instagramStatus = "processing";
      post.instagramError = String(statusData.error?.message || "O Instagram ainda não retornou o estado do vídeo.").slice(0, 250);
      return "processing";
    }
    // Meta can leave a container at IN_PROGRESS even after reporting a fatal media-download error.
    // In that case the container will never publish: clear it so the scheduled retry creates a fresh one.
    const mediaDownloadFailed = /media download has failed|video download failed|media could not be fetched|http error code 404/i.test(String(statusData.error_message || ""));
    if (statusData.status_code === "ERROR" || mediaDownloadFailed) {
      post.instagramStatus = "failed";
      post.instagramError = String(statusData.error_message || statusData.status || "O Instagram não conseguiu processar o vídeo.").slice(0, 250);
      post.instagramAttemptedAt = new Date().toISOString();
      // ERROR is terminal for this container; the scheduled retry must create a fresh one.
      post.instagramCreationId = null;
      post.instagramProcessingStatus = String(statusData.status_code || "ERROR").slice(0, 80);
      return "failed";
    }
    if (statusData.status_code !== "FINISHED") {
      post.instagramStatus = "processing";
      post.instagramProcessingStatus = String(statusData.status_code || statusData.status || "IN_PROGRESS").slice(0, 80);
      return "processing";
    }
  }

  const publishResponse = await fetch(instagramGraphBase(account) + "/" + encodeURIComponent(account.user_id) + "/media_publish", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ creation_id: creationId, access_token: account.access_token })
  });
  const published = await publishResponse.json().catch(() => ({}));
  if (!publishResponse.ok || !published.id) {
    post.instagramStatus = "failed";
    post.instagramError = String(published.error?.message || "O Instagram não confirmou a publicação. Confira o perfil antes de tentar novamente.").slice(0, 250);
    post.instagramAttemptedAt = new Date().toISOString();
    return "failed";
  }
  post.instagramStatus = "published";
  post.instagramMediaId = published.id;
  post.instagramPublishedAt = new Date().toISOString();
  post.instagramCreationId = null;
  post.instagramError = null;
  try {
    const permalinkUrl = new URL(instagramGraphBase(account) + "/" + encodeURIComponent(published.id));
    permalinkUrl.searchParams.set("fields", "permalink");
    permalinkUrl.searchParams.set("access_token", account.access_token);
    const permalinkResponse = await fetch(permalinkUrl);
    const permalinkData = await permalinkResponse.json().catch(() => ({}));
    if (permalinkData.permalink) post.instagramUrl = permalinkData.permalink;
  } catch {}
  return "published";
}

async function publishFacebookPageVideo({ request, env, userId, post }) {
  const account = await getSocialAccount(env, userId, "instagram", String(post.instagramAccountId || ""));
  if (!account) throw new Error("A conta Instagram vinculada à Página do Facebook não foi encontrada.");
  const pageId = String(account.facebook_page_id || "");
  const pageToken = String(account.facebook_page_access_token || "");
  if (!pageId || !pageToken) throw new Error("Nenhuma Página do Facebook com permissão de publicação foi encontrada. Reconecte o Instagram e autorize pages_show_list e pages_manage_posts.");
  if (post.facebookStatus === "published" && post.facebookVideoId) return "published";
  post.facebookPageId = pageId;
  post.facebookPageName = String(account.facebook_page_name || "");
  const videoKey = String(post.instagramVideoKey || "");
  if (!new RegExp("^instagram-media/" + userId + "/[0-9a-f-]{36}$", "i").test(videoKey)) throw new Error("O vídeo original não está disponível para publicar na Página do Facebook.");
  const requestHost = new URL(request.url).hostname;
  const mediaOrigin = requestHost === "postflow3.pages.dev" ? "https://postflow3.pages.dev" : "https://cloudflare-migration.postflow3.pages.dev";
  const mediaUrl = new URL("/api/instagram-media", mediaOrigin);
  mediaUrl.searchParams.set("key", videoKey);
  mediaUrl.searchParams.set("sig", await instagramSignature(env, videoKey));
  const response = await fetch("https://graph.facebook.com/v23.0/" + encodeURIComponent(pageId) + "/videos", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      file_url: mediaUrl.toString(),
      description: String(post.description || post.title || "").slice(0, 5000),
      access_token: pageToken
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.id) throw new Error(data.error?.message || "O Facebook não confirmou a publicação do vídeo na Página.");
  post.facebookPageId = pageId;
  post.facebookPageName = String(account.facebook_page_name || "");
  post.facebookVideoId = String(data.id);
  post.facebookStatus = "published";
  post.facebookPublishedAt = new Date().toISOString();
  post.facebookError = null;
  return "published";
}

async function checkYoutubePublication(env, userId, post) {
  post.youtubeCheckedAt = new Date().toISOString();
  const token = await googleAccessToken(env, userId, String(post.youtubeAccountId || ""));
  const response = await fetch("https://www.googleapis.com/youtube/v3/videos?part=status&id=" + encodeURIComponent(post.youtubeVideoId), { headers: { Authorization: "Bearer " + token } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || "Não foi possível confirmar o estado do vídeo no YouTube.");
  const item = data.items?.[0];
  if (item?.status?.privacyStatus === "public") {
    post.youtubeStatus = "published";
    post.youtubePublishedAt = post.youtubePublishedAt || new Date().toISOString();
    post.youtubeCheckError = null;
    return true;
  }
  post.youtubeStatus = item?.status?.privacyStatus || "processing";
  return false;
}

async function cleanupDriveIfComplete(env, userId, post, siblingPosts = []) {
  const hasYoutube = hasPlatform(post, "YouTube") || Boolean(post.youtubeVideoId);
  const hasInstagram = hasPlatform(post, "Instagram") || Boolean(post.instagramVideoKey);
  // Preserve the source video until the linked Facebook Page publication is confirmed.
  // This allows the user to authorize the Page later and retry without re-uploading.
  const hasFacebook = hasInstagram;
  const youtubeDone = !hasYoutube || post.youtubeStatus === "published";
  const instagramDone = !hasInstagram || post.instagramStatus === "published" || post.status === "published_on_instagram";
  const facebookDone = !hasFacebook || post.facebookStatus === "published";
  if (!youtubeDone || !instagramDone || !facebookDone || post.driveSourceDeleted) return false;
  if (post.driveCleanupGroup) {
    // The scheduler already loads each post once per run. Reuse that snapshot here
    // instead of issuing another KV list plus one KV read per sibling for every post.
    for (const sibling of siblingPosts) {
      if (sibling.id === post.id) continue;
      if (sibling.driveCleanupGroup === post.driveCleanupGroup &&
          sibling.instagramStatus !== "published" && sibling.status !== "published_on_instagram" && sibling.status !== "published") {
        post.driveCleanupPending = true;
        return false;
      }
    }
  }

  let fileId = post.driveFileId || "";
  let metadataKey = "";
  if (!fileId && post.instagramVideoKey) {
    const videoId = post.instagramVideoKey.split("/").pop();
    metadataKey = userKey(userId, "instagram-drive:" + videoId);
    const raw = await kv(env).get(metadataKey);
    if (raw) {
      try { fileId = JSON.parse(raw).fileId || ""; } catch {}
    }
  }
  const token = await googleAccessToken(env, userId, String(post.youtubeAccountId || ""));
  if (!fileId && post.filename && Number(post.size) > 0) {
    // Recover legacy posts only if filename + size identify exactly one Drive file.
    const escapedName = String(post.filename).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const query = "name = '" + escapedName + "' and trashed = false";
    const lookupUrl = new URL("https://www.googleapis.com/drive/v3/files");
    lookupUrl.searchParams.set("q", query);
    lookupUrl.searchParams.set("pageSize", "100");
    lookupUrl.searchParams.set("fields", "nextPageToken,files(id,name,size,mimeType)");
    const lookup = await fetch(lookupUrl, { headers: { Authorization: "Bearer " + token } });
    const lookupData = await lookup.json().catch(() => ({}));
    const exactMatches = Array.isArray(lookupData.files)
      ? lookupData.files.filter(file => String(file.size || "") === String(Math.floor(Number(post.size))) && (String(file.mimeType || "").startsWith("video/") || String(file.mimeType || "").toLowerCase() === "image/jpeg"))
      : [];
    if (lookup.ok && !lookupData.nextPageToken && exactMatches.length === 1 && exactMatches[0].id) {
      fileId = String(exactMatches[0].id);
      post.driveFileId = fileId;
    } else {
      post.driveCleanupPending = true;
      post.driveCleanupError = !lookup.ok
        ? String(lookupData.error?.message || "Não foi possível localizar com segurança o original no Google Drive. O arquivo foi mantido.").slice(0, 250)
        : (lookupData.nextPageToken || exactMatches.length > 1
          ? "Há vários arquivos possíveis com o mesmo nome e tamanho no Google Drive. Nenhum foi apagado para evitar excluir o arquivo errado."
          : "Não encontrei um único vídeo com o mesmo nome e tamanho no Google Drive. O arquivo foi mantido.");
      return false;
    }
  }
  if (!fileId) {
    if (post.driveCleanupPending || post.driveFileId || post.instagramVideoKey) {
      post.driveCleanupPending = true;
      post.driveCleanupError = "Publicação confirmada, mas o identificador do arquivo original no Drive não está disponível. O arquivo foi mantido.";
    }
    return false;
  }
  const response = await fetch("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId), { method: "DELETE", headers: { Authorization: "Bearer " + token } });
  if (response.ok || response.status === 404) {
    if (metadataKey) await kv(env).delete(metadataKey);
    post.driveSourceDeleted = true;
    post.driveCleanupPending = false;
    post.driveCleanupError = null;
    post.driveDeletedAt = new Date().toISOString();
    return true;
  }
  const data = await response.json().catch(() => ({}));
  post.driveCleanupPending = true;
  post.driveCleanupError = String(data.error?.message || "Não foi possível apagar o original do Google Drive.").slice(0, 250);
  return false;
}

export async function onRequestPost({ request, env }) {
  if (!kv(env)) return json({ error: "Armazenamento KV não configurado." }, 503);
  const configuredSecret = env.POSTFLOW3_SCHEDULER_SECRET;
  const expected = configuredSecret || await kv(env).get("system:scheduler-secret");
  const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!expected || !supplied || supplied !== expected) return json({ error: "Não autorizado." }, 401);

  const lockKey = "system:scheduler-lock";
  const now = Date.now();
  const runId = crypto.randomUUID();
  const lockValue = JSON.stringify({ runId, until: now + 4 * 60 * 1000 });
  let acquired = false;
  if (env.POSTFLOW3_DB) {
    // Atomic compare-and-set prevents two Cron invocations from publishing the same queue item.
    const result = await env.POSTFLOW3_DB.prepare(
      "INSERT INTO kv_store (key, value, expires_at, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, updated_at = excluded.updated_at " +
      "WHERE CASE WHEN json_valid(kv_store.value) THEN CAST(json_extract(kv_store.value, '$.until') AS INTEGER) ELSE 0 END <= ?"
    ).bind(lockKey, lockValue, now + 5 * 60 * 1000, now, now).run();
    acquired = Number(result.meta?.changes || 0) > 0;
  } else {
    const currentLock = await kv(env).get(lockKey, "json");
    if (!(currentLock?.until > now)) {
      await kv(env).put(lockKey, lockValue, { expirationTtl: 300 });
      acquired = true;
    }
  }
  if (!acquired) return json({ busy: true, processed: 0, message: "Outra execução ainda está em andamento." }, 200);

  const results = [];
  try {
    const keys = [];
    let cursor;
    do {
      const page = await kv(env).list({ prefix: "user:", limit: 1000, cursor });
      keys.push(...page.keys.filter(key => /^user:[0-9a-f-]{36}:post:/i.test(key.name)));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    // Load each post exactly once. Cleanup checks use this in-memory snapshot,
    // avoiding a full KV scan/read for every post in the queue.
    const postSnapshot = [];
    for (const item of keys) {
      const match = item.name.match(/^user:([0-9a-f-]{36}):post:/i);
      if (!match) continue;
      const post = await kv(env).get(item.name, "json");
      if (post) postSnapshot.push({ item, userId: match[1], post });
    }
    const siblingPosts = postSnapshot.map(entry => entry.post);

    for (const entry of postSnapshot) {
      const { item, userId, post } = entry;
      const beforePost = JSON.stringify(post);
      let changed = false;
      const isDue = due(post);

      if (post.youtubeVideoId && hasPlatform(post, "YouTube") && isDue && post.youtubeStatus !== "published" && youtubeCheckReady(post)) {
        try {
          const wasPublished = post.youtubeStatus === "published";
          await checkYoutubePublication(env, userId, post);
          changed = true;
          if (!wasPublished && post.youtubeStatus === "published") results.push({ id: post.id, platform: "YouTube", status: "published" });
        } catch (error) {
          post.youtubeCheckError = String(error?.message || "Falha ao consultar YouTube.").slice(0, 250);
          changed = true;
          results.push({ id: post.id, platform: "YouTube", status: "check_pending", error: post.youtubeCheckError });
        }
      }

      const instagramDue = post.instagramVideoKey && hasPlatform(post, "Instagram") && isDue;
      if (instagramDue && post.instagramStatus !== "published" && instagramRetryReady(post) && (!post.instagramCreationId || !post.instagramCheckedAt || Date.now() - Date.parse(post.instagramCheckedAt) >= 2 * 60 * 1000)) {
        try {
          const before = post.instagramStatus;
          const state = await publishInstagramStep({ request, env, userId, post });
          changed = true;
          results.push({ id: post.id, platform: "Instagram", status: state });
          if (before !== "published" && state === "published") post.instagramError = null;
        } catch (error) {
          post.instagramStatus = "failed";
          post.instagramAttemptedAt = new Date().toISOString();
          post.instagramError = String(error?.message || "Falha ao publicar no Instagram.").slice(0, 250);
          changed = true;
          results.push({ id: post.id, platform: "Instagram", status: "failed", error: post.instagramError });
        }
      }

      // Instagram selection also publishes the same video to its linked Facebook Page.
      // The two statuses are independent, so a Facebook error never repeats Instagram.
      const facebookDue = post.instagramVideoKey && hasPlatform(post, "Instagram") && isDue &&
        post.instagramStatus === "published" && post.facebookStatus !== "published" && facebookRetryReady(post);
      if (facebookDue) {
        try {
          const state = await publishFacebookPageVideo({ request, env, userId, post });
          changed = true;
          results.push({ id: post.id, platform: "Facebook", status: state });
        } catch (error) {
          post.facebookStatus = "failed";
          post.facebookAttemptedAt = new Date().toISOString();
          post.facebookError = String(error?.message || "Falha ao publicar na Página do Facebook.").slice(0, 250);
          changed = true;
          results.push({ id: post.id, platform: "Facebook", status: "failed", error: post.facebookError });
        }
      }

      const beforeCleanup = JSON.stringify(post);
      try {
        const deleted = await cleanupDriveIfComplete(env, userId, post, siblingPosts);
        if (deleted) results.push({ id: post.id, platform: "Google Drive", status: "source_deleted_after_publication" });
        if (JSON.stringify(post) !== beforeCleanup) changed = true;
      } catch (error) {
        post.driveCleanupPending = true;
        post.driveCleanupError = String(error?.message || "Falha ao limpar o arquivo do Drive.").slice(0, 250);
        changed = true;
      }

      const hasYoutube = hasPlatform(post, "YouTube") || Boolean(post.youtubeVideoId);
      const hasInstagram = hasPlatform(post, "Instagram") || Boolean(post.instagramVideoKey);
      const facebookComplete = !hasInstagram || !post.instagramAccountId || ["published", "failed"].includes(post.facebookStatus);
      if ((!hasYoutube || post.youtubeStatus === "published") && (!hasInstagram || post.instagramStatus === "published") && facebookComplete && post.status !== "published") {
        post.status = "published";
        post.publishedAt = post.publishedAt || new Date().toISOString();
        changed = true;
      }
      if (changed && JSON.stringify(post) !== beforePost) await kv(env).put(item.name, JSON.stringify(post));
    }
    return json({ processed: results.length, results, checkedPosts: keys.length, at: new Date().toISOString() });
  } catch (error) {
    return json({ error: String(error?.message || "Erro ao processar a fila.").slice(0, 300) }, 500);
  } finally {
    try {
      const lock = await kv(env).get(lockKey, "json");
      if (lock?.runId === runId) await kv(env).delete(lockKey);
    } catch (error) {
      console.error("PostFlow3 scheduler lock cleanup failed", String(error?.message || error).slice(0, 160));
    }
  }
}
