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

  function enterApp() {
    show("app-view");
    var roleBadge = '<span class="role-badge' + (myProfile.role === "member" ? " member" : "") + '">' +
      ROLES[myProfile.role] + "</span>";
    $("user-chip").innerHTML = '<span class="user-email">' + esc(myProfile.email) + "</span>" + roleBadge;
    $("btn-admin").classList.toggle("hidden", myProfile.role !== "admin");
    loadAll();
  }

  function loadAll() {
    $("loading").classList.remove("hidden");
    Promise.all([
      sb.from("materials").select("*").order("created_at", { ascending: false }).limit(2000),
      sb.from("profiles").select("id,email,display_name,role")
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
    hint.textContent = pendingSave ? "正在提取封面和数据，请稍候…" : "正在自动提取封面…";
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
        hint.textContent = got.length
          ? "已自动提取：" + got.join("、") + "。"
          : "这条没提取到封面和数据（小红书/视频号经常拿不到），可以手动填，或者先空着。";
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
            actions += '<button class="btn btn-ghost btn-sm" data-act="pending" data-id="' + p.id + '">停用</button>';
            actions += '<button class="btn btn-ghost btn-sm" data-act="admin" data-id="' + p.id + '">设为管理员</button>';
          }
          if (p.role === "admin") {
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
          changeRole(btn.getAttribute("data-id"), btn.getAttribute("data-act"));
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
    $("btn-admin").addEventListener("click", openAdmin);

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
