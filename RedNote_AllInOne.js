/*
 * 小红书综合增强脚本（去广告 + 图文/实况/视频/评论区去水印 + 首页过滤视频与直播）
 * 整合自 RuCu6 / fmz200 (RedPaper_remove_ads.js) 与自用实测修复 (RedNote_Combined_20261226.js)
 * 兼容 rnote.com 与 xiaohongshu.com 双域名
 * Date: 2026-12-26
 */

const LIVE_CACHE_KEY = "XHS_ALLINONE_LIVE_CACHE_V1";
const LIVE_LAST_KEY = "XHS_ALLINONE_LIVE_LAST_V1";
const VIDEO_CACHE_KEY = "XHS_ALLINONE_VIDEO_CACHE_V1";
const COMMENT_LIVE_CACHE_KEY = "XHS_ALLINONE_COMMENT_LIVE_CACHE_V1";

const CACHE_TTL = 30 * 60 * 1000;
const CACHE_LIMIT = 80;

function readStore(key, fallback) {
  try {
    const raw = $persistentStore.read(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed !== null && parsed !== undefined ? parsed : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeStore(key, value) {
  try {
    $persistentStore.write(JSON.stringify(value), key);
  } catch (_) {}
}

function pruneMapCache(cache, now, limit) {
  const result = {};
  const validKeys = [];
  for (const key of Object.keys(cache || {})) {
    const entry = cache[key];
    if (entry && typeof entry === "object" && now - entry.at <= CACHE_TTL && entry.url) {
      validKeys.push(key);
    }
  }
  validKeys.sort((a, b) => cache[b].at - cache[a].at);
  for (const key of validKeys.slice(0, limit)) {
    result[key] = cache[key];
  }
  return result;
}

function selectBestMasterUrl(media) {
  if (!media || typeof media !== "object") return null;
  if (media.video && media.video.drm_type) return null;
  const streams = media.stream || {};
  const candidates = [];
  for (const codec of ["h265", "h264"]) {
    if (Array.isArray(streams[codec])) {
      candidates.push(...streams[codec]);
    }
  }
  const selected = candidates.find(
    (x) => x && typeof x.master_url === "string" && x.master_url.startsWith("https://")
  );
  return selected ? selected.master_url : null;
}

function unlockSaveFlags(note) {
  let modified = false;
  if (Array.isArray(note.function_switch)) {
    for (const sw of note.function_switch) {
      if (sw && sw.enable === false) {
        sw.enable = true;
        sw.reason = "";
        modified = true;
      }
    }
  }
  if (note.media_save_config && typeof note.media_save_config === "object") {
    if (note.media_save_config.disable_save !== false) {
      note.media_save_config.disable_save = false;
      modified = true;
    }
    if (note.media_save_config.disable_watermark !== true) {
      note.media_save_config.disable_watermark = true;
      modified = true;
    }
    if (note.media_save_config.disable_weibo_cover !== true) {
      note.media_save_config.disable_weibo_cover = true;
      modified = true;
    }
  }
  if (note.share_info && Array.isArray(note.share_info.function_entries) && note.share_info.function_entries.length > 0) {
    const entries = note.share_info.function_entries;
    const idx = entries.findIndex((i) => i && i.type === "video_download");
    if (idx > 0) {
      const entry = entries.splice(idx, 1)[0];
      entries.unshift(entry);
      modified = true;
    } else if (idx === -1) {
      entries.unshift({ type: "video_download" });
      modified = true;
    }
  }
  return modified;
}

function replaceRedIdForCommentWatermark(node) {
  let modified = false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (replaceRedIdForCommentWatermark(item)) modified = true;
    }
  } else if (node && typeof node === "object") {
    if (Object.prototype.hasOwnProperty.call(node, "red_id")) {
      node.fmz200 = node.red_id;
      delete node.red_id;
      modified = true;
    }
    for (const key of Object.keys(node)) {
      if (replaceRedIdForCommentWatermark(node[key])) modified = true;
    }
  }
  return modified;
}

function isFeedItemBlocked(item) {
  if (!item || typeof item !== "object") return false;
  const card = item.note_card || item.noteCard || item;
  if (!card || typeof card !== "object") return false;

  const type = String(card.type || item.type || "").toLowerCase();
  if (type === "video" || type === "live") return true;

  if (
    card.video_info ||
    card.video_info_v2 ||
    card.video ||
    item.video_info ||
    item.video_info_v2 ||
    (typeof card.widgets_context === "string" && card.widgets_context.indexOf('"video":true') !== -1)
  ) {
    return true;
  }

  if (item.model_type === "live_v2" || card.model_type === "live_v2") return true;

  const isAd =
    card.is_ads === true ||
    card.is_ads === 1 ||
    card.is_ads === "1" ||
    item.is_ads === true ||
    item.is_ads === 1 ||
    item.is_ads === "1";
  if (isAd) return true;

  if (
    Object.prototype.hasOwnProperty.call(item, "ads_info") ||
    Object.prototype.hasOwnProperty.call(card, "ads_info")
  ) {
    return true;
  }
  if (
    Object.prototype.hasOwnProperty.call(item, "card_icon") ||
    Object.prototype.hasOwnProperty.call(card, "card_icon")
  ) {
    return true;
  }
  if (
    Object.prototype.hasOwnProperty.call(item, "note_attributes") ||
    Object.prototype.hasOwnProperty.call(card, "note_attributes")
  ) {
    return true;
  }
  if (item.has_related_goods === true || card.has_related_goods === true) {
    return true;
  }
  return false;
}

function collectCommentLivePhotos(comment, cache, now) {
  let modified = false;
  if (!comment || typeof comment !== "object") return false;
  if (comment.comment_type === 3) {
    comment.comment_type = 2;
    modified = true;
  }
  if (comment.media_source_type === 1) {
    comment.media_source_type = 0;
    modified = true;
  }
  if (Array.isArray(comment.pictures)) {
    for (const picture of comment.pictures) {
      if (!picture || !picture.video_id || !picture.video_info) continue;
      let picObj = picture.video_info;
      if (typeof picObj === "string") {
        try {
          picObj = JSON.parse(picObj);
        } catch (_) {
          picObj = null;
        }
      }
      const bestUrl = selectBestMasterUrl(picObj);
      if (bestUrl) {
        cache[String(picture.video_id)] = { url: bestUrl, at: now };
      }
    }
  }
  return modified;
}

try {
  const rawUrl = String(($request && $request.url) || "");
  const path = rawUrl.split("?")[0];
  if (!$response || !$response.body) {
    if (/\/v\d+\/(?:homefeed|localfeed)$/i.test(path)) {
      const errs = readStore("XHS_HF_ERR", []);
      errs.push({ at: Date.now(), path, err: "empty_body" });
      writeStore("XHS_HF_ERR", errs.slice(-10));
    }
    $done({});
  } else {
    let obj = JSON.parse($response.body);
    let changed = false;
    const now = Date.now();

    if (path.endsWith("/v1/interaction/comment/video/download")) {
      // 评论区实况照片保存去水印
      const cache = pruneMapCache(readStore(COMMENT_LIVE_CACHE_KEY, {}), now, CACHE_LIMIT);
      const videoId = obj && obj.data && obj.data.video && obj.data.video.video_id;
      const entry = videoId ? cache[String(videoId)] : null;
      if (entry && entry.url && obj.data.video.video_url !== entry.url) {
        obj.data.video.video_url = entry.url;
        changed = true;
      }
    } else if (path.endsWith("/v1/note/imagefeed") || path.endsWith("/v2/note/feed")) {
      // 图文详情页：静态图去水印、解除保存限制、缓存 Live 实况无水印原片
      let cache = pruneMapCache(readStore(LIVE_CACHE_KEY, {}), now, CACHE_LIMIT);
      const lastNoteItems = [];
      const envelopes = Array.isArray(obj.data) ? obj.data : [];

      for (const envelope of envelopes) {
        const noteList = envelope && Array.isArray(envelope.note_list) ? envelope.note_list : [];
        for (const note of noteList) {
          if (!note || typeof note !== "object") continue;
          if (unlockSaveFlags(note)) changed = true;

          const images = Array.isArray(note.images_list) ? note.images_list : [];
          for (const image of images) {
            const live = image && image.live_photo;
            const media = live && live.media;
            const bestUrl = selectBestMasterUrl(media);
            if (!bestUrl) continue;

            for (const id of [media.video_id, image.live_photo_file_id]) {
              if (id) cache[String(id)] = { url: bestUrl, at: now };
            }
            if (image.live_photo_file_id && media.video_id) {
              lastNoteItems.push({
                file_id: image.live_photo_file_id,
                video_id: media.video_id,
                url: bestUrl,
                error_code: 0
              });
            }
          }
        }
      }

      writeStore(LIVE_CACHE_KEY, pruneMapCache(cache, now, CACHE_LIMIT));
      if (lastNoteItems.length > 0) {
        writeStore(LIVE_LAST_KEY, { at: now, datas: lastNoteItems });
      }
    } else if (path.endsWith("/v1/note/live_photo/save")) {
      // Live 实况照片动态部分保存：完整替换为签名无水印原片 URL
      const cache = pruneMapCache(readStore(LIVE_CACHE_KEY, {}), now, CACHE_LIMIT);
      const items = obj && obj.data && obj.data.datas;
      if (Array.isArray(items) && items.length > 0) {
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          const entry = cache[String(item.video_id)] || cache[String(item.file_id)];
          if (!entry || !entry.url) continue;
          if (item.url !== entry.url || item.error_code !== 0) {
            item.url = entry.url;
            item.error_code = 0;
            changed = true;
          }
        }
      } else {
        const last = readStore(LIVE_LAST_KEY, null);
        if (last && now - last.at <= CACHE_TTL && Array.isArray(last.datas) && last.datas.length > 0) {
          obj = { code: 0, success: true, msg: "成功", data: { datas: last.datas } };
          changed = true;
        }
      }
    } else if (path.endsWith("/v1/system/service/ui/config")) {
      // 整体 UI 活动配置清理
      if (obj && obj.data && obj.data.sideConfigHomepage && obj.data.sideConfigHomepage.componentConfig) {
        if (obj.data.sideConfigHomepage.componentConfig.sidebar_config_cny_2025) {
          obj.data.sideConfigHomepage.componentConfig.sidebar_config_cny_2025 = {};
          changed = true;
        }
      }
      if (obj && obj.data && obj.data.sideConfigPersonalPage && obj.data.sideConfigPersonalPage.componentConfig) {
        if (obj.data.sideConfigPersonalPage.componentConfig.sidebar_config_cny_2025) {
          obj.data.sideConfigPersonalPage.componentConfig.sidebar_config_cny_2025 = {};
          changed = true;
        }
      }
    } else if (path.endsWith("/v1/system_service/config")) {
      // 全局配置清理开屏、加载图、皮肤与商城入口
      if (obj && obj.data && typeof obj.data === "object") {
        for (const key of ["app_theme", "loading_img", "splash", "store"]) {
          if (Object.prototype.hasOwnProperty.call(obj.data, key)) {
            delete obj.data[key];
            changed = true;
          }
        }
      }
    } else if (path.endsWith("/v2/note/widgets")) {
      // 详情页小部件清理（合作品牌、活动、猜你想搜、相关搜索等）
      if (obj && obj.data && typeof obj.data === "object") {
        for (const key of [
          "cooperate_binds",
          "generic",
          "note_next_step",
          "widget_list",
          "widgets_nbb",
          "widgets_ncb",
          "widgets_ndb"
        ]) {
          if (Object.prototype.hasOwnProperty.call(obj.data, key)) {
            delete obj.data[key];
            changed = true;
          }
        }
      }
    } else if (path.endsWith("/v2/system_service/splash_config")) {
      // 开屏广告与竞价广告清空
      if (obj && obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
        for (const key of ["ads_groups", "bidding_ads"]) {
          if (Array.isArray(obj.data[key]) && obj.data[key].length > 0) {
            obj.data[key] = [];
            changed = true;
          }
        }
      }
    } else if (path.endsWith("/v2/user/followings/followfeed")) {
      // 关注页信息流：仅保留好友动态，去除“可能感兴趣的人”
      if (obj && obj.data && Array.isArray(obj.data.items) && obj.data.items.length > 0) {
        const filtered = obj.data.items.filter((i) => i && i.recommend_reason === "friend_post");
        if (filtered.length !== obj.data.items.length) {
          obj.data.items = filtered;
          changed = true;
        }
      }
    } else if (path.endsWith("/v3/note/videofeed")) {
      // 视频详情 v3：去水印与解锁下载
      if (Array.isArray(obj.data) && obj.data.length > 0) {
        for (const item of obj.data) {
          if (item && typeof item === "object" && unlockSaveFlags(item)) {
            changed = true;
          }
        }
      }
    } else if (/\/v\d+\/followfeed$/i.test(path)) {
      // 关注列表：去除 recommend_user 推荐卡片
      if (obj && obj.data && Array.isArray(obj.data.items) && obj.data.items.length > 0) {
        const filtered = obj.data.items.filter((i) => !(i && i.recommend_reason === "recommend_user"));
        if (filtered.length !== obj.data.items.length) {
          obj.data.items = filtered;
          changed = true;
        }
      }
    } else if (path.endsWith("/v4/note/videofeed")) {
      // 视频详情 v4：去除广告视频、解锁保存并缓存无水印原视频地址
      if (Array.isArray(obj.data) && obj.data.length > 0) {
        let videoCache = pruneMapCache(readStore(VIDEO_CACHE_KEY, {}), now, CACHE_LIMIT);
        const modDatas = [];
        let cacheUpdated = false;

        for (const item of obj.data) {
          if (!item || typeof item !== "object") continue;
          if (unlockSaveFlags(item)) changed = true;

          if (item.model_type === "note") {
            const media = item.video_info_v2 && item.video_info_v2.media;
            const bestUrl = selectBestMasterUrl(media);
            if (item.id && bestUrl) {
              videoCache[String(item.id)] = { url: bestUrl, at: now };
              cacheUpdated = true;
            }
            if (Object.prototype.hasOwnProperty.call(item, "ad")) {
              changed = true;
              continue;
            }
            modDatas.push(item);
          } else {
            changed = true;
          }
        }

        if (modDatas.length !== obj.data.length) {
          obj.data = modDatas;
          changed = true;
        }
        if (cacheUpdated) {
          writeStore(VIDEO_CACHE_KEY, pruneMapCache(videoCache, now, CACHE_LIMIT));
        }
      }
    } else if (path.endsWith("/v5/note/comment/list")) {
      // 评论区：图片去水印、表情包解锁保存、缓存评论区实况照片原片
      if (obj && obj.data) {
        if (replaceRedIdForCommentWatermark(obj.data)) changed = true;
        let commentCache = pruneMapCache(readStore(COMMENT_LIVE_CACHE_KEY, {}), now, CACHE_LIMIT);
        const beforeCount = Object.keys(commentCache).length;

        const comments = Array.isArray(obj.data.comments) ? obj.data.comments : [];
        for (const comment of comments) {
          if (collectCommentLivePhotos(comment, commentCache, now)) changed = true;
          if (comment && Array.isArray(comment.sub_comments)) {
            for (const sub of comment.sub_comments) {
              if (collectCommentLivePhotos(sub, commentCache, now)) changed = true;
            }
          }
        }

        const pruned = pruneMapCache(commentCache, now, CACHE_LIMIT);
        if (Object.keys(pruned).length > 0 || beforeCount > 0) {
          writeStore(COMMENT_LIVE_CACHE_KEY, pruned);
        }
      }
    } else if (path.endsWith("/v5/recommend/user/follow_recommend")) {
      // 用户详情页“你可能感兴趣的人”
      if (
        obj &&
        obj.data &&
        obj.data.title === "你可能感兴趣的人" &&
        Array.isArray(obj.data.rec_users) &&
        obj.data.rec_users.length > 0
      ) {
        obj.data = {};
        changed = true;
      }
    } else if (/\/v\d+\/(?:homefeed|localfeed)$/i.test(path)) {
      // 首页与同城信息流：过滤广告、带货/商品、直播卡片及普通视频笔记，保留普通图文与 Live 图
      const summarizeCard = (it) => {
        const c = (it && (it.note_card || it.noteCard || it)) || {};
        return {
          id: String(c.id || it.id || "").slice(0, 12),
          t: c.type || it.type || "",
          m: c.model_type || it.model_type || "",
          a: c.is_ads || it.is_ads || false,
          s: String(c.display_title || c.title || it.title || "").slice(0, 14)
        };
      };
      const filterList = (list) => {
        const next = [];
        const dropped = [];
        let listChanged = false;
        for (const item of list) {
          if (isFeedItemBlocked(item)) {
            dropped.push(summarizeCard(item));
            listChanged = true;
            continue;
          }
          if (item && typeof item === "object" && Object.prototype.hasOwnProperty.call(item, "related_ques")) {
            delete item.related_ques;
            listChanged = true;
          }
          next.push(item);
        }
        return { next, dropped, listChanged };
      };

      if (Array.isArray(obj.data)) {
        const beforeLen = obj.data.length;
        const { next, dropped, listChanged } = filterList(obj.data);
        if (listChanged) {
          obj.data = next;
          changed = true;
        }
        const trace = readStore("XHS_HF_TRACE", []);
        trace.push({ at: now, path, before: beforeLen, after: next.length, changed, kept: next.map(summarizeCard), dropped });
        writeStore("XHS_HF_TRACE", trace.slice(-6));
      } else if (obj && obj.data && Array.isArray(obj.data.items)) {
        const beforeLen = obj.data.items.length;
        const { next, dropped, listChanged } = filterList(obj.data.items);
        if (listChanged) {
          obj.data.items = next;
          changed = true;
        }
        const trace = readStore("XHS_HF_TRACE", []);
        trace.push({ at: now, path, before: beforeLen, after: next.length, changed, kept: next.map(summarizeCard), dropped });
        writeStore("XHS_HF_TRACE", trace.slice(-6));
      } else {
        const errs = readStore("XHS_HF_ERR", []);
        errs.push({ at: now, path, err: "unexpected_shape", keys: obj && obj.data ? Object.keys(obj.data).slice(0, 8) : null });
        writeStore("XHS_HF_ERR", errs.slice(-10));
      }
    } else if (path.endsWith("/v10/note/video/save")) {
      // 视频保存：替换为无水印原视频地址并解除禁止保存限制
      if (obj && obj.data && obj.data.note_id) {
        const videoCache = pruneMapCache(readStore(VIDEO_CACHE_KEY, {}), now, CACHE_LIMIT);
        const entry = videoCache[String(obj.data.note_id)];
        if (entry && entry.url) {
          if (obj.data.disable === true && obj.data.msg) {
            delete obj.data.disable;
            delete obj.data.msg;
            obj.data.status = 2;
            changed = true;
          }
          if (obj.data.download_url !== entry.url) {
            obj.data.download_url = entry.url;
            changed = true;
          }
        }
      }
    } else if (/\/v\d+\/search\/notes$/i.test(path)) {
      // 搜索结果页：仅保留笔记卡片，移除广告与推广卡片
      if (obj && obj.data && Array.isArray(obj.data.items) && obj.data.items.length > 0) {
        const filtered = obj.data.items.filter((i) => i && i.model_type === "note");
        if (filtered.length !== obj.data.items.length) {
          obj.data.items = filtered;
          changed = true;
        }
      }
    }

    $done(changed ? { body: JSON.stringify(obj) } : {});
  }
} catch (err) {
  try {
    const rawUrl = String(($request && $request.url) || "");
    const path = rawUrl.split("?")[0];
    if (path.indexOf("homefeed") !== -1 || path.indexOf("localfeed") !== -1) {
      const errs = readStore("XHS_HF_ERR", []);
      errs.push({ at: Date.now(), path, err: String(err), bodyLen: $response && $response.body ? $response.body.length : -1 });
      writeStore("XHS_HF_ERR", errs.slice(-10));
    }
  } catch (_) {}
  $done({});
}
