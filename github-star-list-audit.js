(async () => {
  "use strict";

  /**
   * GitHub Star Lists 审计脚本
   * 用途：
   * 1. 统计每个 Star List 的仓库数量
   * 2. 找出同一个仓库被放进多个列表的情况
   * 3. 找出“列表里有，但全部 Stars 里没有”的异常仓库，例如仓库 404 后残留在列表里
   * 4. 找出“全部 Stars 里有，但没有放进任何列表”的未归类仓库
   *
   * 使用方式：
   * 打开 https://github.com/你的用户名?tab=stars
   * 然后在浏览器控制台 Console 中完整粘贴运行。
   */

  const CONFIG = {
    // 留空会自动从当前 URL 或页面里识别用户名。
    USERNAME: "",

    // 留空表示自动审计所有 Star Lists。
    // 也可以只审计指定列表名或 slug，例如：["Mac", "Tool"]
    ONLY_LISTS: [],

    // 是否自动下载 JSON 报告。
    AUTO_DOWNLOAD_JSON: true,

    // 抓取分页的最大页数，防止极端情况下死循环。
    MAX_PAGES: 30,

    // 请求间隔，单位毫秒。数量很大时可以调高。
    REQUEST_DELAY_MS: 500,

    // 是否在控制台输出更详细的抓取过程。
    VERBOSE: true,
  };

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  function log(...args) {
    if (CONFIG.VERBOSE) console.log(...args);
  }

  function warn(...args) {
    console.warn(...args);
  }

  function nowText() {
    const d = new Date();
    const pad = n => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function safeFileTime() {
    return new Date().toISOString().replace(/[:.]/g, "-");
  }

  function getUsername() {
    if (CONFIG.USERNAME && CONFIG.USERNAME.trim()) return CONFIG.USERNAME.trim();

    const pathParts = location.pathname.split("/").filter(Boolean);
    if (pathParts[0] === "stars" && pathParts[1]) return pathParts[1];

    const starLink = [...document.querySelectorAll('a[href^="/stars/"]')]
      .map(a => a.getAttribute("href"))
      .find(href => /^\/stars\/[^/]+/.test(href));

    if (starLink) return starLink.split("/").filter(Boolean)[1];

    throw new Error("无法自动识别用户名。请把 CONFIG.USERNAME 手动改成你的 GitHub 用户名后再运行。");
  }

  function toAbsoluteUrl(href, base = location.origin) {
    return new URL(href, base).href;
  }

  function addOrSetPageParam(url, page) {
    const u = new URL(url, location.origin);
    u.searchParams.set("page", String(page));
    return u.href;
  }

  function normalizeRepoPath(href) {
    try {
      const url = new URL(href, location.origin);
      if (url.hostname !== location.hostname) return null;

      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length !== 2) return null;

      const [owner, repo] = parts;

      const blockedOwners = new Set([
        "stars",
        "topics",
        "features",
        "marketplace",
        "pricing",
        "explore",
        "collections",
        "new",
        "settings",
        "notifications",
        "pulls",
        "issues",
        "codespaces",
        "sponsors",
        "orgs",
        "users",
        "login",
        "signup",
        "apps",
        "account",
        "dashboard",
        "events",
        "organizations",
        "search",
        "security",
        "customer-stories",
        "enterprise",
        "site",
      ]);

      if (blockedOwners.has(owner)) return null;
      if (!owner || !repo) return null;
      if (repo === "lists") return null;

      return `${owner}/${repo}`;
    } catch {
      return null;
    }
  }

  function extractReposFromDocument(doc) {
    const repos = new Set();

    const links = [
      ...doc.querySelectorAll('a[data-hovercard-type="repository"]'),
      ...doc.querySelectorAll('a[href^="/"]'),
    ];

    for (const a of links) {
      const repo = normalizeRepoPath(a.getAttribute("href"));
      if (repo) repos.add(repo);
    }

    return repos;
  }

  function findNextUrl(doc, currentUrl) {
    const next =
      doc.querySelector('a[rel="next"]') ||
      doc.querySelector(".pagination a.next_page") ||
      [...doc.querySelectorAll("a[href]")].find(a => {
        const text = a.textContent.replace(/\s+/g, " ").trim().toLowerCase();
        return text === "next" || text === "next ›" || text === "下一页";
      });

    if (!next) return null;
    const href = next.getAttribute("href");
    if (!href) return null;
    return toAbsoluteUrl(href, currentUrl);
  }

  async function fetchDocument(url, label) {
    log(`正在抓取 ${label}：`, url);

    const res = await fetch(url, {
      credentials: "include",
      headers: {
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    const html = await res.text();

    if (!res.ok) {
      warn(`抓取失败：${label}，HTTP ${res.status}，URL：${url}`);
    }

    return new DOMParser().parseFromString(html, "text/html");
  }

  function cleanListName(text, slug) {
    let name = String(text || "")
      .replace(/\s+/g, " ")
      .trim();

    name = name
      .replace(/\s+\d+\s*个仓库\s*$/i, "")
      .replace(/\s+\d+\s*repositories\s*$/i, "")
      .replace(/\s+\d+\s*repository\s*$/i, "")
      .replace(/\s+\d+\s*repos\s*$/i, "")
      .trim();

    return name || slug;
  }

  function extractDisplayCount(text) {
    const s = String(text || "").replace(/\s+/g, " ").trim();

    const zh = s.match(/(\d+)\s*个仓库/);
    if (zh) return Number(zh[1]);

    const en = s.match(/(\d+)\s*(repositories|repository|repos)\b/i);
    if (en) return Number(en[1]);

    return null;
  }

  function extractListLinksFromDocument(doc, username) {
    const map = new Map();
    const listPathPrefix = `/stars/${username}/lists/`;

    for (const a of doc.querySelectorAll("a[href]")) {
      const hrefRaw = a.getAttribute("href");
      if (!hrefRaw) continue;

      let url;
      try {
        url = new URL(hrefRaw, location.origin);
      } catch {
        continue;
      }

      if (url.hostname !== location.hostname) continue;
      if (!url.pathname.startsWith(listPathPrefix)) continue;

      const slug = decodeURIComponent(url.pathname.slice(listPathPrefix.length).split("/")[0] || "");
      if (!slug) continue;

      const rawText = a.textContent || "";
      const name = cleanListName(rawText, slug);
      const displayCount = extractDisplayCount(rawText);
      const href = `${location.origin}/stars/${username}/lists/${encodeURIComponent(slug)}`;

      if (!map.has(slug)) {
        map.set(slug, {
          清单名称: name,
          清单标识: slug,
          清单地址: href,
          页面显示数量: displayCount,
        });
      } else {
        const old = map.get(slug);
        if (!old.页面显示数量 && displayCount !== null) old.页面显示数量 = displayCount;
        if (old.清单名称 === slug && name !== slug) old.清单名称 = name;
      }
    }

    return map;
  }

  async function getAllListLinks(username) {
    const baseStarsUrl = `${location.origin}/stars/${username}`;
    const baseDoc = await fetchDocument(baseStarsUrl, "Stars 首页");

    const currentMap = extractListLinksFromDocument(document, username);
    const baseMap = extractListLinksFromDocument(baseDoc, username);

    const merged = new Map([...currentMap, ...baseMap]);
    let lists = [...merged.values()];

    if (CONFIG.ONLY_LISTS.length > 0) {
      const wanted = new Set(CONFIG.ONLY_LISTS.map(x => String(x).toLowerCase()));
      lists = lists.filter(item => {
        return (
          wanted.has(String(item.清单名称).toLowerCase()) ||
          wanted.has(String(item.清单标识).toLowerCase())
        );
      });
    }

    lists.sort((a, b) => a.清单名称.localeCompare(b.清单名称, "zh-Hans-CN"));
    return lists;
  }

  async function fetchReposFromPagedWeb(startUrl, label) {
    const repos = new Set();
    const seenUrls = new Set();

    let url = startUrl;
    let page = 1;

    while (url && page <= CONFIG.MAX_PAGES) {
      if (seenUrls.has(url)) break;
      seenUrls.add(url);

      const before = repos.size;
      const doc = await fetchDocument(url, `${label} 第 ${page} 页`);
      const pageRepos = extractReposFromDocument(doc);

      for (const repo of pageRepos) repos.add(repo);

      const nextUrl = findNextUrl(doc, url);

      if (nextUrl && !seenUrls.has(nextUrl)) {
        url = nextUrl;
      } else {
        const currentPage = Number(new URL(url).searchParams.get("page") || page || 1);
        const manualNextUrl = addOrSetPageParam(startUrl, currentPage + 1);

        // 如果这一页没有任何新增仓库，继续翻页通常没有意义，直接停止。
        if (repos.size === before) break;

        // 没有 next 按钮时，尝试手动 page+1，兼容某些 GitHub 页面结构变化。
        url = manualNextUrl;
      }

      page += 1;
      await sleep(CONFIG.REQUEST_DELAY_MS);
    }

    if (page > CONFIG.MAX_PAGES) {
      warn(`${label} 已达到最大分页限制 ${CONFIG.MAX_PAGES}，可能没有抓完。`);
    }

    return repos;
  }

  async function fetchAllStarredReposFromApi(username) {
    const repos = new Set();
    const errors = [];

    for (let page = 1; page <= CONFIG.MAX_PAGES; page++) {
      const url = `https://api.github.com/users/${encodeURIComponent(username)}/starred?per_page=100&page=${page}`;
      log(`正在通过 GitHub API 抓取全部 Stars 第 ${page} 页：`, url);

      const res = await fetch(url, {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });

      if (!res.ok) {
        const text = await res.text();
        errors.push({ page, status: res.status, message: text.slice(0, 500) });
        warn("GitHub API 请求失败：", res.status, text.slice(0, 500));
        break;
      }

      const data = await res.json();
      for (const repo of data) {
        if (repo && repo.full_name) repos.add(repo.full_name);
      }

      if (!Array.isArray(data) || data.length < 100) break;
      await sleep(CONFIG.REQUEST_DELAY_MS);
    }

    return { repos, errors };
  }

  function downloadJson(data, filename) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  const startTime = nowText();
  const username = getUsername();

  console.group("GitHub Star Lists 审计开始");
  console.log("用户名：", username);
  console.log("开始时间：", startTime);

  const lists = await getAllListLinks(username);

  if (lists.length === 0) {
    console.groupEnd();
    throw new Error("没有识别到任何 Star List。请确认你在 https://github.com/stars/你的用户名 页面运行，或者手动检查页面是否加载完成。");
  }

  console.log("识别到的清单：");
  console.table(lists);

  const listSummaries = [];
  const repoToLists = new Map();
  const allListedRepos = new Set();

  for (const list of lists) {
    const repos = await fetchReposFromPagedWeb(list.清单地址, `清单 ${list.清单名称}`);

    for (const repo of repos) {
      allListedRepos.add(repo);
      if (!repoToLists.has(repo)) repoToLists.set(repo, []);
      repoToLists.get(repo).push(list);
    }

    listSummaries.push({
      清单名称: list.清单名称,
      清单标识: list.清单标识,
      页面显示数量: list.页面显示数量,
      实际抓取数量: repos.size,
      显示与抓取差值: typeof list.页面显示数量 === "number" ? list.页面显示数量 - repos.size : null,
      清单地址: list.清单地址,
      仓库列表: [...repos].sort(),
    });
  }

  const duplicateRepos = [...repoToLists.entries()]
    .filter(([, listsForRepo]) => listsForRepo.length > 1)
    .map(([repo, listsForRepo]) => ({
      仓库: repo,
      出现次数: listsForRepo.length,
      所在清单: listsForRepo.map(x => x.清单名称).join(", "),
      所在清单标识: listsForRepo.map(x => x.清单标识).join(", "),
    }))
    .sort((a, b) => b.出现次数 - a.出现次数 || a.仓库.localeCompare(b.仓库));

  const totalListItems = listSummaries.reduce((sum, item) => sum + item.实际抓取数量, 0);
  const uniqueListedReposCount = allListedRepos.size;
  const duplicateExtra = totalListItems - uniqueListedReposCount;

  const apiResult = await fetchAllStarredReposFromApi(username);
  const apiStars = apiResult.repos;

  // 网页抓取使用登录态，理论上更接近在 GitHub 页面看到的结果。
  // 但 GitHub 页面分页结构有时会变，所以如果网页抓取数量明显偏小，会自动用 API 结果作为对比基准。
  const webStarsUrl = `${location.origin}/stars/${username}`;
  const webStars = await fetchReposFromPagedWeb(webStarsUrl, "网页全部 Stars");

  const baselineStars = webStars.size >= apiStars.size ? webStars : apiStars;
  const baselineSource = webStars.size >= apiStars.size ? "GitHub 网页全部 Stars" : "GitHub API 全部 Stars";

  const listedButNotInBaselineStars = [...allListedRepos]
    .filter(repo => !baselineStars.has(repo))
    .map(repo => ({
      仓库: repo,
      所在清单: repoToLists.get(repo).map(x => x.清单名称).join(", "),
      所在清单标识: repoToLists.get(repo).map(x => x.清单标识).join(", "),
      可能原因: "仓库已删除、仓库转私有、作者账号不可访问、取消 Star 后清单残留，或 GitHub 清单数据未同步",
    }))
    .sort((a, b) => a.仓库.localeCompare(b.仓库));

  const baselineStarsButNotListed = [...baselineStars]
    .filter(repo => !allListedRepos.has(repo))
    .map(repo => ({
      仓库: repo,
      状态: "已 Star，但没有出现在任何已审计清单中",
    }))
    .sort((a, b) => a.仓库.localeCompare(b.仓库));

  const countMismatches = listSummaries
    .filter(item => typeof item.显示与抓取差值 === "number" && item.显示与抓取差值 !== 0)
    .map(item => ({
      清单名称: item.清单名称,
      清单标识: item.清单标识,
      页面显示数量: item.页面显示数量,
      实际抓取数量: item.实际抓取数量,
      显示与抓取差值: item.显示与抓取差值,
      清单地址: item.清单地址,
    }));

  const endTime = nowText();

  const summary = {
    用户名: username,
    开始时间: startTime,
    结束时间: endTime,
    识别到的清单数量: lists.length,
    所有清单条目总数: totalListItems,
    清单去重后仓库数: uniqueListedReposCount,
    重复归类多出来的次数: duplicateExtra,
    重复归类仓库数量: duplicateRepos.length,
    GitHub_API_全部Stars数量: apiStars.size,
    GitHub_网页全部Stars数量: webStars.size,
    全部Stars对比基准来源: baselineSource,
    全部Stars对比基准数量: baselineStars.size,
    清单里有但全部Stars没有的数量: listedButNotInBaselineStars.length,
    全部Stars有但清单里没有的数量: baselineStarsButNotListed.length,
    清单显示数量与实际抓取不一致的清单数量: countMismatches.length,
    API抓取错误数量: apiResult.errors.length,
  };

  const report = {
    说明: "本报告只读取 GitHub 页面和公开 API，不会修改你的 Star 或 Star List。",
    汇总: summary,
    每个清单统计: listSummaries.map(({ 仓库列表, ...rest }) => rest),
    清单显示数量与实际抓取不一致: countMismatches,
    重复归类的仓库: duplicateRepos,
    清单里有但全部Stars没有: listedButNotInBaselineStars,
    全部Stars有但清单里没有: baselineStarsButNotListed,
    GitHub_API_抓取错误: apiResult.errors,
    原始数据: {
      所有清单仓库: [...allListedRepos].sort(),
      GitHub_API_全部Stars仓库: [...apiStars].sort(),
      GitHub_网页全部Stars仓库: [...webStars].sort(),
      每个清单仓库: Object.fromEntries(
        listSummaries.map(item => [item.清单名称, item.仓库列表])
      ),
    },
  };

  window.__githubStarListAuditReport = report;

  console.log("每个清单统计：");
  console.table(report.每个清单统计);

  console.log("重复归类的仓库：");
  console.table(report.重复归类的仓库);

  console.log("清单里有，但全部 Stars 没有：");
  console.table(report.清单里有但全部Stars没有);

  console.log("全部 Stars 有，但清单里没有：");
  console.table(report.全部Stars有但清单里没有);

  console.log("清单显示数量与实际抓取不一致：");
  console.table(report.清单显示数量与实际抓取不一致);

  console.log("汇总：");
  console.table(report.汇总);

  console.log("完整报告已保存到 window.__githubStarListAuditReport");

  if (CONFIG.AUTO_DOWNLOAD_JSON) {
    const filename = `github-star-list-audit-${username}-${safeFileTime()}.json`;
    downloadJson(report, filename);
    console.log("已生成 JSON 下载文件：", filename);
  }

  console.groupEnd();
})();
