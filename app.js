// 素材库前端逻辑
(function () {
  "use strict";

  var cfg = window.SUCAIKU_CONFIG || {};
  var PLATFORMS = { douyin: "抖音", xiaohongshu: "小红书", shipinhao: "视频号", other: "其他" };
  var STATUSES = { todo: "待分析", analyzed: "已分析", used: "已用", dropped: "弃用" };
  var ROLES = { admin: "管理员", member: "成员", pending: "待审核" };

  var sb = null;
  var me = null;        // 当前登录用户（auth user）
  var myProfile = null; // 当前用户的成员行（含 role）
  var materials = [];   // 全部素材（本地过滤搜索）
  var profilesById = {}; // id -> profile，用于显示“谁加的”
  var filter = { platform: "all", status: "all", search: "", tag: "", sort: "newest" };
  var editingId = null; // 正在编辑的素材 id，null 表示新增
  var detailId = null;  // 正在查看详情的素材 id
  var authMode = "login";
  var labMaterial = null; // 拆解台当前素材
  var labRecord = null;   // 拆解台当前已保存记录

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function fmtNum(n) {
    n = Number(n) || 0;
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "万";
    return String(n);
  }
  function fmtDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" +
      String(d.getDate()).padStart(2, "0");
  }
  var toastTimer = null;
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.add("hidden"); }, 2600);
  }
  function show(viewId) {
    ["auth-view", "pending-view", "app-view"].forEach(function (id) {
      $(id).classList.toggle("hidden", id !== viewId);
    });
  }
  function openModal(id) { $(id).classList.remove("hidden"); }
  function closeModal(id) { $(id).classList.add("hidden"); }

  // ---------- 初始化 ----------
  function init() {
    // 先把登录页显示出来，避免连后台慢/失败时整页空白
    show("auth-view");
    if (!cfg.SUPABASE_URL || cfg.SUPABASE_URL.indexOf("你的项目") !== -1) {
      $("auth-error").textContent = "还没配置数据库：请先按 README 把 config.js 里的 SUPABASE_URL 和 SUPABASE_ANON_KEY 填好。";
      return;
    }
    try {
      sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    } catch (e) {
      $("auth-error").textContent = "连接后台失败：" + (e && e.message ? e.message : e);
      return;
    }
    bindEvents();
    sb.auth.onAuthStateChange(function (_event, session) {
      handleSession(session);
    });
    sb.auth.getSession().then(function (res) { handleSession(res.data.session); })
      .catch(function () { show("auth-view"); });
  }

  function handleSession(session) {
    if (!session || !session.user) {
      me = null; myProfile = null;
      show("auth-view");
      return;
    }
    me = session.user;
    loadMyProfile();
  }

  function loadMyProfile(tries) {
    tries = tries || 0;
    sb.from("profiles").select("*").eq("id", me.id).single().then(function (res) {
      if (res.error || !res.data) {
        // 成员行还没建好（触发器稍有延迟），等一下重试；重试多次还不行就把错误显示出来，别一直空白
        if (tries < 8) {
          setTimeout(function () { loadMyProfile(tries + 1); }, 1200);
        } else {
          show("auth-view");
          $("auth-error").textContent = "读取成员信息失败：" +
            (res.error ? res.error.message : "没有找到成员记录") +
            "。请截图发给管理员，并确认数据库授权 SQL 已运行。";
        }
        return;
      }
      myProfile = res.data;
      if (myProfile.role === "pending") {
        $("pending-email").textContent = "已注册邮箱：" + myProfile.email;
        show("pending-view");
        return;
      }
      enterApp();
    });
  }

  function hasLabAccess() {
    return Boolean(myProfile && (myProfile.role === "admin" || myProfile.can_use_ai_lab === true));
  }
  function isLabPlatform(m) {
    return Boolean(m && (m.platform === "douyin" || m.platform === "shipinhao" || m.platform === "xiaohongshu"));
  }

  function enterApp() {
    show("app-view");
    var roleBadge = '<span class="role-badge' + (myProfile.role === "member" ? " member" : "") + '">' +
      ROLES[myProfile.role] + "</span>";
    $("user-chip").innerHTML = '<span class="user-email">' + esc(myProfile.email) + "</span>" + roleBadge;
    $("btn-admin").classList.toggle("hidden", myProfile.role !== "admin");
    $("btn-ai-lab").classList.toggle("hidden", !hasLabAccess());
    loadAll();
  }

  function loadAll() {
    $("loading").classList.remove("hidden");
    Promise.all([
      sb.from("materials").select("*").order("created_at", { ascending: false }).limit(2000),
      sb.from("profiles").select("*")
    ]).then(function (results) {
      $("loading").classList.add("hidden");
      var mRes = results[0], pRes = results[1];
      if (mRes.error) { toast("加载素材失败：" + mRes.error.message); return; }
      materials = mRes.data || [];
      profilesById = {};
      (pRes.data || []).forEach(function (p) { profilesById[p.id] = p; });
      render();
    });
  }

  // ---------- 列表渲染 ----------
  function filtered() {
    var list = materials.slice();
    if (filter.platform !== "all") {
      list = list.filter(function (m) { return m.platform === filter.platform; });
    }
    if (filter.status !== "all") {
      list = list.filter(function (m) { return m.status === filter.status; });
    }
    if (filter.tag) {
      list = list.filter(function (m) { return (m.tags || []).indexOf(filter.tag) !== -1; });
    }
    if (filter.search) {
      var q = filter.search.toLowerCase();
      list = list.filter(function (m) {
        var hay = [m.title, m.copy_text, m.note, (m.tags || []).join(" "), m.link]
          .join(" ").toLowerCase();
        return hay.indexOf(q) !== -1;
      });
    }
    if (filter.sort === "likes") list.sort(function (a, b) { return b.likes - a.likes; });
    else if (filter.sort === "favorites") list.sort(function (a, b) { return b.favorites - a.favorites; });
    else if (filter.sort === "comments") list.sort(function (a, b) { return b.comments_count - a.comments_count; });
    else list.sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
    return list;
  }

  function adderName(m) {
    var p = profilesById[m.added_by];
    if (!p) return "";
    return p.display_name || (p.email || "").split("@")[0];
  }

  // ---------- 导出 Excel ----------
  // 导出当前筛选结果（平台/状态/搜索/标签/排序都生效），生成真正的 .xlsx 文件。
  function exportExcel() {
    if (typeof window.XLSX === "undefined") {
      toast("Excel 组件没加载好，请刷新页面再试。");
      return;
    }
    var list = filtered();
    if (!list.length) { toast("当前没有可导出的素材。"); return; }

    var header = ["序号", "平台", "状态", "标题", "链接", "封面链接", "原文案", "标签",
      "点赞数", "收藏数", "评论数", "分享数", "备注", "添加人", "添加日期"];
    var rows = list.map(function (m, i) {
      return [
        i + 1,
        PLATFORMS[m.platform] || m.platform || "",
        STATUSES[m.status] || m.status || "",
        m.title || "",
        m.link || "",
        m.cover_url || "",
        m.copy_text || "",
        (m.tags || []).join(", "),
        Number(m.likes) || 0,
        Number(m.favorites) || 0,
        Number(m.comments_count) || 0,
        Number(m.shares_count) || 0,
        m.note || "",
        adderName(m),
        fmtDate(m.created_at)
      ];
    });

    try {
      var ws = XLSX.utils.aoa_to_sheet([header].concat(rows));
      ws["!cols"] = [
        { wch: 6 }, { wch: 10 }, { wch: 10 }, { wch: 36 }, { wch: 48 },
        { wch: 48 }, { wch: 60 }, { wch: 20 }, { wch: 10 }, { wch: 10 },
        { wch: 10 }, { wch: 10 }, { wch: 30 }, { wch: 16 }, { wch: 14 }
      ];
      var wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "素材库");
      var buf = XLSX.write(wb, { bookType: "xlsx", type: "array" });
      var blob = new Blob([buf], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      });
      var d = new Date();
      var stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0") +
        String(d.getDate()).padStart(2, "0");
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "素材库-" + stamp + ".xlsx";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        URL.revokeObjectURL(a.href);
        if (a.parentNode) a.parentNode.removeChild(a);
      }, 1500);
      toast("已导出 " + list.length + " 条素材到 Excel");
    } catch (e) {
      toast("导出失败：" + (e && e.message ? e.message : e));
    }
  }

  function render() {
    var list = filtered();
    $("stat-total").textContent = "共 " + materials.length + " 条";
    $("empty").classList.toggle("hidden", list.length > 0);
    if (materials.length > 0 && list.length === 0) {
      $("empty").textContent = "没有符合条件的素材，换个筛选试试。";
    } else {
      $("empty").textContent = "还没有素材，点右上角「添加素材」加第一条。";
    }
    var tagBar = $("active-tag");
    if (filter.tag) {
      tagBar.classList.remove("hidden");
      tagBar.innerHTML = "只看标签「" + esc(filter.tag) + "」<button type=\"button\" id=\"clear-tag\">清除</button>";
      $("clear-tag").addEventListener("click", function () { filter.tag = ""; render(); });
    } else {
      tagBar.classList.add("hidden");
      tagBar.innerHTML = "";
    }

    $("grid").innerHTML = list.map(function (m) {
      var cover = m.cover_url
        ? '<img src="' + esc(m.cover_url) + '" alt="" loading="lazy" onerror="this.parentNode.innerHTML=\'<span class=&quot;no-cover&quot;>🎬</span>\'">'
        : '<span class="no-cover">🎬</span>';
      var tags = (m.tags || []).map(function (t) {
        return '<button type="button" class="tag" data-tag="' + esc(t) + '">#' + esc(t) + "</button>";
      }).join("");
      return '<article class="card" data-id="' + m.id + '">' +
        '<div class="card-cover">' + cover +
          '<span class="badge badge-' + m.platform + '">' + PLATFORMS[m.platform] + "</span>" +
          '<span class="badge-status">' + STATUSES[m.status] + "</span>" +
        "</div>" +
        '<div class="card-body">' +
          '<div class="card-title">' + esc(m.title || "（无标题）") + "</div>" +
          (m.copy_text ? '<div class="card-copy">' + esc(m.copy_text) + "</div>" : "") +
          (tags ? '<div class="card-tags">' + tags + "</div>" : "") +
          '<div class="card-stats"><span>❤ ' + fmtNum(m.likes) + "</span>" +
            "<span>⭐ " + fmtNum(m.favorites) + "</span>" +
            "<span>💬 " + fmtNum(m.comments_count) + "</span>" +
            "<span>↗ " + fmtNum(m.shares_count) + "</span></div>" +
          '<div class="card-meta"><span>' + esc(adderName(m)) + "</span><span>" +
            fmtDate(m.created_at) + "</span></div>" +
        "</div></article>";
    }).join("");

    Array.prototype.forEach.call(document.querySelectorAll(".card"), function (card) {
      card.addEventListener("click", function (e) {
        if (e.target.classList.contains("tag")) {
          filter.tag = e.target.getAttribute("data-tag");
          render();
          return;
        }
        openDetail(Number(card.getAttribute("data-id")));
      });
    });
  }

  // ---------- 详情 ----------
  function canModify(m) {
    return myProfile.role === "admin" || m.added_by === me.id;
  }

  function openDetail(id) {
    var m = materials.filter(function (x) { return x.id === id; })[0];
    if (!m) return;
    detailId = id;
    $("d-title").textContent = m.title || "素材详情";
    var tags = (m.tags || []).map(function (t) {
      return '<span class="tag">#' + esc(t) + "</span>";
    }).join("");
    $("d-body").innerHTML =
      (m.cover_url ? '<img class="d-cover" src="' + esc(m.cover_url) + '" alt="">' : "") +
      '<div class="d-meta">' +
        "<span>平台：" + PLATFORMS[m.platform] + "</span>" +
        "<span>状态：" + STATUSES[m.status] + "</span>" +
        "<span>❤ 点赞 " + fmtNum(m.likes) + "</span>" +
        "<span>⭐ 收藏 " + fmtNum(m.favorites) + "</span>" +
        "<span>💬 评论 " + fmtNum(m.comments_count) + "</span>" +
        "<span>↗ 分享 " + fmtNum(m.shares_count) + "</span>" +
        "<span>添加人：" + esc(adderName(m)) + "</span>" +
        "<span>" + fmtDate(m.created_at) + "</span>" +
      "</div>" +
      (tags ? '<div class="d-tags">' + tags + "</div>" : "") +
      (m.copy_text
        ? '<div class="d-section"><h3>原文案 <button type="button" class="btn btn-ghost btn-sm" id="d-copy-btn">一键复制</button></h3>' +
          '<div class="d-copy" id="d-copy-text">' + esc(m.copy_text) + "</div></div>"
        : "") +
      (m.note
        ? '<div class="d-section"><h3>备注</h3><div class="d-copy">' + esc(m.note) + "</div></div>"
        : "");
    $("d-open").href = m.link;
    $("d-edit").classList.toggle("hidden", !canModify(m));
    $("d-delete").classList.toggle("hidden", !canModify(m));
    $("d-ai-lab").classList.toggle("hidden", !hasLabAccess() || !isLabPlatform(m));
    var copyBtn = $("d-copy-btn");
    if (copyBtn) {
      copyBtn.addEventListener("click", function () {
        var text = m.copy_text || "";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { toast("文案已复制"); });
        } else {
          var ta = document.createElement("textarea");
          ta.value = text; document.body.appendChild(ta);
          ta.select(); document.execCommand("copy");
          document.body.removeChild(ta);
          toast("文案已复制");
        }
      });
    }
    openModal("detail-modal");
  }

  // ---------- 添加 / 编辑 ----------
  function openEdit(m) {
    editingId = m ? m.id : null;
    $("edit-title").textContent = m ? "编辑素材" : "添加素材";
    $("edit-error").textContent = "";
    $("f-platform").value = m ? m.platform : (filter.platform !== "all" ? filter.platform : "douyin");
    $("f-status").value = m ? m.status : "todo";
    $("f-link").value = m ? m.link : "";
    $("f-title").value = m ? m.title : "";
    $("f-cover").value = m ? m.cover_url : "";
    $("f-copy").value = m ? m.copy_text : "";
    $("f-tags").value = m ? (m.tags || []).join(", ") : "";
    $("f-likes").value = m && m.likes ? m.likes : "";
    $("f-favorites").value = m && m.favorites ? m.favorites : "";
    $("f-comments").value = m && m.comments_count ? m.comments_count : "";
    $("f-shares").value = m && m.shares_count ? m.shares_count : "";
    $("f-note").value = m ? m.note : "";
    $("cover-hint").textContent = "";
    updateCoverPreview();
    openModal("edit-modal");
  }

  function updateCoverPreview() {
    var url = $("f-cover").value.trim();
    var img = $("cover-preview");
    if (url) { img.src = url; img.classList.remove("hidden"); }
    else { img.removeAttribute("src"); img.classList.add("hidden"); }
  }

  function parseTags(s) {
    return s.split(/[,，、\s]+/).map(function (t) { return t.replace(/^#/, "").trim(); })
      .filter(function (t, i, arr) { return t && arr.indexOf(t) === i; });
  }


  // ---------- 分享文本智能识别 ----------
  // 抖音/小红书/视频号分享出来的往往是一整段话，链接混在里面。
  // 粘贴整段即可：自动抽链接、认平台、把剩下的文字当标题候选。
  function extractUrl(text) {
    var m = String(text || "").match(/https?:\/\/[^\s，。；、）】"']+/i);
    return m ? m[0].replace(/[.,;!?]+$/, "") : "";
  }
  function detectPlatform(url) {
    var u = String(url || "").toLowerCase();
    if (/douyin\.com|iesdouyin\.com/.test(u)) return "douyin";
    if (/xiaohongshu\.com|xhslink\.com/.test(u)) return "xiaohongshu";
    if (/channels\.weixin\.qq\.com|weixin\.qq\.com\/sph|finder\.video\.qq\.com/.test(u)) return "shipinhao";
    return "";
  }
  function titleFromShareText(text, url) {
    var t = String(text || "").replace(url, " ");
    // 抖音格式：看看【作者的作品】标题
    var bracket = t.match(/【[^】]*】\s*([^\n]+)/);
    if (bracket) t = bracket[1];
    t = t
      .replace(/^\s*[\d.]+\s*/, "")
      .replace(/复制打开抖音[，,]?看看/g, " ")
      .replace(/复制打开小红书[，,]?看看/g, " ")
      .replace(/复制此链接[，,]?打开[^，。]*看看/g, " ")
      .replace(/【[^】]*】/g, " ")
      .replace(/复制此链接.*$/, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[，。；、,;]+$/, "");
    if (t.length < 4 || t.length > 120) return "";
    if (/^(复制|打开|看看)/.test(t)) return "";
    return t;
  }
  function normalizeLink(url) {
    try {
      var u = new URL(url);
      return (u.hostname.toLowerCase() + u.pathname).replace(/\/+$/, "");
    } catch (e) { return String(url || "").trim().replace(/\/+$/, ""); }
  }
  function onLinkInput() {
    var raw = $("f-link").value;
    var url = extractUrl(raw);
    if (!url) return;
    var platform = detectPlatform(url);
    if (platform) $("f-platform").value = platform;
    if (!$("f-title").value.trim()) {
      var title = titleFromShareText(raw, url);
      if (title) $("f-title").value = title;
    }
    // 整段分享文本粘进来时，把链接框收拾成纯链接
    if (raw.trim() !== url) $("f-link").value = url;
    // 封面还空着就自动提取（防抖，避免打字时反复请求）
    if (!$("f-cover").value.trim()) {
      clearTimeout(coverTimer);
      coverTimer = setTimeout(function () { tryExtractCover(url, false); }, 700);
    }
  }

  // ---------- 自动提取封面 ----------
  // 网页自己打不开抖音/小红书页面（跨站限制+防爬），
  // 所以请后台小函数 extract-cover 在服务器端打开链接找封面图。
  var coverTimer = null;
  var coverBusy = false;
  var pendingSave = false;                        // 提取完成后是否自动保存
  var extractState = { link: "", done: false };   // 当前链接的提取状态
  function tryExtractCover(url, manual) {
    url = url || extractUrl($("f-link").value);
    var hint = $("cover-hint");
    if (!url) { if (manual) hint.textContent = "先把链接粘贴进来。"; return; }
    if (coverBusy) return;
    coverBusy = true;
    extractState = { link: url, done: false };
    hint.textContent = pendingSave ? "正在提取封面、数据和逐字稿，请稍候…" : "正在自动提取封面、数据和逐字稿（视频约需 1 分钟，请稍候）…";
    sb.functions.invoke("extract-cover", { body: { url: url } })
      .then(function (res) {
        coverBusy = false;
        var data = res && res.data;
        if (res && res.error) {
          hint.textContent = "自动提取没成功（后台函数可能还没部署），可以手动填封面图链接。";
          return;
        }
        var got = [];
        if (data && data.cover) {
          if (!$("f-cover").value.trim() || manual) {
            $("f-cover").value = data.cover;
            updateCoverPreview();
          }
          got.push("封面");
        }
        if (data && data.stats) {
          var fill = function (id, v, name) {
            if (v > 0 && (!$(id).value.trim() || manual)) { $(id).value = v; got.push(name); }
          };
          fill("f-likes", data.stats.likes, "点赞");
          fill("f-favorites", data.stats.favorites, "收藏");
          fill("f-comments", data.stats.comments, "评论");
          fill("f-shares", data.stats.shares, "分享");
        }
        if (data && data.title && !$("f-title").value.trim()) {
          $("f-title").value = data.title;
        }
        if (data && data.copy_text && (!$("f-copy").value.trim() || manual)) {
          $("f-copy").value = data.copy_text;
          got.push("文案");
        }
        hint.textContent = got.length
          ? "已自动提取：" + got.join("、") + "。"
          : "这条部分信息没自动拿到，可以手动填封面图链接，或先保存后进入拆解台再自动补文案。";
        flushPendingSave();
      })
      .catch(function () {
        coverBusy = false;
        hint.textContent = "自动提取没成功，可以手动填封面图链接。";
        flushPendingSave();
      });
  }

  // 若有"等提取完再保存"的请求，现在执行保存
  function flushPendingSave() {
    if (!pendingSave) return;
    pendingSave = false;
    doSave();
  }

  function submitEdit(e) {
    e.preventDefault();
    var link = extractUrl($("f-link").value) || $("f-link").value.trim();
    if (!link) { $("edit-error").textContent = "链接不能为空。"; return; }
    var detected = detectPlatform(link);
    if (detected) $("f-platform").value = detected;
    if (!editingId) {
      var dup = materials.filter(function (m) {
        return normalizeLink(m.link) === normalizeLink(link);
      })[0];
      if (dup && !window.confirm("这条链接库里已经有了（" + (dup.title || "无标题") +
          "，" + (adderName(dup) || "有人") + "加的）。还要再加一条吗？")) {
        return;
      }
    }
    // 封面还空着，且这条链接正在提取 / 还没提取过：先等提取完成再保存，
    // 避免手动点保存太快，把还没回来的封面和数据存成空。
    var coverEmpty = !$("f-cover").value.trim();
    var extractingThis = coverBusy && extractState.link === link;
    var notExtractedYet = extractState.link !== link;
    if (coverEmpty && (extractingThis || (notExtractedYet && /^https?:\/\//i.test(link)))) {
      pendingSave = true;
      $("edit-submit").disabled = true;
      $("edit-error").textContent = "正在提取封面和数据，请稍候…";
      if (!coverBusy) tryExtractCover(link, false);
      return;
    }
    doSave();
  }

  function doSave() {
    var link = extractUrl($("f-link").value) || $("f-link").value.trim();
    var payload = {
      platform: $("f-platform").value,
      status: $("f-status").value,
      link: link,
      title: $("f-title").value.trim(),
      cover_url: $("f-cover").value.trim(),
      copy_text: $("f-copy").value.trim(),
      tags: parseTags($("f-tags").value),
      likes: parseInt($("f-likes").value, 10) || 0,
      favorites: parseInt($("f-favorites").value, 10) || 0,
      comments_count: parseInt($("f-comments").value, 10) || 0,
      shares_count: parseInt($("f-shares").value, 10) || 0,
      note: $("f-note").value.trim()
    };
    $("edit-submit").disabled = true;
    var req;
    if (editingId) {
      req = sb.from("materials").update(payload).eq("id", editingId);
    } else {
      payload.added_by = me.id;
      req = sb.from("materials").insert(payload);
    }
    req.then(function (res) {
      $("edit-submit").disabled = false;
      if (res.error) { $("edit-error").textContent = "保存失败：" + res.error.message; return; }
      closeModal("edit-modal");
      closeModal("detail-modal");
      toast(editingId ? "已保存修改" : "素材已添加");
      loadAll();
    });
  }

  function deleteDetail() {
    if (!detailId) return;
    if (!window.confirm("确定删除这条素材吗？删了就找不回来了。")) return;
    sb.from("materials").delete().eq("id", detailId).then(function (res) {
      if (res.error) { toast("删除失败：" + res.error.message); return; }
      closeModal("detail-modal");
      toast("已删除");
      loadAll();
    });
  }

  // ---------- 成员管理 ----------
  function openAdmin() {
    openModal("admin-modal");
    $("member-list").innerHTML = '<p class="hint-text">加载中…</p>';
    sb.from("profiles").select("*").order("created_at", { ascending: true }).then(function (res) {
      if (res.error) { $("member-list").innerHTML = '<p class="error-text">' + esc(res.error.message) + "</p>"; return; }
      var rows = (res.data || []).map(function (p) {
        var actions = "";
        if (p.id !== me.id) {
          if (p.role === "pending") {
            actions += '<button class="btn btn-primary btn-sm" data-act="member" data-id="' + p.id + '">通过</button>';
          }
          if (p.role === "member") {
            actions += '<button class="btn btn-ghost btn-sm" data-act="lab" data-id="' + p.id +
              '" data-on="' + (p.can_use_ai_lab ? "1" : "0") + '">拆解台：' +
              (p.can_use_ai_lab ? "✅ 已开通" : "⚪ 未开通") + "</button>";
            actions += '<button class="btn btn-ghost btn-sm" data-act="pending" data-id="' + p.id + '">停用</button>';
            actions += '<button class="btn btn-ghost btn-sm" data-act="admin" data-id="' + p.id + '">设为管理员</button>';
          }
          if (p.role === "admin") {
            actions += '<span class="hint-text">拆解台：✅ 已开通（管理员）</span>';
            actions += '<button class="btn btn-ghost btn-sm" data-act="member" data-id="' + p.id + '">降为成员</button>';
          }
        } else {
          actions = '<span class="hint-text">（你自己）</span>';
        }
        return '<div class="member-row">' +
          '<div class="member-info"><div class="member-email">' + esc(p.email) + "</div>" +
          '<div class="member-sub">注册于 ' + fmtDate(p.created_at) + "</div></div>" +
          '<span class="role-pill ' + p.role + '">' + ROLES[p.role] + "</span>" + actions +
          "</div>";
      }).join("");
      $("member-list").innerHTML = rows || '<p class="hint-text">暂无成员</p>';
      Array.prototype.forEach.call(document.querySelectorAll("#member-list [data-act]"), function (btn) {
        btn.addEventListener("click", function () {
          if (btn.getAttribute("data-act") === "lab") {
            changeLab(btn.getAttribute("data-id"), btn.getAttribute("data-on") === "1");
          } else {
            changeRole(btn.getAttribute("data-id"), btn.getAttribute("data-act"));
          }
        });
      });
    });
  }

  function changeRole(id, role) {
    sb.from("profiles").update({ role: role }).eq("id", id).then(function (res) {
      if (res.error) { toast("操作失败：" + res.error.message); return; }
      toast("已更新");
      openAdmin();
      loadAll();
    });
  }

  function changeLab(id, current) {
    sb.from("profiles").update({ can_use_ai_lab: !current }).eq("id", id).then(function (res) {
      if (res.error) { toast("操作失败：" + res.error.message); return; }
      toast(!current ? "已为该成员开通拆解台权限" : "已关闭该成员拆解台权限");
      openAdmin();
      loadAll();
    });
  }

  // ---------- 爆款拆解 & 仿写台 ----------
  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast(okMsg); })
        .catch(function () { fallbackCopy(text, okMsg); });
    } else {
      fallbackCopy(text, okMsg);
    }
  }
  function fallbackCopy(text, okMsg) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast(okMsg); } catch (e) { toast("复制失败，请手动选中复制"); }
    document.body.removeChild(ta);
  }

  function buildLabPrompt(m, copyOverride) {
    var copy = (copyOverride || "").trim() || (m.copy_text || "").trim() || "（暂无原文案，请对照原视频补充）";
    return [
      "你是一名深耕抖音、视频号和小红书的短视频爆款拆解专家。请严格按以下 JSON 格式拆解我提供的对标素材，并给出 2 套可直接开拍的仿写方案（注意规避投资、保本、招商、加V等平台敏感词）：",
      "{",
      '  "platform": "抖音或视频号",',
      '  "topic_check": {',
      '    "is_high_frequency": "是否命中高频痛点或信息差",',
      '    "target_audience": "目标人群",',
      '    "expected_result": "结果预期",',
      '    "is_series": "能否做成系列"',
      "  },",
      '  "title_cover_analysis": {',
      '    "emotion_type": "痛点|好奇|利益|身份|权威背书",',
      '    "cover_core_word": "封面大字或核心词",',
      '    "info_density": "低|中|高",',
      '    "platform_tip": "抖音重完播钩子/视频号重社交转发价值"',
      "  },",
      '  "hook_3s": {',
      '    "type": "反常识|数据对比|直戳痛点|提问悬念|身份点名",',
      '    "original_line": "前3秒原话提取"',
      "  },",
      '  "script_structure": {',
      '    "hook": "前3秒留人",',
      '    "pain_point": "痛点放大/背景铺垫",',
      '    "core_value": "核心干货/案例拆解",',
      '    "cta": "互动/私信/进圈引导"',
      "  },",
      '  "interaction_compliance": {',
      '    "trigger": "评论/转发触发点",',
      '    "risk_words": "发现的高敏词（无则填无）",',
      '    "safe_replacement": "安全替换建议"',
      "  },",
      '  "rewrite_plans": [',
      "    {",
      '      "title": "仿写标题1",',
      '      "cover_text": "封面大字（≤10字）",',
      '      "hook_3s_script": "黄金前3秒口播（直接开拍）",',
      '      "ending_cta": "结尾互动/进群引导话术"',
      "    },",
      "    {",
      '      "title": "仿写标题2",',
      '      "cover_text": "封面大字（≤10字）",',
      '      "hook_3s_script": "黄金前3秒口播（直接开拍）",',
      '      "ending_cta": "结尾互动/进群引导话术"',
      "    }",
      "  ]",
      "}",
      "以下是待拆解素材：",
      "- 平台：" + (PLATFORMS[m.platform] || m.platform),
      "- 标题：" + (m.title || ""),
      "- 原文案（口播逐字稿，方括号内为时间线起点）：" + copy,
      "- 数据：点赞 " + (m.likes || 0) + " / 收藏 " + (m.favorites || 0) +
        " / 评论 " + (m.comments_count || 0) + " / 分享 " + (m.shares_count || 0)
    ].join("\n");
  }

  function parseAiJson(text) {
    var s = String(text || "").trim();
    if (!s) throw new Error("请先粘贴 AI 返回的 JSON");
    // 去掉 ```json ... ``` 代码块包裹
    s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    var start = s.indexOf("{");
    var end = s.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) throw new Error("没找到 JSON 对象，请检查粘贴内容");
    var obj;
    try { obj = JSON.parse(s.slice(start, end + 1)); }
    catch (e) { throw new Error("JSON 格式有误：" + e.message); }
    if (!obj || typeof obj !== "object") throw new Error("JSON 内容不是对象");
    return obj;
  }

  // 后续接入 Supabase Edge Function 全自动拆解时的统一入口（当前仅占位，不泄露任何 API Key）
  function autoBreakdownPlaceholder() {
    toast("全自动拆解尚未接入；请先使用「一键复制拆解 Prompt」手动闭环");
  }

  var labRecords = {}; // material_id -> 已保存记录（用于选择器标记）
  function openAiPicker() {
    if (!hasLabAccess()) return;
    openModal("picker-modal");
    renderAiPicker("");
  }
  function renderAiPicker(kw) {
    var q = String(kw || "").toLowerCase();
    var list = materials.filter(isLabPlatform).filter(function (m) {
      return !q || (m.title || "").toLowerCase().indexOf(q) !== -1 ||
        (m.link || "").toLowerCase().indexOf(q) !== -1;
    });
    $("picker-list").innerHTML = list.map(function (m) {
      return '<div class="picker-item" data-id="' + m.id + '">' +
        (m.cover_url ? '<img src="' + esc(m.cover_url) + '" alt="">' : "") +
        '<div class="picker-item-title">' + esc(m.title || "（无标题）") +
        '<div class="picker-item-sub">' + (PLATFORMS[m.platform] || m.platform) +
        " · ❤ " + fmtNum(m.likes) + " · ⭐ " + fmtNum(m.favorites) + "</div></div>" +
        '<span class="lab-flag">' + (labRecords[m.id] ? "已有拆解" : "未拆解") + "</span>" +
        "</div>";
    }).join("") || '<p class="hint-text">没有抖音 / 视频号素材</p>';
    Array.prototype.forEach.call(document.querySelectorAll("#picker-list .picker-item"), function (el) {
      el.addEventListener("click", function () {
        var m = materials.filter(function (x) { return x.id === Number(el.getAttribute("data-id")); })[0];
        if (m) { closeModal("picker-modal"); openAiLab(m); }
      });
    });
  }

  function isTimelineCopy(t) {
    return /\[\d{1,3}:\d{2}\]\s*\S/.test(t || "");
  }

  function renderTimelineCopyHtml(copy) {
    var rows = [], notes = [];
    String(copy || "").split("\n").forEach(function (line) {
      line = line.trim();
      if (!line) return;
      var m = line.match(/^\[(\d{1,3}:\d{2})\]\s*([\s\S]*)$/);
      if (m) rows.push('<div class="lab-ts-row"><span class="lab-ts-time">' + esc(m[1]) + '</span><span class="lab-ts-text">' + esc(m[2]) + "</span></div>");
      else notes.push('<div class="lab-copy-note">' + esc(line) + "</div>");
    });
    return rows.join("") + notes.join("");
  }

  function renderLabMaterial(m) {
    var copy = (m.copy_text || "").trim();
    var isTL = isTimelineCopy(copy);
    $("lab-material").innerHTML =
      (m.cover_url ? '<img src="' + esc(m.cover_url) + '" alt="">' : "") +
      '<div class="lab-material-info">' +
        '<div class="lab-material-title">' + esc(m.title || "（无标题）") + "</div>" +
        '<div class="lab-material-meta">' +
          "<span>平台：" + (PLATFORMS[m.platform] || m.platform) + "</span>" +
          "<span>❤ 点赞 " + fmtNum(m.likes) + "</span>" +
          "<span>⭐ 收藏 " + fmtNum(m.favorites) + "</span>" +
          "<span>💬 评论 " + fmtNum(m.comments_count) + "</span>" +
          "<span>↗ 分享 " + fmtNum(m.shares_count) + "</span>" +
        "</div>" +
        '<div class="lab-material-link">' + esc(m.link) + "</div>" +
      "</div>";
    var details = $("lab-copy-details");
    var fullEl = $("lab-full-copy");
    if (details && fullEl) {
      if (copy) {
        details.classList.remove("hidden");
        $("lab-copy-summary").textContent = isTL
          ? "逐字口播稿 · 时间线（共 " + copy.length + " 字，点击展开/收起）"
          : "当前文案（非逐字稿，" + copy.length + " 字）";
        if (isTL) fullEl.innerHTML = renderTimelineCopyHtml(copy);
        else fullEl.textContent = copy;
      } else {
        details.classList.add("hidden");
        fullEl.textContent = "";
      }
    }
    var statusEl = $("lab-copy-status");
    if (statusEl && labMaterial === m && !labCopyBusy) {
      var triedMiss = copy && labCopySessionMiss[String(m.id || m.link || "")] === copy;
      statusEl.textContent = isTL
        ? "一字不差逐字稿已就绪（带时间线，" + copy.length + " 字），已自动带入拆解 Prompt。"
        : (triedMiss
          ? "已提取文案，但未检测到口播人声（纯音乐/纯画面或图文笔记）。可点「重新提取逐字稿」重试。"
          : (copy ? "当前是摘要/简介，正在自动升级为带时间线的逐字口播稿（约需 1 分钟）…" : "正在自动提取逐字口播稿（约需 1 分钟），无需手动粘贴。"));
    }
    var fixBtn = $("lab-fix-copy");
    if (fixBtn) fixBtn.classList.remove("hidden");
  }

  var labCopyBusy = false;
  var labCopySessionMiss = {};
  function ensureLabCopy(m, force) {
    if (!m || !isLabPlatform(m)) return Promise.resolve("");
    var cur = (m.copy_text || "").trim();
    var missKey = String(m.id || m.link || "");
    if (!force && cur && isTimelineCopy(cur)) return Promise.resolve(cur);
    if (!force && cur && labCopySessionMiss[missKey] === cur) return Promise.resolve(cur);
    if (!/^https?:\/\//i.test(m.link || "")) return Promise.resolve("");
    if (labCopyBusy) return Promise.resolve(cur);
    labCopyBusy = true;
    var statusEl = $("lab-copy-status");
    var fixBtn = $("lab-fix-copy");
    if (fixBtn) fixBtn.disabled = true;
    if (statusEl) statusEl.textContent = "正在提取音频并转写一字不差的逐字稿（约 1 分钟，完成后自动按时间线填入）…";
    return sb.functions.invoke("extract-cover", { body: { url: m.link, forceTranscript: Boolean(force) } }).then(function (res) {
      labCopyBusy = false;
      if (fixBtn) fixBtn.disabled = false;
      var d = res && res.data;
      var copy = String((d && d.copy_text) || "").trim();
      if (copy) {
        if (isTimelineCopy(copy)) delete labCopySessionMiss[missKey];
        else labCopySessionMiss[missKey] = copy;
        m.copy_text = copy;
        var inList = materials.filter(function (x) { return x.id === m.id; })[0];
        if (inList) inList.copy_text = copy;
        sb.from("materials").update({ copy_text: copy }).eq("id", m.id).then(function (r) {
          if (r && r.error && statusEl && labMaterial === m) {
            statusEl.textContent = "文案已提取，但回填素材库失败：" + r.error.message;
          }
        });
        if (labMaterial === m) {
          renderLabMaterial(m);
          if (!isTimelineCopy(copy) && statusEl) {
            statusEl.textContent = "已提取文案，但暂未拿到逐字稿（可点「重新提取逐字稿」重试）。";
          }
        }
        return copy;
      }
      if (statusEl && labMaterial === m) statusEl.textContent = "这条暂时没提取到逐字稿，可点「重新提取逐字稿」重试。";
      return cur;
    }).catch(function () {
      labCopyBusy = false;
      if (fixBtn) fixBtn.disabled = false;
      if (statusEl && labMaterial === m) statusEl.textContent = "逐字稿提取失败，可点「重新提取逐字稿」重试。";
      return cur;
    });
  }

  function openAiLab(m) {
    if (!hasLabAccess() || !isLabPlatform(m)) return;
    labMaterial = m;
    labRecord = null;
    $("lab-json-input").value = "";
    $("lab-status").textContent = "";
    $("lab-result").classList.add("hidden");
    $("lab-result").innerHTML = "";
    renderLabMaterial(m);
    openModal("ai-lab-modal");
    loadLabRecord(m, true);
    ensureLabCopy(m);
  }

  function loadLabRecord(m, silent) {
    if (!m) return;
    sb.from("ai_breakdowns").select("*").eq("material_id", m.id).maybeSingle().then(function (res) {
      if (res.error) {
        if (!silent) $("lab-status").textContent = "读取失败：" + res.error.message;
        return;
      }
      labRecord = res.data || null;
      labRecords[m.id] = labRecord;
      if (labRecord) {
        renderLabResult(labRecord);
        if (!silent) $("lab-status").textContent = "已读取该素材的历史拆解记录";
      } else {
        $("lab-result").classList.add("hidden");
        $("lab-result").innerHTML = "";
        if (!silent) $("lab-status").textContent = "该素材还没有保存过拆解记录";
      }
    });
  }

  function kvHtml(k, v) {
    var text = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v == null ? "" : v);
    return '<div class="lab-item"><div class="lab-item-k">' + esc(k) + '</div><div class="lab-item-v">' + esc(text) + "</div></div>";
  }
  function groupHtml(title, obj, pairs) {
    return '<div class="lab-section-title">' + esc(title) + '</div><div class="lab-grid">' +
      pairs.map(function (p) { return kvHtml(p[0], obj && obj[p[1]]); }).join("") + "</div>";
  }
  function planFields(prefix, plan) {
    return [
      ["标题", "title", 1],
      ["封面大字（≤10字）", "cover_text", 1],
      ["黄金前 3 秒口播", "hook_3s_script", 3],
      ["结尾互动/进群引导", "ending_cta", 2]
    ].map(function (f) {
      return '<label>' + esc(f[0]) + '<textarea class="lab-plan-field" data-field="' + f[1] +
        '" rows="' + f[2] + '">' + esc((plan && plan[f[1]]) || "") + "</textarea></label>";
    }).join("");
  }

  function renderLabResult(rec) {
    var plans = Array.isArray(rec.rewrite_plans) ? rec.rewrite_plans : [];
    var html = '<div class="lab-section-title">拆解结果</div>';
    html += groupHtml("① 选题自检", rec.topic_check, [
      ["高频痛点 / 信息差", "is_high_frequency"], ["目标人群", "target_audience"],
      ["结果预期", "expected_result"], ["能否做成系列", "is_series"]
    ]);
    html += groupHtml("② 标题与封面分析", rec.title_cover_analysis, [
      ["情绪类型", "emotion_type"], ["封面大字 / 核心词", "cover_core_word"],
      ["信息密度", "info_density"], ["平台提示", "platform_tip"]
    ]);
    html += groupHtml("③ 黄金前 3 秒钩子", rec.hook_3s, [
      ["钩子类型", "type"], ["前3秒原话", "original_line"]
    ]);
    html += groupHtml("④ 口播 / 内容结构拆解", rec.script_structure, [
      ["[黄金前3秒留人]", "hook"], ["[痛点放大/背景铺垫]", "pain_point"],
      ["[核心干货/案例拆解]", "core_value"], ["[互动/私信/进圈引导]", "cta"]
    ]);
    html += groupHtml("⑤ 互动与合规自检", rec.interaction_compliance, [
      ["评论/转发触发点", "trigger"], ["敏感词风险", "risk_words"], ["安全替换建议", "safe_replacement"]
    ]);
    html += '<div class="lab-section-title">⑥ 仿写方案（可直接编辑后保存）</div>';
    html += plans.map(function (p, i) {
      return '<div class="lab-plan" data-plan="' + i + '">' +
        '<div class="lab-plan-head"><span>方案 ' + (i + 1) + '</span>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-copy-plan="' + i + '">复制本套文案</button></div>' +
        planFields("p" + i, p) + "</div>";
    }).join("") || '<p class="hint-text">AI 未返回仿写方案</p>';
    html += '<div class="lab-btn-row">' +
      '<button id="lab-save-plans" class="btn btn-primary" type="button">保存仿写修改</button>' +
      '<button id="lab-copy-tsv" class="btn btn-ghost" type="button">一键复制为 Excel 追踪表行（TSV）</button>' +
      "</div>";
    $("lab-result").innerHTML = html;
    $("lab-result").classList.remove("hidden");

    Array.prototype.forEach.call(document.querySelectorAll("#lab-result [data-copy-plan]"), function (btn) {
      btn.addEventListener("click", function () {
        var plan = collectPlans()[Number(btn.getAttribute("data-copy-plan"))];
        if (!plan) return;
        copyText("标题：" + plan.title + "\n封面大字：" + plan.cover_text +
          "\n黄金前3秒口播：" + plan.hook_3s_script + "\n结尾引导：" + plan.ending_cta, "本套仿写文案已复制");
      });
    });
    $("lab-save-plans").addEventListener("click", saveEditedPlans);
    $("lab-copy-tsv").addEventListener("click", copyLabTsv);
  }

  function collectPlans() {
    return Array.prototype.map.call(document.querySelectorAll("#lab-result .lab-plan"), function (el) {
      var p = {};
      Array.prototype.forEach.call(el.querySelectorAll(".lab-plan-field"), function (ta) {
        p[ta.getAttribute("data-field")] = ta.value.trim();
      });
      return p;
    });
  }

  function saveEditedPlans() {
    if (!labRecord || !labMaterial) return;
    var plans = collectPlans();
    var raw = labRecord.raw_json && typeof labRecord.raw_json === "object" ? labRecord.raw_json : {};
    raw.rewrite_plans = plans;
    sb.from("ai_breakdowns").update({ rewrite_plans: plans, raw_json: raw })
      .eq("id", labRecord.id).then(function (res) {
        if (res.error) { toast("保存失败：" + res.error.message); return; }
        labRecord.rewrite_plans = plans;
        labRecord.raw_json = raw;
        toast("仿写修改已保存");
      });
  }

  function copyLabTsv() {
    if (!labMaterial) return;
    var plans = collectPlans();
    var rows = plans.map(function (p) {
      return [
        PLATFORMS[labMaterial.platform] || labMaterial.platform,
        labMaterial.link || "",
        p.title || "",
        p.cover_text || "",
        p.hook_3s_script || "",
        p.ending_cta || "",
        fmtDate(labRecord && labRecord.updated_at ? labRecord.updated_at : new Date().toISOString()),
        String(labMaterial.likes || 0)
      ].map(function (v) { return String(v).replace(/[\t\r\n]+/g, " "); }).join("\t");
    });
    if (!rows.length) { toast("暂无仿写方案可复制"); return; }
    copyText(rows.join("\n"), "已复制 " + rows.length + " 行 TSV，可直接粘贴到 Excel");
  }

  function saveLabFromJson() {
    if (!labMaterial || !hasLabAccess()) return;
    var obj;
    try { obj = parseAiJson($("lab-json-input").value); }
    catch (e) { $("lab-status").textContent = e.message; return; }
    var plans = Array.isArray(obj.rewrite_plans) ? obj.rewrite_plans : [];
    var payload = {
      material_id: labMaterial.id,
      created_by: me.id,
      platform: labMaterial.platform,
      topic_check: obj.topic_check || {},
      title_cover_analysis: obj.title_cover_analysis || {},
      hook_3s: obj.hook_3s || {},
      script_structure: obj.script_structure || {},
      interaction_compliance: obj.interaction_compliance || {},
      rewrite_plans: plans,
      raw_json: obj
    };
    $("lab-status").textContent = "正在保存…";
    sb.from("ai_breakdowns").upsert(payload, { onConflict: "material_id" }).select("*").single()
      .then(function (res) {
        if (res.error) { $("lab-status").textContent = "保存失败：" + res.error.message; return; }
        labRecord = res.data;
        labRecords[labMaterial.id] = labRecord;
        $("lab-status").textContent = "已保存到拆解台（同一素材再次保存会覆盖更新）";
        renderLabResult(labRecord);
      });
  }

  // ---------- 登录 / 注册 ----------
  function setAuthMode(mode) {
    authMode = mode;
    $("tab-login").classList.toggle("active", mode === "login");
    $("tab-register").classList.toggle("active", mode === "register");
    $("auth-submit").textContent = mode === "login" ? "登录" : "注册";
    $("auth-error").textContent = "";
    $("auth-hint").textContent = mode === "register"
      ? "注册后需要管理员审核通过才能进素材库。"
      : "";
  }

  function submitAuth(e) {
    e.preventDefault();
    var email = $("auth-email").value.trim();
    var password = $("auth-password").value;
    $("auth-error").textContent = "";
    $("auth-submit").disabled = true;
    var done = function () { $("auth-submit").disabled = false; };
    if (authMode === "login") {
      sb.auth.signInWithPassword({ email: email, password: password }).then(function (res) {
        done();
        if (res.error) $("auth-error").textContent = "登录失败：" + translateAuthError(res.error.message);
      });
    } else {
      sb.auth.signUp({ email: email, password: password }).then(function (res) {
        done();
        if (res.error) { $("auth-error").textContent = "注册失败：" + translateAuthError(res.error.message); return; }
        if (res.data && res.data.session) {
          toast("注册成功");
          // onAuthStateChange 会接着处理（第一个账号是管理员，其他人进待审核页）
        } else {
          $("auth-hint").textContent = "注册成功！请去邮箱点确认链接，然后回来登录。（如果管理员关掉了邮箱确认，直接登录即可）";
          setAuthMode("login");
        }
      });
    }
  }

  function translateAuthError(msg) {
    if (/Invalid login credentials/i.test(msg)) return "邮箱或密码不对。";
    if (/Email not confirmed/i.test(msg)) return "邮箱还没确认，请先去邮箱点确认链接。";
    if (/User already registered/i.test(msg)) return "这个邮箱已经注册过了，直接登录。";
    if (/Password should be at least/i.test(msg)) return "密码至少 6 位。";
    return msg;
  }

  function logout() {
    sb.auth.signOut().then(function () {
      me = null; myProfile = null; materials = [];
      show("auth-view");
    });
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    $("tab-login").addEventListener("click", function () { setAuthMode("login"); });
    $("tab-register").addEventListener("click", function () { setAuthMode("register"); });
    $("auth-form").addEventListener("submit", submitAuth);
    $("btn-logout").addEventListener("click", logout);
    $("pending-logout").addEventListener("click", logout);
    $("pending-refresh").addEventListener("click", function () { if (me) loadMyProfile(); });

    Array.prototype.forEach.call(document.querySelectorAll("#platform-tabs .ptab"), function (btn) {
      btn.addEventListener("click", function () {
        Array.prototype.forEach.call(document.querySelectorAll("#platform-tabs .ptab"), function (b) {
          b.classList.toggle("active", b === btn);
        });
        filter.platform = btn.getAttribute("data-platform");
        render();
      });
    });
    $("search-input").addEventListener("input", function (e) {
      filter.search = e.target.value.trim();
      render();
    });
    $("status-filter").addEventListener("change", function (e) {
      filter.status = e.target.value; render();
    });
    $("sort-select").addEventListener("change", function (e) {
      filter.sort = e.target.value; render();
    });

    $("btn-add").addEventListener("click", function () { openEdit(null); });
    $("btn-export").addEventListener("click", exportExcel);
    $("edit-form").addEventListener("submit", submitEdit);
    $("f-cover").addEventListener("input", updateCoverPreview);
    $("f-link").addEventListener("input", onLinkInput);
    $("f-link").addEventListener("paste", function () { setTimeout(onLinkInput, 0); });
    $("btn-extract-cover").addEventListener("click", function () { tryExtractCover("", true); });
    $("d-edit").addEventListener("click", function () {
      var m = materials.filter(function (x) { return x.id === detailId; })[0];
      if (m) openEdit(m);
    });
    $("d-delete").addEventListener("click", deleteDetail);
    $("d-ai-lab").addEventListener("click", function () {
      var m = materials.filter(function (x) { return x.id === detailId; })[0];
      if (m) { closeModal("detail-modal"); openAiLab(m); }
    });
    $("btn-admin").addEventListener("click", openAdmin);
    $("btn-ai-lab").addEventListener("click", openAiPicker);
    $("picker-search").addEventListener("input", function (e) { renderAiPicker(e.target.value); });
    $("lab-copy-prompt").addEventListener("click", function () {
      if (!labMaterial) return;
      ensureLabCopy(labMaterial).then(function (copy) {
        copyText(buildLabPrompt(labMaterial, copy), "拆解 Prompt 已复制，发给大模型即可");
      });
    });
    $("lab-fix-copy").addEventListener("click", function () {
      if (!labMaterial) return;
      ensureLabCopy(labMaterial, true).then(function (copy) {
        if (copy) toast(isTimelineCopy(copy) ? "已重新提取并填充时间线逐字稿" : "已提取文案");
      });
    });
    $("lab-auto").addEventListener("click", autoBreakdownPlaceholder);
    $("lab-parse-save").addEventListener("click", saveLabFromJson);
    $("lab-reload").addEventListener("click", function () {
      if (labMaterial) loadLabRecord(labMaterial, false);
    });

    Array.prototype.forEach.call(document.querySelectorAll("[data-close]"), function (btn) {
      btn.addEventListener("click", function () { closeModal(btn.getAttribute("data-close")); });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".modal"), function (modal) {
      modal.addEventListener("click", function (e) {
        if (e.target === modal) modal.classList.add("hidden");
      });
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})();
