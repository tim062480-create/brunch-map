// 早午餐和下午茶go! 網頁程式：讀 data/processed/shops.json，畫地圖和清單，依條件篩選。
// 沒有建置步驟。改了這個檔或 style.css，要一起改 index.html 裡的 ?v=日期。
(() => {
  const DAYS = "日一二三四五六"; // Date.getDay() 的順序
  const $ = (s) => document.querySelector(s);
  const state = { cats: new Set(), area: "", budget: 0, fit: "", sort: "rec", open: false, nochain: false, q: "", pos: null, sel: null, day: null };
  let shops = [], markers = {};
  state.feats = new Set(); state.favonly = false; state.hidevisited = false; state.limit = 60;
  // 收藏和「去過了」只存在這台裝置的瀏覽器裡（localStorage），不會上傳
  const store = (key) => {
    let set;
    try { set = new Set(JSON.parse(localStorage.getItem(key) || "[]")); } catch { set = new Set(); }
    return {
      has: (id) => set.has(id),
      toggle: (id) => { set.has(id) ? set.delete(id) : set.add(id); try { localStorage.setItem(key, JSON.stringify([...set])); } catch {} },
      size: () => set.size,
    };
  };
  const favs = store("brunch-fav"), visited = store("brunch-visited");

  // 打開時看宜蘭；最遠只能縮小到整個台灣，也不能拖出台灣（使用者 2026-11-28）
  const YILAN = L.latLngBounds([24.40, 121.55], [24.92, 121.88]);
  const TAIWAN = L.latLngBounds([21.85, 119.95], [25.35, 122.05]);
  const map = L.map("map", { maxBounds: TAIWAN.pad(0.15), maxBoundsViscosity: 1 }).fitBounds(YILAN);
  // 最小縮放＝剛好看得到整個台灣（依地圖大小算，手機和電腦不一樣）
  const limitZoom = () => map.setMinZoom(map.getBoundsZoom(TAIWAN, false));
  limitZoom();
  window.addEventListener("resize", limitZoom);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    updateWhenIdle: true, keepBuffer: 3, // 滑動時不一直抓新圖磚，停下來才補
    maxZoom: 19, attribution: "© OpenStreetMap",
  }).addTo(map);
  const layer = L.layerGroup().addTo(map);
  const dots = L.canvas({ padding: 0.3 });
  let current = [];
  let meMarker = null;

  // 台灣時間的「星期幾、今天第幾分鐘」
  function nowTW() {
    const d = new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000);
    return { day: d.getDay(), min: d.getHours() * 60 + d.getMinutes() };
  }
  // 回傳 {open, text}；跨午夜的時段記在前一天（關門時間超過 1440）
  function openStatus(s) {
    if (!Object.keys(s.open_hours).length) return { open: false, text: "營業時間未列" };
    const { day, min } = nowTW();
    const today = s.open_hours[DAYS[day]] || [], yest = s.open_hours[DAYS[(day + 6) % 7]] || [];
    const hm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    // 剩不到一小時打烊、或一小時內開門，直接講還有幾分鐘
    const openText = (left, c) => left <= 60
      ? { open: true, soon: true, text: `快打烊了，還有 ${left} 分鐘（${hm(c)}）` }
      : { open: true, text: `營業中，${hm(c)} 打烊` };
    for (const [o, c] of yest) if (c > 1440 && min < c - 1440) return openText(c - 1440 - min, c);
    for (const [o, c] of today) if (min >= o && min < c) return openText(c - min, c);
    const next = today.find(([o]) => o > min);
    if (next) return next[0] - min <= 60
      ? { open: false, soon: true, text: `再 ${next[0] - min} 分鐘開門（${hm(next[0])}）` }
      : { open: false, text: `休息中，今天 ${hm(next[0])} 開` };
    for (let i = 1; i <= 7; i++) {
      const sp = s.open_hours[DAYS[(day + i) % 7]] || [];
      if (sp.length) return { open: false, text: `休息中，${i === 1 ? "明天" : "週" + DAYS[(day + i) % 7]} ${hm(sp[0][0])} 開` };
    }
    return { open: false, text: "休息中" };
  }
  function dist(a, b) { // 公里
    const R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const priceText = (s) => (s.price ? `每人約 $${s.price[0]}–${s.price[1]}` : "價位未列");
  const ratingNum = (s) => parseFloat(s.rating) || 0;
  // Google 評論則數（"4.8(1,366)" → 1366），代表多少人關注這家店
  const reviewNum = (s) => +((s.rating || "").match(/\(([\d,]+)\)/) || [0, "0"])[1].replace(/,/g, "");
  const MODES = [["driving", "🚗 開車"], ["two-wheeler", "🛵 機車"], ["bicycling", "🚲 腳踏車"], ["walking", "🚶 走路"]];

  // 搜尋前把常見簡體字換成繁體（2026-12-01 手機模擬測試：「撸LALA」「咖啡厅」找不到）
  const S2T = Object.fromEntries([..."厅撸点饭鸡汤烧馆门东罗兰宁乐书饼华号区县车湾贝鲜虾肠酱腊龙凤丝绿红黄蓝闲轻乡园团圆万岁宫庄颜觉梦约会亲儿"].map((c, i) => [c, "廳擼點飯雞湯燒館門東羅蘭寧樂書餅華號區縣車灣貝鮮蝦腸醬臘龍鳳絲綠紅黃藍閒輕鄉園團圓萬歲宮莊顏覺夢約會親兒"[i]]));
  const toTrad = (x) => x.replace(/./g, (c) => S2T[c] || c);
  function filtered() {
    const q = toTrad(state.q.trim().toLowerCase());
    let out = shops.filter((s) => {
      if (state.cats.size && !s.cats.some((c) => state.cats.has(c))) return false;
      if (state.area && s.area !== state.area) return false;
      if (state.nochain && s.chain) return false;
      if (state.fit && !(s.fit || []).includes(state.fit)) return false;
      for (const f of state.feats) if (!(s.feat || []).includes(f)) return false;
      if (state.favonly && !favs.has(s.id)) return false;
      if (state.hidevisited && visited.has(s.id)) return false;
      if (state.budget && !(s.price && s.price[0] < state.budget)) return false;
      if (state.open && !openStatus(s).open) return false;
      if (state.minRating && ratingNum(s) < state.minRating) return false;
      // 搜尋店名、地址，也搜熱門菜色和菜單分類（打「鬆餅」會找到熱門菜色有鬆餅的店）
      if (state.day != null && !(s.open_hours[DAYS[state.day]] || []).length) return false;
      if (q) {
        const hay = (s.name + s.addr + s.area + (s.menu_pop || []).join("") + (s.menu_cats || []).join("")).toLowerCase();
        if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
      }
      return true;
    });
    const sort = state.sort === "near" && !state.pos ? "rec" : state.sort;
    if (state.pos) out.forEach((s) => (s._d = dist(state.pos, s)));
    out.sort(sort === "near" ? (a, b) => a._d - b._d
      : sort === "rec" ? (a, b) => (b.score || 0) - (a.score || 0) || ratingNum(b) - ratingNum(a)
      : sort === "reviews" ? (a, b) => reviewNum(b) - reviewNum(a)
      : sort === "rating" ? (a, b) => ratingNum(b) - ratingNum(a) || reviewNum(b) - reviewNum(a)
      : (a, b) => a.name.localeCompare(b.name, "zh-Hant"));
    return state.cap ? out.slice(0, state.cap) : out;
  }

  function detailHTML(s) {
    const { day } = nowTW();
    const rows = "一二三四五六日".split("").map((d) => {
      const sp = s.open_hours[d] || [];
      const hm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
      const t = sp.length ? sp.map(([o, c]) => `${hm(o)}–${hm(c)}`).join("、") : "休息";
      return `<tr class="${DAYS[day] === d ? "today" : ""}"><td>週${d}</td><td>${t}</td></tr>`;
    }).join("");
    // Google 地圖菜單分頁讀到的：熱門菜色、分類、菜單照片、店家的菜單連結（沒有文字價格）
    const menuBlock = (s) => {
      if (!s.menu_read) return "";
      const pop = s.menu_pop || [], cats = s.menu_cats || [];
      if (!pop.length && !cats.length && !s.menu_link && !s.menu_photos) return "";
      let host = "";
      try { host = s.menu_link ? new URL(s.menu_link).hostname.replace(/^www\./, "") : ""; } catch (e) {}
      // 菜單新舊（使用者 2026-11-28：一定要確認最新版本）：每張菜單照片都看過拍攝日期，取最新一張
      let fresh = "";
      if (s.menu_photos && !s.menu_dated) fresh = `<div class="meta">菜單照片的日期還沒逐張確認</div>`;
      else if (s.menu_dated && s.menu_newest) {
        const [y, mo] = s.menu_newest.split("-"), age = s.menu_age_months;
        const when = `${y}年${+mo}月（${age <= 0 ? "這個月" : age + " 個月前"}）`;
        fresh = age <= 6 ? `<div class="fresh ok">✓ 最新的菜單照片拍於 ${when}，是近期的菜單</div>`
          : age <= 12 ? `<div class="fresh mid">最新的菜單照片拍於 ${when}，價格可能已經調整</div>`
          : `<div class="fresh old">⚠️ 最新的菜單照片拍於 ${when}，超過一年，可能不是現在的菜單；請以店家連結或電話為準</div>`;
      } else if (s.menu_dated && s.menu_photos) {
        fresh = `<div class="fresh mid">Google 地圖沒有標示這些菜單照片的拍攝日期，無法確認是不是現在的菜單</div>`;
      }
      const old = s.menu_dated && s.menu_age_months > 12;
      return `<div class="menu-box"><b>🍽️ 菜單</b>
        ${fresh}
        ${pop.length ? `<div>熱門菜色：${pop.map((d) => `<span class="tag">${esc(d)}</span>`).join("")}</div>
          <div class="meta">熱門菜色是 Google 從顧客照片和評論整理的，可能包含已經沒賣的品項</div>` : ""}
        ${cats.length ? `<div class="meta">菜單分類：${esc(cats.join("、"))}</div>` : ""}
        <div class="meta">價格請看${s.menu_link ? `<a href="${esc(s.menu_link)}" target="_blank" rel="noopener">店家菜單（${esc(host)}）</a>` : ""}${
          s.menu_link && s.menu_photos ? "或" : ""}${s.menu_photos ? `<a href="${esc(s.gmaps)}" target="_blank" rel="noopener">Google 地圖的菜單照片（${s.menu_photos} 張${old ? "，偏舊" : ""}）</a>` : ""}${
          !s.menu_link && !s.menu_photos ? "店家頁面" : ""}</div>
      </div>`;
    };
    const menu = (s.menu || []).map((m) => `<tr><td>${esc(m.item)}</td><td>$${esc(m.price)}</td></tr>`).join("");
    const photo = s.img ? `<figure class="photo"><img src="${esc(s.img)}" alt="${esc(s.name)}的照片" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.remove()">
        <figcaption>照片來源：<a href="${esc(s.gmaps)}" target="_blank" rel="noopener">Google 地圖</a></figcaption></figure>`
      // 公開版沒有照片（src/build_public.py 會拿掉），改放連結
      : `<p class="photo-link"><a href="${esc(s.gmaps)}" target="_blank" rel="noopener">📷 在 Google 地圖看照片</a></p>`;
    const rec = `<div class="rec">
        <div class="rec-head">推薦指數 <b>${s.score != null ? s.score.toFixed(1) : "—"}</b> / 5${
          s.score == null ? "（Google 地圖沒有評分）" : `　<span class="meta">Google 評分 ${esc(s.rating)}</span>`}</div>
        ${s.score != null ? `<details><summary>推薦指數怎麼算的</summary><p class="about">
          (評論數 × Google 評分 + 30 × 4.3) ÷ (評論數 + 30)<br>
          這家店：(${reviewNum(s).toLocaleString()} × ${ratingNum(s)} + 129) ÷ (${reviewNum(s).toLocaleString()} + 30) = <b>${s.score.toFixed(1)}</b><br>
          意思是先假設每家店都有 30 則 4.3 星的評論，再加上它真正的評論。評論很少的店分數會靠近 4.3，評論越多越接近它自己的 Google 評分，避免只有幾則五星的店排在最前面。</p></details>` : ""}
        ${s.review ? `<p class="review">💬 ${esc(s.review)}</p>` : ""}
        ${(s.topics || []).length ? `<div class="meta">評論常提到：${s.topics.map(([t, n]) => `<span class="tag">${esc(t)} ${n}</span>`).join("")}</div>` : ""}
        ${s.review ? `<details><summary>這句評價怎麼來的</summary><p class="about">
          評論數和評分來自 Google 地圖；「最近 N 則」是在評論頁按「最新」排序後讀的前 20 則左右，
          看每則的星等和內容提到哪些面向（環境、餐點、咖啡飲品、甜點、服務、價格、等候）：4–5 星裡提到的算稱讚、1–2 星裡提到的算不滿意。
          「評論常提到」是 Google 自己整理的評論主題和則數。只記統計，不存評論原文。</p></details>` : ""}
        ${(s.reasons || []).length ? `<ul class="reasons">${s.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
        <div>適合：${(s.fit || []).length ? s.fit.map((f) => `<span class="tag fit">${esc(f)}</span>`).join("") : '<span class="meta">Google 地圖沒有標示</span>'}</div>
        ${(s.about || []).length ? `<details><summary>Google 地圖上的標示（${s.about.length} 項）</summary><p class="about">${s.about.map(esc).join("、")}</p></details>` : ""}
      </div>`;
    return `<div class="detail">
      <div class="mine">
        <button type="button" data-act="fav" class="${favs.has(s.id) ? "on" : ""}">${favs.has(s.id) ? "♥ 已收藏" : "♡ 收藏"}</button>
        <button type="button" data-act="visited" class="${visited.has(s.id) ? "on" : ""}">${visited.has(s.id) ? "✓ 去過了" : "標記去過"}</button>
      </div>
      ${photo}${rec}
      <div>${esc(s.addr)}${s.phone ? "　☎ " + esc(s.phone) : ""}</div>
      <div><b>${priceText(s)}</b>${s.price ? "（Google 地圖上使用者回報的區間）" : ""}</div>
      ${menu ? `<table>${menu}</table>` : ""}
      ${menuBlock(s)}
      ${Object.keys(s.open_hours).length ? `<table>${rows}</table>` : "<div><b>Google 地圖沒有列營業時間</b>，請點「官方頁面」確認。</div>"}
      <div class="links">
        <a href="${esc(s.gmaps)}" target="_blank" rel="noopener">Google 地圖（來源）</a>
        ${s.web ? `<a href="${esc(s.web)}" target="_blank" rel="noopener">官方頁面</a>` : ""}
      </div>
      <div class="nav"><span class="meta">導航：</span>${MODES.map(([m, label]) =>
        `<a class="navbtn" href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}&destination_place_id=${esc(s.id)}&travelmode=${m}" target="_blank" rel="noopener">${label}</a>`).join("")}
        ${s._d != null && state.pos ? `<span class="meta">直線距離 ${s._d < 1 ? Math.round(s._d * 1000) + " 公尺" : s._d.toFixed(1) + " 公里"}</span>` : ""}
      </div>
      <div class="verify">${s._age > 90 ? `<b>⚠️ 查證已超過三個月（${s._age} 天前），營業狀態可能有變，出發前請先確認</b><br>` : ""}查證日期 ${esc(s.checked)}（對照 Google 地圖；最新評論約 ${s.newest_review_days} 天前）${
        s.social && !s.social.na && s.social.days != null
          ? `<br>${s.social.days <= 90 ? "✓ " : ""}${esc(s.social.src)} 最新貼文約 ${s.social.days} 天前（${esc(s.social.checked)} 查）` : ""}${
        s.verify.length ? "<br>待確認：" + s.verify.map(esc).join("；") : ""}</div>
    </div>`;
  }

  // 有沒有在找東西：有搜尋字、選了類別或任何篩選條件。沒有的話地圖只顯示有名的店、下方不出清單
  function searching() {
    // showAll：按了「看結果」（就算沒選條件，也要列出全部店家，使用者 2026-11-30）
    return !!(state.showAll || state.q.trim() || state.cats.size || state.area || state.budget || state.fit || state.feats.size
      || state.open || state.favonly || state.hidevisited || state.minRating || state.cap || state.day != null);
  }
  function filterCount() {
    return (state.area ? 1 : 0) + (state.budget ? 1 : 0) + (state.fit ? 1 : 0) + state.feats.size
      + (state.open ? 1 : 0) + (state.favonly ? 1 : 0) + (state.hidevisited ? 1 : 0) + (state.minRating ? 1 : 0);
  }

  // 一句話搜尋（使用者 2026-11-28：「推薦我 50 家點心好吃的」這種提示詞，點一下或打進搜尋框就能找）。
  // 把句子裡看得懂的字換成條件；一個都看不懂、或看起來是在找店名菜名，就照字面搜尋。
  function parsePrompt(text) {
    const t = toTrad(text.replace(/\s+/g, "").toLowerCase());
    const set = { feats: [], cats: [] };
    let hit = 0;
    const m = (re) => re.test(t);
    const n = t.match(/(\d+)家/); if (n) { set.cap = Math.min(+n[1], 300); hit++; }
    const r = t.match(/(\d(?:\.\d)?)(?:顆)?星以上/) || t.match(/(\d\.\d)星/); if (r) { set.minRating = +r[1]; hit++; }
    if (m(/人氣|最多人|熱門|有名/)) { set.sort = "reviews"; hit++; }
    if (m(/附近|離我|最近的|旁邊/)) { set.sort = "near"; set.needPos = true; hit++; }
    // 星期幾（「週一有開的早午餐」）：依那天的營業時間篩，不是「現在營業中」
    const dm = t.match(/(?:週|周|星期|禮拜)([一二三四五六日天])/);
    if (dm) { set.day = "日一二三四五六".indexOf(dm[1] === "天" ? "日" : dm[1]); hit++; }
    else if (m(/現在|營業中|有開|開著/)) { set.open = true; hit++; }
    if (m(/甜點|點心|蛋糕|下午茶點/)) { set.feats.push("甜點受好評"); hit++; }
    if (m(/咖啡好喝|咖啡好|咖啡受好評|好喝的咖啡/)) { set.feats.push("咖啡受好評"); hit++; }
    if (m(/帶狗|寵物|毛小孩|狗狗/)) { set.feats.push("可以帶狗"); hit++; }
    if (m(/停車/)) { set.feats.push("好停車"); hit++; }
    if (m(/wi-?fi|網路|工作|讀書|辦公/)) { set.feats.push("有 Wi-Fi"); hit++; }
    if (m(/戶外|露天/)) { set.feats.push("有戶外座位"); hit++; }
    if (m(/素食|蔬食|吃素/)) { set.feats.push("有素食"); hit++; }
    if (m(/訂位/)) { set.feats.push("可訂位"); hit++; }
    if (m(/家庭|小孩|親子|帶小朋友|孩子/)) { set.fit = "家庭"; hit++; }
    else if (m(/一個人|獨自|自己去/)) { set.fit = "一個人"; hit++; }
    else if (m(/朋友|聚會|聚餐/)) { set.fit = "朋友聚會"; hit++; }
    const b = t.match(/(\d{3})(?:元|塊)?(?:以內|以下|內)/);
    if (b) { set.budget = +b[1] <= 200 ? 200 : +b[1] <= 400 ? 400 : 600; hit++; }
    else if (m(/平價|便宜|小資/)) { set.budget = 200; hit++; }
    if (m(/早午餐|brunch/)) { set.cats.push("早午餐"); hit++; }
    if (m(/咖啡廳|咖啡店|cafe/)) { set.cats.push("咖啡廳"); hit++; }
    if (m(/連鎖/)) { set.cats.push("連鎖店"); hit++; }
    const area = [...new Set(shops.map((s) => s.area))].find((a) => t.includes(a.slice(3, -1)) || t.includes(a.slice(3)));
    if (area) { set.area = area; hit++; }
    if (m(/推薦|最好|評價高|好吃|好評/) && !set.sort) set.sort = "rec";
    // 要像一句話（有推薦、幾家、幾星、附近、適合…）才當成條件；只打「甜點」這種單字，照字面找菜色
    const sentence = m(/推薦|找|家|星|附近|適合|可以|有開|營業|以內|以下|平價|便宜|好吃|好喝|的店/);
    // 認得兩個以上條件（例：「有素食的早午餐」＝素食＋早午餐、「大安區 甜點」＝地區＋甜點）也當成句子
    return hit && (sentence || hit >= 2) ? set : null;
  }
  const PROMPTS = [
    "推薦我 50 家 4.5 星以上的店", "推薦我 50 家甜點好吃的", "推薦 30 家人氣最高的早午餐",
    "附近現在有開的咖啡廳", "適合帶小孩的店 4.5 星以上", "可以帶狗的咖啡廳",
    "平價早午餐 200 元以內", "可以用 Wi-Fi 工作的咖啡廳", "推薦 30 家咖啡好喝的店",
    "有素食的早午餐", "羅東 4.5 星以上的早午餐", "礁溪適合一個人的咖啡廳", "週日有開的早午餐",
  ];

  function render() {
    const all = filtered();
    const sel = state.sel && shops.find((s) => s.id === state.sel);
    const show = searching();
    // 沒在找東西但點了地圖上的店：清單只放那一家
    const list = show ? all : sel ? [sel] : [];
    $("#count").textContent = show ? (state.preset ? state.preset + "：" : "") + `找到 ${all.length} 家` + (state.sort === "near" && !state.pos ? "（允許定位才能依距離排序）" : "")
      : sel ? "店家資訊" : "";
    $("#sheet").classList.toggle("hidden", !list.length && !show);
    const n = filterCount();
    $("#fbadge").hidden = !n; $("#fbadge").textContent = n;
    $("#featcount").textContent = state.feats.size ? `已選 ${state.feats.size} 個` : "";
    $("#quickopen").classList.toggle("on", state.open);
    $("#quickrec").classList.toggle("on", !!state.preset && state.cap === 50 && state.minRating === 4.5);
    current = show ? all : shops;
    drawMarkers();
    // 清單一次只畫前 60 家，其餘按「顯示更多」；選中的店一定要在畫出來的範圍內
    const selAt = list.findIndex((s) => s.id === state.sel);
    if (selAt >= state.limit) state.limit = selAt + 10;
    const more = list.length > state.limit
      ? `<li class="more"><button type="button" data-act="more">顯示更多（還有 ${list.length - state.limit} 家）</button></li>` : "";
    $("#list").innerHTML = list.slice(0, state.limit).map((s) => {
      const st = openStatus(s);
      const sel = state.sel === s.id;
      const thumb = s.img && !sel ? `<img class="thumb" src="${esc(s.img.replace(/=w\d+-h\d+/, "=w160-h160"))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : "";
      return `<li data-id="${esc(s.id)}" class="${sel ? "sel" : ""}">
        <div class="card">${thumb}<div class="card-body">
        <div class="name">${favs.has(s.id) ? '<span class="heart">♥</span> ' : ""}${visited.has(s.id) ? '<span class="tag">去過</span>' : ""}${esc(s.name)}${s.score != null ? `<span class="score" title="推薦指數">${s.score.toFixed(1)}</span>` : ""}</div>
        <div>${s.cats.map((c) => `<span class="tag">${c}</span>`).join("")}
          <span class="${st.soon ? "soon" : st.open ? "open" : "closed"}">${st.text}</span></div>
        <div class="meta">${esc(s.area.slice(3))}　★ ${esc(s.rating)}　${priceText(s)}${
          s._d != null && state.pos ? "　" + (s._d < 1 ? Math.round(s._d * 1000) + " 公尺" : s._d.toFixed(1) + " 公里") : ""}</div>
        ${(s.fit || []).length || (s.reasons || []).length ? `<div class="meta">${(s.fit || []).map((f) => `<span class="tag fit">${esc(f)}</span>`).join("")}${
          esc((s.reasons || []).filter((r) => !r.startsWith("Google")).slice(0, 3).join("・"))}</div>` : ""}
        ${s.review ? `<div class="meta review-short">💬 ${esc(s.review.split("；").slice(0, 2).join("；").replace(/。$/, ""))}</div>` : ""}
        </div></div>
        ${sel ? detailHTML(s) : ""}</li>`;
    }).join("") + more;
    // 找不到：說明套用了哪些條件，可以一個一個點掉（2026-12-01 手機模擬測試）
    if (show && !list.length) {
      const chips = activeConds().map(([k, label]) => `<button type="button" data-rm="${esc(k)}">${esc(label)} ✕</button>`).join("");
      $("#list").innerHTML = `<li class="empty"><b>找不到符合的店</b>
        ${chips ? `<div class="meta">目前的條件（點一下拿掉）：</div><div class="chips small">${chips}</div>` : ""}
        <div class="meta">也可以試試：<button type="button" data-try="早午餐">早午餐</button><button type="button" data-try="咖啡廳">咖啡廳</button><button type="button" data-try="推薦我 50 家甜點好吃的">甜點好吃的</button></div></li>`;
    }
    // 條件換了（不是點了某家店）就把清單捲回最上面，不然會停在舊清單的位置，看起來像滑不動（2026-12-01）
    const key = JSON.stringify([state.q, [...state.cats], state.area, state.budget, state.fit, [...state.feats], state.open,
      state.favonly, state.hidevisited, state.minRating, state.cap, state.sort, state.day, state.showAll]);
    if (key !== lastKey) { lastKey = key; $("#sheet .sheet-body").scrollTop = 0; }
  }
  let lastKey = "";
  // 目前套用的條件：[鍵, 顯示文字]，給「找不到」時一個一個拿掉
  function activeConds() {
    const c = [];
    if (state.q.trim()) c.push(["q", `搜尋「${state.q.trim()}」`]);
    for (const x of state.cats) c.push(["cat:" + x, x]);
    if (state.area) c.push(["area", state.area.slice(3)]);
    if (state.budget) c.push(["budget", `每人 ${state.budget} 以下`]);
    if (state.fit) c.push(["fit", `適合${state.fit}`]);
    for (const x of state.feats) c.push(["feat:" + x, x]);
    if (state.open) c.push(["open", "現在營業中"]);
    if (state.day != null) c.push(["day", `週${DAYS[state.day]}有開`]);
    if (state.minRating) c.push(["minRating", `${state.minRating} 星以上`]);
    if (state.favonly) c.push(["favonly", "只看收藏"]);
    if (state.hidevisited) c.push(["hidevisited", "隱藏去過的"]);
    return c;
  }
  function removeCond(k) {
    const [a, b] = k.split(":");
    if (a === "q") { state.q = ""; $("#q").value = ""; }
    else if (a === "cat") { state.cats.delete(b); document.querySelector(`#cats button[data-cat="${b}"]`)?.classList.remove("on"); }
    else if (a === "feat") { state.feats.delete(b); document.querySelector(`#feats button[data-feat="${b}"]`)?.classList.remove("on"); }
    else if (a === "day") state.day = null;
    else if (a === "open") { state.open = false; $("#open").checked = false; }
    else if (a === "favonly" || a === "hidevisited") { state[a] = false; $("#" + a).checked = false; }
    else { state[a] = a === "minRating" || a === "budget" ? 0 : ""; const el = $("#" + a); if (el) el.value = ""; }
    state.cap = 0;
    if (!searching()) state.showAll = true; // 條件都拿掉了就列出全部，不要突然關掉清單
    render();
  }

  // 地圖標記：縮小時只畫小圓點（畫在 canvas 上，幾百家也不卡）；放大到街道層級（zoom 15 以上）
  // 才把畫面內的店換成寫著推薦指數的標籤。綠色是營業中，灰色是休息中，收藏的加 ♥。
  // 沒在找東西時（一打開的畫面）：只畫畫面內評論最多的幾家，避免滿滿的點讓人眼花（使用者 2026-11-28）
  const FEATURED = 25;
  // 手機滑地圖會卡（使用者 2026-11-30）：標籤是一個個網頁元素，太多就卡。所以
  //   1. 只畫畫面內（外加一點邊）的店；放大時標籤最多 MAXPINS 個，其餘畫成小圓點（畫在 canvas 上，很輕）
  //   2. 沒變的標記沿用，不再每次全部刪掉重建
  //   3. 滑動停下 80 毫秒後才重畫；觸控裝置不掛滑鼠提示框
  const MAXPINS = 80;
  const touch = matchMedia("(hover: none)").matches;
  const drawn = new Map(); // key（店 id + 樣式）→ marker
  function drawMarkers() {
    const detail = map.getZoom() >= 15, box = map.getBounds().pad(0.2);
    const inBox = current.filter((s) => box.contains([s.lat, s.lng]));
    const sel = state.sel && shops.find((s) => s.id === state.sel);
    let pins = [], dotsList = [];
    if (detail) {
      const ranked = inBox.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
      pins = ranked.slice(0, MAXPINS); dotsList = ranked.slice(MAXPINS);
    } else if (!searching()) {
      pins = inBox.sort((a, b) => reviewNum(b) - reviewNum(a)).slice(0, FEATURED); // 一打開：有名的店
    } else {
      dotsList = current; // 搜尋結果縮小看：全部畫成小圓點
    }
    if (sel && !pins.includes(sel)) { pins.push(sel); dotsList = dotsList.filter((s) => s !== sel); }
    const want = new Map();
    for (const s of pins) {
      const st = openStatus(s), cur = state.sel === s.id, fav = favs.has(s.id);
      want.set(`${s.id}|p|${st.open ? 1 : 0}|${cur ? 1 : 0}|${fav ? 1 : 0}`, () => L.marker([s.lat, s.lng], {
        icon: L.divIcon({
          className: "", iconSize: [34, 20], iconAnchor: [17, 10],
          html: `<div class="pin ${st.open ? "on" : "off"}${cur ? " cur" : ""}">${fav ? "♥" : ""}${s.score != null ? s.score.toFixed(1) : "–"}</div>`,
        }),
        zIndexOffset: cur ? 1000 : Math.round((s.score || 0) * 10),
      }));
    }
    for (const s of dotsList) {
      const st = openStatus(s), fav = favs.has(s.id);
      want.set(`${s.id}|d|${st.open ? 1 : 0}|${fav ? 1 : 0}|${searching() ? 1 : 0}`, () => L.circleMarker([s.lat, s.lng], {
        renderer: dots, radius: fav ? 8 : searching() ? 5 : 7, weight: 1.5, color: "#fff", fillOpacity: 0.9,
        fillColor: fav ? "#d6336c" : st.open ? "#2e7d4f" : "#8a8078",
      }));
    }
    for (const [k, m] of drawn) if (!want.has(k)) { layer.removeLayer(m); drawn.delete(k); }
    markers = {};
    for (const [k, make] of want) {
      let m = drawn.get(k);
      const id = k.split("|")[0];
      if (!m) {
        m = make().addTo(layer);
        if (!touch) m.bindTooltip(shops.find((s) => s.id === id)?.name || "");
        m.on("click", () => select(id, true));
        drawn.set(k, m);
      }
      markers[id] = m;
    }
  }
  let drawTimer = 0;
  map.on("zoomend moveend", () => { clearTimeout(drawTimer); drawTimer = setTimeout(drawMarkers, 80); });
  // 點地圖空白處：沒在搜尋時關掉單一店家的資訊
  map.on("click", () => { if (state.sel && !searching()) { state.sel = null; render(); } });

  function select(id, scroll) {
    state.sel = state.sel === id && !scroll ? null : id;
    render();
    const s = shops.find((x) => x.id === id);
    if (state.sel && s) {
      map.setView([s.lat, s.lng], Math.max(map.getZoom(), 16));
      if (scroll) {
        setSheet("half");
        document.querySelector(`#list li[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    }
  }
  // 下方清單的高度：half（約一半）、full（幾乎全螢幕）
  function setSheet(h) { $("#sheet").classList.toggle("full", h === "full"); }
  function fit() {
    const pts = filtered().map((s) => [s.lat, s.lng]);
    if (!pts.length) return;
    // 讓開上方搜尋列和下方清單（電腦版清單在左邊）
    const wide = innerWidth >= 860;
    map.fitBounds(pts, wide ? { paddingTopLeft: [460, 30], paddingBottomRight: [30, 30], maxZoom: 16 }
      : { paddingTopLeft: [20, 120], paddingBottomRight: [20, innerHeight * 0.48], maxZoom: 16 });
  }

  // 類別列捲到最右邊時拿掉淡出提示
  const catsEnd = () => { const c = $("#cats"); c.classList.toggle("end", c.scrollLeft + c.clientWidth >= c.scrollWidth - 4); };
  $("#cats").addEventListener("scroll", catsEnd, { passive: true }); addEventListener("resize", catsEnd); setTimeout(catsEnd, 0);
  $("#cats").addEventListener("click", (e) => {
    // 只處理類別按鈕；同一排的「營業中」「推薦 50 家」有自己的處理
    const b = e.target.closest("button[data-cat]"); if (!b) return;
    state.preset = "";
    const c = b.dataset.cat;
    state.cats.has(c) ? state.cats.delete(c) : state.cats.add(c);
    b.classList.toggle("on"); render(); fit();
  });
  $("#area").addEventListener("change", (e) => { state.area = e.target.value; render(); fit(); });
  $("#budget").addEventListener("change", (e) => { state.budget = +e.target.value; render(); });
  $("#fit").addEventListener("change", (e) => { state.fit = e.target.value; render(); fit(); });
  $("#sort").addEventListener("change", (e) => { state.sort = e.target.value; render(); });
  $("#open").addEventListener("change", (e) => { state.open = e.target.checked; render(); });
  $("#nochain").addEventListener("change", (e) => { state.nochain = e.target.checked; render(); });
  $("#q").addEventListener("input", (e) => { state.q = e.target.value; state.sel = null; render(); });
  $("#feats").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    const f = b.dataset.feat;
    state.feats.has(f) ? state.feats.delete(f) : state.feats.add(f);
    b.classList.toggle("on"); render(); fit();
  });
  $("#favonly").addEventListener("change", (e) => { state.favonly = e.target.checked; render(); fit(); });
  $("#hidevisited").addEventListener("change", (e) => { state.hidevisited = e.target.checked; render(); });
  $("#list").addEventListener("click", (e) => {
    const act = e.target.closest("button[data-act]");
    if (act && act.dataset.act === "more") { state.limit += 60; render(); return; }
    const rm = e.target.closest("button[data-rm]"); if (rm) { removeCond(rm.dataset.rm); return; }
    const tr = e.target.closest("button[data-try]");
    if (tr) { resetAll(); if (!runPrompt(tr.dataset.try)) { state.cats.add(tr.dataset.try); document.querySelector(`#cats button[data-cat="${tr.dataset.try}"]`)?.classList.add("on"); render(); } return; }
    if (act) {
      (act.dataset.act === "fav" ? favs : visited).toggle(act.closest("li").dataset.id);
      render(); return;
    }
    if (e.target.closest("a, summary, details")) return;
    const li = e.target.closest("li[data-id]"); if (li) select(li.dataset.id, false);
  });
  // 底部分頁：搜尋（地圖）／設定（篩選、排序、說明）
  function showTab(t) {
    document.querySelectorAll("#tabbar button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
    $("#settings").classList.toggle("hidden", t !== "settings");
  }
  $("#tabbar").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) showTab(b.dataset.tab); });
  $("#showresult").addEventListener("click", () => {
    state.showAll = true; state.sel = null;
    showTab("search"); render(); setSheet("half");
    if (filterCount() || state.q.trim() || state.cats.size) fit(); // 有條件才把地圖移到結果；全部店家就留在原地
  });
  function resetAll() {
    Object.assign(state, { area: "", budget: 0, fit: "", open: false, favonly: false, hidevisited: false, q: "", sel: null,
      minRating: 0, cap: 0, preset: "", sort: "rec", showAll: false, day: null });
    state.cats.clear(); state.feats.clear();
    ["#area", "#budget", "#fit", "#minrating"].forEach((s) => ($(s).value = ""));
    ["#open", "#favonly", "#hidevisited"].forEach((s) => ($(s).checked = false));
    $("#q").value = ""; $("#sort").value = "rec";
    document.querySelectorAll("#cats button.on, #feats button.on").forEach((b) => b.classList.remove("on"));
  }
  $("#resetall").addEventListener("click", () => { resetAll(); render(); });
  // 套用常用條件：先清掉其他條件，再設定這組，切回地圖並打開清單
  function applyPreset(p) {
    resetAll();
    const s = p.set;
    for (const c of s.cats || []) {
      state.cats.add(c); document.querySelector(`#cats button[data-cat="${c}"]`)?.classList.add("on");
    }
    if (s.area) { state.area = s.area; $("#area").value = s.area; }
    if (s.minRating) {
      state.minRating = s.minRating;
      $("#minrating").value = [...$("#minrating").options].some((o) => o.value === String(s.minRating)) ? String(s.minRating) : "";
    }
    if (s.budget) { state.budget = s.budget; $("#budget").value = String(s.budget); }
    if (s.fit) { state.fit = s.fit; $("#fit").value = s.fit; }
    if (s.open) { state.open = true; $("#open").checked = true; }
    if (s.day != null) state.day = s.day;
    for (const f of s.feats || []) {
      state.feats.add(f); document.querySelector(`#feats button[data-feat="${f}"]`)?.classList.add("on");
    }
    state.sort = s.sort || "rec"; $("#sort").value = state.sort;
    state.cap = s.cap || 0; state.preset = p.label;
    if (s.needPos && !state.pos) locate(true);
    showTab("search"); render(); setSheet("half"); fit();
  }
  // 用一句話搜尋：看得懂就換成條件，看不懂回傳 false（照字面搜尋）
  function runPrompt(text) {
    const set = parsePrompt(text);
    if (!set) return false;
    applyPreset({ label: `「${text.trim()}」`, set });
    $("#q").value = ""; $("#suggest").classList.add("hidden");
    return true;
  }
  const promptChips = PROMPTS.map((p) => `<button type="button" data-p="${esc(p)}">${esc(p)}</button>`).join("");
  $("#suggest").innerHTML = `<div class="sg-title">試試這樣搜</div>${promptChips}`;
  const onPrompt = (e) => { const b = e.target.closest("button[data-p]"); if (b) runPrompt(b.dataset.p); };
  $("#suggest").addEventListener("mousedown", (e) => e.preventDefault()); // 點提示時不要先讓搜尋框失去焦點
  $("#suggest").addEventListener("click", onPrompt);
  // 搜尋框空著且點進去時，顯示提示詞
  const toggleSuggest = () => $("#suggest").classList.toggle("hidden", document.activeElement !== $("#q") || !!$("#q").value.trim());
  $("#q").addEventListener("focus", toggleSuggest);
  $("#q").addEventListener("blur", () => setTimeout(toggleSuggest, 150));
  $("#q").addEventListener("input", toggleSuggest);
  $("#quickrec").addEventListener("click", () => {
    if (state.preset && state.cap === 50 && state.minRating === 4.5) { resetAll(); render(); return; } // 再點一次取消
    runPrompt("推薦我 50 家 4.5 星以上的店");
  });
  // 自己改設定時，常用的「前 N 家」限制取消（條件照使用者改的）
  $("#settings").addEventListener("change", () => { state.cap = 0; state.preset = ""; render(); });
  $("#minrating").addEventListener("change", (e) => { state.minRating = +e.target.value || 0; render(); });
  $("#quickopen").addEventListener("click", () => {
    state.open = !state.open; $("#open").checked = state.open; render();
  });
  // 清單上方的把手：點一下在一半高和全螢幕之間切換；✕ 關掉（清掉選的店和搜尋字）
  $("#sheetgrip").addEventListener("click", () => setSheet($("#sheet").classList.contains("full") ? "half" : "full"));
  // ✕：在搜尋結果裡點開了某家店 → 回到結果清單；否則關掉清單、清掉所有搜尋條件
  // （2026-12-01 使用者回報：按「推薦 50 家」後 ✕ 關不掉，因為原本只清搜尋字，推薦條件還在）
  function closeSheet() {
    if (state.sel && searching()) { state.sel = null; render(); return; }
    resetAll(); setSheet("half"); render();
  }
  $("#sheetclose").addEventListener("click", closeSheet);
  // 手機上滑動清單（比照 Google 地圖 App）：往上滑展開到全螢幕；往下滑先縮成一半，再往下滑就關掉。
  // 在上方把手那一列滑，或清單已經捲到最上面時往下滑才算，不會擋住清單本身的捲動。
  let swipe = null;
  $("#sheet").addEventListener("touchstart", (e) => {
    const body = $("#sheet .sheet-body");
    swipe = { y: e.touches[0].clientY, head: !body.contains(e.target), top: body.scrollTop <= 0 };
  }, { passive: true });
  $("#sheet").addEventListener("touchend", (e) => {
    if (!swipe) return;
    const dy = e.changedTouches[0].clientY - swipe.y, s = swipe;
    swipe = null;
    if (Math.abs(dy) < 50) return;
    const full = $("#sheet").classList.contains("full");
    if (dy < 0 && s.head) setSheet("full");
    else if (dy > 0 && (s.head || s.top)) { if (full) setSheet("half"); else closeSheet(); }
  }, { passive: true });
  $("#q").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.target.blur();
    if (runPrompt(e.target.value)) return; // 是一句話：換成條件
    if (searching()) { setSheet("half"); fit(); }
  });

  // 定位：一打開就詢問（使用者 2026-11-28）。人在台灣就把地圖移到附近，不在台灣就留在宜蘭
  function locate(move) {
    if (!navigator.geolocation) { if (move) alert("這個瀏覽器不支援定位"); return; }
    navigator.geolocation.getCurrentPosition((p) => {
      state.pos = { lat: p.coords.latitude, lng: p.coords.longitude };
      if (meMarker) meMarker.remove();
      meMarker = L.circleMarker([state.pos.lat, state.pos.lng], {
        radius: 8, color: "#fff", weight: 3, fillColor: "#1a73e8", fillOpacity: 1,
      }).addTo(map).bindTooltip("你在這裡");
      if (TAIWAN.contains([state.pos.lat, state.pos.lng])) map.setView([state.pos.lat, state.pos.lng], Math.max(map.getZoom(), 14));
      else if (move) alert("你目前不在台灣，地圖留在宜蘭");
      render();
    }, () => { if (move) alert("拿不到定位，請確認瀏覽器有允許這個網站使用位置"); }, { enableHighAccuracy: true, timeout: 10000 });
  }
  $("#locate").addEventListener("click", () => locate(true));
  locate(false);

  // Netlify 免費版右下角有固定的標誌（高 64px），底部分頁要往上讓開
  setTimeout(() => document.body.classList.toggle("has-badge", !!document.getElementById("nl-badge-frame")), 2500);

  fetch("data/processed/shops.json").then((r) => r.json()).then((d) => {
    // 三個月複查（docs/三個月複查方案.md 做法 C）：查證超過 90 天的店在詳細頁提醒，超過 180 天的先不顯示
    const today = new Date();
    for (const s of d.shops) s._age = s.checked ? Math.floor((today - new Date(s.checked + "T00:00:00")) / 86400000) : 0;
    shops = d.shops.filter((s) => s._age <= 180);
    const stale = d.shops.length - shops.length;
    // 標題下的資料狀態：最新查證日期、收錄家數（縣市 → 行政區）
    const byCounty = {};
    for (const s of shops) {
      const c = s.area.slice(0, 3), town = s.area.slice(3);
      (byCounty[c] = byCounty[c] || {})[town] = (byCounty[c][town] || 0) + 1;
    }
    const parts = Object.entries(byCounty).map(([c, towns]) => {
      const n = Object.values(towns).reduce((a, b) => a + b, 0);
      const t = Object.keys(towns).length === 1 ? Object.keys(towns)[0] : `${Object.keys(towns).length} 個鄉鎮市區`;
      return `${c} ${n} 家（${t}）`;
    });
    $("#status").innerHTML = `最新更新：<b>${esc(d.updated || "")}</b>　已收錄 <b>${shops.length}</b> 家：${esc(parts.join("、"))}${
      stale ? `（另有 ${stale} 家查證超過半年，等複查後再顯示）` : ""}`;
    for (const a of [...new Set(shops.map((s) => s.area))]) {
      $("#area").insertAdjacentHTML("beforeend", `<option value="${esc(a)}">${esc(a)}</option>`);
    }
    render(); // 不呼叫 fit()：一打開停在宜蘭，不要縮到同時包含台北
    setInterval(render, 5 * 60000); // 營業中狀態每 5 分鐘更新
  }).catch(() => { $("#count").textContent = "資料載入失敗：請用網址或本機伺服器打開，不要直接點 index.html。"; });
})();
