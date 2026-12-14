/* ============================================================
   AgriSense 3S · 全国遥感地图视图（双层架构版）
   底图：腾讯卫星影像（TMap）；业务图层：内置 SVG 引擎
   数据：省级首屏加载 + 市级按需加载
   范围：全国 35 省 → 20 省 279 市
   ============================================================ */
(function () {
  'use strict';

  var GP = window.__GEO_PROV__;                     // {provinces:[...]}
  var CITY_IDX = window.__GEO_CITY_INDEX__ || [];   // [{p,f,n,c,v}]
  var NAT = window.NAT, SAT = window.SatMap, DM = window.DualMap;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var fmt = function (n, d) { return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }); };
  var wan = function (n) { return (n / 10000).toFixed(1); };

  var MI = null;          // 本视图的 DualMap 实例
  var RS = window.RasterEngine;
  /* 图层状态。
   activeLayer 保留为「主专题」——图例、详情面板仍以它为准，
   layers 则是真正的显示集合（可多选叠加、可全空）。
   ⚠️ 原来只有 rasterOn 一个总开关 + 单选专题，无法表达
   「底图 + NDVI + 灾情」三层同显，也无法表达「全关只剩底图」。
   用户诉求即这两点，故改为集合语义。 */
var N = {
    level: 'country', curProvince: null, curCity: null, activeLayer: 'ndvi',
    satOn: true, engine: '', ready: false, cityCache: {}, countyCache: {},
    /* 遥感栅格默认「关」：NDVI/干旱等专题来自 NASA GIBS 实时瓦片，需要外网。
       默认关闭可保证平台在任意网络（含内网/离线）下都能干净加载行政边界与
       县乡名称（用户核心诉求"县/乡一个都不能错"），避免一进市/县/乡就自动
       刷一堆外网瓦片请求、在受限网络下爆出红色错误。用户点对应专题即开。 */
    rasterOn: false, lastStats: null,
    /* 遥感专题（栅格）显示集合：键为 LAYERS 的 key */
    rasterSet: {},
    /* 业务专题（矢量）显示集合 */
    bizSet: {},
    /* 地理要素独立开关 */
    showEdge: true,      // 行政边界
    showLabel: false,    // 地名标注（2026-10：默认不显示地名，鼠标悬停到地区上才显示其名称）
    showBase: true       // 卫星影像底图
  };
  window.__NAT__ = N;

  /* ---------- 坐标还原：数据为相对 bbox 左上角的整数米 ----------
     ⚠️ 容错：b/r 可能缺失（例如外部只传 {n, c} 的轻量对象），
        原实现直接 o.b[0] 会抛 "Cannot read properties of undefined"，
        一旦抛错整个下钻链断在这里（实测踩过）。缺失时返回 null 由调用方降级。 */
  function abs(o) {
    if (!o || !o.r || !o.b) return null;
    if (o._abs) return o._abs;
    var b = o.b;
    o._abs = o.r.map(function (r) {
      return r.map(function (p) { return [p[0] + b[0], p[1] + b[1]]; });
    });
    return o._abs;
  }
  function abox(o) {
    if (!o || !o.b) return null;
    var b = o.b;
    /* b 有两种语义并存：
       - 4 元素 [x0,y0,x1,y1]（省界/多数县界）
       - 2 元素 [x0,y0] + w/h（市界、部分县界、乡镇）
       必须按实际长度判断，否则会把 2 元素的 undefined 参与运算 → NaN。 */
    if (b.length >= 4) return [b[0], b[1], b[2], b[3]];
    var w = o.w != null ? o.w : 0;
    var h = o.h != null ? o.h : 0;
    return [b[0], b[1], b[0] + w, b[1] + h];
  }

/* ---------- 首屏渲染调度 ----------
   视图 init 时容器可能尚未获得真实尺寸（display:none 或布局未完成），
   此时 fit() 会直接 return，导致地图空白且不再重试。
   这里统一：等待容器就绪 → 渲染 → 校验图元数，失败则重试（最多 6 次）。 */
  function renderWhenReady(view, drawFn, hostSel, probeSel) {
    var tries = 0;
    (function attempt() {
      tries++;
      var MIx = view && view.MI;
      var ok = MIx && MIx.svg && MIx.svg._vw > 50 && MIx.svg._vh > 50;
      if (ok) { try { drawFn(); } catch (e) { ok = false; } }
      if (ok) {
        if (probeSel) { if (document.querySelectorAll(probeSel).length > 0) return; }
        else return;
      }
      if (tries < 6) setTimeout(attempt, 260);
    })();
  }

  /* ---------- 色彩 ---------- */
  function ramp(stops, t) {
    t = Math.max(0, Math.min(1, t));
    var i = Math.min(stops.length - 2, Math.floor(t * (stops.length - 1)));
    var f = t * (stops.length - 1) - i;
    var a = stops[i], b = stops[i + 1];
    return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * f) + ',' +
      Math.round(a[1] + (b[1] - a[1]) * f) + ',' +
      Math.round(a[2] + (b[2] - a[2]) * f) + ')';
  }
  function rgbOf(c) {
    var m = (c || '').match(/\d+/g);
    return (m && m.length >= 3) ? [ +m[0], +m[1], +m[2] ] : [128, 128, 128];
  }
  function hex2rgb(h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; }
  function layerStops(k) {
    var L = NAT.LAYERS[k];
    return L ? L.legend.map(function (l) { return hex2rgb(l.c); }) : [[148, 163, 184], [239, 68, 68]];
  }
  var RISK_STOPS = [[52, 211, 153], [250, 204, 21], [251, 146, 60], [248, 113, 113]];
  /* 风险色归一化（2026-10-13 修正）
     ⚠️ 原式 (r - 2.2) / 2.2 与实际数据严重不匹配：
        national-data.js 里 34 个省的风险指数实际只落在 2.4 ~ 4.3，
        且高度集中在 3.0~3.6（中位数 3.2）。
        映射后 t 全挤在 0.36~0.64 —— 正落在色带的黄→橙区间，
        实测 35 省有 32 省呈同一种橙黄，专题图等于失效。
     改用实际值域归一化：低风险真绿、高风险真红。
     值域由 RISK_MIN/RISK_MAX 常量兜底，避免后续数据变动导致除零。 */
  /* ============================================================
     地名标注统一治理（2026-10-14）
     ------------------------------------------------------------
     用户提了三条要求，这里一次性解决：
     ① "地名要始终在自己的区域居中"
        官网版已用 G.labelAnchor（保证界内），但**没有排布避让**，
        重名/密集区的字会互相压。这里统一走 placeLabel 入口。
     ② "地区较小的，地名文字可缩小"
        字号按该行政区的**屏幕面积**自适应：
          <3000 px² → 8.5 ；<12000 → 9.5 ；<40000 → 10.5 ；
          <150000 → 11.5 ；其余 → 13.5
     ③ "地名不能重影"
        用 G.LabelPlacer 做**文字包围盒级**碰撞避让：
        冲突时不放弃，而是螺旋偏移找空位 → 还冲突就缩小字号再试
        （三档：原字号 → 0.84× → 0.72×）→ 全失败才退回原位。
        此前用的是「圆心距 < 46px 就整块不画」，
        密集区会成片丢名字（实测河南县级 19 面只标 4 个）。

     层级切换时必须重置排布器（MI._labelPlacer = null），
     否则会拿上一个层级的旧占位去比，出现莫名偏移。
     ============================================================ */

  function labelSizeFor(rings, st) {
    if (!rings || !rings.length || !st || !st.scale) return 11;
    var bb = G.ringsBBox(rings);
    var wpx = Math.abs(bb[2] - bb[0]) * st.scale;
    var hpx = Math.abs(bb[3] - bb[1]) * st.scale;
    var area = Math.min(wpx, hpx) * Math.max(wpx, hpx) * 0.62;  // 0.62≈不规则形状填充率
    if (area < 3000) return 8.5;
    if (area < 12000) return 9.5;
    if (area < 40000) return 10.5;
    if (area < 150000) return 11.5;
    return 13.5;
  }

  /* 统一地名绘制入口
     opt: {rings, name, size?, weight?, halo?} */
  function placeLabel(opt) {
    var st = MI && MI.svg;
    if (!st || !opt || !opt.rings || !opt.name) return null;
    if (st._vw && st._vw < 430) return null;        // 视口太窄不画地名（避免糊成一团）
    var rings = opt.rings;
    /* 保证落点在自己的区域内部（G.labelAnchor 已保证界内） */
    var at = G.labelAnchor(rings, st.scale);
    var p0 = st.toPx(at[0], at[1]);
    if (!p0 || !isFinite(p0.x) || !isFinite(p0.y)) return null;

    var size = opt.size || labelSizeFor(rings, st);
    var placer = MI._labelPlacer;
    if (!placer) { placer = G.LabelPlacer(); MI._labelPlacer = placer; }
    if (MI._placerVW !== st._vw || MI._placerVH !== st._vh) {
      placer.reset(st._vw, st._vh);
      MI._placerVW = st._vw; MI._placerVH = st._vh;
    }
    var got = placer.place(p0.x, p0.y, opt.name, size);
    var el = DM.pxLabel(MI, 'lab', got.x, got.y, opt.name, {
      fill: '#fff',
      size: got.size,
      halo: opt.halo || 'rgba(3,8,18,.96)',
      haloW: Math.max(3, got.size * 0.34),
      weight: opt.weight || 400
    });
    if (el) DM.anchor(MI, el, at[0], at[1], got.x - p0.x, got.y - p0.y, true, 430);
    return got;
  }

  /* 层级切换时重置标签占位（挂在 clearLayer('lab') 之后统一调用） */
  function resetLabelPlacer() {
    if (MI) { MI._labelPlacer = null; MI._placerVW = 0; MI._placerVH = 0; }
  }

  var RISK_MIN = 2.3, RISK_MAX = 4.4;
  function riskColor(r) {
    if (typeof r !== 'number' || !isFinite(r)) return 'rgb(38,52,70)';
    return ramp(RISK_STOPS, (r - RISK_MIN) / (RISK_MAX - RISK_MIN));
  }
  function premColor(p, mx) {
    return ramp([[30, 58, 95], [59, 130, 246], [250, 204, 21], [248, 113, 113]], mx ? p / mx : 0);
  }

  /* ---------- 县级边界按需加载（真实县界） ---------- */
  var KBI = window.__KBI__ || [];
  var KB = {};              // adcode -> 县界要素
  var kbLoading = {}, kbHas = {};

  function loadCountyOf(provCode, cb) {
    var pc = String(provCode).slice(0, 2);
    var meta = KBI.filter(function (x) { return x.p === pc; })[0];
    if (!meta) return cb(false);
    if (kbHas[pc]) return cb(true);
    if (kbLoading[pc]) { kbLoading[pc].push(cb); return; }
    kbLoading[pc] = [cb];
    /* 单文件版：县界已随包内联进 window.__GEO_COUNTY_ALL__，
       直接命中缓存，免一次 <script src> 网络请求与 4.5s 超时。 */
    var CALL = window.__GEO_COUNTY_ALL__;
    if (CALL && CALL[pc]) {
      for (var _ck in CALL[pc]) KB[_ck] = CALL[pc][_ck];
      kbHas[pc] = true;
      return cb(true);
    }
    var settled = false;
    /* 兜底超时：动态 <script> 在网络异常时可能既不触发 onload 也不触发
       onerror（DNS 污染 / 连接重置后请求挂起），此时回调队列永远不执行，
       界面会永久停在「· 加载县级边界…」且一个可点元素都没有（新疆实测）。
       超时后按失败处理，让 renderCity 走 CF（乡镇数据）兜底路径，
       至少保证「点得进去、看得见县面」。 */
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      console.warn('[nat] 县界数据加载超时（' + meta.f + '），转入乡镇数据兜底');
      var list = kbLoading[pc] || []; kbLoading[pc] = null;
      list.forEach(function (f) { f(false); });
    }, 4500);
    var s = document.createElement('script');
    s.src = 'assets/data/' + meta.f;
    s.onload = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var d = window.__KBP__;
      try { delete window.__KBP__; } catch (e) { window.__KBP__ = null; }
      if (d) { for (var k in d) KB[k] = d[k]; kbHas[pc] = true; }
      var list = kbLoading[pc] || []; kbLoading[pc] = null;
      list.forEach(function (f) { f(!!d); });
    };
    s.onerror = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var list = kbLoading[pc] || []; kbLoading[pc] = null;
      list.forEach(function (f) { f(false); });
    };
    document.head.appendChild(s);
  }

  /* ---------- 省直辖县级行政区的真实边界（county-ref 的 _r）----------
     背景：农险业务里「省直辖县级行政区」不是概念，是真实承保单元 ——
     河南济源(419001)、湖北仙桃/潜江/天门/神农架(429004/05/06/21)。
     它们在「市」这一层出现（点河南 → 列表里有「济源市」），
     但县界文件 geo-county-<省>.js 里【没有】它们的要素
     （实测 geo-county-41.js 有156 个县，唯独没有 419001）。
     结果：点进去提示「县级边界未取到（仅市级）」，地图一个县面都没有，
     真正能承保的单元反而进不去 —— 与业务直觉相反。

     这 5 个（连同海南儋州等）的真实边界其实已在 county-ref.js 的 `_r` 里
     （仓库 tools/patch_direct_counties.py 当初就是为此写的补丁），
     只是 national-view 从未加载该文件（此前仅 uw-view 用到）。
     这里按需加载并注册进 KB，使其与普通县走完全相同的绘制/拾取/下钻路径。 */
  var refLoading = [], refHas = false;
  function ensureCountyRef(cb) {
    if (window.__COUNTY_REF__) { refHas = true; return cb(true); }
    if (refLoading.length) { refLoading.push(cb); return; }
    refLoading.push(cb);
    var s = document.createElement('script');
    s.src = 'assets/data/geo-county-ref.js';
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return; settled = true;
      var l = refLoading; refLoading = [];
      l.forEach(function (f) { f(false); });
    }, 4000);
    s.onload = function () {
      if (settled) return; settled = true; clearTimeout(timer);
      refHas = true;
      var l = refLoading; refLoading = [];
      l.forEach(function (f) { f(true); });
    };
    s.onerror = function () {
      if (settled) return; settled = true; clearTimeout(timer);
      var l = refLoading; refLoading = [];
      l.forEach(function (f) { f(false); });
    };
    document.head.appendChild(s);
  }
  /* 把 county-ref 中带 _r 的省直辖县注册进 KB（_r 已是绝对世界坐标）。
     已存在于 KB 的不覆盖 —— 省级县界文件优先。 */
  function absorbCountyRef() {
    if (!window.__COUNTY_REF__) return 0;
    var REF = window.__COUNTY_REF__, add = 0;
    for (var code in REF) {
      var v = REF[code];
      if (!v || !v._r || !v._r.length) continue;
      if (KB[String(code)]) continue;
      /* ⚠️ b 必须填【真实世界坐标 bbox】，不能图省事写 [0,0,0,0]。
         countyBox()/abox() 会读 b 交给 fit()，b 为 0 会把视野fit 到
         原点 —— 画面全空、比例尺显示「0 m」，而 DOM 里 17 个面都在
         （实测济源）。county-ref 里本身带 x/y/b，正好可用（已是绝对坐标）。 */
      var bb = (v.b && v.b.length === 4) ? v.b.slice() : bboxOfRings(v._r);
      KB[String(code)] = { n: v.n, c: Number(code), r: v._r, b: bb, _absRef: true };
      add++;
    }
    return add;
  }
  function bboxOfRings(rings) {
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    rings.forEach(function (rg) {
      rg.forEach(function (p) {
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      });
    });
    return (x0 === Infinity) ? [0, 0, 0, 0] : [x0, y0, x1, y1];
  }

  // 县级 adcode 前2位 = 省码；不能直接 indexOf(省adcode)
  function countyOfProv(code) {
    var p2 = String(code).slice(0, 2);
    return Object.keys(KB).filter(function (c) { return String(c).slice(0, 2) === p2; });
  }

  function absKB(k) {
    if (k._abs) return k._abs;
    /* county-ref 补进来的省直辖县：_r 已是【绝对世界坐标】，
       再加 b 会平移出一个错位的空区（实测会画到省外）。
       故以 _absRef 标记，b 固定为 [0,0] 并跳过加法。 */
    if (k._absRef) { k._abs = k.r; return k._abs; }
    var b = k.b;
    k._abs = k.r.map(function (r) { return r.map(function (p) { return [p[0] + b[0], p[1] + b[1]]; }); });
    return k._abs;
  }

  /* ---------- 乡镇级边界按需加载（真实乡镇界·第5 级下钻） ----------
     数据源：全国乡镇行政边界 GeoJSON（github.com/rooma1989/china_geo_data）
     编码：与县界一致，WebMercator 整数米 + 相对该县 bbox 左上角平移
     结构 window.__KBT__ = { "<县adcode>": {n,c,s,b,w,h,t:[{n,r}]} }
     s = adcode 映射来源：exact 精确 / byname 同名 / fuzzy 历史更名(已几何校验) */
  var KBTI = window.__KBTI__ || [];
  var T = {};              // 县adcode(或 省|市|县 兜底键 ) -> 乡镇要素
  var tbLoading = {}, tbHas = {};

  function loadTownOf(provCode, cb) {
    var pc = String(provCode).slice(0, 2);
    var meta = null;
    for (var i = 0; i < KBTI.length; i++) if (KBTI[i].p === pc) { meta = KBTI[i]; break; }
    if (!meta) return cb(false);
    if (tbHas[pc]) return cb(true);
    /* 单文件版：乡镇界已随包内联进 window.__GEO_TOWN_ALL__，
       直接命中缓存，免一次 ~2MB 的 <script src> 网络请求与 4.5s 超时。 */
    var TALL = window.__GEO_TOWN_ALL__;
    if (TALL && TALL[pc]) {
      for (var _tk in TALL[pc]) T[_tk] = TALL[pc][_tk];
      tbHas[pc] = true;
      return cb(true);
    }
    if (tbLoading[pc]) { tbLoading[pc].push(cb); return; }
    tbLoading[pc] = [cb];
    /* 与 loadCountyOf 同理：网络挂起时必须超时兜底，
       否则「进乡镇」会永久停在加载态。 */
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      console.warn('[nat] 乡镇界数据加载超时（' + meta.f + '）');
      var list = tbLoading[pc] || []; tbLoading[pc] = null;
      list.forEach(function (f) { f(false); });
    }, 4500);
    var s = document.createElement('script');
    s.src = 'assets/data/' + meta.f;
    s.onload = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var d = window.__KBT__;
      try { delete window.__KBT__; } catch (e) { window.__KBT__ = null; }
      if (d) { for (var k in d) T[k] = d[k]; tbHas[pc] = true; }
      var list = tbLoading[pc] || []; tbLoading[pc] = null;
      list.forEach(function (f) { f(!!d); });
    };
    s.onerror = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var list = tbLoading[pc] || []; tbLoading[pc] = null;
      list.forEach(function (f) { f(false); });
    };
    document.head.appendChild(s);
  }

  // 乡镇要素还原为世界坐标（加回该县 bbox 原点）
  function absTown(t) {
    if (t._abs) return t._abs;
    var b = t.b;
    t._abs = t.t.map(function (o) {
      return o.r.map(function (ring) {
        return ring.map(function (p) { return [p[0] + b[0], p[1] + b[1]]; });
      });
    });
    return t._abs;
  }

  // 乡镇域的 bbox（由 t 的 b/w/h 直接给出，避免重算）
  function tbox(t) {
    return [t.b[0], t.b[1], t.b[0] + (t.w || 0), t.b[1] + (t.h || 0)];
  }

  /* ---------- 村（第 5 级）数据加载 ----------
     数据文件 geo-vill-<县码>.js，一个县一个文件，进入该县时才加载。
     结构：{n:县名, b:[x0,y0,x1,y1], w, h, g:{"<县码>-<ti>":[村...]}}
     其中 ti 与乡镇数据 t 数组下标一致，键尾 "~" 是本县内未归属乡镇的村。*/
  var V = {};              // 县码 -> 村要素
  var vLoading = {}, vHas = {};

  /* 该省是否已接入村界数据（索引 window.__KVILL_IDX__ = 省码 -> 县数） */
  var VILL_IDX = window.__KVILL_IDX__ || {};
  function villProvReady(pc) {
    var n = VILL_IDX[String(pc).slice(0, 2)];
    return n ? Number(n) : 0;
  }

  /* 判断某县是否可能有村界数据，避免对必然 404 的县发起请求。
     全国 2.8 万个县里目前只有一小部分建了村界，若对每个县都发请求，
     浏览器控制台会堆满 404（实测湖北/浙江等未覆盖县的乡镇视图各触发一次），
     既掩盖真实错误，也让核验脚本无法用「无 4xx」作为断言。*/
  var vTried = {};
  function loadVillageOf(countyCode, cb) {
    var code = String(countyCode);
    if (!/^\d{6}$/.test(code)) return cb(false);
    if (V[code]) return cb(true);
    if (vHas[code] || vTried[code]) return cb(false);
    var pc = code.slice(0, 2);
    // 无该省索引时也直接判失败（索引缺失 = 该省未接入）
    if (!villProvReady(pc)) { vTried[code] = true; return cb(false); }
    vTried[code] = true;
    /* 单文件版（乡镇数据已内联 __GEO_TOWN_ALL__）不含村界数据，
       不必发请求，直接按"数据未内置"处理，避免控制台 404。 */
    if (window.__GEO_TOWN_ALL__ && !window.__GEO_VILL_ALL__) {
      return cb(false);
    }
    if (vLoading[code]) { vLoading[code].push(cb); return; }
    vLoading[code] = [cb];
    /* 同样加超时兜底：村界文件缺失时若请求挂起（既不 ok 也不 error），
       乡镇视图会永久停在加载态。 */
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      vHas[code] = true;
      var list = vLoading[code] || []; vLoading[code] = null;
      list.forEach(function (f) { f(false); });
    }, 4500);
    var s = document.createElement('script');
    s.src = 'assets/data/geo-vill-' + code + '.js';
    s.onload = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var d = window.__KVILL__;
      try { delete window.__KVILL__; } catch (e) { window.__KVILL__ = null; }
      if (d) { V[code] = d; vHas[code] = true; }
      else { vHas[code] = true; }
      var list = vLoading[code] || []; vLoading[code] = null;
      list.forEach(function (f) { f(!!d); });
    };
    s.onerror = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      // 该县确实没有村界文件（县级要素缺失，非同县其他问题）
      vHas[code] = true;
      var list = vLoading[code] || []; vLoading[code] = null;
      list.forEach(function (f) { f(false); });
    };
    document.head.appendChild(s);
  }

  // 村要素还原为世界坐标
  function absVill(v) {
    if (v._abs) return v._abs;
    var b = v.b, out = {};
    for (var key in v.g) {
      out[key] = v.g[key].map(function (o) {
        return o.r.map(function (ring) {
          return ring.map(function (p) { return [p[0] + b[0], p[1] + b[1]]; });
        });
      });
    }
    v._abs = out;
    return out;
  }

  // 某乡镇下的村列表（键 "<县码>-<ti>"，另含未归属桶 "<县码>~"）
  function villageOf(code, ti) {
    var v = V[String(code)];
    if (!v) return null;
    var k1 = String(code) + '-' + ti;
    if (v.g[k1]) return { key: k1, list: v.g[k1] };
    var k2 = String(code) + '~';
    if (ti == null && v.g[k2]) return { key: k2, list: v.g[k2] };
    return null;
  }

  // 由环集算bbox（用于「只 zoom 到某一个乡镇」）
  function ringBBox(rings) {
    var x0 = 1e18, y0 = 1e18, x1 = -1e18, y1 = -1e18;
    rings.forEach(function (r) {
      r.forEach(function (p) {
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      });
    });
    if (x0 > x1) return null;
    // 留 4% 余量，避免边界贴边
    var pad = Math.max(x1 - x0, y1 - y0) * 0.04;
    return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
  }

  // 取某县的乡镇集合：优先 adcode 命中，其次用「省|市|县」兜底键
  function townOf(countyCode, pvName, cityName) {
    var k = String(countyCode);
    /* 标准县码直取。新疆乡镇数据里同一地方两套命名：
       key='650502' 而 n='哈密市'（组合键那条），countyName() 却返回
       「伊州区」（来自县界）。按名称匹配必然对不上（实测 T 里 650502
       明明存在，却因 pvName='伊州区' ≠ '哈密市' 而匹配失败，
       乡镇面画不出一个）。故先试标准码，命中即用，不再依赖名称。 */
    if (T[k] && T[k].t && T[k].t.length) return T[k];
    var p2 = k.slice(0, 2);
    var keys = Object.keys(T);
    for (var i = 0; i < keys.length; i++) {
      var parts = keys[i].split('|');
      if (parts.length === 3 && parts[0] === p2 && parts[2] === (pvName || '')) {
        return T[keys[i]];
      }
    }
    /* 再按 CF 的标准码映射兜底（CF 构建时已用 bbox 重叠登记） */
    var byC = CF_BY_CODE[k];
    if (byC && byC.t && byC.t.length) {
      if (!T[k]) T[k] = { n: byC.n, c: Number(k) || 0, t: byC.t, b: byC.b, w: byC.w, h: byC.h };
      return T[k];
    }
    /* 最后按组合键的市名/省名匹配。 */
    if (cityName) {
      for (var j = 0; j < keys.length; j++) {
        var pt = keys[j].split('|');
        if (pt.length === 3 && pt[0] === p2 && pt[1] === String(cityName)) return T[keys[j]];
      }
    }
    var cand = [];
    for (var m = 0; m < keys.length; m++) {
      var pm = keys[m].split('|');
      if (pm.length === 3 && pm[0] === p2 && pm[1] === String(pvName || '')) cand.push(keys[m]);
    }
    if (cand.length === 1) return T[cand[0]];
    return null;
  }

/* ---------- 遥感专题色带 ----------
     统一用 [{v:上界, c:[r,g,b]}] 结构：
     - RasterEngine 的 rampAt() 直接消费它（含阈值语义，用于像元着色）
     - ramp() 取其 c 数组做纯 RGB 插值，供矢量面使用
     两套结构曾不一致，导致 rgbOf() 拿到 null 而整段渲染中断。 */
  var RAMP = {
    ndvi: [{ v: .15, c: [166, 118, 72] }, { v: .32, c: [212, 190, 110] }, { v: .45, c: [122, 186, 96] },
    { v: .58, c: [66, 152, 74] }, { v: .72, c: [26, 108, 62] }],
    drought: [{ v: .26, c: [92, 148, 214] }, { v: .40, c: [126, 196, 208] }, { v: .52, c: [226, 216, 122] },
    { v: .64, c: [238, 158, 74] }, { v: .80, c: [196, 74, 58] }],
    flood: [{ v: .10, c: [222, 232, 226] }, { v: .26, c: [166, 206, 218] }, { v: .40, c: [96, 164, 208] },
    { v: .55, c: [46, 108, 190] }, { v: .68, c: [24, 58, 148] }],
    hail: [{ v: .14, c: [186, 206, 226] }, { v: .34, c: [128, 178, 214] }, { v: .50, c: [214, 158, 190] },
    { v: .66, c: [176, 92, 142] }, { v: .84, c: [124, 42, 104] }],
    biomass: [{ v: .15, c: [206, 190, 146] }, { v: .35, c: [170, 186, 108] }, { v: .52, c: [122, 168, 84] },
    { v: .68, c: [70, 132, 66] }, { v: .84, c: [32, 92, 52] }],
    gdd: [{ v: .26, c: [59, 130, 246] }, { v: .46, c: [103, 199, 184] }, { v: .66, c: [163, 217, 119] },
    { v: .82, c: [230, 183, 74] }, { v: .94, c: [221, 107, 61] }],
    soilMoisture: [{ v: .24, c: [180, 83, 9] }, { v: .34, c: [217, 119, 6] }, { v: .48, c: [234, 179, 8] },
    { v: .62, c: [101, 163, 13] }, { v: .78, c: [21, 128, 61] }],
    lst: [{ v: .30, c: [15, 76, 129] }, { v: .46, c: [63, 167, 214] }, { v: .60, c: [143, 214, 148] },
    { v: .74, c: [244, 185, 66] }, { v: .88, c: [232, 80, 58] }],
    /* PPT 第4页指定的 TVDI 五级：绿、浅绿、黄、橙、棕，0.2 间隔 */
    tvdi: [{ v: .20, c: [34, 139, 84] }, { v: .40, c: [154, 205, 92] }, { v: .60, c: [235, 214, 88] },
    { v: .80, c: [226, 143, 62] }, { v: 1, c: [141, 90, 58] }],
    cover: [{ v: .08, c: [38, 62, 96] }, { v: .45, c: [52, 116, 178] }, { v: 1, c: [126, 196, 238] }],
    disaster: [{ v: .10, c: [70, 76, 96] }, { v: .45, c: [208, 148, 62] }, { v: 1, c: [236, 92, 78] }]
  };
  /* ---------- 行政边界描边配色（可读性改造） ----------
     ⚠️ 改造原因（用户反馈"各地区边界太不明显"）：
     原来 16 处边界描边**全部是白色半透明**（rgba(255,255,255,.9) 左右），
     在绿色/褐色的遥感影像上几乎不可见 —— 截图里县级市界只能靠文字辨认。
     → 改为【深色主描边 + 浅色外发光】双层：
        深色（近黑蓝）在任何影像上都形成对比，
        外发光保证在深色底图上也不糊。
     分级：国/省最粗最实，市次之，县/乡镇稍细。 */
  var EDGE = {
    prov:   { c: 'rgba(12,22,38,.92)',   glow: 'rgba(255,255,255,.55)', w: 2.0, gw: 4.6 },
    city:   { c: 'rgba(14,26,44,.88)',   glow: 'rgba(255,255,255,.42)', w: 1.6, gw: 3.8 },
    county: { c: 'rgba(16,30,50,.84)',   glow: 'rgba(255,255,255,.36)', w: 1.25, gw: 3.0 },
    town:   { c: 'rgba(18,34,56,.78)',   glow: 'rgba(255,255,255,.30)', w: 1.0, gw: 2.4 },
    vill:   { c: 'rgba(20,38,62,.70)',   glow: 'rgba(255,255,255,.24)', w: 0.8, gw: 2.0 }
  };

  /* ---------- 遥感专题栅格透明度（关键观感参数） ----------
     ⚠️ 用户反馈「新疆就一点遥感影像」——实测根因：
       栅格宿主 z-index=5（在卫星瓦片 z=0 之上），
       而alpha=0.8~0.82 → 专题色块几乎完全盖住卫星影像，
       画面只剩一片橙色/绿色色块，看不到真实影像。
     → 改为【栅格半透明叠加】：专题色相 + 下方真实影像同时可见。
       0.34 左右：色相仍可辨（长势/涝渍分档），戈壁与绿洲纹理清晰可见；
       左侧「栅格叠加」滑块仍可临时调高看纯专题色。 */
  var RASTER_ALPHA = 0.34;

  /* 栅格专题白名单：可生成为「像元影像」的图层。
     ⚠️ 这里决定某专题切换后是「遥感图片」还是「矢量色块」。
        业务属性明显的专题（承保热力 cover / 灾情分布 disaster）刻意保持矢量，
        因为它们的语义是业务分级而非地表观测；把它们栅格化会让业务口径失真。*/
  /* ⚠️ tvdi 是**双源合成**指标（NDVI + LST 拟合干湿边），
     不能像其它专题那样直接铺单张 GIBS 瓦片 ——
     见 nasa-real.js 的 TVDI.compute()。故此处不注册到栅格直铺通道。*/
  var RASTER_TOPICS = {
    ndvi: 1, drought: 1, flood: 1, biomass: 1, hail: 1,
    gdd: 1, soilMoisture: 1, lst: 1
  };

  function rasterFor(layer) {
    return RASTER_TOPICS[layer] ? layer : null;
  }
  /* 栅格专题的适用层级（2026-10-15 重建时补回）
     ⚠️ 全国/省级不画模拟栅格，实测两个原因：
       ① 视觉：全国层 pixelM=700，一个像元在屏幕上不到 1px，
          画出来是一片糊掉的噪点，把卫星影像整片盖住；
       ② 性能：每像元都要做点-省界多边形判定，全国层约 1600 万次。
     遥感专题在业务上落到县、乡一级才用于承保验标与定损，
     全国/省级的栅格开关置灰并提示"需下钻到市县"。 */
  function rasterAllowed() {
    var lv = N.level;
    return lv === 'city' || lv === 'county' || lv === 'town' || lv === 'village';
  }
  // 栅格用带阈值的 stops
  function stopsFor(layer) {
    return RAMP[layer] || RAMP.ndvi;
  }
  // 矢量用纯 RGB 数组（与 ramp() 匹配）
  function vstopsFor(layer) {
    return stopsFor(layer).map(function (s) { return s.c; });
  }
  function seedFor(layer, code) {
    var h = 0, s = String(code) + '|' + layer;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return h % 100000;
  }

  /* ---------- 真实 Sentinel-2 值场（优先于模拟噪声） ----------
     数据：window.__S2__（由 tools/build_s2_index.py 从 Sentinel-2 L2A 实测反演生成）
     何时用真实值：
       · 当前处于县级视图、且该县在 __S2__.c 中有记录
       · 该记录含 8×8 真实反演网格 g（每格 20×20 像元均值）
     取值方式：把该县 8×8 网格按当前视野的世界坐标范围做**双线性插值**，
     因此缩放/平移时连续过渡，不会出现格块跳变；超出网格范围则夹到边缘。
     未覆盖的县/省市视图 → 回退原有确定性模拟值场（并在详情中注明）。 */
  /* S2 索引懒加载：数据已扩到 391 县（约 234KB），放首屏会拖慢打开。
     只有进入县级视图才需要它，所以那时再拉。
     ⚠️ 不能像以前那样在模块加载时 `var S2 = window.__S2__` ——
        那时数据还没到，会把 null 永久固化下来。改为每次动态读。 */
  var s2Loading = null;
  function loadS2(cb) {
    if (window.__S2__) { if (cb) cb(); return; }
    if (!s2Loading) {
      s2Loading = new Promise(function (res) {
        var s = document.createElement('script');
        s.src = 'assets/data/s2-index.js';
        s.onload = function () { res(!!window.__S2__); };
        s.onerror = function () { console.warn('[nat] S2 索引加载失败，回退模拟值场'); res(false); };
        document.head.appendChild(s);
      });
    }
    if (cb) s2Loading.then(cb); else return s2Loading;
  }
  function s2Data() { return window.__S2__ || null; }

  function s2Of(code) {
    var S2 = s2Data();
    if (!S2 || !S2.c) return null;
    var r = S2.c[String(code)];
    return (r && r.g && r.g.length) ? r : null;
  }

  /* ---------- 数据口径说明（据实生成，禁止"模拟值场"含糊其辞） ----------
     规则（对齐用户「每个省/县的规模信息必须准确有依据」的要求）：
       县级视图且该县有 S2 实测网格 → 写明"真实 Sentinel-2 反演"+日期+云量+指数值
       其余层级（省市/乡镇/村）→ 明确写"模拟值场"，并说明不代表卫星观测
     绝不出现"遥感专题影像"却不说来源的情况。 */
  function s2Caliber(level, code, townOrVillName) {
    var SD = s2Data();
    var M = (SD && SD.meta) ? SD.meta : null;
    if (level === 'county') {
      var r = s2Of(code);
      if (r) {
        return '<div class="note" style="margin-top:8px"><b>数据口径</b>：本县专题影像为<b>真实卫星反演</b>——' +
          (M ? M.source : 'Sentinel-2 L2A') + '；时相 ' + (r.date || '—') +
          '（云量 ' + (r.cloud != null ? r.cloud + '%' : '—') + '）；' +
          (M ? M.window : '') + '。' +
          'NDVI=' + (r.ndvi != null ? r.ndvi.toFixed(3) : '—') +
          'NDWI=' + (r.ndwi != null ? r.ndwi.toFixed(3) : '—') +
          'NDMI=' + (r.ndmi != null ? r.ndmi.toFixed(3) : '—') +
          'NDRE=' + (r.ndre != null ? r.ndre.toFixed(3) : '—') + '。</div>';
      }
    }
    var lvlName = level === 'town' ? '乡镇' : (level === 'village' ? '行政村' : '该区域');
    return '<div class="note warn" style="margin-top:8px"><b>数据口径</b>：' + lvlName + '边界来自公开行政区划边界数据集' +
      (townOrVillName ? '（' + townOrVillName + '）' : '') + '；但<b>专题影像为模拟值场</b>' +
      '（按名称确定性生成、同地稳定复现），<b>不代表实际卫星观测</b>。' +
      '县域级已有真实 Sentinel-2 反演数据。</div>';
  }

  /* 把某县的 8×8 网格编译成"世界坐标 → 值"的取值器。
     网格已按县域外接矩形等分，编译时记录该矩形在世界坐标下的范围。 */
  function makeS2ValueFn(rec, st) {
    var g = rec.g;
    var ll = rec.ll || null;   // 县中心经纬度（构建时写入）
    if (!ll) return null;
    // 网格的地理跨度：构建时窗口为 ±0.05°，8 格等分 → 每格 0.0125°
    var half = 0.05, span = half * 2 / g.length;
    var lon0 = ll[0] - half, lat0 = ll[1] + half;   // 左上角（北纬在上）
    var E = 20037508.34;
    var wx0 = lon0 / 180 * E;
    var wyTop = Math.log(Math.tan(Math.PI / 4 + lat0 * Math.PI / 360)) / Math.PI * E;
    var cellW = (span / 180) * E;                    // 每格世界 X 宽（米）
    var cellH = (span * Math.PI / 360) * (E / Math.cos(lat0 * Math.PI / 180)); // 每格世界 Y 高
    var n = g.length;

    return function (wx, wy) {
      // → 网格浮点坐标（超出则夹边）
      var fx = (wx - wx0) / cellW;
      var fy = (wyTop - wy) / cellH;
      if (fx < 0) fx = 0; else if (fx > n - 1) fx = n - 1;
      if (fy < 0) fy = 0; else if (fy > n - 1) fy = n - 1;
      var i = Math.floor(fx), j = Math.floor(fy);
      var tx = fx - i, ty = fy - j;
      if (i > n - 2) i = n - 2;
      if (j > n - 2) j = n - 2;
      // 双线性插值，缺值视为邻域可用值
      var q = function (a, b) {
        var v = g[a] && g[a][b];
        return (typeof v === 'number') ? v : null;
      };
      var v00 = q(j, i), v01 = q(j, i + 1), v10 = q(j + 1, i), v11 = q(j + 1, i + 1);
      var vs = [v00, v01, v10, v11].filter(function (v) { return v !== null; });
      if (!vs.length) return -1;                       // -1 = 无数据（透明）
      var v0 = (v00 === null || v01 === null) ? (v00 !== null ? v00 : v01) : v00 + (v01 - v00) * tx;
      var v1 = (v10 === null || v11 === null) ? (v10 !== null ? v10 : v11) : v10 + (v11 - v10) * tx;
      var v = (v0 === null || v1 === null) ? (v0 !== null ? v0 : v1) : v0 + (v1 - v0) * ty;
      if (v === null || v === undefined) return -1;
      // 专题差异：NDVI 直接用；涝渍/干旱等取自不同指数时由调用方传入映射
      return S2_MAP(rec, v);
    };
  }

  /* 把一个「NDVI 实测网格值」映射到当前专题所需的标量。
     目前实测网格是 NDVI；其余专题在无对应实测指数时，
     仍以 NDVI 的空间格局做相对表达（并在界面明确标注口径）。
     若后续补齐 NDWI/NDMI 的分县网格，可在此按 record.ndwi 等做分档换算。 */
  function S2_MAP(rec, ndviVal) {
    // NDVI 约定域 [0,1]；实测可能出现负值（水体/裸土），负值统一压到 0
    return ndviVal < 0 ? 0 : ndviVal;
  }

  /* 把某县的 8×8 真实反演网格画成空间分布图（SVG）。
     用真实实测值着色，不用模拟数据 —— 这正是本次改造的意义所在。
     每格标注实测值，便于核对；缺值画成斜纹"无观测"。 */
  function s2GridSvg(rec, layer) {
    var g = rec.g;
    if (!g || !g.length) return '';
    var stops = vstopsFor(layer || 'ndvi');
    var n = g.length;
    var cell = 26, pad = 1;
    var W = n * cell, H = n * cell;
    var parts = [];
    for (var i = 0; i < n; i++) {
      for (var j = 0; j < n; j++) {
        var v = g[i] && g[i][j];
        var x = j * cell, y = i * cell;
        if (typeof v !== 'number') {
          parts.push('<rect x="' + x + '" y="' + y + '" width="' + cell + '" height="' + cell +
            '" fill="#f6f7f9" stroke="#dcdfe4" stroke-width="0.4"/>' +
            '<path d="M' + (x + 4) + ' ' + (y + cell - 4) + 'L' + (x + cell - 4) + ' ' + (y + 4) +
            '" stroke="#c9cdd4" stroke-width="0.8" fill="none"/>');
          continue;
        }
        var col = ramp(stops, Math.max(0, Math.min(1, v)));
        var txt = v.toFixed(2);
        var dark = (v < 0.42);   // 深色底用白字
        parts.push('<rect x="' + x + '" y="' + y + '" width="' + cell + '" height="' + cell +
          '" fill="' + col + '" stroke="rgba(255,255,255,.35)" stroke-width="' + pad + '"/>' +
          '<text x="' + (x + cell / 2) + '" y="' + (y + cell / 2 + 3.2) + '" text-anchor="middle" ' +
          'font-size="8.5" fill="' + (dark ? '#fff' : '#1a1a1a') + '">' + txt + '</text>');
      }
    }
    // 色带图例（用与主色带一致的连续渐变，避免分档色带在高位难分辨）
    var lw = 150, lh = 8, lx = 0, ly = H + 12;
    var gid = 's2lg' + (rec.date || '').replace(/[^0-9]/g, '') + (rec.nm || '').length;
    var gradStops = [];
    for (var k = 0; k <= 10; k++) {
      var t = k / 10;
      gradStops.push('<stop offset="' + (t * 100) + '%" stop-color="' + ramp(stops, t) + '"/>');
    }
    var grad = '<defs><linearGradient id="' + gid + '" x1="0%" y1="0%" x2="100%" y2="0%">' +
      gradStops.join('') + '</linearGradient></defs>';
    var legend = grad +
      '<text x="' + lx + '" y="' + (ly - 3) + '" font-size="8.5" fill="#7a7a7a">NDVI</text>' +
      '<rect x="' + lx + '" y="' + ly + '" width="' + lw + '" height="' + lh + '" fill="url(#' + gid + ')"/>' +
      '<rect x="' + lx + '" y="' + ly + '" width="' + lw + '" height="' + lh +
      '" fill="none" stroke="rgba(0,0,0,.12)" stroke-width="0.6"/>';
    // 刻度域用 DOM（NDVI 实用上限 0.8；色带本身到 0.72封顶，
    // 超出部分沿用最深色）——用常量表达，避免散落魔数
    var DOM = 0.8;
    var ticks = [0, 0.2, 0.4, 0.6, 0.8];
    var tl = ticks.map(function (t) {
      var xx = lx + (t / DOM) * lw;
      var anc = (t === 0) ? 'start' : (t === 0.8 ? 'end' : 'middle');
      return '<text x="' + xx + '" y="' + (ly + lh + 10) + '" text-anchor="' + anc +
        '" font-size="8.5" fill="#7a7a7a">' + t.toFixed(1) + '</text>';
    }).join('');
    // 分级边界（虚线，让用户看清"差/较差/中/良好/优"的分界）
    var NDVI_LEVELS = [0.2, 0.35, 0.5, 0.65];
    var bnd = NDVI_LEVELS.map(function (t) {
      var xx = lx + (t / DOM) * lw;
      return '<line x1="' + xx + '" y1="' + ly + '" x2="' + xx + '" y2="' + (ly + lh) +
        '" stroke="rgba(0,0,0,.3)" stroke-width="0.6" stroke-dasharray="1.5,1.5"/>' +
        '<text x="' + (xx + 2) + '" y="' + (ly - 3) + '" font-size="7.5" fill="#a0a4ab">' +
        ({ '0.2': '差', '0.35': '较差', '0.5': '中', '0.65': '良好' })[String(t)] + '</text>';
    }).join('');
    return '<svg viewBox="0 0 ' + W + ' ' + (H + 34) + '" width="' + W + '" height="' + (H + 34) +
      '" style="max-width:100%;border:1px solid #e3e6ea;border-radius:3px;background:#fff">' +
      parts.join('') + legend + tl + bnd + '</svg>';
  }

  /* ---------- 栅格渲染 ---------- */
  function renderRaster(opt) {
    if (!RS || !MI || !MI.svg) return;
    /* ⚠️ 层级闸门（2026-10-15 补）：全国/省级不画遥感栅格。
       重建 national-view 时这段判断丢了，导致在新疆省级视图也铺了
       36 张 NDVI 瓦片 —— 既糊住了卫星影像，也让行政区界面被色块盖住
       （用户截图：NDVI 只盖住下半屏，界面浮在上面）。
       业务上遥感专题本来就只在市/县/乡用于验标与定损。*/
    if (!rasterAllowed()) {
      if (RS.clearAll) RS.clearAll();
      else Object.keys(RS.layers).forEach(function (k) { RS.setVisible(k, false); });
      if (RS.clearReal) RS.clearReal();
      if (RS.setRealVisible) RS.setRealVisible(false);
      return;
    }
    var layer = opt.layer || N.activeLayer;
    var topic = rasterFor(layer);
    var st = MI.svg;

    /* ── 多专题叠加 ──
       原来只渲染一个专题，并把其余专题 canvas 全部隐藏
       （`if (k !== topic) setVisible(k,false)`）。
       现在按 N.rasterSet 决定显示哪些专题，逐个渲染；
       主专题（topic）负责图例/统计/遮罩，其余专题叠加在其上、各自半透明，
       这样「底图 + NDVI + 灾情」才能同显。
       ⚠️ 叠加顺序：按 LAYERS 声明顺序渲染，后渲染的压在上面，
          避免受用户勾选顺序影响（否则图例与画面会不一致）。*/
    var order = Object.keys(NAT.LAYERS).filter(function (k) { return !!N.rasterSet[k]; });
    // 主专题必须在场（详情/图例以它为准）
    if (topic && order.indexOf(topic) < 0) order.unshift(topic);
    // 未勾选任何遥感专题 → 关闭全部栅格层，只留底图与业务面
    if (!N.rasterOn || !order.length) {
      /*⚠️ 必须逐个显式 setVisible(false)：`_apply` 里的 onRasterRefresh
         也会调 renderRaster，而 RS.setVisible 是直接改 canvas.style.display，
         只要有一层漏关，它就会继续显示在画面上
         （实测「清空专题」后仍有 1 个 canvas 是 display:block）。*/
      Object.keys(RS.layers).forEach(function (k) { RS.setVisible(k, false); });
      N.lastStats = null;
      if (opt && opt.onStats) opt.onStats(null);
      if (opt && opt.overlay !== false) paintOverlay(opt.overlay || {});
      return;
    }
    if (!st._vw || !st._vh) return;

    applyRasterMode();
    if (opt.overlay !== false) paintOverlay(opt.overlay || {});

    // 遮罩到当前行政边界（setMask 内部投影为像素坐标，逐像元判定）
    RS.setMask(st, (opt.rings && opt.rings.length) ? opt.rings : null);

    order.forEach(function (tk, i) {
      var isMain = (tk === topic);
      var fn = RS.VALUE_FN[tk] || RS.ndvi;
      var rec = (N.level === 'county' && isMain) ? s2Of(opt.code) : null;
      var realFn = rec ? makeS2ValueFn(rec, st) : null;
      if (isMain) N.s2Active = rec ? rec : null;
      /* 非主专题半透明叠加：全不透明会把下层专题完全遮住。
         alpha 随"勾了几个"动态收敛：勾 1 个=原值，勾 2 个≈0.72，勾 3+≈0.58。*/
      var a = opt.alpha == null ? RASTER_ALPHA : opt.alpha;
      if (!isMain) a *= (order.length > 2 ? 0.58 : 0.72);
      RS.render({
        geo: st, topic: tk, stops: stopsFor(tk === topic ? layer : tk),
        seed: isMain ? (opt.seed == null ? seedFor(layer, opt.code || 0) : opt.seed)
                    : seedFor(tk, opt.code || 0),
        valueFn: realFn ? realFn : function (wx, wy, sd) { return fn(wx, wy, sd); },
        pixelM: opt.pixelM || 460,
        alpha: a,
        onStats: isMain ? function (s) { N.lastStats = s; if (opt.onStats) opt.onStats(s); } : null
      });
    });
    // 集合外的专题一律隐藏
    Object.keys(RS.layers).forEach(function (k) {
      if (order.indexOf(k) < 0) RS.setVisible(k, false);
    });
  }

  /* ---------- 当前裁剪范围与像元尺度 ---------- */
  /* ---------- 国界遮罩（35 个省级行政区界合并） ----------
     用途：全国 / 省级视图下，栅格必须裁剪到中国境内。
     ⚠️ 之前这里返回 null（不裁剪），导致遥感影像铺满整个画布——
        包括境外的中亚、东南亚、太平洋，用户看到的是"中国地图上盖了一层
        延伸到国外的遥感噪声"，这是明显的错误呈现。
     省界环的并集即为国界范围；含台湾省、海南岛等岛屿。 */
  var CN_MASK = null;
  function chinaMaskRings() {
    if (CN_MASK) return CN_MASK;
    var rings = [];
    var ps = (GP.provinces || []);
    for (var i = 0; i < ps.length; i++) {
      var r = abs(ps[i]);
      if (!r || !r.length) continue;
      for (var j = 0; j < r.length; j++) {
        if (r[j] && r[j].length >= 3) rings.push(r[j]);
      }
    }
    CN_MASK = rings;
    return CN_MASK;
  }

  function currentClipRings() {
    if (N.level === 'village' && N.curVillage != null) {
      var vv = V[String(N.curCounty)];
      if (vv) {
        var av = absVill(vv);
        var vk = String(N.curVillageKey || (N.curCounty + '-' + N.curTown));
        if (av[vk] && av[vk][N.curVillage]) return av[vk][N.curVillage];
      }
    }
    if (N.level === 'town' && N.curTown != null) {
      var tf = townOf(N.curCounty, countyName(N.curCounty), null);
      if (tf && tf.t[N.curTown]) return absTown(tf)[N.curTown];
    }
    if (N.level === 'county' && N.curCounty) {
      var cr = countyRings(N.curCounty);
      if (cr) return cr;
    }
    if (N.level === 'city' && N.curCity) {
      var list = N.cityCache[N.curProvince] || [];
      var c = list.filter(function (x) { return String(x.c) === String(N.curCity); })[0];
      return c ? abs(c) : null;
    }
    // 省级视图：裁到本省界
    if (N.level === 'province' && N.curProvince) {
      var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
      var pr = pv ? abs(pv) : null;
      return (pr && pr.length) ? pr : chinaMaskRings();
    }
    // 全国视图：裁到国界（35 省界并集）—— 不裁剪会让影像溢出到境外
    return chinaMaskRings();
  }
  function currentCode() {
    if (N.level === 'town' && N.curTown != null) {
      var tf = townOf(N.curCounty, countyName(N.curCounty), null);
      if (tf && tf.t[N.curTown]) return String(N.curCounty) + '-' + tf.t[N.curTown].n;
    }
    if (N.level === 'county') return N.curCounty;
    if (N.level === 'city') return N.curCity;
    return N.curProvince || 0;
  }
  // 层级越深像元越细（地面米数越小）
  /* 像元尺度（每像元代表的地面米数）。
     ⚠️ 性能实测：栅格渲染是【逐像元同步循环】，耗时与「视口面积 ÷ 像元面积」
        成正比。实测全国视图渲染Country时出现单个 **2306ms 的长任务**，
        而同帧其余 55 帧均为 17ms —— 界面「卡一下」就卡在这里。
        下钻层级越浅、覆盖范围越大，越要粗：
          全国/省：栅格alpha 仅 0.22~0.55，纯氛围纹理，
                   用户分辨不出 900m 与 1800m 像元的差别 → 直接用 1800；
          市/县：栅格已成为主视觉，需要真实纹理 → 保持 340/220；
          乡镇/村：主视觉，60/25 不变。
        这样全国视图的像元数降到原来的 1/4，开销约减到 1/4。 */
  function pixelForLevel() {
    if (N.level === 'town') return 60;
    if (N.level === 'village') return 25;
    if (N.level === 'county') return 220;
    if (N.level === 'city') return 340;
    return 1800;              // province / country：氛围纹理，粗化
  }
  // 大尺度下栅格只作氛围纹理，下钻后才成为主视觉
  function alphaForLevel() {
    if (N.level === 'town') return 0.95;
    return N.level === 'village' ? 0.96 : (N.level === 'town' ? 0.95
      : (N.level === 'county' ? 0.92 : (N.level === 'city' ? 0.82 : (N.level === 'province' ? 0.55 : 0.22))));
  }

  /* ---------- 栅格模式下的描边层 ----------
     栅格 canvas 在 z=5（业务矢量之上），因此边界线与标注必须重画到 z=6 的描边层，
     否则会被影像盖住。矢量模式下不清描边（避免与主 SVG 重复）。 */

  // 当前应叠加到描边层的乡镇面（县级=全县乡镇，乡镇级=仍画该乡镇以便与村界同层）
  // 注意：absTown() 返回的是按乡镇分组的嵌套数组 [ [ring...], [ring...] ]，
  // 必须在这里摊平成「每个乡镇一项」，供 overlayAreas 逐面上色。
  function currentTownFaces() {
    if (N.level !== 'county' && N.level !== 'town') return [];
    if (N.curCounty == null) return [];
    var kn = countyName(N.curCounty); if (!kn) return [];
    var tf = townOf(N.curCounty, kn, null);
    if (!tf || !tf.t) return [];
    var rings = absTown(tf);
    var out = [];
    for (var i = 0; i < tf.t.length; i++) {
      // 乡镇级只画当前乡镇
      if (N.level === 'town' && Number(i) !== Number(N.curTown)) continue;
      var rs = rings[i];
      // 字段名必须是 r：RS.overlayAreas 内部读 it.r（不是 rings）
      if (rs && rs.length) out.push({ n: tf.t[i].n, r: rs });
    }
    return out;
  }

  /* 当前应叠加的村面。
     县级视图：只画「未归属乡镇」的村（乡镇面已由 currentTownFaces 画了）；
     乡镇级：只画该乡镇名下的村；
     村级：不再叠加（当前村已在业务层单独画）。*/
  function currentVillageFaces() {
    if (N.level !== 'county' && N.level !== 'town') return [];
    if (N.curCounty == null) return [];
    var v = V[String(N.curCounty)];
    if (!v) return [];
    var abs = absVill(v);
    var out = [];
    for (var key in abs) {
      if (N.level === 'town') {
        if (key !== String(N.curCounty) + '-' + N.curTown) continue;
      } else if (key !== String(N.curCounty) + '~') {
        continue;
      }
      /* 结构：v.g[key][vi] = 村对象；abs[key][vi] = 该村的环数组。
         这两个下标必须用同一个 vi，不能拿 forEach 的形参当环数组。*/
      var list = v.g[key] || [];
      for (var i = 0; i < list.length; i++) {
        var rs = abs[key] && abs[key][i];
        if (rs && rs.length) out.push({ n: list[i].n, c: list[i].c, r: rs });
      }
    }
    return out;
  }

  function paintOverlay(opt) {
    if (!RS || !MI || !MI.svg || !MI.host) return;
    var on = N.rasterOn && rasterAllowed() && !!rasterFor(N.activeLayer);
    RS.clearOverlay(MI.host);
    if (!on) return;
    N._overlayOpt = opt;          // 供视图刷新时重绘
    var rings = opt.rings || null;
    if (rings && rings.length) {
      RS.overlayRings(MI.host, MI.svg, rings, {
        stroke: EDGE.prov.c,
        width: N.level === 'village' ? 2.2 : (N.level === 'town' ? 2.4 : (N.level === 'county' ? 2.6 : 1.5)),
        dash: (opt.dash || ''), glow: false
      });
    }
    // 县域内的乡镇界：栅格在业务层之上，业务面着色会被影像盖住，
    // 必须在描边层(z=6)重画一遍面+边，地块划分才看得见。
    // 填充只做极轻的白色提亮（0.045）——目的是「能看清地块边界」，
    // 而不是用矢量色盖住遥感长势影像（0.10 实测会让整幅影像发灰）。
    var townFaces = currentTownFaces();
    if (townFaces.length) {
      RS.overlayAreas(MI.host, MI.svg, townFaces, {
        fill: 'rgba(255,255,255,.045)', fillOpacity: 1,
        stroke: (N.level === 'town' ? EDGE.town : EDGE.city).c, width: (N.level === 'town' ? 1.6 : 1.4)
      });
    }
    // 村面：栅格在业务层之上，村面着色会被影像盖住，
    // 同样必须在描边层重画（填充更轻，只勾地块线）
    var villFaces = currentVillageFaces();
    if (villFaces.length) {
      RS.overlayAreas(MI.host, MI.svg, villFaces, {
        fill: 'rgba(255,255,255,.03)', fillOpacity: 1,
        stroke: EDGE.vill.c, width: 1.0
      });
    }
    /* 面标注（县名/市名）—— 【同步业务层已画的标签】，不是另画一套。
       ⚠️ 背景与三次修正：
       ① 栅格专题层 .dual-raster-wrap 是 z-index:1，业务 SVG 是 z-index:2，
          但栅格 canvas 必须压在业务面之上才会显示（放中间会被不透明面整片遮住），
          于是栅格顺带盖住了业务层里的文字。
       ② 最初在描边层(z=6)【独立生成】一份标签 —— 于是两套标签同时显示：
          实测新疆市级 56 个标签 / 50 对重叠，每个地名出现两次且像素级重合
          （"乌鲁木齐市"压"乌鲁木齐"48×15px），用户看到黑色重影。
       ③ 后来把描边层文字整个关掉 —— 标签确实只剩一套，但被栅格盖住，
          河南省级 16 个市名"存在但一个都看不见"（DOM 里 16 个、重叠 0）。
       正解：**唯一数据源 = 业务标签层**。
       栅格开启时把业务层 pxLabel 元素【原样克隆】一份到描边层，
       位置/避让/描边光晕全部沿用，不新增任何标签决策 ——
       于是既无重复（只有一个决策源）、又保证压在栅格之上可见。*/
    if (opt.syncLabels && MI.svg._vw >= 420) {
      var src = MI.svg.layers.lab;
      var moved = [];
      var hb = MI.host.getBoundingClientRect();
      /* showLabel=false 时 pxItems 已无标签，这里 clearOverlayLabels
         把描边层里上一帧残留的字清掉（实测关掉标注后旧标签仍留在图上）。*/
      if (src && src.pxItems && N.showLabel) {
        for (var si = 0; si < src.pxItems.length; si++) {
          var it = src.pxItems[si];
          if (!it._lx || !it._pxBox) continue;
          var bb = it._pxBox;
          /* _pxBox 是【视口坐标】，而 overlayLabel 需要【容器内像素坐标】。
             ⚠️ 这里踩过坑：直接传 _pxBox 的原值 → 标签整体左上偏移一个 host 的量
             （实测河南 17 个标签全落在容器外，rect.left=323 vs host.left=344，
              DOM 里明明有文字、屏幕上却一个都看不见）。必须减掉 host 原点。*/
          var cx = (bb.left + bb.right) / 2 - hb.left;
          var cy = (bb.top + bb.bottom) / 2 - hb.top;
          moved.push([cx, cy, it.textContent, it.getAttribute('fill') || '#fff',
            parseFloat(it.getAttribute('font-size')) || 10.5, 0]);
        }
      }
      /* 无论有没有标签都要清理一次：showLabel 关掉后 moved 为空，
         但描边层里还留着上一帧的字，不清就会一直挂在图上。*/
      RS.clearOverlayLabels(MI.host);
      moved.forEach(function (L) {
        /* ⚠️ overlayLabel 默认把入参当【世界坐标】再 toScreen 换算；
             这里传的是 pxLabel 写下的 _pxBox 换算来的容器内像素坐标，
             必须显式声明 screenSpace，否则会被再换算一次而整体偏出容器。*/
        RS.overlayLabel(MI.host, MI.svg, L[0], L[1], L[2],
          { fill: L[3], size: L[4], weight: 700, dy: L[5], screenSpace: true });
      });
    }
  }

  // 视图变化时描边层要跟着移动
  // 描边层 g 不带世界变换（路径用世界坐标、文字用像素坐标），
  // 因此视图变化时只需重绘整个描边层
  function syncOverlay() {
    if (!RS || !MI || !MI.svg || !MI.host) return;
    if (!N.rasterOn || !rasterAllowed() || !rasterFor(N.activeLayer)) return;
    var ovl = N._overlayOpt || {};
    paintOverlay(ovl);
  }

  /* ---------- 层级面包屑 ---------- */
  /* ---------- 下钻加载指示（loadingOn/loadingOff 定义在文件末尾）----------
     变量声明必须提前到首次使用之前：paintCrumb()（第 935 行）会调 loadingOff()，
     若 var 声明在后面，首次进入时访问的是 undefined。
     函数声明本身会被提升，只有 var 不会。*/
  var loadTimer = null, loadSlow = null, loadWatch = null, loadHard = null;

  /* ---------- 栅格/矢量影像开关（2026-10-15 重建时补回）----------
     ⚠️ 这一整段在重建 national-view 时丢失，实测后果：
       · 点「影像/纯矢量」毫无反应 —— 按钮是个摆设
       · 全国/省级该置灰却没有灰，用户以为每个层级都能看栅格专题
       · 关闭后 has-raster 仍在，SVG 深色背景被清掉 → 画面发灰
     全国/省级不提供模拟栅格（见 rasterAllowed 的说明），
     这两级把按钮置灰并说明原因，避免用户以为按钮坏了。 */
  function syncRasterToggle() {
    var rg = $('#nat-raster-toggle');
    if (!rg || !N) return;
    var ok = rasterAllowed();
    rg.classList.toggle('disabled', !ok);
    rg.title = ok
      ? '切换「遥感专题栅格 / 纯矢量」'
      : '全国与省级展示卫星影像 + 风险分级；下钻到市/县/乡可启用遥感专题栅格';
    var sp = rg.querySelector('span');
    // ★体验优化 2026-12-14：原文案"栅格（需下钻到市县）"塞在右上角小按钮里
    //   拥挤且读不全；精简为"栅格·下钻启用"，完整原因保留在 title 提示。
    if (sp) sp.textContent = ok ? (N.rasterOn ? '影像' : '纯矢量') : '栅格·下钻启用';
    window.__NAT_RASTER_TOGGLE_SYNC__ = syncRasterToggle;
  }

  function bindRasterToggle() {
    var rg = $('#nat-raster-toggle');
    if (!rg || rg.__bound) return;
    rg.__bound = true;
    rg.addEventListener('click', function () {
      if (!rasterAllowed()) { syncRasterToggle(); return; }
      N.rasterOn = !N.rasterOn;
      rg.classList.toggle('off', !N.rasterOn);
      rg.querySelector('span').textContent = N.rasterOn ? '影像' : '纯矢量';
      if (RS) {
        if (N.rasterOn) {
          redrawCurrent();
        } else {
          /* 关闭：清掉所有栅格（含真实 NASA 瓦片层），否则
             display:none 只藏了 canvas，像素仍留在显存上压着影像 */
          if (RS.clearAll) RS.clearAll();
          else Object.keys(RS.layers).forEach(function (k) { RS.setVisible(k, false); });
          if (RS.clearReal) RS.clearReal();
          var on2 = N.rasterOn && rasterAllowed() && !!rasterFor(N.activeLayer);
          var h2 = $('#nat-map');
          if (h2) h2.classList.toggle('has-raster', on2);
          if (MI && MI.host) MI.host.classList.toggle('has-raster', on2);
          paintGrowthPanel(null);
        }
      }
      syncRasterToggle();
    });
  }

  function paintCrumb() {
    /* 层级变了，栅格开关的可用性也要跟着变（全国/省级不可用） */
    try { syncRasterToggle(); } catch (e) { }
    var box = $('#nat-crumb'); if (!box) return;
    /* 下钻已画完（所有 render / draw 系列函数的出口都会走到这里）→ 收起加载指示。
       双保险：即便某个分支漏调，loadingOn 里的面数轮询也会兜住。*/
    loadingOff();
    /* 标注终检去重（全层级统一在这里做一次）。
       ⚠️ 为什么必须放在 paintCrumb：它是【所有】render / draw 函数的
          共同出口（全国、省、市、县、乡镇、村 13 处调用），
          挂在这里一次覆盖全部层级，不必逐个函数去补。
       为什么要终检：前两轮避让都基于"请求坐标"，而引擎 pxLabel 自带
          横向让位（_avoidLabels），会把标签推离请求点，推到哪里事先不可知 ——
          实测全国视图「北京」与「天津」最终实体重叠 9x2px。
       为什么用 setTimeout(60) 而非 rAF：rAF 排在本帧重绘之前，
          扫到的是旧落点，什么也删不掉（实测 rAF 版本 removed=0）。*/
    if (MI) setTimeout(function () { try { DM.dedupLabels(MI, 'lab'); } catch (e) { } }, 60);
    var pv = N.curProvince ? GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0] : null;
    var cityObj = null;
    if (N.level === 'city' || N.level === 'county' || N.level === 'town' || N.level === 'village') {
      var list = N.cityCache[N.curProvince] || [];
      var cc = (N.level === 'city') ? N.curCity : N.curCounty;
      cityObj = list.filter(function (x) { return String(cc).slice(0, 4) === String(x.c).slice(0, 4); })[0];
    }
    var parts = [{ t: '全国', lv: 'country' }];
    if (pv) parts.push({ t: pv.n, lv: 'province' });
    if (cityObj) parts.push({ t: cityObj.n, lv: 'city' });
    if ((N.level === 'county' || N.level === 'town' || N.level === 'village') && N.curCounty) {
      var kn = countyName(N.curCounty);
      parts.push({ t: kn || String(N.curCounty), lv: 'county' });
    }
    if ((N.level === 'town' || N.level === 'village') && N.curTown != null) {
      var tf2 = townOf(N.curCounty, countyName(N.curCounty) || '', cityObj ? cityObj.n : '');
      var onm = tf2 && tf2.t[N.curTown] ? tf2.t[N.curTown].n : '乡镇';
      parts.push({ t: onm, lv: 'town' });
    }
    if (N.level === 'village' && N.curVillage != null) {
      var vv2 = V[String(N.curCounty)];
      var vk2 = String(N.curVillageKey || (N.curCounty + '-' + N.curTown));
      var vn = (vv2 && vv2.g[vk2] && vv2.g[vk2][N.curVillage]) ? vv2.g[vk2][N.curVillage].n : '村';
      parts.push({ t: vn, lv: 'village' });
    }
    var html = parts.map(function (p, i) {
      var cur = (i === parts.length - 1);
      return (i ? '<i>›</i>' : '') + '<span class="' + (cur ? 'cur' : '') + '" data-lv="' + p.lv + '">' + p.t + '</span>';
    }).join('');
    box.innerHTML = html;
    $$('#nat-crumb span').forEach(function (el) {
      el.addEventListener('click', function () {
        var lv = el.dataset.lv;
        if (lv === 'country') renderCountry();
        else if (lv === 'province' && N.curProvince) renderProvince(N.curProvince);
        else if (lv === 'city' && pv && cityObj) renderCity(pv, cityObj);
        else if (lv === 'county' && N.curCounty) {
          // 县面可能来自 KB（真实县界）或 CF（乡镇聚合），两者都要能回跳
          if (countyName(N.curCounty)) renderCounty(pv, cityObj, N.curCounty);
        }
        else if (lv === 'town' && N.curCounty && N.curTown != null) {
          var kk = KB[String(N.curCounty)] || { n: countyName(N.curCounty), c: String(N.curCounty) };
          renderTown(pv, cityObj, kk, N.curTown, N.curCounty);
        }
      });
    });
    /* 同步浏览器标签标题：用户收藏/开多标签时能分辨当前在看哪一层，
       此前标题带版本后缀，多标签下完全无法区分层级；
     2026-10-16 改为纯平台名 + 层级前缀。 */
    try {
      var deep = parts[parts.length - 1];
      document.title = (deep && deep.lv !== 'country' ? deep.t + ' · ' : '') + '阳光3S遥感平台';
    } catch (e) { }
  }

  /* ---------- 地名简称 ----------
     用户要求（2026-10-09）：地图上省名一律用简称。
     原用全称（「新疆维吾尔自治区」8 字）在 11px 字号下压在新疆的
     狭长经度带上，既挤成一团又与「新疆」混读；实测截图里字被压扁变形，
     看着像两行重影。
     简称取「专名 + 通称」的规范简称（与新华社标准简称一致）：
     内蒙古自治区→内蒙古、新疆维吾尔自治区→新疆、西藏自治区→西藏、
     广西壮族自治区→广西、宁夏回族自治区→宁夏、
     香港/澳门特别行政区→香港/澳门。
     已经是简称的（北京、天津、河北…）原样返回。 */
  var PROV_SHORT = {
    '内蒙古自治区': '内蒙古', '新疆维吾尔自治区': '新疆',
    '西藏自治区': '西藏', '广西壮族自治区': '广西',
    '宁夏回族自治区': '宁夏', '香港特别行政区': '香港',
    '澳门特别行政区': '澳门', '新疆生产建设兵团': '兵团'
  };
  function shortName(n) {
    if (!n) return '';
    if (PROV_SHORT[n]) return PROV_SHORT[n];
    /* 兜底：任意「××自治区/特别行政区」去掉后缀与民族名 */
    var m = String(n).match(/^(.+?)(维吾尔|壮族|回族)?(自治区|特别行政区|省|市)/);
    if (m) {
      var s = m[1];
      if (PROV_SHORT[s]) return PROV_SHORT[s];
      return s;
    }
    return String(n);
  }

  /* ---------- 长势面板 ---------- */
  var LVNAME = {
    ndvi: ['差', '较差', '中', '良好', '优'],
    biomass: ['低', '偏低', '中', '较高', '高'],
    drought: ['正常', '轻旱', '中旱', '重旱', '极旱'],
    flood: ['无', '轻', '中', '重', '极重'],
    hail: ['无', '轻', '中', '重', '极重'],
    gdd: ['不足', '偏少', '适中', '充足', '偏多'],
    soilMoisture: ['极干', '偏干', '适中', '偏湿', '饱和'],
    lst: ['偏低', '较凉', '适中', '偏高', '高温']
  };
  // 各专题的档位阈值说明（与 RAMP 对齐）
  var LVRANGE = {
    ndvi: ['<0.15', '0.15~0.32', '0.32~0.45', '0.45~0.58', '>0.58'],
    biomass: ['<0.15', '0.15~0.35', '0.35~0.52', '0.52~0.68', '>0.68'],
    drought: ['<0.26', '0.26~0.40', '0.40~0.52', '0.52~0.64', '>0.64'],
    flood: ['<0.10', '0.10~0.26', '0.26~0.40', '0.40~0.55', '>0.55'],
    hail: ['<0.14', '0.14~0.34', '0.34~0.50', '0.50~0.66', '>0.66'],
    gdd: ['<0.26', '0.26~0.46', '0.46~0.66', '0.66~0.82', '>0.82'],
    soilMoisture: ['<0.24', '0.24~0.34', '0.34~0.48', '0.48~0.62', '>0.62'],
    lst: ['<0.30', '0.30~0.46', '0.46~0.60', '0.60~0.74', '>0.74']
  };
  // 各专题的「优良方向」：1 = 值越高越好；-1 = 值越高越差（用于均值评级措辞）
  var LVDIR = { ndvi: 1, biomass: 1, drought: -1, flood: -1, hail: -1, gdd: 1, soilMoisture: 1, lst: -1 };

  function paintGrowthPanel(stats) {
    var box = $('#nat-growth');
    if (!box) return;
    var lv = $('#nat-growth-lv');
    var lk = N.activeLayer;
    if (lv) lv.textContent = (NAT.LAYERS[lk] || {}).name || '—';
    var gt = $('#nat-growth-t');
    if (gt) gt.textContent = rasterFor(lk) ? '遥感专题统计' : '业务分级统计';
    if (!stats) {
      // 业务分级专题（承保热力 / 灾情分布）没有观测值场，这里要说清是「口径不同」而非「坏了」
      var isBiz = (N.activeLayer === 'cover' || N.activeLayer === 'disaster');
      box.innerHTML = '<div class="note">' + (isBiz
        ? '当前为<b>业务分级专题</b>，按保费规模 / 灾情等级以矢量色块呈现，不含遥感观测值。'
        : '当前图层无栅格影像。可在上方切换 NDVI 长势 / 干旱 / 涝渍 / 积温 / 土壤墒情 / 地表温度等遥感专题。')
        + '</div>';
      return;
    }
    var stops = stopsFor(lk);
    var names = LVNAME[lk] || LVNAME.ndvi;
    var rng = LVRANGE[lk] || LVRANGE.ndvi;
    var pct = function (v) { return (v * 100).toFixed(v * 100 < 10 ? 1 : 0); };
    // 每档取区间中值的代表色（阈值色会误导：那是区间上界）
    var rows = stats.levels.map(function (v, i) {
      var lo = i === 0 ? 0 : stops[i - 1].v;
      var hi = i === stops.length - 1 ? 1 : stops[i].v;
      var mid = (lo + hi) / 2;
      var col = rampAtLocal(stops, mid);
      return '<div class="glev" title="' + rng[i] + '"><i style="background:' + col + '"></i>' +
        '<span>' + (names[i] || ('级' + (i + 1))) + '</span>' +
        '<b>' + pct(v) + '%</b><em><u style="width:' + Math.max(0, Math.min(100, v * 100)).toFixed(1) + '%;background:' + col + '"></u></em></div>';
    }).join('');
    var mean = (stats.mean * 100).toFixed(1);
    /* 评级措辞不能硬编码 NDVI 的"良好/较差"：
       干旱、涝渍、冰雹、地表温度是「值越高越糟」，照NDVI 的措辞会得出
       「均值 0.7 → 良好以上」这种完全错误的结论（实测踩过）。
       按LVDIR 方向翻转评级，并给出专题对应的用词。 */
    var dir = LVDIR[lk] || 1;
    var grade;
    if (dir === 1) {
      // 值越高越好
      grade = stats.mean >= .58 ? '良好以上' : (stats.mean >= .45 ? '中等' : (stats.mean >= .32 ? '偏较差' : '较差'));
    } else {
      // 值越高越差
      grade = stats.mean <= .30 ? '轻微' : (stats.mean <= .45 ? '中度' : (stats.mean <= .62 ? '较重' : '严重'));
    }
    var unitTxt = ((NAT.LAYERS[lk] || {}).unit) || '';
    box.innerHTML =
      '<div class="kv"><span>区域均值</span><b>' + mean + '<em class="gr">' + grade + '</em></b></div>' +
      '<div class="kv"><span>有效像元</span><b>' + fmt(stats.cells, 0) + '<em class="gs">地面 ' + fmt(stats.pixelM, 0) + ' m/像元</em></b></div>' +
      (unitTxt ? '<div class="kv"><span>单位口径</span><b>' + unitTxt + '（0~100 归一化）</b></div>' : '') +
      '<div class="glevs">' + rows + '</div>';
  }
  function rampAtLocal(stops, t) {
    var n = stops.length;
    if (t <= stops[0].v) return 'rgb(' + stops[0].c.join(',') + ')';
    for (var i = 1; i < n; i++) {
      if (t <= stops[i].v) {
        var a = stops[i - 1].c, b = stops[i].c;
        var k2 = (t - stops[i - 1].v) / (stops[i].v - stops[i - 1].v || 1);
        return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * k2) + ',' +
          Math.round(a[1] + (b[1] - a[1]) * k2) + ',' + Math.round(a[2] + (b[2] - a[2]) * k2) + ')';
      }
    }
    return 'rgb(' + stops[n - 1].c.join(',') + ')';
  }

  /* ---------- 县级下钻：进入某个县，显示大比例尺遥感影像 + 长势 ---------- */
  function renderCounty(pv, cityObj, code) {
    closeJump();
    loadingOn('正在加载' + countyName(code) + '乡镇边界…');
    /* S2 索引懒加载：只有县级视图用得到真实反演网格。
       首次进入时拉取（约 234KB），拉到后重绘一次把模拟值场换成实测值场；
       拉取失败或该县无记录则维持模拟值场（界面会如实标注）。 */
    if (!window.__S2__ && !s2Loading) {
      loadS2(function () {
        // 用 redrawCurrent 重绘当前层级：它是既有入口，会按 N.level
        // 走正确的渲染分支。不要自己拼 renderRaster(opt)，opt 的组装
        // 分散在各级 render 函数里，重拼容易漏字段。
        if (N.level === 'county' && N.curCounty === code) {
          try { redrawCurrent(); } catch (e) { console.warn('[nat] S2 载入后重绘失败', e); }
        }
      });
    }
    // 该县的边界有两条来源：①真实县界数据(KB)；②由乡镇数据聚合(CF)。
    // 新疆等 15 个省没有县界数据，但乡镇数据里有县级归属 → 走 CF。
    var k = KB[String(code)] || (CF[String(code)] ? { n: CF[String(code)].n, c: CF[String(code)].c || code } : null);
    var name = k ? k.n : (cityObj ? cityObj.n : code);
    DM.clearLayer(MI, 'risk');
    N.level = 'county'; N.curCounty = code; N.curTown = null;
    N.curVillage = null; N.curVillageKey = null;

    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    var kr = countyRings(code), kb2 = countyBox(code);
    if (kr && kb2) {
      // 真实县界（或由乡镇数据聚合的县面）
      DM.area(MI, { n: k.n, c: code, kind: 'county', r: kr }, {
        fill: 'rgba(255,255,255,.04)', stroke: EDGE.county.c, strokeWidth: 1.7
      });
      DM.fit(MI, kb2);
      setTitle(name + ' · ' + ((NAT.LAYERS[N.activeLayer] || {}).name || '遥感专题'));
      $('#nat-scope').textContent = (pv ? pv.n + ' / ' : '') + (cityObj ? cityObj.n + ' / ' : '') + name;

      var kct = G.labelAnchor(kr);
      // 标注放在县域偏上 30% 处，避开底部比例尺/提示条（实测踩过）
      var kh = kb2[3] - kb2[1];
      var ly = kb2[1] + kh * 0.3;
      renderRaster({
        layer: N.activeLayer, rings: kr, code: code, pixelM: 220, alpha: .92,
        onStats: paintGrowthPanel,
        overlay: {
          rings: kr,
          labels: [[kct[0], ly, k.n, '#fff', 21, 0],
                   [kct[0], ly - kh * 0.06, (pv ? pv.n : '') + (cityObj ? ' · ' + cityObj.n : ''), 'rgba(232,241,255,.94)', 12, 0]]
        }
      });
      paintCrumb();
      drawCountyLabels(k, cityObj, pv);
      // 详情改为「点县区再开」，避免进入下钻瞬间浮层遮挡整幅遥感影像
      showCountyHint(k);
      syncSatZoom();

      /* 异步叠加真实乡镇界（进入县后才有乡镇级地块）
         ⚠️ 「市即县」型行政区（甘肃兰州市 620100、西藏拉萨市 540100 等）
           在乡镇数据里【没有本级条目】——源数据只收了辖区县
           （实测 geo-town-62.js 共 86 键，无 620100）。
           于是 townOf() 返回 null，地图停在"1 个面、点不动"，
           用户表现为"这个省下钻到县就断了"（实测甘肃、西藏两省）。
           修法：本级无乡镇时，把该市【所有辖区县的乡镇】直接画出来——
           这些乡镇合起来正是本市的全部下辖乡镇，业务上等价，
           且每个乡镇仍带真实边界、可继续下钻到村。*/
      loadTownOf(code, function (ok) {
        if (!ok || N.level !== 'county' || String(N.curCounty) !== String(code)) return;
        var tf = townOf(code, name, cityObj ? cityObj.n : '');
        if (tf && tf.t && tf.t.length) {
          absTown(tf);
          drawTownsInCounty(tf, k, pv, cityObj, code);
        } else {
          drawTownsFromSiblings(code, k, pv, cityObj);
        }
        // 乡镇界已就绪 → 重画描边层，让边界压在遥感影像之上
        if (RS && N.rasterOn && rasterAllowed() && rasterFor(N.activeLayer)) {
          paintOverlay({ rings: kr });
        }
      });
    } else {
      // 无县界数据（该省未抓取）→ 退化为市级面 + 栅格
      var b = cityObj ? abox(cityObj) : abox(pv);
      DM.area(MI, { n: name, c: code, r: cityObj ? abs(cityObj) : abs(pv) }, {
        fill: 'rgba(255,255,255,.04)', stroke: EDGE.city.c, strokeWidth: 1.5
      });
      DM.fit(MI, b);
      setTitle(name + ' · 遥感专题');
      $('#nat-scope').textContent = '该区域暂无县级精细边界';
      renderRaster({ layer: N.activeLayer, rings: cityObj ? abs(cityObj) : abs(pv), code: code, pixelM: 400, alpha: RASTER_ALPHA, onStats: paintGrowthPanel });
      syncSatZoom();
    }
  }

  /* ---------- 县级边界的统一取法 ----------
     两个来源：
       KB[adcode]  真实县界数据（有 b/w/h/r，20 个省）
       CF[adcode]  由乡镇数据聚合（有 rings/t，31 个省全覆盖）
     新疆等 15 个省没有县界数据，只有乡镇数据 —— 若只认 KB，这些省点到省就再也点不动。*/
  function countyRings(code) {
    var k = KB[String(code)];
    if (k) return absKB(k);
    var f = CF[String(code)];
    return f ? f.rings : null;
  }
  function countyBox(code) {
    var k = KB[String(code)];
    // ⚠️ 必须走 abox()，不能硬取 b[2]/b[3]：
    //    县界数据存在两种 bbox 语义并存 —— 多数省是 [x0,y0,x1,y1]（4 元素），
    //    但直辖市等文件是 [x0,y0] + w/h（2 元素）。硬取 b[2]/b[3] 得到 undefined，
    //    后续 fit() 算出 NaN → 整张地图变换失效、所有面点不动（实测北京）。
    if (k) return abox(k);
    var f = CF[String(code)];
    if (!f || !f.rings) return null;
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    f.rings.forEach(function (rg) {
      rg.forEach(function (p) {
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      });
    });
    return (x0 > x1) ? null : [x0, y0, x1, y1];
  }
  function countyName(code) {
    var k = KB[String(code)];
    if (k) return k.n;
    var f = CF[String(code)];
    if (f) return f.n;
    /* 新疆等省的乡镇数据用组合键「65|哈密地区|哈密市」存县级单元，
       而县面用的是标准码 650502。此时 CF[String(code)] 取不到，
       countyName 返回 null → pickCounty 首行 `if (!kn) return;`
       静默退出 → 用户点县「没反应」（实测新疆伊州区）。
       故补一层按县面自身登记的 c 反查。 */
    var byC = CF_BY_CODE[String(code)];
    if (byC && byC.n) return byC.n;
    return null;
  }

  /* 标准县码 → CF 条目。countyFacesFromTown 建 CF 时登记。 */
  var CF_BY_CODE = {};

  /* 取某县的**绝对世界坐标**环（用于按 shoelace 算真实多边形面积）。
     与 countyBox 一样要兼容两种来源：
       1) KB（省级县界文件）→ 相对坐标，必须经 absKB 加回 b[0]/b[1]
       2) CF（乡镇数据聚合的县）→ rings 已是绝对坐标
     ⚠️ 别把相对坐标当绝对坐标去算面积 —— 结果会差出bbox 的量级。 */
  function countyRings(code) {
    var k = KB[String(code)];
    if (k && k.r) return absKB(k);
    var f = CF[String(code)];
    if (f && f.rings) return f.rings;
    return null;
  }

  /* ---------- 乡镇级下钻 ----------
     进入某县后把真实乡镇界叠加到县界之下：
     · 填色按当前遥感专题的确定性模拟值（与栅格同一色带）
     · 描边与名称标注走 z=6 描边层，避免被 z=5 栅格盖住
     · 点击乡镇 → 进入乡镇级大比例尺遥感视图（第 5 级） */
  function drawTownsInCounty(tf, k, pv, cityObj, ccode) {
    var st = MI.svg; if (!st) return;
    var stops = vstopsFor(N.activeLayer);
    var tw = absTown(tf);
    var placed = [];
    var kw = st._vw > 700;
    // 县界数据只有字典键（adcode），没有 c 字段；统一用传进来的 ccode
    var cc = ccode != null ? ccode : (k && k.c != null ? k.c : N.curCounty);
    tf.t.forEach(function (o, i) {
      var rings = tw[i]; if (!rings || !rings.length) return;
      var v = NAT.topicValue(N.activeLayer, cc + '-' + o.n);
      var rgb = rgbOf(ramp(stops, v));
      DM.area(MI, { n: o.n, c: cc, kind: 'town', r: rings, _ti: i }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + (kw ? .46 : .32) + ')',
        stroke: EDGE.town.c, strokeWidth: kw ? 1.4 : 1.05
      });
    });
    // 标注（描边层 z=6，避免被栅格盖住）
    // 乡镇面数量大（一个县常有 10~40 个），阈值按可用宽度分档，
    // 并用占位网格做碰撞剔除，避免地名互相压叠成糊状。
    if (kw) {
      var GAP = st._vw > 1200 ? 58 : 48;
      tf.t.forEach(function (o, i) {
        var rings = tw[i]; if (!rings || !rings.length) return;
        var ct = G.labelAnchor(rings);
        var px = st.toPx(ct[0], ct[1]);
        if (px.x < 30 || px.x > st._vw - 30 || px.y < 24 || px.y > st._vh - 24) return;
        /* ⚠️ 原先用「质心附近有标签就整项丢弃」的避让（GAP/48/46 px），
         密集区会成片丢名字（实测河南县级 19 面只标 4 个、重叠 5 对）。
         现改为【一个都不丢】—— pxLabel 内部的 _avoidLabels
         已能按真实文字宽度做横向+纵向让位（见 geo-engine.pxLabel）。*/
        /* 字号按本乡镇的屏幕面积自适应（小乡镇用小字，避免糊成一团） */
        var el = DM.pxLabel(MI, 'lab', px.x, px.y, shortName(o.n),
          { fill: '#fff', size: labelSizeFor(rings, st), halo: 'rgba(3,8,18,.96)',
            haloW: Math.max(3, labelSizeFor(rings, st) * 0.34), weight: 700 });
        if (el) DM.anchor(MI, el, ct[0], ct[1], 0, null, true, Math.round(GAP * 1.5));
      });
    }
    showTownHint(tf, k);
  }

  /* 「市即县」且本级无乡镇数据时的兜底：把辖区县的乡镇合成一个列表再画。
     例：点兰州市（620100）→ 620102/620103/620105… 各县的乡镇，
     合起来即兰州市全部下辖乡镇。拼出的对象结构与 drawTownsInCounty
     期望的 tf 完全一致（{t:[{n,r}]}），复用同一条绘制路径，
     不新增第二套渲染逻辑。*/
  function drawTownsFromSiblings(code, k, pv, cityObj) {
    var st = MI.svg; if (!st) return;
    var p4 = String(code).slice(0, 4);
    var merged = [];
    Object.keys(T).forEach(function (key) {
      if (key.slice(0, 4) !== p4) return;          // 只取同市辖区
      var f = T[key];
      if (!f || !f.t || !f.t.length) return;
      var ab = absTown(f);
      f.t.forEach(function (o, i) {
        if (!ab[i] || !ab[i].length) return;
        merged.push({ n: o.n, r: ab[i], _cc: key, _ti: i });
      });
    });
    if (!merged.length) {
      /* 连辖区县的乡镇也取不到（如源数据整省缺失）——
         据实说明，不能让用户以为还能继续下钻。*/
      var hint = $('#nat-hint');
      if (hint) {
        hint.className = 'hint on';
        hint.innerHTML = '<b>' + (k && k.n ? k.n : code) + '</b>：该区域乡镇级边界数据暂缺，' +
          '暂无法下钻到乡镇。<span style="opacity:.7">（数据缺口，非功能异常）</span>';
        setTimeout(function () { if (hint) hint.className = 'hint'; }, 5200);
      }
      return;
    }
    var tf = { n: (k && k.n) || code, c: code, t: merged.map(function (m) { return { n: m.n, r: m.r }; }),
               b: tbox(T[merged[0]._cc]), w: 0, h: 0 };
    drawTownsInCounty(tf, k, pv, cityObj, code);
    if (RS && N.rasterOn && rasterFor(N.activeLayer)) paintOverlay({ rings: countyRings(code) });
  }

  function showTownHint(tf, k) {
    var el = $('#nat-hint');
    if (!el) return;
    el.innerHTML = '<b>' + k.n + '</b> 已叠加真实乡镇界 <b>' + tf.t.length + '</b> 个乡镇/街道 · <b>点击任一乡镇</b>查看地块级遥感影像';
    el.style.display = 'block'; el.style.opacity = '1';
    clearTimeout(el._t1); clearTimeout(el._t2);
    el._t1 = setTimeout(function () { el.style.opacity = '0'; }, 7000);
    el._t2 = setTimeout(function () { el.style.display = 'none'; }, 7500);
  }

  // 点击乡镇 → 乡镇级大比例尺遥感视图
  function renderTown(pv, cityObj, k, ti, ccode) {
    closeJump();
    var cc = ccode != null ? ccode : (k && k.c != null ? k.c : N.curCounty);
    var tf = townOf(cc, k.n, cityObj ? cityObj.n : '');
    if (!tf || !tf.t[ti]) { showCountyInfo(k, cityObj, pv); return; }
    var o = tf.t[ti];
    DM.clearLayer(MI, 'risk');
    N.level = 'town'; N.curCounty = cc; N.curTown = ti;

    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    var rings = absTown(tf)[ti];
    if (!rings || !rings.length) { showCountyInfo(k, cityObj, pv); return; }
    // 视野必须用「该乡镇自身」的 bbox，而不是所属县的 bbox，
    // 否则每次进乡镇都飞回全县视野，等于没下钻。
    var bx = ringBBox(rings) || tbox(tf);
    DM.area(MI, { n: o.n, c: cc, kind: 'town', r: rings },
      { fill: 'rgba(255,255,255,.05)', stroke: EDGE.county.c, strokeWidth: 1.5 });
    DM.fit(MI, bx);
    setTitle(o.n + ' · ' + ((NAT.LAYERS[N.activeLayer] || {}).name || '遥感专题'));
    $('#nat-scope').textContent = (pv ? pv.n + ' / ' : '') + (cityObj ? cityObj.n + ' / ' : '') + k.n + ' / ' + o.n;

    var ct = G.labelAnchor(rings);
    var th = bx[3] - bx[1];
    renderRaster({
      layer: N.activeLayer, rings: rings, code: cc + '-' + o.n,
      pixelM: 60, alpha: .95, onStats: paintGrowthPanel,
      overlay: {
        rings: rings,
        labels: [[ct[0], bx[1] + th * 0.3, o.n, '#fff', 18, 0],
                 [ct[0], bx[1] + th * 0.3 - th * 0.06,
                  (pv ? pv.n : '') + (cityObj ? ' · ' + cityObj.n : '') + ' · ' + k.n,
                  'rgba(232,241,255,.92)', 11, 0]]
      }
    });
    // 叠加该乡镇的真实村界（业务层，可点击进村）
    var vk = cc + '-' + ti;
    var vv = V[String(cc)];
    /* 把某乡镇桶下的村逐个画到业务层。
       ⚠️ v.g[vk][vi] 是【村对象】{n,c,r}，absVill() 后是【环数组】[[x,y],...]，
       两者层级不同：先前误把 forEach 的形参 rs 当环数组，
       于是 rs.length 恒为 undefined → 全部被 return 掉 → 村面一条都不画
       （但提示语仍显示"已叠加 30 个村"，极具迷惑性）。*/
    function paintVillageBucket(code0, key, tiIdx) {
      var v2 = V[String(code0)];
      if (!v2) return 0;
      var a2 = absVill(v2);
      var list = v2.g[key] || [];
      var n = 0;
      for (var vi = 0; vi < list.length; vi++) {
        var rings = a2[key] && a2[key][vi];
        if (!rings || !rings.length) continue;
        var vo = list[vi];
        DM.area(MI, { n: vo.n, c: code0, kind: 'vill', r: rings,
          _vi: vi, _vk: key, _ti: tiIdx },
          { fill: 'rgba(255,255,255,.10)', stroke: EDGE.town.c, strokeWidth: 1.05 });
        n++;
      }
      return n;
    }
    if (!vv) {
      // 村界数据按县懒加载：进乡镇时若尚未加载，先加载再叠加
      var code0 = String(cc);
      loadVillageOf(code0, function (ok) {
        if (!ok) { showVillageHint(-1, o.n); return; }
        var painted = paintVillageBucket(code0, vk, ti);
        showVillageHint(painted, o.n);
        // 描边层也要跟着补（栅格会盖住业务层）
        if (RS && N.rasterOn && rasterAllowed() && rasterFor(N.activeLayer)) syncOverlay();
      });
    } else if (vv.g[vk]) {
      var painted2 = paintVillageBucket(String(cc), vk, ti);
      showVillageHint(painted2, o.n);
    } else {
      // 该乡镇名下无村（数据源未细分到乡镇），给明确提示而不是让用户以为没数据
      showVillageHint(0, o.n);
    }
    paintCrumb();
    syncSatZoom();
    showTownInfo(tf, ti, k, cityObj, pv, cc);
  }

    function showVillageHint(n, townName) {
    var el = $('#nat-hint');
    if (!el) return;
    el.innerHTML = n > 0
      ? '<b>' + townName + '</b> 已叠加真实村界 <b>' + n + '</b> 个行政村/社区 · <b>点击任一村</b>查看地块级遥感影像'
      : (n === 0
        ? '<b>' + townName + '</b> 该乡镇在公开数据源中未细分到村级（可返回上一级查看其他乡镇）'
        : '<b>' + townName + '</b> 该县暂无村级边界数据（乡镇/街道级遥感影像仍可用）');
    el.style.display = 'block'; el.style.opacity = '1';
    clearTimeout(el._t1); clearTimeout(el._t2);
    el._t1 = setTimeout(function () { el.style.opacity = '0'; }, 7000);
    el._t2 = setTimeout(function () { el.style.display = 'none'; }, 7500);
  }

  /* 点击村 → 村级大比例尺遥感视图（第 5 级）
     像元 25m —— 这是"地块级"能给出的最细合理分辨率
     （卫星底图在高 zoom 下本身也到这个量级，再细只是噪声）。*/
  function renderVillage(pv, cityObj, k, ti, vi, vk, ccode) {
    var cc = ccode != null ? ccode : N.curCounty;
    var vv = V[String(cc)];
    if (!vv || !vv.g[vk] || !vv.g[vk][vi]) { showTownInfo(townOf(cc, k.n, cityObj ? cityObj.n : ''), ti, k, cityObj, pv, cc); return; }
    var vo = vv.g[vk][vi];
    var vabs = absVill(vv);
    var rings = vabs[vk][vi];
    if (!rings || !rings.length) return;

    DM.clearLayer(MI, 'risk');
    N.level = 'village'; N.curCounty = cc; N.curTown = ti; N.curVillage = vi; N.curVillageKey = vk;

    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    var tf = townOf(cc, k.n, cityObj ? cityObj.n : '');
    var townName = (tf && tf.t[ti]) ? tf.t[ti].n : '';
    var bx = ringBBox(rings);
    if (!bx) return;
    DM.area(MI, { n: vo.n, c: cc, kind: 'vill', r: rings },
      { fill: 'rgba(255,255,255,.05)', stroke: EDGE.county.c, strokeWidth: 1.4 });
    DM.fit(MI, bx);
    setTitle(vo.n + ' · ' + ((NAT.LAYERS[N.activeLayer] || {}).name || '遥感专题'));
    $('#nat-scope').textContent = (pv ? pv.n + ' / ' : '') + (cityObj ? cityObj.n + ' / ' : '')
      + k.n + ' / ' + townName + ' / ' + vo.n;

    var ct = G.labelAnchor(rings);
    var vh = bx[3] - bx[1];
    renderRaster({
      layer: N.activeLayer, rings: rings, code: cc + '-' + vo.c,
      pixelM: 25, alpha: .96, onStats: paintGrowthPanel,
      overlay: {
        rings: rings,
        labels: [[ct[0], bx[1] + vh * 0.32, vo.n, '#fff', 16, 0],
                 [ct[0], bx[1] + vh * 0.32 - vh * 0.07,
                  (pv ? pv.n : '') + (cityObj ? ' · ' + cityObj.n : '') + ' · ' + k.n
                  + (townName ? ' · ' + townName : ''),
                  'rgba(232,241,255,.92)', 10.5, 0]]
      }
    });
    paintCrumb();
    syncSatZoom();
    showVillageInfo(vo, rings, bx, pv, cityObj, k, townName, cc);
  }

  // 大比例尺时卫星底图也要跟到对应 zoom
  function syncSatZoom() {
    if (DM.syncToSat) DM.syncToSat(MI);
  }

  function drawCountyLabels(k, cityObj, pv) {
    var st = MI.svg; if (!st || st._vw < 480) return;
    // 县面可能来自 CF（乡镇数据聚合），此时 k 没有 r/b，必须走 countyRings 统一入口
    var rings = countyRings(k.c != null ? k.c : N.curCounty);
    if (!rings) return;
    var ct = G.labelAnchor(rings);
    var px = st.toPx(ct[0], ct[1]);
    /* 当前视图主体：字号自适应但不小于 12（主体名要看清） */
    var kSize = Math.max(12, labelSizeFor(rings, st) * 1.12);
    var el = DM.pxLabel(MI, 'lab', px.x, px.y - 22, k.n,
      { fill: '#fff', size: kSize, halo: 'rgba(3,8,18,.96)',
        haloW: Math.max(4, kSize * 0.34), weight: 800 });
    if (el) DM.anchor(MI, el, ct[0], ct[1], -22);
    var sub = (pv ? pv.n : '') + (cityObj ? ' · ' + cityObj.n : '');
    var el2 = DM.pxLabel(MI, 'lab', px.x, px.y + 6, sub,
      { fill: 'rgba(230,240,255,.9)', size: Math.max(9, kSize * 0.64),
        halo: 'rgba(3,8,18,.94)', haloW: 3.4 });
    if (el2) DM.anchor(MI, el2, ct[0], ct[1], 6);
  }

  /* ---------- 市级下钻 ---------- */
  /* 加载期间的即时轮廓：只画市域面 + 居中，不设 kind（不可点）。
     有意不设 data-pick —— 县界没到之前点市域面无意义，
     设了反而会让用户以为能下钻却原地不动。 */
  function paintCityOutline(pv, cityObj) {
    if (!MI || !cityObj) return;
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI);
    DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];
    var rings = abs(cityObj);
    if (!rings || !rings.length) return;
    DM.area(MI, { n: pv.n, c: pv.c, r: abs(pv) },
      { fill: 'rgba(59,130,246,.04)', stroke: 'rgba(96,165,250,.5)', strokeWidth: 1.4 });
    DM.area(MI, { n: cityObj.n, c: cityObj.c, r: rings }, {
      fill: 'rgba(59,130,246,.28)', stroke: 'rgba(96,165,250,.75)', strokeWidth: 1.5
    });
    var b = abox(cityObj);
    if (b) DM.fit(MI, b);
    if (st && st._vw > 620) {
      var ct = G.labelAnchor(rings);
      var px = st.toPx(ct[0], ct[1]);
      var el = DM.pxLabel(MI, 'lab', px.x, px.y, cityObj.n + ' · 加载中',
        { fill: '#fff', size: 13, halo: 'rgba(3,8,18,.96)', haloW: 5, weight: 800 });
      if (el) DM.anchor(MI, el, ct[0], ct[1]);
    }
  }

  function renderCity(pv, cityObj) {
    closeJump();
    // 返回上级时收起下级列表（避免面板跨层级残留）
    var _pk = document.getElementById('nat-picker'); if (_pk) _pk.style.display = 'none';

    // 清掉上一级遗留的灾点圈（risk 层）
    DM.clearLayer(MI, 'risk');
    N.level = 'city'; N.curCity = cityObj.c; N.curCounty = null; N.curTown = null;
    N.curVillage = null; N.curVillageKey = null;
    setTitle(pv.n + ' / ' + cityObj.n + ' · 加载县级边界…');
    $('#nat-scope').textContent = pv.n + ' / ' + cityObj.n;
    loadingOn('正在加载' + cityObj.n + '县区与乡镇边界…');

    /* 先把市域轮廓画出来，避免「加载…」期间地图是空的、用户以为没响应。
       县界/乡镇界到位后下面的回调会 clearLayer 重画，不影响最终结果。
       （实测弱网下这一步能明显缩短「点进去没反应」的主观等待） */
    try { paintCityOutline(pv, cityObj); } catch (e) { /* 非致命 */ }

    /* mc 提到外层：proceedCity 内部（countyFacesFromTown 的回调）也要用它，
       定义在 loadCountyOf 回调里会因作用域不到而抛 "mc is not defined"。 */
    var mc = String(cityObj.c);

    loadCountyOf(pv.c, function () {
      /* 省直辖县级行政区（济源/仙桃/潜江/天门/神农架…）：
         县界文件里没有它们，但 county-ref 的 _r 里有真实边界。
         不补这一步，这些「真实承保单元」点进去会停在「县级边界未取到」。
         判据直接看 KB 是否有本级要素 —— countyOfProv() 每次都现算，
         补进 KB 后自然为真，无需缓存快照。 */
      if (!KB[mc]) {
        ensureCountyRef(function () { absorbCountyRef(); proceedCity(); });
      } else { proceedCity(); }
    });

    function proceedCity() {
      /* ⚠️ ks 必须在这里重取，不能用外层快照 ——
         absorbCountyRef() 会往 KB 里补进省直辖县（如 419001 济源），
         外层 ks 是补全前算的，里面没有这些码，
         导致判定永远不成立、界面停在「加载县级边界…」。 */
      var ks = countyOfProv(pv.c);
      /* 省级直辖县级市：市码本身就是县级码（海南儋州 460400、五指山 469001…），
         本级即是县，直接进县级视图下钻到乡镇。
         ⚠️ 绝不能按"前4位相同"筛辖县：海南 10 个直辖县都是 4690xx，
            前4位全都等于 4690，会把全省直辖县一次性全画出来（实测五指山
            点进去出现了 10 个县面），而且每个都点不动。
         这里用 CF（乡镇数据，全国 31 省齐全且含县级归属）一并判定——
         DataV 县界只给了海南 12 个县，469021/22/24/25 等靠 CF 兜住。 */
      countyFacesFromTown(pv.c, function (okCf) {
        var hasCf = okCf && CF[mc] && CF[mc].rings && CF[mc].rings.length;
        if (ks.indexOf(mc) >= 0 || hasCf) {
          drawCityAsCounty(pv, cityObj, mc);
          return;
        }
        /* 一般地级市：用 adcode 前4位筛出辖县（排除与市码相同的异常情况） */
        var inCity = ks.filter(function (c) {
          var cs = String(c);
          return cs !== mc && cs.slice(0, 4) === mc.slice(0, 4);
        });
        /* ⚠️ 县界数据本身可能漏县：DataV 县级要素并不完整，
           山东实测缺 17 个（全是市区：潍城/坊子/奎文/历城/天桥/张店/芝罘/兰山…）。
           这些县的乡镇数据是齐的，但因 `inCity` 非空而直接走
           drawCityWithCounties，缺掉的县既画不出来也点不进去
           （用户报障：「潍坊我不能点到乡镇」——潍坊下辖 12 个区，
            市界只画出 9 个，潍城区/坊子区/奎文区三个主城区直接消失）。
           故：先把 CF（乡镇数据聚合出的县面）中属于本市、而县界缺的补上，
           两类合并后再画。 */
        var cfMiss = [];
        if (okCf) {
          for (var fk in CF) {
            var fks = String(fk);
            if (fks.length !== 6) continue;
            if (fks.slice(0, 4) !== mc.slice(0, 4)) continue;
            if (fks === mc) continue;
            if (!CF[fk] || !CF[fk].rings || !CF[fk].rings.length) continue;
            if (inCity.indexOf(fk) >= 0) continue;
            cfMiss.push(fk);
          }
        }
        if (cfMiss.length) {
          if (inCity.length) {
            drawCityMixed(pv, cityObj, inCity, cfMiss);
          } else if (cfMiss.length) {
            drawCityWithCountyFaces(pv, cityObj, cfMiss);
          }
          return;
        }
        if (inCity.length) {
          drawCityWithCounties(pv, cityObj, inCity);
          return;
        }
        /* 直辖市（京 110000 / 津 120000 / 沪 310000 / 渝 500000）：
           市码就是省码，而县码是1101xx / 1201xx…，前 4 位与市码不同，
           上面的通用规则一条都筛不出来 → 市级退化成纯栅格、再也点不动。
           判据：市码后 4 位全 0（省级行政区代码形态）。
           此时辖县 = 本省（=本市）全部县。 */
        if (/^[0-9]{2}0000$/.test(mc)) {
          var muni = ks.filter(function (c) { return String(c).slice(0, 2) === mc.slice(0, 2); });
          if (muni.length) {
            drawCityWithCounties(pv, cityObj, muni);
            return;
          }
          // 县界数据缺失时用 CF 兜底
          if (okCf) {
            var mcodes = [];
            for (var mk in CF) {
              var mks = String(mk);
              if (mks.slice(0, 2) !== mc.slice(0, 2)) continue;
              if (!CF[mk].rings || !CF[mk].rings.length) continue;
              mcodes.push(mk);
            }
            if (mcodes.length) {
              drawCityWithCountyFaces(pv, cityObj, mcodes);
              return;
            }
          }
        }
        /* 该省没有县界数据（如新疆），但乡镇数据全国 31 省都有。
           用「市码前4位」从 CF 里筛出该市辖县，直接画出县面，
           否则市级会退化成纯栅格、再也点不动（实测新疆乌鲁木齐就是这种情况）。 */
        if (!okCf) { renderRasterCity(pv, cityObj); return; }
        var codes = [];
        for (var k in CF) {
          var ks2 = String(k);
          // 同样要排除「县码 == 市码」（省直辖县级市）
          if (ks2 === mc) continue;
          if (ks2.slice(0, 4) !== mc.slice(0, 4)) continue;
          if (!CF[k].rings || !CF[k].rings.length) continue;
          codes.push(k);
        }
        if (!codes.length) { renderRasterCity(pv, cityObj); return; }
        drawCityWithCountyFaces(pv, cityObj, codes);
      });
    }
    }

  /* 省级直辖县级市（如海南儋州/五指山/琼海、河南济源）：
     本级就是县级行政区，没有下辖区县，但仍可下钻到乡镇。
     画法：把本级面按县样式渲染 + 异步叠加乡镇界（与县级视图一致）。 */
  function drawCityAsCounty(pv, cityObj, code) {
    renderCounty(pv, cityObj, code);
  }

  /* 市级视图的第三种画法：县界 + CF 混合。
     用于「县界数据部分缺失」的省（山东缺 17 个市区县、吉林延边等）。
     两类县用同一样式绘制，用户看不出差别，也都能正常点击下钻。 */
  function drawCityMixed(pv, cityObj, kbCodes, cfCodes) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    var mc = String(cityObj.c);
    if (!/^[0-9]{2}0000$/.test(mc)) {
      DM.area(MI, { n: pv.n, c: pv.c, r: abs(pv) },
        { fill: 'rgba(59,130,246,.04)', stroke: 'rgba(96,165,250,.5)', strokeWidth: 1.4 });
    }

    var stops = vstopsFor(N.activeLayer);
    var bbox = null, placed = [];
    function paint(name, code, rings, kindLabel) {
      var v = NAT.topicValue(N.activeLayer, code);
      var col = N.activeLayer === 'cover' ? 'rgb(59,130,246)' : ramp(stops, v);
      var rgb = rgbOf(col);
      DM.area(MI, { n: name, c: code, kind: 'county', r: rings }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',.66)',
        stroke: EDGE.town.c, strokeWidth: 1.2
      });
      if (st && st._vw > 620) {
        var ct = G.labelAnchor(rings);
        var px = st.toPx(ct[0], ct[1]);
        /* ⚠️ 原先用「质心附近有标签就整项丢弃」的避让（GAP/48/46 px），
         密集区会成片丢名字（实测河南县级 19 面只标 4 个、重叠 5 对）。
         现改为【一个都不丢】—— pxLabel 内部的 _avoidLabels
         已能按真实文字宽度做横向+纵向让位（见 geo-engine.pxLabel）。*/
        var el = DM.pxLabel(MI, 'lab', px.x, px.y, name,
          { fill: '#fff', size: 10.5, halo: '#1c1408' });
        if (el) DM.anchor(MI, el, ct[0], ct[1], 0, null, true, 620);
      }
      var b = ringBBox(rings);
      if (b) bbox = bbox ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]),
        Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])] : b.slice();
    }

    // 第一类：县界数据里的县
    kbCodes.forEach(function (c) {
      var kk = KB[c]; if (!kk) return;
      var rings = absKB(kk);
      if (!rings || !rings.length) return;
      paint(kk.n, c, rings, 'kb');
    });
    // 第二类：县界缺失、由乡镇数据聚合出的县面
    cfCodes.forEach(function (c) {
      var f = CF[c]; if (!f || !f.rings || !f.rings.length) return;
      paint(f.n, f.c || Number(c), f.rings, 'cf');
    });

    setTitle(pv.n + ' / ' + cityObj.n + ' · ' +
      (kbCodes.length + cfCodes.length) + ' 个县区遥感分布');
    renderRaster({ layer: N.activeLayer, rings: abs(cityObj), code: cityObj.c, pixelM: 320, alpha: .82, onStats: paintGrowthPanel });
    paintCrumb();
    if (bbox) DM.fit(MI, bbox);
    syncSatZoom();
    showCityInfo(cityObj, pv.c);
  }

  /* 市级视图的第二种画法：县面来自 CF（由乡镇数据聚合）
     用于「该省无县界数据」的省（新疆/青海/甘肃/云南/陕西/贵州/西藏…）。*/
  function drawCityWithCountyFaces(pv, cityObj, codes) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    // 直辖市市=省，市域与省域重合；画底面会挡住县面且无法拾取（同 drawCityWithCounties）
    if (!/^[0-9]{2}0000$/.test(String(cityObj.c))) {
      DM.area(MI, { n: cityObj.n, c: cityObj.c, kind: 'city', r: abs(cityObj) },
        { fill: 'rgba(59,130,246,.05)', stroke: 'rgba(96,165,250,.7)', strokeWidth: 1.4 });
    } else {
      // 直辖市仍需一个可拾取的市级面供面包屑/回退用，但放在县面之下（先画）
      DM.area(MI, { n: cityObj.n, c: cityObj.c, kind: 'city', r: abs(cityObj) },
        { fill: 'rgba(59,130,246,.02)', stroke: 'rgba(96,165,250,.35)', strokeWidth: 1 });
    }

    var stops = layerStops(N.activeLayer);
    var bbox = null, placed = [];
    codes.forEach(function (c) {
      var f = CF[c]; if (!f) return;
      var v = NAT.topicValue(N.activeLayer, c);
      var rgb = rgbOf(ramp(stops, v));
      DM.area(MI, { n: f.n, c: f.c || c, kind: 'county', r: f.rings }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',.62)',
        stroke: EDGE.vill.c, strokeWidth: 1.05
      });
      var ct = G.labelAnchor(f.rings);
      if (st && st._vw > 620) {
        var px = st.toPx(ct[0], ct[1]);
        /* ⚠️ 原先用「质心附近有标签就整项丢弃」的避让（GAP/48/46 px），
         密集区会成片丢名字（实测河南县级 19 面只标 4 个、重叠 5 对）。
         现改为【一个都不丢】—— pxLabel 内部的 _avoidLabels
         已能按真实文字宽度做横向+纵向让位（见 geo-engine.pxLabel）。*/
        var el = DM.pxLabel(MI, 'lab', px.x, px.y, f.n,
          { fill: '#fff', size: 10, halo: '#1c1408' });
        if (el) DM.anchor(MI, el, ct[0], ct[1], 0, null, true, 620);
      }
      var b = countyBox(c);
      if (b) bbox = bbox ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]),
        Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])] : b;
    });


    DM.fit(MI, bbox || abox(cityObj));
    setTitle(pv.n + ' / ' + cityObj.n + ' · ' + codes.length + ' 个县区遥感分布');
    var prings = abs(cityObj);
    renderRaster({
      layer: N.activeLayer, rings: prings, code: cityObj.c, pixelM: 340, alpha: .82,
      onStats: paintGrowthPanel, overlay: { rings: prings }
    });
    paintCrumb();
    showCountyListHint({ n: pv.n + ' / ' + cityObj.n }, codes.length);
  }

  function renderRasterCity(pv, cityObj) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    /* 走到这里说明县界与乡镇界都没取到（通常是弱网/请求挂起）。
       只画市域面会让「点进去什么都点不到」，与用户报障现象一致。
       因此如实告知并给出去哪儿了，而不是默默停在市级。 */
    console.warn('[nat] ' + pv.n + '/' + cityObj.n + ' 县级边界未取到，仅显示市级范围');

    DM.area(MI, { n: pv.n, c: pv.c, r: abs(pv) },
      { fill: 'rgba(59,130,246,.04)', stroke: 'rgba(96,165,250,.5)', strokeWidth: 1.4 });
    var stops = vstopsFor(N.activeLayer);
    var v = NAT.topicValue(N.activeLayer, cityObj.c);
    var rgb = rgbOf(ramp(stops, v));
    DM.area(MI, { n: cityObj.n, c: cityObj.c, kind: 'city', r: abs(cityObj) }, {
      fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',.62)',
      stroke: EDGE.county.c, strokeWidth: 1.4
    });
    var ct = G.labelAnchor(abs(cityObj));
    var px = st.toPx(ct[0], ct[1]);
    var el = DM.pxLabel(MI, 'lab', px.x, px.y, cityObj.n, { fill: '#fff',
      size: Math.max(12, labelSizeFor(abs(cityObj), st) * 1.1), halo: 'rgba(3,8,18,.96)', weight: 800 });
    if (el) DM.anchor(MI, el, ct[0], ct[1]);

    /* 据实标注：县界未取到，不能让标题看起来像已下钻成功 */
    setTitle(pv.n + ' / ' + cityObj.n + ' · 县级边界未取到（仅市级）');
    renderRaster({ layer: N.activeLayer, rings: abs(cityObj), code: cityObj.c, pixelM: 320, alpha: .82, onStats: paintGrowthPanel });
    paintCrumb();
    DM.fit(MI, abox(cityObj));
    syncSatZoom();
    showCityInfo(cityObj, pv.c);
  }

  function drawCityWithCounties(pv, cityObj, codes) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    /* 直辖市（北京/天津/上海/重庆）市=省，市域与省域完全重合。
       若再画一层省域底面，它会盖住下面所有县面 —— 而它没有 data-pick，
       elementFromPoint 只能命中它 → 县面点不动（实测北京 16 个县面全部点不到）。
       故直辖市场景跳过底面，只画县面。*/
    var mc = String(cityObj.c);
    if (!/^[0-9]{2}0000$/.test(mc)) {
      DM.area(MI, { n: pv.n, c: pv.c, r: abs(pv) },
        { fill: 'rgba(59,130,246,.04)', stroke: 'rgba(96,165,250,.5)', strokeWidth: 1.4 });
    }

    var stops = vstopsFor(N.activeLayer);
    var bbox = null, placed = [];
    codes.forEach(function (c) {
      var k = KB[c]; if (!k) return;
      var v = NAT.topicValue(N.activeLayer, c);
      var col = N.activeLayer === 'cover' ? 'rgb(59,130,246)' : ramp(stops, v);
      var rgb = rgbOf(col);
      DM.area(MI, { n: k.n, c: c, kind: 'county', r: absKB(k) }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',.66)',
        stroke: EDGE.town.c, strokeWidth: 1.2
      });
      if (st && st._vw > 620) {
        var ct = G.labelAnchor(absKB(k));
        var px = st.toPx(ct[0], ct[1]);
        /* ⚠️ 原先用「质心附近有标签就整项丢弃」的避让（GAP/48/46 px），
         密集区会成片丢名字（实测河南县级 19 面只标 4 个、重叠 5 对）。
         现改为【一个都不丢】—— pxLabel 内部的 _avoidLabels
         已能按真实文字宽度做横向+纵向让位（见 geo-engine.pxLabel）。*/
        var el = DM.pxLabel(MI, 'lab', px.x, px.y, k.n,
          { fill: '#fff', size: 10.5, halo: '#1c1408' });
        if (el) DM.anchor(MI, el, ct[0], ct[1], 0, null, true, 620);
      }
      // 同countyBox：b 可能是 [x0,y0,x1,y1] 也可能是 [x0,y0]+w/h，统一用 abox
      var b = abox(k);
      if (!b) return;
      bbox = bbox ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])] : b;
    });

    var ct2 = G.labelAnchor(abs(cityObj));
    setTitle(pv.n + ' / ' + cityObj.n + ' · ' + codes.length + ' 个县区遥感分布');
    var ovLabels = [];
    codes.forEach(function (c) {
      var k = KB[c]; if (!k) return;
      var kr = absKB(k);
      var ctr = G.labelAnchor(kr);
      var yb = 1e12, yt = -1e12;
      kr.forEach(function (rg) {
        rg.forEach(function (q) { if (q[1] < yb) yb = q[1]; if (q[1] > yt) yt = q[1]; });
      });
      ovLabels.push([ctr[0], yb + (yt - yb) * 0.32, k.n, '#fff', 12, 0]);
    });
    renderRaster({
      layer: N.activeLayer, rings: null, code: cityObj.c, pixelM: 380, alpha: .82,
      onStats: paintGrowthPanel,
      overlay: { rings: null, labels: ovLabels }
    });
    paintCrumb();
    DM.fit(MI, bbox || abox(cityObj));
    syncSatZoom();
    showCityInfo(cityObj, pv.c);
  }

  // 进入县级后的操作提示（不遮挡地图，5 秒自动消失）
  function showCountyHint(k) {
    var el = $('#nat-hint');
    if (!el) {
      el = document.createElement('div');
      el.id = 'nat-hint'; el.className = 'nathint';
      var mw = $('#nat-map'); if (mw) mw.appendChild(el);
    }
    el.innerHTML = '已进入 <b>' + k.n + '</b> · 点击县区查看遥感专题详情 · 滚轮缩放至更细像元';
    el.style.display = 'block';
    clearTimeout(el._t1); clearTimeout(el._t2);
    el._t1 = setTimeout(function () { el.style.opacity = '0'; }, 5200);
    el._t2 = setTimeout(function () { el.style.display = 'none'; }, 5700);
    renderPicker(k);
  }

  /* ---------- 下级行政区列表面板（可点击） ----------
     解决什么问题（用户反馈"还是点不到乡镇级"）：
       大兴安岭这类地区，下辖县**地理上彼此分散、中间有大片空白**
       （漠河/呼玛/塔河三县互不相邻），用户在地图上很难瞄准目标，
       于是"看到文字标注却点不到"。
     → 提供一个**文字列表入口**，不必在地图上盲点。
       点列表项 = 触发与点击地图面完全相同的下钻逻辑。 */
  function renderPicker(k) {
    var host = $('#nat-picker');
    if (!host) {
      host = document.createElement('div');
      host.id = 'nat-picker';
      host.style.cssText = 'position:absolute;left:10px;bottom:34px;z-index:12;' +
        'max-width:250px;max-height:44%;overflow:auto;display:none;' +
        'background:rgba(12,20,32,.86);border:1px solid rgba(120,170,220,.28);' +
        'border-radius:8px;padding:8px 10px;backdrop-filter:blur(3px);' +
        'box-shadow:0 6px 18px rgba(0,0,0,.4)';
      var mw = $('#nat-map'); if (mw) mw.appendChild(host);
    }
    var code = k.c != null ? k.c : N.curCounty;
    var items = [], title = '', sub = '';
    // 乡镇级
    var tf = T[String(code)];
    if (tf && tf.t && tf.t.length) {
      title = k.n + ' · 下辖 ' + tf.t.length + ' 个乡镇/街道';
      for (var i = 0; i < tf.t.length; i++) {
        items.push({ label: tf.t[i].n, act: 'town', ti: i, cc: code });
      }
      sub = '点击列表项直接下钻，或在地图上点乡镇面';
    } else {
      // 没有乡镇数据 → 列出同市其他县
      var city = N.curCity || (k.c ? k.c.slice(0, 4) + '00' : null);
      var cf = city ? CF[String(city)] : null;
      var ks = cf && cf.rings ? Object.keys(cf) : [];
      if (!ks.length && KB[String(code)]) { ks = []; }
      if (ks.length) {
        title = k.n + ' · 本市共 ' + ks.length + ' 个县区';
        for (var j = 0; j < ks.length; j++) {
          if (ks[j] === String(code)) continue;
          items.push({ label: countyName(ks[j]) || ks[j], act: 'county', cc: ks[j] });
        }
        sub = '本县暂无乡镇数据，可从下方县区继续下钻';
      }
    }
    if (!items.length) { host.style.display = 'none'; return; }
    var html = '<div style="color:#ffd98a;font-size:11.5px;font-weight:700;margin-bottom:5px">' +
      title + '</div><div style="display:flex;flex-wrap:wrap;gap:4px">' +
      items.map(function (it, ix) {
        return '<button data-i="' + ix + '" style="font:inherit;font-size:11.5px;' +
          'padding:3px 8px;border-radius:11px;cursor:pointer;' +
          'border:1px solid rgba(120,170,220,.3);background:rgba(255,255,255,.07);' +
          'color:#dce8f4">' + it.label + '</button>';
      }).join('') + '</div>' +
      '<div style="color:#8aa0b8;font-size:10px;margin-top:5px">' + sub + '</div>';
    host.innerHTML = html;
    host.style.display = 'block';
    // 事件委托
    if (!host._bound) {
      host._bound = true;
      host.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-i]');
        if (!b || !host._items) return;
        var it = host._items[+b.getAttribute('data-i')];
        if (!it) return;
        if (it.act === 'town') {
          var tfi = T[String(it.cc)];
          if (tfi && tfi.t && tfi.t[it.ti]) {
            pickTown(it.cc, it.ti);
          }
        } else {
          pickCounty(it.cc);
        }
      });
    }
    host._items = items;
  }

  function showCountyInfo(k, cityObj, pv) {
    // 县面可能来自 CF（乡镇数据聚合），此时 k 没有 b，用countyBox 取范围
    var kb = countyBox(k.c != null ? k.c : N.curCounty) || k.b;
    var lat0 = G.yToLat(kb[1]), lon0 = G.xToLng(kb[0]);
    var lat1 = G.yToLat(kb[3]), lon1 = G.xToLng(kb[2]);
    var wkm = Math.abs(lon1 - lon0) * 111.32 * Math.cos(lat0 * Math.PI / 180);
    var hkm = Math.abs(lat1 - lat0) * 110.57;
    // ⚠️ 原式 `wkm * hkm * 10000` 是错的：wkm/hkm 本身已是 km，
    //    相乘即 km²，再乘 10000 把东西湖区算成 858 万 km²（实际约 836 km²）。
    //    且这是**外接矩形**面积（bbox 宽×高），非多边形面积，须如实标注。
    var area = wkm * hkm;
    // 用 shoelace 算真实多边形面积（比 bbox 矩形更接近实际），
    // 无边界数据时退回 bbox 矩形值。
    var areaPoly = null;
    try {
      var rings2 = countyRings(code);
      if (rings2 && rings2.length) {
        var acc = 0;
        for (var ri = 0; ri < rings2.length; ri++) {
          var rr = rings2[ri];
          for (var k2 = 0, j2 = rr.length - 1; k2 < rr.length; j2 = k2++) {
            acc += rr[j2][0] * rr[k2][1] - rr[k2][0] * rr[j2][1];
          }
        }
        areaPoly = Math.abs(acc / 2) / 1e6;      // m² → km²
      }
    } catch (e) { }
    var areaShown = areaPoly || area;
    var v = NAT.topicValue(N.activeLayer, k.c);
    var st = N.activeStats;
    var code = k.c != null ? k.c : N.curCounty;
    var rec = s2Of(code);
    var M2 = (window.__S2__ && window.__S2__.meta) ? window.__S2__.meta : null;
    /* 有真实 S2 反演时，专题读数直接用实测值；否则标注为模拟。
       （绝不再让"遥感专题"显示的其实是模拟值而用户不知情） */
    var showVal = rec ? rec.ndvi : v;
    var isReal = !!rec;
    var html =
      '<div class="kv"><span>县区</span><b>' + k.n + '</b></div>' +
      '<div class="kv"><span>行政区划代码</span><b>' + code + '</b></div>' +
      '<div class="kv"><span>经纬度范围</span><b>' + lon0.toFixed(2) + '~' + lon1.toFixed(2) + '°E, ' + lat0.toFixed(2) + '~' + lat1.toFixed(2) + '°N</b></div>' +
      '<div class="kv"><span>幅员跨度</span><b>' + wkm.toFixed(0) + ' × ' + hkm.toFixed(0) + ' km</b></div>' +
      '<div class="kv"><span>' + (areaPoly ? '县域面积（实测多边形）' : '区域概面积（外接矩形）') +
        '</span><b>' + areaShown.toFixed(0) + ' km²</b></div>' +
      '<div class="dt-sub">' + (isReal ? '真实卫星反演 · NDVI 长势' : '当前遥感专题（模拟值场）') + '</div>' +
      (isReal
        ? '<div class="kv"><span>NDVI 均值</span><b>' + rec.ndvi.toFixed(3) + '</b></div>' +
          '<div class="bar"><i style="width:' + Math.min(100, rec.ndvi * 100).toFixed(0) + '%;background:' + ramp(vstopsFor('ndvi'), rec.ndvi) + '"></i></div>' +
          '<div class="dt-sub" style="margin-top:12px">NDVI 空间分布（8×8 实测格网，格内为实测均值）</div>' +
          '<div style="margin:6px 0 10px">' + s2GridSvg(rec, 'ndvi') + '</div>' +
          '<div class="note" style="margin:0 0 8px">格网由 Sentinel-2 ' +
          (rec.date || '') + ' 影像在县域中心 ±0.05° 范围内 160×160 像元降采样聚合而成；' +
          '斜纹格表示该格无有效观测（云遮或边缘）。</div>' +
          (rec.ndwi != null ? '<div class="kv"><span>NDWI 水体指数</span><b>' + rec.ndwi.toFixed(3) + '</b></div>' : '') +
          (rec.ndmi != null ? '<div class="kv"><span>NDMI 土壤湿度</span><b>' + rec.ndmi.toFixed(3) + '</b></div>' : '') +
          (rec.ndre != null ? '<div class="kv"><span>NDRE 水分胁迫</span><b>' + rec.ndre.toFixed(3) + '</b></div>' : '') +
          '<div class="kv"><span>影像日期 / 云量</span><b>' + (rec.date || '—') + ' · ' +
            (rec.cloud != null ? rec.cloud + '%' : '—') + '</b></div>' +
          '<div class="kv"><span>有效像元</span><b>' + (rec.np != null ? rec.np : '—') + '</b></div>'
        : '<div class="kv"><span>' + ((NAT.LAYERS[N.activeLayer] || {}).name || '长势') + '</span><b>' + (v * 100).toFixed(0) + ' / 100</b></div>' +
          '<div class="bar"><i style="width:' + (v * 100).toFixed(0) + '%;background:' + ramp(vstopsFor(N.activeLayer), v) + '"></i></div>') +
      (N.lastStats && !isReal ? '<div class="kv"><span>像元均值</span><b>' + (N.lastStats.mean * 100).toFixed(1) + '</b></div>' : '') +
      (function () {
        var L = NAT.LAYERS[N.activeLayer];
        return L ? '<div class="note" style="margin-top:9px"><b>指标说明</b>：' + L.desc + '<br><b>数据来源</b>：' + L.source + '</div>' : '';
      })() +
      '<div class="note" style="margin-top:8px"><b>县界数据</b>：阿里云 DataV.GeoAtlas 公开行政边界。</div>' +
      s2Caliber('county', code);
    window.__APP__.detail(k.n + ' · 遥感专题详情',
      (pv ? pv.n + ' / ' : '') + (cityObj ? cityObj.n + ' / ' : '') + '行政区划 ' + code,
      html);
  }

  /* ---------- 乡镇级详情 ---------- */
  function showTownInfo(tf, ti, k, cityObj, pv, ccode) {
    var o = tf.t[ti];
    if (!o) return;
    var cc = ccode != null ? ccode : (k && k.c != null ? k.c : N.curCounty);
    var rings = absTown(tf)[ti];
    var bx = rings && rings.length ? (ringBBox(rings) || tbox(tf)) : tbox(tf);
    var lat0 = G.yToLat(bx[1]), lon0 = G.xToLng(bx[0]);
    var lat1 = G.yToLat(bx[3]), lon1 = G.xToLng(bx[2]);
    var wkm = Math.abs(lon1 - lon0) * 111.32 * Math.cos(lat0 * Math.PI / 180);
    var hkm = Math.abs(lat1 - lat0) * 110.57;
    var v = NAT.topicValue(N.activeLayer, cc + '-' + o.n);
    var stats = N.lastStats;
    var html =
      '<div class="kv"><span>乡镇 / 街道</span><b>' + o.n + '</b></div>' +
      '<div class="kv"><span>所属县区</span><b>' + k.n + '</b></div>' +
      '<div class="kv"><span>行政区划代码</span><b>' + (cc != null ? cc : '—') + '</b></div>' +
      '<div class="kv"><span>经纬度范围</span><b>' + lon0.toFixed(3) + '~' + lon1.toFixed(3) + '°E, ' +
        lat0.toFixed(3) + '~' + lat1.toFixed(3) + '°N</b></div>' +
      '<div class="kv"><span>幅员跨度</span><b>' + wkm.toFixed(1) + ' × ' + hkm.toFixed(1) + ' km</b></div>' +
      '<div class="kv"><span>本县乡镇数</span><b>' + tf.t.length + ' 个</b></div>' +
      '<div class="dt-sub">当前遥感专题</div>' +
      '<div class="kv"><span>' + ((NAT.LAYERS[N.activeLayer] || {}).name || '长势') + '</span><b>' + (v * 100).toFixed(0) + ' / 100</b></div>' +
      (stats ? '<div class="kv"><span>有效像元 / 像元尺寸</span><b>' + fmt(stats.cells, 0) + ' · ' + fmt(stats.pixelM, 0) + ' m</b></div>' +
        '<div class="kv"><span>区域均值</span><b>' + (stats.mean).toFixed(2) + '</b></div>' : '') +
      (function () {
        var L = NAT.LAYERS[N.activeLayer];
        return L ? '<div class="note" style="margin-top:9px"><b>指标说明</b>：' + L.desc + '<br><b>数据来源</b>：' + L.source + '</div>' : '';
      })() +
      '<div class="note warn" style="margin-top:8px"><b>数据口径</b>：乡镇边界来自公开行政区划边界数据集（已按县 adcode 挂接，' +
      '历史更名县经几何校验）。</div>' +
      s2Caliber('town', cc, o.n);
    window.__APP__.detail(o.n + ' · 乡镇遥感专题详情',
      (pv ? pv.n + ' / ' : '') + (cityObj ? cityObj.n + ' / ' : '') + k.n,
      html);
  }

  /* 村级详情（第 5 级）。村级像元 25m，是"地块级"能给出的最细合理分辨率。*/
  function showVillageInfo(vo, rings, bx, pv, cityObj, k, townName, ccode) {
    var cc = ccode != null ? ccode : N.curCounty;
    bx = bx || ringBBox(rings);
    if (!bx) return;
    var lat0 = G.yToLat(bx[1]), lon0 = G.xToLng(bx[0]);
    var lat1 = G.yToLat(bx[3]), lon1 = G.xToLng(bx[2]);
    var wkm = Math.abs(lon1 - lon0) * 111.32 * Math.cos(lat0 * Math.PI / 180);
    var hkm = Math.abs(lat1 - lat0) * 110.57;
    // 村级面积（近似）：用外接矩形估算，量级足够
    var areaKm2 = Math.max(0, wkm * hkm);
    var v = NAT.topicValue(N.activeLayer, cc + '-' + vo.c);
    var stats = N.lastStats;
    var vv = V[String(cc)];
    // 本乡镇的村数
    var nInTown = (vv && vv.g[cc + '-' + N.curTown]) ? vv.g[cc + '-' + N.curTown].length : 0;
    var nInCounty = 0;
    if (vv) for (var kk in vv.g) nInCounty += vv.g[kk].length;
    var html =
      '<div class="kv"><span>行政村 / 社区</span><b>' + vo.n + '</b></div>' +
      '<div class="kv"><span>所属乡镇 / 街道</span><b>' + (townName || '—') + '</b></div>' +
      '<div class="kv"><span>所属县区</span><b>' + (k ? k.n : '—') + '</b></div>' +
      '<div class="kv"><span>村级行政区划代码</span><b>' + (vo.c || '—') + '</b></div>' +
      '<div class="kv"><span>经纬度范围</span><b>' + lon0.toFixed(4) + '~' + lon1.toFixed(4) + '°E, ' +
        lat0.toFixed(4) + '~' + lat1.toFixed(4) + '°N</b></div>' +
      '<div class="kv"><span>幅员跨度</span><b>' + wkm.toFixed(2) + ' × ' + hkm.toFixed(2) + ' km</b></div>' +
      '<div class="kv"><span>估算地块面积</span><b>' + areaKm2.toFixed(2) + ' km²</b></div>' +
      '<div class="kv"><span>本乡镇村数 / 本县村数</span><b>' + nInTown + ' / ' + nInCounty + ' 个</b></div>' +
      '<div class="dt-sub">当前遥感专题</div>' +
      '<div class="kv"><span>' + ((NAT.LAYERS[N.activeLayer] || {}).name || '长势') + '</span><b>' + (v * 100).toFixed(0) + ' / 100</b></div>' +
      (stats ? '<div class="kv"><span>有效像元 / 像元尺寸</span><b>' + fmt(stats.cells, 0) + ' · ' + fmt(stats.pixelM, 0) + ' m</b></div>' +
        '<div class="kv"><span>区域均值</span><b>' + (stats.mean).toFixed(2) + '</b></div>' : '') +
      (function () {
        var L = NAT.LAYERS[N.activeLayer];
        return L ? '<div class="note" style="margin-top:9px"><b>指标说明</b>：' + L.desc + '<br><b>数据来源</b>：' + L.source + '</div>' : '';
      })() +
      '<div class="note" style="margin-top:8px"><b>村界数据</b>：全国公开村界数据集' +
      '（约 87.5 万条行政/村级边界，WGS84，已按几何抽稀至60m 并按县分片），' +
      '村→乡镇的归属关系由【村面质心落在乡镇面内】的空间包含关系判定' +
      '（源数据本身不含乡镇码）。</div>' +
      s2Caliber('village', ccode != null ? ccode : N.curCounty, vo.n);
    window.__APP__.detail(vo.n + ' · 村级遥感专题详情',
      (pv ? pv.n + ' / ' : '') + (cityObj ? cityObj.n + ' / ' : '')
      + (k ? k.n + ' / ' : '') + (townName || ''),
      html);
  }

  /* ---------- 市级按需加载 ---------- */
  function loadCity(provCode, cb) {
    if (N.cityCache[provCode]) return cb(N.cityCache[provCode]);
    var meta = CITY_IDX.filter(function (x) { return x.p == provCode; })[0];
    if (!meta) return cb(null);
    /* 并发去重：下钻时 renderProvince 与预取可能同时请求同一省，
       原实现会重复发请求（实测弱网下每次点击都新发一次 2MB 的市界文件）。
       在途请求把回调入队，加载完统一兑现。 */
    if (CITY_LOADING[provCode]) { CITY_LOADING[provCode].push(cb); return; }
    CITY_LOADING[provCode] = [cb];

    var settled = false;
    function finish(list) {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var q = CITY_LOADING[provCode] || [];
      CITY_LOADING[provCode] = null;
      q.forEach(function (f) { f(list); });
    }
    /* 超时兜底：市界文件最大 2MB+，弱网/冷启动可能十几秒才到
       （实测 GitHub Pages 首次取 0.3MB 就要 27.9s）。
       无超时时用户会看到「点了没反应、地图空白」且无从判断。
       取 6 秒：再慢的收益也不抵用户等待，且可重新点击重试。 */
    var timer = setTimeout(function () {
      console.warn('[nat] 市界数据加载超时（' + meta.f + '）');
      finish(null);
    }, 6000);

    /* ⚠️ 单文件版（内联了全部市界数据）不必再发网络请求。
       file:// 下用 <script src> 加载相对路径虽可用，但：
         · 每次下钻都要重新解析 2MB 文本，弱网下还会触发 6 秒超时；
         · 超时后走 drawProvinceOnly，市名一个都不画
           （实测内蒙古 12 个盟市只剩「巴彦淖尔市」1 个标签）。
       现在优先读已内联的缓存（build_single.py 会把每个省的数据
       预先存进 window.__GEO_CITY_ALL__），没有才发请求。 */
    /* ⚠️ 必须用 window 而不是 global ——
       本文件是 `(function () { ... })()` 匿名 IIFE，里面没有 global 变量，
       写 global.__GEO_CITY_ALL__ 会抛 ReferenceError，
       被外层 try/catch 静默吞掉 → 缓存命中不了，仍走网络请求 → 6 秒超时。
       （实测内蒙古 cityCache 为空、控制台报「市界数据加载超时」）
       另外要清掉超时定时器，否则即使命中缓存也会打出误导的告警。 */
    var ALL = window.__GEO_CITY_ALL__;
    var pre = ALL && ALL[provCode];
    if (pre && pre.list && pre.list.length) {
      try { clearTimeout(timer); } catch (e2) { }
      pre.list.forEach(abs);
      N.cityCache[provCode] = pre.list;
      finish(pre.list);
      return;
    }

    var s = document.createElement('script');
    s.src = 'assets/data/' + meta.f;
    s.onload = function () {
      var d = window.__GEO_CITY__;
      try { delete window.__GEO_CITY__; } catch (e) { window.__GEO_CITY__ = null; }
      if (d) { d.list.forEach(abs); N.cityCache[provCode] = d.list; }
      finish(d ? d.list : null);
    };
    s.onerror = function () { finish(null); };
    document.head.appendChild(s);
  }
  var CITY_LOADING = {};

  /* ============ 初始化 ============ */
  function init() {
    if (N.ready) { DM.resize(MI); return; }
    var host = $('#nat-map'); if (!host) return;

    buildLayerPanel(); buildLegend(); buildProvinceRank(); buildStats(); buildDisasterList();
    bindRasterToggle(); syncRasterToggle();

    MI = DM.init(host, {
      center: { lat: 35.0, lng: 106.0 }, zoom: 4,
      onPick: function (p) {
        /* 拾取落空时（点到要素之间的空隙、或极小面），
           先尝试"就近吸附"到最近的可下级要素；确实无处可去才给提示。
           ⚠️ 实测全国视图 35 个省级面，真实鼠标点击只有 31 个能下钻：
              内蒙古、海南、台湾三省的 bbox 中心落在 rect.gs-bg 背景上
              （形状凹凸，框中心是空的），南海诸岛则是九段线示意面、
              本就没有下级数据 —— 表现是一律"点了没反应"。
           现在：能吸附就吸附（用户点哪都能进），不能吸附也给明确指引。*/
        p = p || {};
        if (!p.kind) p = nearestPick(p) || p;
        var go = function () {
          if (p.kind === 'prov') return pickProvince(p.id);
          if (p.kind === 'city') return pickCity(p.id);
          if (p.kind === 'vill') return pickVillage(p.id, p.ti, p.vi, p.vk);
          if (p.kind === 'town') return pickTown(p.id, p.ti);
          if (p.kind === 'county') return pickCounty(p.id);
        };
        if (!p.kind) { pickNoop(p); return; }
        var before = N.level + '|' + N.curProvince + '|' + N.curCity + '|' + N.curCounty;
        go();
        setTimeout(function () {
          var after = N.level + '|' + N.curProvince + '|' + N.curCity + '|' + N.curCounty;
          if (after === before) pickNoop(p);
        }, 1400);
      },
      onEngine: function (e) {
        N.engine = e.label;
        /* 只更新状态文案，不重绘。
           ⚠️ 原来此处有 `if (N.level === 'country') renderCountry();`，
           看着合理，实际造成**拖动完全失效**：
           拖动 → _apply → onImageryRefresh → 影像瓦片重建 →
           第一块出图即回报 onStatus → onEngine → renderCountry() → fit()
           → 视图瞬间弹回原位（实测一次拖动 renderCountry 被调 38 次，
           tx 在 -666→-640→-614 之间反复，最终仍回到 -666）。
           而资质/业务视图没有栅格层、瓦片层少，onStatus 触发稀疏，所以看不出来。
           正确分工：onEngine 只管状态文案，地图重绘由各自的渲染函数负责。*/
        setEngine(e.ok, e.label);
      },
      onHome: function () { renderCountry(); },
      onTilesFail: function (reason) {
        /* 瓦片取不到：据实说明，不再指向已停用的腾讯 KEY。
           ⚠️ 上一版这里写「卫星影像待配置 KEY」，是**过时文案**——
           底图早已换成 Esri World Imagery（免 KEY），腾讯 SDK 只在无有效
           key 时才加载且必然鉴权失败。实测瓦片 48/48 全部正常，
           但文案让用户以为"新疆/黑龙江没影像"，属误导。*/
        N.tilesOk = false;
        setEngine(false, '矢量底图 · 卫星影像瓦片加载失败');
        showKeyHint(reason);
      },
      onTilesOk: function () {
        N.tilesOk = true;
        // 数据源据实标注：Esri World Imagery（免 KEY），不冒称腾讯
        setEngine(true, '卫星影像底图 · Esri World Imagery');
        var el = $('#nat-keyhint'); if (el) el.style.display = 'none';
      },
      onBaseChange: function (on) {
        N.satOn = on;
        if (on && N.tilesOk === false) { setEngine(false, '矢量底图 · 卫星影像瓦片加载失败'); showKeyHint(); }
        else if (on) setEngine(true, '卫星影像底图 · Esri World Imagery');
        else setEngine(true, '矢量底图 · Esri World Imagery');
      }
    });
    /* ⚠️ 2026-10-15 修正：这里原本有一句 `MI.svg.onViewChange = null`，
       把 dual-map 里已绑好的「SVG 视图变化 → Esri 影像重建瓦片」钩子整条切断了。
       后果（实测）：缩放/拖动时 SVG 变换在变、影像层永远停在旧视野 ——
         · 缩放瞬间没有旧瓦片退场（验收项「影像垫底」retiring=0/0）
         · 拖动时影像与行政边界脱节
       dual-map 的 fallback 分支已经正确做了组合式绑定（保留 TMap 跟随），
       这里再置空纯属多余且有害。直接删除。*/
    window.__NAT_VIEW__.MI = MI;   // 供 renderWhenReady 访问

    // 栅格层挂在双层容器里（TMap 之上、SVG 之下）
    if (RS) { RS.host = MI.host; RS.svg = MI.svg.host; }

    // 视图变化（缩放/平移）后重绘栅格，保持像元与地理对齐
    /* 视图变化（缩放/平移）后重绘栅格。
       ⚠️ 节流的必要性：onRasterRefresh 在每次 viewchange 都会触发，
       而 RS.render 是逐像元同步循环 —— 连续缩放/拖动时每帧都重算一遍，
       实测造成 2.3s 的单帧阻塞、界面像"卡死"。
       改为：150ms 内的重复请求只记一次「待重算」，静默期结束后执行一次。
       大尺度层级（全国/省）额外直接跳过 —— 那层栅格只是极淡氛围纹理
       （alpha 0.22/0.55），缩放时看不跟着变，用户完全无感。 */
    var rasterTimer = null, rasterDirty = false;
    function doRasterRefresh() {
      /* 视图变化后要重算的是【当前勾选的所有专题】，不再只是主专题。
         原来只画lk = N.activeLayer 一个，用户叠加了 3 个专题时
         拖动/缩放会只更新第1 个、另两个与视野错位（像元不跟图动）。*/
      var list = Object.keys(NAT.LAYERS).filter(function (k) { return N.rasterSet[k]; });
      if (list.length) {
        var main = rasterFor(N.activeLayer);
        if (main && list.indexOf(main) < 0) list.unshift(main);
      }
      if (!N.rasterOn || !list.length) {
        if (RS) Object.keys(RS.layers).forEach(function (k) { RS.setVisible(k, false); });
        return;
      }
      var coarse = (N.level !== 'county' && N.level !== 'city' &&
                    N.level !== 'town' && N.level !== 'village');
      if (coarse) return;                       // 大尺度不重算
      var rings = currentClipRings();
      RS.setMask(MI.svg, rings);
      syncOverlay();
      list.forEach(function (lk, i) {
        var isMain = (lk === main);
        var a = alphaForLevel();
        if (!isMain) a *= (list.length > 2 ? 0.58 : 0.72);
        RS.render({
          geo: MI.svg, topic: lk, stops: stopsFor(lk),
          seed: seedFor(lk, currentCode()),
          valueFn: function (wx, wy, sd) { return (RS.VALUE_FN[lk] || RS.ndvi)(wx, wy, sd); },
          pixelM: pixelForLevel(),
          alpha: a
        });
      });
    }
    MI.svg.onRasterRefresh = function () {
      /* 判据改为「有勾选中的专题」，与 doRasterRefresh 保持一致 ——
         否则用户清空全部专题后，onRasterRefresh 仍因 activeLayer 有值而排队，
         150ms 后又把它画回来（实测清空后又冒出一个专题层）。*/
      var any = Object.keys(N.rasterSet).some(function (k) { return N.rasterSet[k]; });
      if (!N.rasterOn || !any) return;
      rasterDirty = true;
      if (rasterTimer) return;                  // 静默期内已排队
      rasterTimer = setTimeout(function () {
        rasterTimer = null;
        if (rasterDirty) { rasterDirty = false; doRasterRefresh(); }
      }, 150);
    };
    // 裁剪路径需随下钻层级更新
    MI._clipRings = function () { return currentClipRings(); };

    var back = $('#nat-back');
    if (back) back.addEventListener('click', function () { renderCountry(); });

    /* 加载慢时的「重新加载」：重跑当前层级的渲染。
       没有它，慢网下用户只能干等或刷新整页（刷新会丢掉已下钻的层级）。*/
    var retry = $('#nat-loading-retry');
    if (retry) retry.addEventListener('click', function () {
      loadingOff();
      try { redrawCurrent(); } catch (e) { console.warn('[nat] 重绘失败', e); }
    });

    /* 右上角「点选」入口（香港/澳门/厦门/济源/苏州 不显示文字，但仍需可进入） */
    initJump();
    /* 下钻层级变化时关闭已展开的点选列表 —— 否则它停在下层的旧内容上。
       直接在 render* / pick* 内部调用（closeJump 对未展开时是空操作），
       不做导出包装，避免内外两套函数引用。 */

    /* 腾讯 SDK 仅作为「有有效 key 时」的备用底图：
       无 key 时 sat-map.js 会直接跳过加载（省 40 次无效请求）。
       底图主力是免 KEY 的 Esri World Imagery，
       因此这里**不因腾讯 SDK 未加载而报故障** —— 否则用户会误以为没有卫星图。*/
    SAT.loadSDK(function (ok) {
      if (!ok && !RS) setEngine(false, '矢量底图（卫星影像不可用）');
    });
    // 等容器就绪后再首屏渲染（避免 fit 因尺寸为 0 而空白）
    window.__NAT_VIEW__.renderCountry = renderCountry;
    renderWhenReady(window.__NAT_VIEW__, function () { if (!N.ready || !document.querySelectorAll('#nat-map path.gs-area').length) renderCountry(); },
                    '#nat-map', '#nat-map path.gs-area');
  }

  /* ---------- KEY 配置提示 ---------- */
  function showKeyHint(reason) {
    var el = $('#nat-keyhint');
    if (!el) {
      el = document.createElement('div');
      el.id = 'nat-keyhint';
      el.className = 'keyhint';
      var mw = $('#nat-map');
      if (mw) mw.appendChild(el);
    }
    var hasKey = (window.__APP_CONFIG__ && window.__APP_CONFIG__.TMAP_KEY) || '';
    el.innerHTML = hasKey
      ? '<b>卫星影像瓦片加载失败</b><span>本次视野内的 Esri 瓦片未取到（网络波动或该区域无影像）。当前显示矢量底图，矢量边界与全部业务功能正常。可点击「底图」切换重试。</span>'
      /* ⚠️ 原文案是「卫星底图需配置 KEY」，已过时 ——
         底图主力是**免 KEY 的 Esri World Imagery**，腾讯位置服务仅在
         填了 TMAP_KEY 时才作为备用加载。写「待配置 KEY」会让用户误以为
         新疆/黑龙江等地没有卫星影像（实测这些地区瓦片 48/48 正常）。 */
      : '<b>卫星底图说明</b><span>卫星影像使用 <b>Esri World Imagery</b>（免 KEY，全球覆盖）。若需接入境内持证影像源（天地图／高德／腾讯位置服务），可在 <code>index.html</code> 的 <code>__APP_CONFIG__.TMAP_KEY</code> 填写密钥作为备用底图。</span>';
    el.style.display = 'flex';
    el.style.opacity = '1';
    setTimeout(function () { el.style.opacity = '0'; }, 11000);
    setTimeout(function () { el.style.display = 'none'; }, 11700);
  }

  /* ---------- 全国 ---------- */
  function renderCountry() {
    closeJump();
    // 返回上级时收起下级列表（避免面板跨层级残留）
    var _pk = document.getElementById('nat-picker'); if (_pk) _pk.style.display = 'none';

    // 切换层级时清掉上一级遗留的灾点圈（risk 层）
    if (MI) DM.clearLayer(MI, 'risk');
    N.level = 'country'; N.curProvince = null; N.curCounty = null; N.curTown = null;
    N.curVillage = null; N.curVillageKey = null; N.ready = true;
    setTitle('全国农业遥感总览 · 35 省');
    $('#nat-scope').textContent = '全国';

    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg;
    if (st) st.pxAnchors = [];

    var premMax = 0;
    GP.provinces.forEach(function (p) {
      var info = NAT.provInfo(p.c);
      if (info && info.prem > premMax) premMax = info.prem;
    });

    var bbox = null;
    GP.provinces.forEach(function (p) {
      var info = NAT.provInfo(p.c) || { risk: 3, prem: null };
      var c;
      var anyBiz = N.bizSet.cover || N.bizSet.disaster;
      if (N.bizSet.cover || N.activeLayer === 'cover') {
        // 未核实省份不着色（用中性色），避免"未核实"被误读成"规模低"
        c = (typeof info.prem === 'number' && premMax > 0) ? premColor(info.prem, premMax) : 'rgb(38,52,70)';
      }
      else if (N.bizSet.disaster || N.activeLayer === 'disaster') c = NAT.disasterField(p.c) ? 'rgb(248,113,113)' : 'rgb(56,89,120)';
      else c = riskColor(info.risk);
      var rgb = rgbOf(c);
      /* ★图层系统升级：无业务专题勾选时省面中性淡色，避免来源不明色块盖住卫星影像 */
      var fillAlpha = anyBiz ? 0.5 : 0.55;
      if (!anyBiz) { rgb = [120, 138, 162]; fillAlpha = 0.14; }
      DM.area(MI, { n: p.n, c: p.c, kind: 'prov', r: abs(p) }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + fillAlpha + ')',
        stroke: EDGE.city.c, strokeWidth: 1.3
      });
      var b = abox(p);
      bbox = bbox ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])] : b.slice();
    });

    // 灾点圈已挪到 DM.fit 之后绘制（toPx 需要新变换）


    DM.fit(MI, bbox);
    updateLayerHUD();   // ★图层系统升级：首屏/下钻时刷新"当前图层构成"条

    /* 栅格底纹必须在 DM.fit 之后 —— 栅格 canvas 依赖当前视图变换定位，
       放在 fit 之前会导致整幅底色错位（实测地图区白底占比 98.4%）。
       ⚠️ 原来还传了 overlay.labels = 全部省名（ovl3），会把下方已标注
       （含避让与引线）的省名【再画一遍】，且第二遍无避让 ——
       北京/天津压在河北上、港澳压在广东旁，正是用户看到的"重叠"。
       现只传栅格层，省名标注单一来源。 */
    if (N.activeLayer !== 'disaster') drawDisasterCircles();   // 必须在 fit 之后：否则 toPx 用的还是上一级变换
    /* 栅格底纹。⚠️ 这里原本还传了 overlay.labels = 全部省名（ovl3），
       会把上面已标注（含避让与引线）的省名【再画一遍】——
       第二遍没有任何碰撞避让，于是北京/天津直接压在河北上、
       港澳压在广东旁，正是用户看到的"重叠"。
       现只传栅格层，省名标注统一由上方的 pxLabel 负责，单一来源。 */
    renderRaster({
      layer: N.activeLayer, rings: null, code: 0, pixelM: 2000, alpha: .22,
      onStats: paintGrowthPanel,
      overlay: { rings: null }
    });

    /* 省名标注必须在 DM.fit 之后 —— toPx 依赖当前视图变换，
       放在 fit 之前算的是上一级视图的坐标，避让判据完全失效
       （实测北京与河北实际相距 5px，却双双通过了避让判定）。 */

    /* 省名标注（面积优先 + 碰撞避让 + 引线标注）
       实测遗留 5 处重叠：河北∩北京、河北∩天津、广东∩香港、
       香港∩澳门、南海诸岛∩台湾 —— 全是地理紧邻区。
       旧逻辑用固定 56px 圆距避让：北京与河北质心仅 10px、
       香港与澳门仅 8px（而分开需要 77px），固定阈值根本挡不住。
       现改为【矩形真实相交】判定；重叠时把标签拉到旁边并画引线，
       这是地图标注的标准做法（callout label）。 */
    if (st && st._vw > 620) {
      /* 省名标注：面积优先 +【矩形真实相交】避让 + 引线标注。
         ⚠️ 三轮迭代才对，记录踩过的坑：
         ① 最初用固定 56px 圆距：北京与河北质心仅 10px、香港与澳门 8px，
            固定阈值根本挡不住。
         ② 改矩形相交后仍漏：判据写成
            `Math.abs(o[0]-px.x) < half + o[2] && Math.abs(o[1]-px.y) < ht*2+3`
            —— 只比【水平距离】就短路了。竖直方向相邻的两个标签
            （水平差 39px、垂直差 30px）会直接绕过判定叠上，
            实测「北京」@731,249 与「天津」@780,219 中心距 49px 但字形粘连，
            「河北」更惨——挤在中间两个都放不下，第二轮又找不到空位，
            最终回落到原质心，于是三个标签糊成一团（用户截图实况）。
         ③ 第二轮找不到位时的兜底 `ok = {原质心}` 是错的：
            找不到位置就不该画，硬画必然重叠。
            现在改为：放宽搜索半径；仍找不到就让位给引擎的横向避让；
            实在无处可放才放弃该标签（一个省名不显示，好过三个叠成一团）。
         判据统一用 pxLabel 自己算的 _pxBox（屏幕矩形，含描边余量），
         不再用字数估算 —— 估算偏小是②的直接原因。*/
      var placed = [];
      /* 碰撞判定：两个标签的真实矩形（含描边）是否相交 */
      function hitRect(x, y, halfW, hh) {
        for (var i = 0; i < placed.length; i++) {
          var o = placed[i];
          if (Math.abs(o[0] - x) < halfW + o[2] &&
              Math.abs(o[1] - y) < hh + o[3]) return true;
        }
        return false;
      }
      /* 引线不许穿过已有标签 */
      function segHit(x1, y1, x2, y2) {
        for (var i = 0; i < placed.length; i++) {
          var o = placed[i];
          var ox1 = o[0] - o[2], ox2 = o[0] + o[2];
          var oy1 = o[1] - o[3], oy2 = o[1] + o[3];
          for (var t = 0; t <= 6; t++) {
            var px = x1 + (x2 - x1) * t / 6, py = y1 + (y2 - y1) * t / 6;
            if (px >= ox1 && px <= ox2 && py >= oy1 && py <= oy2) return true;
          }
        }
        return false;
      }
      /* 先算出所有标签的真实矩形（pxLabel 之前就要知道有多宽） */
      var estHH = 8;                     // 11px 字号的半高 + 描边余量
      var shortList = GP.provinces.slice().sort(function (a, b) { return (b.w * b.h) - (a.w * a.h); });
      var queue = shortList.map(function (p) {
        var nm = shortName(p.n);
        var rings = abs(p);
        /* pad：标签半宽换算到世界坐标。labelAnchor 会要求锚点四周
           留出这么多余量，确保【整个标签都在本省面内】而不是骑在边界上。
           11px 中文字 ≈ 5.5px/字，"内蒙古"3 字 ≈ 17px 宽 → 半宽 17px。*/
        var padPx = (nm.length * 5.5 + 4) / 2 + 3;
        var ct = G.labelAnchor(rings, padPx / (st.scale || 1e-4));
        var px = st.toPx(ct[0], ct[1]);
        /* keepIn：把这个标签"钉"在本省面内。
           pxLabel 的横向避让只管不重叠、不知道标签归属，
           内蒙古（面 359x284 的狭长形）实测被右推 39px 到吉林脚下，
           用户看到的正是"名字和省份对不上号"。*/
        var self = rings;
        var bx0 = abox(p) || [0, 0, 0, 0];
        var fw = Math.max(0, bx0[2] - bx0[0]), fh = Math.max(0, bx0[3] - bx0[1]);
        /* 字号按该省在屏幕上的真实像素面积自适应（用户要求"地区较小文字可缩小"）
           内蒙 359×284 px → 13.5；北京 26×26 px → 8.5
           half 也必须按实际字号算，否则避让用的占位宽度与真实文字不符 */
        var fs = labelSizeFor(abs(p), st);
        return {
          p: p, nm: nm, ct: ct, px: px,
          size: fs,
          half: nm.length * fs * (nm.charCodeAt(0) > 255 ? 1 : 0.58) / 2 + 4,
          /* 半高按**实际字号**算。之前固定 estHH=8（11px 的值），
             而字号已改为自适应（8.5~13.5px）——
             大省（13.5px）登记的高度偏小、小省（8.5px）登记的偏大，
             避让算出的"空位"与实际文字占位对不上，
             实测「河北」与「天津」最终垂直仅差 2px、横向重叠。*/
          hh: fs * 0.62 + 2,
          /* 半高按**实际字号**算。之前固定 estHH=8（11px 的值），
             而字号已改为自适应（8.5~13.5px）——
             大省（13.5px）登记的高度偏小、小省（8.5px）登记的偏大，
             避让算出的"空位"与实际文字占位对不上，
             实测「河北」与「天津」最终垂直仅差 2px、横向重叠。*/
          hh: fs * 0.62 + 2,
          /* 面在屏幕上的真实像素宽高 —— 用于判断"标签能不能塞进这个面"。
             内蒙古 359x284，标签 33x16 绰绰有余；
             北京 26x26、天津 17x27、上海 16x17，标签比面还大，
             物理上塞不下，只能靠引线出框（callout）。*/
          facePxW: fw * st.scale, facePxH: fh * st.scale,
          keepIn: function (x, y) {
            var w = st.toWorld(x, y);
            if (!w) return true;
            return G.inRingsWorld(w[0], w[1], self);
          }
        };
      });

      /* 第一轮：面内锚点直接标，撞的或引擎让不开的进第二轮。
         引擎的 _avoidLabels 仍然生效（它按真实文字宽度做横+纵让位），
         但它【只管不重叠、不知道标签属于哪个省】，所以：
           · 登记占用必须用标签画完后的【真实矩形】_pxBox，
             否则 placed 里是请求坐标、与实际落点不一致，后续标签会判错；
           · 引擎让位距离超限时它返回 null（不是拉回原位），
             这类交给第二轮的"贴面边缘 + 引线"处理。

         ⚠️ 这里原先漏了 showLabel 判断：其他层级（市 3112 行、乡镇 1904 行等）
            都包在 `if (N.showLabel)` 里，唯独全国省名这一段没有 ——
            于是用户在图层面板关掉「地名标注」，全国视图的 32 个省名
            一个都没消失，开关成了假动作（实测 on 样式翻转、标签数恒为 32）。
            现统一按 showLabel 判断，与其他层级口径一致。*/
      var crowded = [];
      var hostBox = MI.host.getBoundingClientRect();
      (N.showLabel ? queue : []).forEach(function (o) {
        if (hitRect(o.px.x, o.px.y, o.half, o.hh)) { crowded.push(o); return; }
        var el = DM.pxLabel(MI, 'lab', o.px.x, o.px.y, o.nm,
          { fill: '#fff', size: o.size, halo: 'rgba(3,8,18,.96)',
            haloW: Math.max(3, o.size * 0.34), keepIn: o.keepIn });
        /* 记录归属：省代码。终检靠它把标签与本省面对上，
           不靠文字匹配（"河北"这种简称与面文本 "河北省" 做子串匹配
           既可能漏配、又可能错配到别的面上）。*/
        if (el) {
          el.setAttribute('data-prov', o.p.c);
          /* 用标签的【真实矩形】登记占用（引擎可能做了横向/纵向让位），
             否则 placed 里存的是请求坐标，与实际落点不一致 ——
             后续标签会拿一个错的占用去避让，判不出相交就叠上。*/
          var eb = el._pxBox;
          var ex = eb ? (eb.left + eb.right) / 2 - hostBox.left : o.px.x;
          var ey = eb ? (eb.top + eb.bottom) / 2 - hostBox.top : o.px.y;
          var ew = eb ? (eb.right - eb.left) / 2 + 3 : o.half;
          placed.push([ex, ey, ew, o.hh]);
          DM.anchor(MI, el, o.ct[0], o.ct[1], 0, null, true, 620);
        } else {
          /* 引擎判定"无处可去"（让位距离超限）→ 交给第二轮的引线标注。
             引擎返回 null 而不是拉回原位，因为拉回去必然叠字。*/
          crowded.push(o);
        }
      });

      /* 第二轮：拥挤者往四周找空位，找不到就不画（宁可少一个名字，不可叠成一团） */
      var DIRS = [[0, -1], [0, 1], [1, 0], [-1, 0], [1, -1], [-1, 1], [1, 1], [-1, -1]];
      crowded.forEach(function (c) {
        var ok = null;
        for (var ring = 1; ring <= 9 && !ok; ring++) {
          for (var di = 0; di < DIRS.length && !ok; di++) {
            var nx = c.px.x + DIRS[di][0] * (24 + ring * 14);
            var ny = c.px.y + DIRS[di][1] * (24 + ring * 14);
            if (nx < 34 || nx > st._vw - 34 || ny < 18 || ny > st._vh - 18) continue;
            if (hitRect(nx, ny, c.half, c.hh)) continue;
            if (segHit(c.px.x, c.px.y, nx, ny)) continue;
            /* 归属约束：候选位必须仍在【本省面内】。
               第二轮本意是"往四周找空位"，但四周可能是邻省 ——
               不校验就会把「北京」拉到河北、把「内蒙古」拉到吉林脚下。*/
            if (c.keepIn && !c.keepIn(nx, ny)) continue;
            ok = { x: nx, y: ny };
          }
        }
        /*⚠️ 原来这里兜底 `if (!ok) ok = {原质心}` —— 找不到位置还硬画，
          正是「北京/天津/河北」三个标签糊成一团的直接原因。
          现在找不到就跳过该省名；同时把它交给引擎的横向避让再试一次，
          引擎会把它推到真正空旷的位置。*/
        /*⚠️ 三级降级策略，优先级从高到低：
             ① 引擎横向避让（引擎会挪到真正空旷处）
             ② 挪不动 → 用引线标注拉到质心正上方/正下方等8 个方位，
                允许标签【轻微出框】（地图标注的标准做法：callout）
             ③ 真的找不到 → 放弃该省名
          之前只有 ①③ 两级，中间那级缺失 ——
          北京/天津/河北三面质心彼此仅 30~40px，引擎一让就超68px 上限，
          于是直接放弃，「北京」这个重要地名就消失了。
          加了 ② 之后既能显示、又不会叠字。*/
        if (!ok) {
          /*───────────────────────────────────────────────────────
             ② 贴面边缘 + 引线（callout）
             ⚠️ 只对【标签塞不进本省面】的小行政区生效 —— 直辖市/特别行政区：
                北京 26×26px、天津 17×27px、上海 16×17px，
                而「北京」两个字本身 22px 宽，物理上不可能塞进面内。
             ⚠️ 大省绝不能走这条路径：实测内蒙古（面 359×284px）被踢到
                这一级后，标签落到框外 39px 处 —— 正好印在吉林脚下，
                用户看到的就是「内蒙古和北京没对上号」。
                面够大却跑去做引线，既指错地方又制造歧义。
             ────────────────────────────────────────────────────────*/
          var needCallout = (c.facePxW < c.half * 2 + 6) || (c.facePxH < 16);
          if (!needCallout) return;      /* 面够大：宁可不画，也不指错地方 */
          var moved = false;
          for (var r2 = 1; r2 <= 12 && !moved; r2++) {
            var step2 = 11 + r2 * 5;          // 16,21,26,...71
            if (step2 > 64) break;
            for (var d2 = 0; d2 < DIRS.length && !moved; d2++) {
              var tx2 = c.px.x + DIRS[d2][0] * step2;
              var ty2 = c.px.y + DIRS[d2][1] * step2;
              if (tx2 < 30 || tx2 > st._vw - 30 || ty2 < 16 || ty2 > st._vh - 16) continue;
              if (hitRect(tx2, ty2, c.half, c.hh)) continue;
              /* 引线穿过其他标签只是"视觉上有点乱"，
                 远不如"标签压在别的省名上"严重 —— 放宽为不阻断：
                 只在引线起点附近（1/3 处）检查一次。*/
              if (segHit(c.px.x, c.px.y,
                  c.px.x + (tx2 - c.px.x) / 3, c.px.y + (ty2 - c.px.y) / 3)) continue;
              ok = { x: tx2, y: ty2 }; moved = true;
            }
          }
        }
        if (ok) {
          placed.push([ok.x, ok.y, c.half, c.hh]);
          /* ⚠️ noAvoid 必须置位：这里的坐标是"引线标注"的最终位置，
             已经精确算好了；引擎的 _avoidLabels 只管不重叠、不知道归属，
             会再横向推一次 —— 实测「北京」就是这样被推到河北境内的。
             引擎的让位在本轮由 keepIn 之外的第二轮人工完成。*/
          /* 字号跟随自适应值，不能写死 11：
             写死会让小省（如上海 8.5px）的标签按 11px 占位，
             避让把空间算小了，实际渲染出来仍然叠着。*/
          var el2 = DM.pxLabel(MI, 'lab', ok.x, ok.y, c.nm,
            { fill: '#fff', size: c.size, halo: 'rgba(3,8,18,.96)',
              haloW: Math.max(3, c.size * 0.34), noAvoid: true });
          if (el2) el2.setAttribute('data-prov', c.p.c);
          /* 引线：把标签连回它所属面的中心 —— 标签出框时这是唯一的对应关系依据，
             没有引线用户只能靠猜（小面挤在一起时必然"对不上号"）。*/
          if (el2) {
            DM.leader(MI, 'lab', ok.x, ok.y + c.hh * 0.6, c.ct[0], c.ct[1]);
            DM.anchor(MI, el2, c.ct[0], c.ct[1], 0, null, true, 620);
          }
          return;
        }
        /* 真的无处可放：撤掉该标签，宁可少一个名字，不可叠成一团。
           原先的兜底是 `ok = {原质心}` 硬画，正是「北京/天津/河北」
           三个标签糊成一团的直接原因。*/
        return;
      });
    }

    paintCrumb();;

    /* 省名标注终检去重。
       ⚠️ 前面的两轮避让都基于"请求坐标"，而引擎 pxLabel 自带横向让位
          （_avoidLabels），会把标签推离请求点 —— 推到哪里事先不可知。
          实测「北京」与「天津」最终实体重叠 9x2px。
       画完后用真实屏幕矩形扫一遍，移出相交的那个。
       用 setTimeout(60) 而非 rAF：rAF 排在本帧重绘之前，
       扫到的是旧落点，什么也删不掉。*/
    setTimeout(function () {
      /* 第 1 步：归属终检 —— 把跑到别省脚下的地名拉回本行政区。
         用户截图实况：「内蒙古」三个字印在吉林脚下，与本省完全对不上号。
         绘制链路有三处会把标签推出去（引擎横向让位 / 第二轮找空位 /
         引线出框），前面已给前两处加 keepIn 约束，
         但最终落点只能在画完后用原生 isPointInFill 量出来。*/
      try {
        var labG = MI.svg && MI.svg.layers && MI.svg.layers.lab ? MI.svg.layers.lab.g : null;
        if (labG) {
          var pairs = [];
          labG.querySelectorAll('text[data-prov]').forEach(function (el) {
            var face = MI.host.querySelector('[data-kind=prov][data-id="' + el.getAttribute('data-prov') + '"]');
            if (face) pairs.push({ el: el, face: face });
          });
          if (pairs.length) DM.fixLabelHome(MI, 'lab', pairs, { dy: 0 });
        }
      } catch (e) { }
      /* 第 2 步：去重去叠字 */
      try { DM.dedupLabels(MI, 'lab'); } catch (e) { }
      /* 影像层同步：draw 完成、终检结束后重算 Esri 瓦片
         ⚠️ 重建 national-view 时这一行丢了 —— draw 后 SVG 变换已变，
            影像层仍停在旧视野，缩放/拖动时不重建瓦片。
            实测表现：「缩放瞬间仍有影像垫底」retiring=0/0 —— 压根没触发瓦片重建。*/
      try { if (DM.syncEsri) DM.syncEsri(MI); } catch (e) { }
    }, 60);
    /* 立刻同步一次：setTimeout 之前先让影像跟上，避免首帧错位 */
    try { if (DM.syncEsri) DM.syncEsri(MI); } catch (e) { }
  }

  /* 灾点影响圈（红/橙色虚线圆）。

   ⚠️ 三条硬约束（都是实测踩出来的）：
   1) 只在【全国视图】与【省级视图】画 —— 市级以下 zoom 已很深，
      再画全国灾点圈毫无意义。
   2) **必须在 DM.fit 之后**调用 —— 之前 4 处调用全在 fit 之前，
      此时 toPx() 用的还是上一级视图的变换，坐标全错：
      全国视图 0 个圈、省级视图反而 29 个（实测）。
   3) 省级视图**只画本省境内**的灾点圈 —— 灾点数据是全国口径，
      直接遍历会把外省的圈画到当前省的地图边缘/境外海域上，
      视觉上就是"地图右侧凭空悬着几个红圈"（用户截图实况）。

   ★ 2026-10-09 用户明确要求移除：「你不要放那个虚线圆圈」。
     全国视图会同时出现 29 个大圆圈压在省名标签上，既干扰读图
     （用户曾两次把圈边误认成"文字重影"），又只是示意、无明确业务含义
     （灾点数据本身只到省级，不构成精确落区）。
     现整段停用、函数保留为空实现，调用点无需改动。
     灾点信息仍在左侧「全国在监灾情」面板中可查 —— 移到面板是更合适的呈现方式。 */
  function drawDisasterCircles() { /* 已停用：见上方说明 */ }

  /* ---------- 省级下钻 ---------- */
  function renderProvince(pcode) {
    closeJump();
    // 返回上级时收起下级列表（避免面板跨层级残留）
    var _pk = document.getElementById('nat-picker'); if (_pk) _pk.style.display = 'none';

    var pv = GP.provinces.filter(function (p) { return p.c == pcode; })[0];
    if (!pv) return;
    var meta = CITY_IDX.filter(function (x) { return x.p == pcode; })[0];

    N.level = 'province'; N.curProvince = pcode; N.curCity = null; N.curCounty = null; N.curTown = null;
    N.curVillage = null; N.curVillageKey = null;
    /* 层级切换必须清掉 risk层（灾点圈等）。
       否则上一级（全国视图，29 个灾点圈）画出的 circle 会被
       DM.anchor 继续跟随缩放，残留在新视图里——实测进内蒙古省级后
       地图右侧仍有 4~5 个红圈凭空悬在境外/海域上。 */
    DM.clearLayer(MI, 'risk');
    $('#nat-scope').textContent = pv.n + (meta ? ' / ' + meta.c + ' 市' : '');

    /* 预取该省县界 + 乡镇界。
       实测 GitHub Pages 首次取 geo-county-65.js 耗时 27.9s（0.3MB，纯冷启动），
       用户「点地市没反应」正是卡在等这个文件。提前在省级就发起，
       等用户点市时通常已就绪；配合 loadCountyOf 的 4.5s 超时兜底双保险。 */
    try {
      loadCountyOf(pcode, function () { });
      countyFacesFromTown(pcode, function () { });
    } catch (e) { /* 预取失败不影响主流程 */ }
    /* 市界预取：有市界的省，进入省级视图时就把市界拉起来。
       不预取的话，用户点省 → 立刻要等市界文件（最大 2MB+），
       线上实测这一等就是十几秒，表现为「点了没反应、地图空白」。 */
    if (meta) { try { loadCity(pcode, function () { }); } catch (e2) { } }

    if (!meta) {
      // 该省无市级边界数据（15 个省含新疆/青海/甘肃/云南…）
      // 但【乡镇边界数据覆盖全国 31 省】，其中已带县级归属与 adcode，
      // 因此不必停在省级：直接用乡镇数据聚合出县级面，实现 省 → 县 → 乡镇 下钻。
      setTitle(pv.n + ' · 正在准备县级下钻…');
      drawProvinceOnly(pv);
      buildCountyFacesFromTown(pcode, function (ok) {
        if (!ok) {
          /* ⚠️ 该省连乡镇数据也没有（实测台湾 71、香港 81、澳门 82
             三个行政区均无乡镇边界数据源）→ 到此为止是真的没有下级。
             此前静默停在省级、什么都不说，用户以为是功能坏了。
             现在据实告知数据边界，并说明能做什么。*/
          setTitle(pv.n + ' · 该区域暂无下级行政边界数据');
          $('#nat-scope').textContent = pv.n + ' / 暂仅省级视图';
          var hint = $('#nat-hint');
          if (hint) {
            hint.className = 'hint on';
            hint.innerHTML = '<b>' + pv.n + '</b>：该区域暂无市级/县级边界数据，' +
              '因此无法继续下钻。<span style="opacity:.72">（属数据源覆盖范围，非功能异常；' +
              '省级遥感专题与影像底图均正常）</span>';
            clearTimeout(hint._t);
            hint._t = setTimeout(function () { if (hint) hint.className = 'hint'; }, 6000);
          }
          showProvinceInfo(pv);
          return;
        }
        $('#nat-scope').textContent = pv.n + ' / 县级下钻（由乡镇边界聚合）';
      });
      showProvinceInfo(pv);
      return;
    }
    setTitle(pv.n + ' · 加载中…');
    /* 下钻期间给进度条反馈：市界文件最大 2MB+，弱网下可能十几秒
       （实测 GitHub Pages 首次取 0.3MB 需 27.9s）。
       此前只有标题文字变化，地图区域空白，用户无从判断是否卡死。 */
    var BUSY = window.__BUSY__;
    if (BUSY) BUSY.on('正在加载' + pv.n + '市界数据…');
    loadingOn('正在加载' + pv.n + '市界数据…');
    loadCity(pcode, function (list) {
      if (BUSY) BUSY.off();
      loadingOff();
      if (!list) {
        /* 市界取不到（网络失败/超时）。此前只改标题、画省域面，
           用户看到的是「标题写着市级下钻、地图却一片空白」，
           长达 9 秒且无任何说明 → 以为坏了。
           现在标题据实说明，并给出可操作的下一步。 */
        setTitle(pv.n + ' · 市界数据未取到，已切至省级视图');
        $('#nat-scope').textContent = pv.n + ' / 市级下钻数据缺失';
        drawProvinceOnly(pv); showProvinceInfo(pv); return;
      }
      setTitle(pv.n + ' · 市级遥感下钻');
      drawCities(pv, list);
    });
  }

  /* ---------- 剔除孤立跳点 ----------
   源数据里偶有离群点：相邻点间距是中位数的 8~16 倍。
   实测潍坊潍城区「于河街道」有 8215m 的跳段、「潍城经济开发区」8850m，
   而正常相邻间距约 550m —— 渲染出来就是边界上的小尖刺/拉丝
   （用户报「边界明显有问题」）。
   判定：以环内间距中位数为基准，超过 8 倍且两侧方向一致（说明该点
   插在一条直边上、不构成拐角）时删除。真正的大转折若两侧方向变化，
   则保留，避免削掉真实的半岛/拐角。 */
  function cleanSpikes(ring) {
    var n = ring.length;
    if (n < 8) return ring;
    var ds = [];
    for (var i = 1; i < n; i++) {
      ds.push(Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]));
    }
    var sorted = ds.slice().sort(function (a, b) { return a - b; });
    var med = sorted[Math.floor(sorted.length / 2)];
    if (!(med > 0)) return ring;
    var th = med * 8;

    var out = [ring[0]];
    for (var k = 1; k < n; k++) {
      var d = ds[k - 1];
      if (d > th) {
        // 方向一致性检查：与前后两段的夹角是否接近直线
        var p = out[out.length - 1], c = ring[k], q = ring[(k + 1) % n];
        var v1x = c[0] - p[0], v1y = c[1] - p[1];
        var v2x = q[0] - c[0], v2y = q[1] - c[1];
        var cross = v1x * v2y - v1y * v2x;
        var dot = v1x * v2x + v1y * v2y;
        // 共线（同向）→ 尖刺，丢弃该点；明显转折 → 保留
        if (Math.abs(cross) < Math.abs(dot) * 0.15) continue;
      }
      out.push(ring[k]);
    }
    return out.length >= 3 ? out : ring;
  }

  /* ---------- 无市界省份：用乡镇边界聚合出县级面 ----------
     数据前提：geo-town-<省>.js 里每个 key 是一个县级单元，
     含 n(县名) / c(adcode) / b,w,h(县域 bbox) / t(乡镇列表)。
     于是「省 → 县」这一层不必依赖市界数据，可直接由乡镇数据拼出县面：
     把该县下所有乡镇的外环合并为一个多边形。 */
  var CF = {};               // 县adcode -> {n, rings:[[ring...]]}
  var cfLoading = {}, cfHas = {};

  /* 把一批乡镇数据聚合为县级面（CF）。d 结构同 window.__KBT__ / __GEO_TOWN_ALL__[pc]。
     单文件版（内联缓存）与网络版（动态 <script>）共用，避免两套聚合逻辑漂移。 */
  function absorbTownFaces(d, pc, cb) {
    if (d) {
      for (var k in d) {
        var v = d[k];
        /* 不能用 absTown(v)：它会读 v.t 并缓存 v._abs；这里要的是「整个县域的全部乡镇外环」，
           两者结构不同，必须独立还原，且不能污染 v._abs——否则后续 townOf()/absTown() 拿到错的东西。 */
        var rings = [];
        for (var ti = 0; ti < (v.t ? v.t.length : 0); ti++) {
          var o = v.t[ti];
          for (var ri = 0; ri < o.r.length; ri++) {
            var src = o.r[ri];
            if (!src || src.length < 3) continue;
            var dst = new Array(src.length);
            for (var pi = 0; pi < src.length; pi++) {
              dst[pi] = [src[pi][0] + v.b[0], src[pi][1] + v.b[1]];
            }
            rings.push(cleanSpikes(dst));
          }
        }
        CF[k] = { n: v.n, c: v.c || (/^\d+$/.test(k) ? Number(k) : 0), rings: rings, t: v.t, b: v.b };
        // 同步登记到 T：后续进入县/乡镇时 townOf() 直接命中，无需再发一次请求
        T[k] = v;
        tbHas[pc] = true;

        /* 新疆等省：乡镇数据 key 是「省|地区|市」组合键且 c=0，与县界标准码（650502）对不上，
           导致 countyName() 返回 null、pickCounty() 首行静默 return，用户点县「没反应」。
           用【县域 bbox 重叠最大】把 CF 条目挂到标准县码上。阈值 0.6 以下不敢认定，宁可不映射。 */
        if (!v.c) {
          var nb = [v.b[0], v.b[1], v.b[0] + (v.w || 0), v.b[1] + (v.h || 0)];
          var bestCode = null, bestOv = 0;
          for (var ck in KB) {
            if (ck.slice(0, 2) !== pc) continue;
            var kb2 = KB[ck];
            if (!kb2 || !kb2.b) continue;
            var bb2 = kb2.b.length >= 4
              ? kb2.b
              : [kb2.b[0], kb2.b[1], kb2.b[0] + (kb2.w || 0), kb2.b[1] + (kb2.h || 0)];
            var ox = Math.min(nb[2], bb2[2]) - Math.max(nb[0], bb2[0]);
            var oy = Math.min(nb[3], bb2[3]) - Math.max(nb[1], bb2[1]);
            if (ox <= 0 || oy <= 0) continue;
            var ar = (ox * oy) / Math.max(1, nb[2] - nb[0]) / Math.max(1, nb[3] - nb[1]);
            if (ar > bestOv) { bestOv = ar; bestCode = ck; }
          }
          if (bestCode && bestOv > 0.6) {
            CF_BY_CODE[bestCode] = CF[k];
            CF[bestCode] = CF[k];
            CF[bestCode].c = Number(bestCode);
          }
        }
      }
      cfHas[pc] = true;
    }
    cb(!!d);
  }

  function countyFacesFromTown(provCode, cb) {
    var pc = String(provCode).slice(0, 2);
    if (cfHas[pc]) return cb(true);
    if (cfLoading[pc]) { cfLoading[pc].push(cb); return; }
    cfLoading[pc] = [cb];
    var meta = null;
    for (var i = 0; i < KBTI.length; i++) if (KBTI[i].p === pc) { meta = KBTI[i]; break; }
    if (!meta) { cfLoading[pc] = null; return cb(false); }
    /* 单文件版：乡镇界已随包内联进 window.__GEO_TOWN_ALL__，
       直接命中缓存，免一次 <script src> 网络请求与 4.5s 超时。 */
    var TALL = window.__GEO_TOWN_ALL__;
    if (TALL && TALL[pc]) {
      var lst0 = cfLoading[pc] || []; cfLoading[pc] = null;
      absorbTownFaces(TALL[pc], pc, function (ok) {
        lst0.forEach(function (f) { f(ok); });
      });
      return;
    }
    /* 超时兜底：新疆等无县界省份完全依赖这条 CF 路径，
       一旦请求挂起不回调，市级就永久停在「加载县级边界…」且无任何可点元素。 */
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      console.warn('[nat] 乡镇界(CF)加载超时（' + meta.f + '）');
      var lst = cfLoading[pc] || []; cfLoading[pc] = null;
      lst.forEach(function (f) { f(false); });
    }, 4500);
    var s = document.createElement('script');
    s.src = 'assets/data/' + meta.f;
    s.onload = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var d = window.__KBT__;
      try { delete window.__KBT__; } catch (e) { window.__KBT__ = null; }
      var list = cfLoading[pc] || []; cfLoading[pc] = null;
      absorbTownFaces(d, pc, function (ok) {
        list.forEach(function (f) { f(ok); });
      });
    };
    s.onerror = function () {
      if (settled) return;
      settled = true; clearTimeout(timer);
      var list = cfLoading[pc] || []; cfLoading[pc] = null;
      list.forEach(function (f) { f(false); });
    };
    document.head.appendChild(s);
  }

  // 把某省乡镇数据装载后，按省码取出全部县面
  function buildCountyFacesFromTown(provCode, cb) {
    countyFacesFromTown(provCode, function (ok) {
      if (!ok) return cb(false);
      var pc = String(provCode).slice(0, 2);
      var list = [];
      for (var k in CF) if (String(k).slice(0, 2) === pc && CF[k].rings && CF[k].rings.length) list.push(k);
      if (!list.length) return cb(false);
      N._cfList = list;
      var pv = GP.provinces.filter(function (x) { return x.c == provCode; })[0];
      if (pv) drawCountyFacesFromTown(pv, list);
      cb(true);
    });
  }

  function drawCountyFacesFromTown(pv, list) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];

    DM.area(MI, { n: pv.n, c: pv.c, r: abs(pv) },
      { fill: 'rgba(59,130,246,.04)', stroke: 'rgba(96,165,250,.55)', strokeWidth: 1.5 });

    var stops = layerStops(N.activeLayer);
    var bbox = null, placed = [];
    list.forEach(function (code) {
      var f = CF[code]; if (!f) return;
      var v = NAT.topicValue(N.activeLayer, code);
      var rgb = rgbOf(ramp(stops, v));
      DM.area(MI, { n: f.n, c: f.c || code, kind: 'county', r: f.rings }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',.60)',
        stroke: EDGE.city.c, strokeWidth: 1.1
      });
      if (st && st._vw > 620) {
        var ct = G.labelAnchor(f.rings);
        var px = st.toPx(ct[0], ct[1]);
        /* ⚠️ 原先用「质心附近有标签就整项丢弃」的避让（46px），
           密集区会成片丢名字。现改为【一个都不丢】——
           pxLabel 内部的 _avoidLabels 已能按真实文字宽度做横向+纵向让位
           （见 geo-engine.pxLabel）。*/
        var el = DM.pxLabel(MI, 'lab', px.x, px.y, f.n,
          { fill: '#fff', size: 10, halo: '#1c1408' });
        if (el) DM.anchor(MI, el, ct[0], ct[1], 0, null, true, 620);
      }
      for (var i = 0; i < f.rings.length; i++) {
        var b = f.rings[i];
        var xs = b[0][0], ys = b[0][1], x1 = xs, y1 = ys;
        for (var j2 = 1; j2 < b.length; j2++) {
          if (b[j2][0] < xs) xs = b[j2][0];
          if (b[j2][0] > x1) x1 = b[j2][0];
          if (b[j2][1] < ys) ys = b[j2][1];
          if (b[j2][1] > y1) y1 = b[j2][1];
        }
        bbox = bbox ? [Math.min(bbox[0], xs), Math.min(bbox[1], ys), Math.max(bbox[2], x1), Math.max(bbox[3], y1)]
          : [xs, ys, x1, y1];
      }
    });

    // 灾点圈已挪到 DM.fit 之后绘制（toPx 需要新变换）
    if (bbox) DM.fit(MI, bbox);
    drawDisasterCircles();   // 必须在 fit 之后：否则 toPx 用的还是上一级变换
    var prings = abs(pv);
    renderRaster({
      layer: N.activeLayer, rings: prings, code: pv.c, pixelM: 700, alpha: .55,
      onStats: paintGrowthPanel,
      overlay: { rings: prings }
    });
    setTitle(pv.n + ' · 县级遥感下钻');
    showCountyListHint(pv, list.length);
  }

  function showCountyListHint(pv, n) {
    var el = $('#nat-hint');
    if (!el) return;
    el.innerHTML = '<b>' + pv.n + '</b> · 已加载 <b>' + n + '</b> 个县区（由乡镇边界聚合）· <b>点击县区</b>查看乡镇级遥感影像';
    el.style.display = 'block'; el.style.opacity = '1';
    clearTimeout(el._t1); clearTimeout(el._t2);
    el._t1 = setTimeout(function () { el.style.opacity = '0'; }, 6500);
    el._t2 = setTimeout(function () { el.style.display = 'none'; }, 7000);
  }

  function drawProvinceOnly(pv) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI, ); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg; if (st) st.pxAnchors = [];
    var info = NAT.provInfo(pv.c) || { risk: 3 };
    var rgb = rgbOf(riskColor(info.risk));
    DM.area(MI, { n: pv.n, c: pv.c, kind: 'prov', r: abs(pv) }, {
      fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',.58)',
      stroke: EDGE.prov.c, strokeWidth: 1.8
    });
    var ct = G.labelAnchor(abs(pv));
    if (st && st._vw > 620) {
      var px = st.toPx(ct[0], ct[1]);
      var el = DM.pxLabel(MI, 'lab', px.x, px.y, shortName(pv.n), { fill: '#fff', size: 13, halo: '#1c1408' });
      if (el) DM.anchor(MI, el, ct[0], ct[1]);
    }
    // 灾点圈已挪到 DM.fit 之后绘制（toPx 需要新变换）
    DM.fit(MI, abox(pv));
    drawDisasterCircles();   // 必须在 fit 之后：否则 toPx 用的还是上一级变换
    var pct2 = G.labelAnchor(abs(pv));
    renderRaster({
      layer: N.activeLayer, rings: abs(pv), code: pv.c, pixelM: 700, alpha: .46,
      onStats: paintGrowthPanel,
      overlay: { rings: abs(pv), labels: [[pct2[0], pct2[1], pv.n, '#fff', 15, 0]] }
    });
    paintCrumb();
  }

  function drawCities(pv, list) {
    DM.clearLayer(MI, 'base'); DM.clearBIZ(MI); DM.clearLayer(MI, 'lab'); DM.clearLayer(MI, 'risk');
    var st = MI.svg;
    if (st) st.pxAnchors = [];

    DM.area(MI, { n: pv.n, c: pv.c, r: abs(pv) },
      { fill: 'rgba(59,130,246,.04)', stroke: 'rgba(96,165,250,.55)', strokeWidth: 1.5 });

    var stops = layerStops(N.activeLayer);
    var bbox = null;
    /* 市名标签：两阶段分配。
       ⚠️ 原来"质心 48px 内有标签就整市丢弃"（if (hit) 直接不画），
         实测新疆 24 个市只标出 8 个 —— 塔城/阿勒泰/伊犁这些相邻的
         密集区成片丢标签，而色块还在，用户看到的是"有色块没名字"。
       ⚠️ 一阶段画（边遍历边标）也留下问题：遍历顺序靠前的大市先占住
         质心，后来的小市（双河市、克拉玛依市）只能引线到边缘，
         又会和新落的标签压在一起（实测残留 2 对重叠）。
         故改为：先把所有质心算出来，按【名称长度降序】统一分配，
         长名优先拿到内圈最好的位置，短名（小市）自然被推到外圈，
         再放不下的才用引线 —— 这样重叠与漏标能同时压到最低。*/
    /* ⚠️ 这里只按**世界坐标**收标签，绝不能用 toPx 的屏幕坐标做视口过滤。
       原因：drawCities 在 DM.fit **之前**执行，此时视图还是上一个省级的旧变换，
       用旧变换换算出的屏幕坐标去判断"是否在视口内"，
       对内蒙古这类横跨大半版面的省会成片误判 ——
       实测 12 个盟市只剩「巴彦淖尔市」1 个标签可见，其余 11 个全被丢掉。
       视口过滤已挪到 fit 之后的绘制循环里（用当时的新变换判断）。 */
    var labQueue = (st && st._vw > 620) ? list.map(function (c) {
      var cr = abs(c);
      var ct = G.labelAnchor(cr, st.scale);
      /* 字号按该市在屏幕上的真实像素面积自适应 */
      var fs = labelSizeFor(cr, st);
      return { name: c.n, ct: ct, size: fs };
    }).filter(function (o) {
      return isFinite(o.ct[0]) && isFinite(o.ct[1]);
    }) : [];
    labQueue.sort(function (a, b) { return b.name.length - a.name.length; });

    /* 市名标签：直接交给引擎的 pxLabel 避让，不再另建一套。
       ⚠️ 这里先后踩了四层坑，全部记录下来避免重犯：
       ① 描边层(gs-overlay) 与业务标签层(gs-layer-lab) 两套标签同时画 →
          每个地名出现两次且像素级重合（实测 56 标签/50 对重叠）。
          已停用描边层的文字绘制（栅格在业务 SVG 之下，不会盖住标签）。
       ②「质心 48px 内有标签就整市丢弃」→ 新疆 24 个市只标出 8 个，
          塔城/阿勒泰/伊犁等密集区成片丢名字。改为【一个都不丢】：
          先按名称长度降序，长名优先占质心，短名（小市）被引擎横向/纵向让位。
       ③ 外部自建避让判据三次都判错：字数估宽差 4 倍；
          pxLabel 的 _pxBox 是绘制前预估（与实际差 205px）；
          getBoundingClientRect 在同帧连画多个 SVG 文字时未重排、读到旧值。
          结论：判据只能有一个数据源，就是引擎内部的 _pxBox。
       ④ 引擎的 _avoidLabels 此前宽度传 0 → 内部回退 fs*4=42px，
          对「博尔塔拉蒙古自治州」(52px)、「巴音郭楞蒙古自治州」(95px)
          严重低估 → 避让失效。已在 geo-engine.pxLabel 改为传真实
          measureText 宽度，并补上【横向让位】（原来只调 Y，
          同高相邻的标签怎么纵向让都躲不开）。*/
    /* showLabel=false 时不画任何地名（用户在图层面板里关掉了"地名标注"）。
       此时仍要走 renderRaster的 syncLabels，否则上一次的标签会留在描边层里。*/
    /* ⚠️ 标签绘制已整体后移到 DM.fit 之后（2026-10-16 修）。
       原因：labQueue 里的 px 是用 st.toPx() 换算的**屏幕坐标**，
       若在 fit 之前画，用的还是上一个省级的旧变换 —— fit 改完变换后，
       这批标签整体偏移（实测新疆 24 个市名全部堆到左上角，
       乌鲁木齐本应在 (738,309) 却出现在 (423,222)）。
       世界坐标 ct 本身是对的，所以只要在 fit 之后再换算屏幕坐标即可。*/

    list.forEach(function (c) {
      var v = NAT.topicValue(N.activeLayer, c.c);
      /* 业务专题（矢量色块）改为按 bizSet 叠加：
         没勾任何业务专题时填中性色（纯行政区底图），
         勾了 1 个用它的口径，勾了 2 个时后一个半透明压在前一个上，
         用户能同时看"承保规模"与"灾情分布"两类信息。*/
      var bizs = Object.keys(N.bizSet).filter(function (k) { return N.bizSet[k]; });
      var rgb;
      if (!bizs.length) {
        /* 中性填充：低饱和青灰，既能看出行政区范围又不抢专题的视觉 */
        rgb = [70, 96, 124];
      } else {
        var base = bizs[bizs.length - 1];
        rgb = rgbOf(base === 'cover' ? 'rgb(59,130,246)' : 'rgb(248,113,113)');
      }
      DM.area(MI, { n: c.n, c: c.c, kind: 'city', r: abs(c) }, {
        fill: 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + (bizs.length ? .62 : .38) + ')',
        stroke: N.showEdge ? EDGE.vill.c : 'rgba(255,255,255,.14)',
        strokeWidth: N.showEdge ? 1.05 : .5
      });
      // 灾情分布叠加一层红色描边（不重复填色，避免把承保色盖掉）
      if (N.bizSet.disaster) {
        DM.area(MI, { n: c.n, c: c.c + '-d', kind: 'city', r: abs(c) }, {
          fill: 'rgba(248,113,113,.001)',
          stroke: 'rgba(248,113,113,.9)', strokeWidth: 2.4
        });
      }
      var b = abox(c);
      bbox = bbox ? [Math.min(bbox[0], b[0]), Math.min(bbox[1], b[1]), Math.max(bbox[2], b[2]), Math.max(bbox[3], b[3])] : b.slice();
    });

    /* 视图 fit 必须先做完，再做任何"按屏幕坐标定位"的绘制。
       （市名标签、灾点圈都依赖 toPx，fit 之前算出来的都是旧变换的错值）*/
    DM.fit(MI, bbox);

    /* ---- 市名标签：fit 之后再换算屏幕坐标并绘制（2026-10-16）---- */
    if (N.showLabel) {
      labQueue.forEach(function (o) {
        /* 重新用当前变换换算屏幕坐标（labQueue 里的 px 是 fit 前的旧值） */
        var q = st.toPx(o.ct[0], o.ct[1]);
        if (!isFinite(q.x) || !isFinite(q.y)) return;
        if (q.x < -60 || q.x > st._vw + 60 || q.y < -60 || q.y > st._vh + 60) return;
        var el = DM.pxLabel(MI, 'lab', q.x, q.y, o.name,
          { fill: '#fff', size: o.size, halo: 'rgba(3,8,18,.96)',
            haloW: Math.max(3, o.size * 0.34) });
        /* anchor 记世界坐标，后续缩放/拖动时由 _syncPx 正确重投影 */
        if (el) DM.anchor(MI, el, o.ct[0], o.ct[1], 0, null, true, 620);
      });
    }

    drawDisasterCircles();   // 灾点圈同理：必须在 fit 之后
    /*⚠️ 不要再往描边层塞市名标签（labels）—— 业务标签层已用引线标注画全了，
      两套标签同时显示会让每个地名出现两次并像素级重合（黑色重影）。*/
    renderRaster({
      layer: N.activeLayer, rings: null, code: pv.c, pixelM: 620, alpha: .55,
      onStats: paintGrowthPanel,
      overlay: { rings: null, syncLabels: true }
    });
    /* syncLabels 需要在【标签全部画完之后】才有东西可同步。
       renderRaster → paintOverlay 可能同步执行、也可能在栅格渲染回调里执行，
       时序不稳（实测首次执行时标签还没画完，河南 16 个市名一个都没同步过去）。
       故在 rAF 里再跑一次：此时 pxItems 已齐备。
       幂等——clearOverlay 会先清空描边层，重复执行不会叠加。*/
    requestAnimationFrame(function () {
      if (N._overlayOpt && N._overlayOpt.syncLabels) paintOverlay(N._overlayOpt);
    });
    paintCrumb();
  }

  /* ---------- 右上角「点选」入口 ----------
     香港/澳门/厦门/济源/苏州 这类区域按用户要求不显示文字
     （面积极小或紧邻他区，名字压在图上既看不清又挤占空间），
     但仍要能进去 —— 所以提供按名称直接下钻的入口。
     与地图点击走同一套pickProvince/pickCity/pickCounty，
     不另造逻辑，保证「点按钮进去」与「点图面进去」结果完全一致。

     列表随当前层级变化：
       全国 → 34 个省级（含香港/澳门，它们在这里仍可选）
       省级 → 该省全部地级市（厦门、苏州、济源在这里）
       市级 → 该市全部县区
       县级 → 该县全部乡镇
     屏蔽名单里若有当前层的项，仍照常列出（只是图上不画字）。 */
  var jumpPop = null;
  function jumpItems() {
    var out = [];
    if (N.level === 'country' || !N.curProvince) {
      out.push({ grp: '省级 · 点击进入' });
      GP.provinces.forEach(function (p) {
        out.push({ t: shortName(p.n), sub: p.n, act: function () { pickProvince(p.c); } });
      });
      return out;
    }
    var list = N.cityCache[N.curProvince] || [];
    if (N.level === 'province') {
      out.push({ grp: '地级市 · 点击进入' });
      if (!list.length) {
        /*市界数据还在路上（弱网/冷启动实测可达十几秒）。
           此时不能给一个空列表 —— 用户点开只看到标题、下面什么都没有，
           会以为功能坏了。如实说明并在数据到齐后自动重建。 */
        out.push({ pending: true });
        return out;
      }
      list.forEach(function (c) {
        out.push({ t: shortName(c.n), sub: c.n, act: function () { pickCity(c.c); } });
      });
      return out;
    }
    var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var cc = (N.level === 'city') ? N.curCity : N.curCounty;
    var cityObj = list.filter(function (x) { return String(cc).slice(0, 4) === String(x.c).slice(0, 4); })[0];
    if (N.level === 'city') {
      /* 省直辖县级行政区（如济源/仙桃）本级就是县，无下辖县区，
         此时列表里的其实是乡镇 —— 分组标题要跟着变，否则写着「县区」
         却列出一堆镇，用户会以为点错了。 */
      var selfIsCounty = !!(cityObj && String(cityObj.c) === String(N.curCounty));
      out.push({ grp: (cityObj ? shortName(cityObj.n) + ' · ' : '') +
        (selfIsCounty ? '乡镇 · 点击进入' : '县区 · 点击进入') });
      countyListOf().forEach(function (k) {
        /* 不展示裸 adcode —— 用户要的是地名，编码对它无意义 */
        out.push({ t: k.n, sub: '', act: function () { pickCounty(k.c); } });
      });
      return out;
    }
    /* 县级：列出乡镇 */
    out.push({ grp: '乡镇 · 点击进入' });
    var kb = KB[String(N.curCounty)] || { n: countyName(N.curCounty), c: String(N.curCounty) };
    var tf = townOf(N.curCounty, kb.n || countyName(N.curCounty) || '', cityObj ? cityObj.n : '');
    if (tf && tf.t) {
      tf.t.forEach(function (o, i) {
        out.push({ t: o.n, sub: '', act: function () {
          renderTown(pv, cityObj, kb, i, N.curCounty);
        } });
      });
    }
    return out;
  }

  /* 当前市级下辖的县区清单。
     ⚠️ 必须与 renderCity 画出的一致，否则「列表里有、图上点不到」或反之。
     KB（真实县界）与 CF（乡镇聚合）都是【异步填充】的：
     市级渲染完成时二者可能只到一部分，此时读快照会漏项
     （实测苏州图上 9 个县面，列表只列出 5 个 —— 因为读的是 KB 的瞬时快照）。

     正解：直接从 DOM 上已绘制的 path[data-kind="county"] 读取 ——
     它就是用户眼睛看到、鼠标能点到的集合，且已含 CF 兜底与混合绘制的结果。 */
  function countyListOf() {
    var out = [];
    if (!MI || !MI.svg || !MI.svg.host) return out;
    var seen = {};
    $$('#nat-map path[data-kind="county"]').forEach(function (p) {
      var c = p.getAttribute('data-id');
      var t = p.querySelector('title');
      var n = (t && t.textContent) || countyName(c) || c;
      if (c && !seen[c]) { seen[c] = 1; out.push({ n: n, c: c }); }
    });
    if (out.length) return out;
    /* 图上还没画（数据未到）时退回 KB/CF 快照，至少让用户看到名字 */
    var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var list = N.cityCache[N.curProvince] || [];
    var cc = (N.level === 'city') ? N.curCity : N.curCounty;
    var cityObj = list.filter(function (x) { return String(cc).slice(0, 4) === String(x.c).slice(0, 4); })[0];
    if (!cityObj) return out;
    var mc = String(cityObj.c);
    Object.keys(KB).forEach(function (c) {
      if (String(c) !== mc && String(c).slice(0, 4) === mc.slice(0, 4)) {
        out.push({ n: KB[c].n || countyName(c) || c, c: c });
      }
    });
    if (!out.length) {
      Object.keys(CF).forEach(function (c) {
        if (String(c) !== mc && String(c).slice(0, 4) === mc.slice(0, 4)) {
          out.push({ n: (CF[c] && CF[c].n) || countyName(c) || c, c: c });
        }
      });
    }
    return out;
  }

  function closeJump() {
    if (!jumpPop) return;
    jumpPop.hidden = true;
    var b = $('#nat-jump-btn');
    if (b) b.setAttribute('aria-expanded', 'false');
  }
  function buildJump() {
    var pop = $('#nat-jump-pop'), btn = $('#nat-jump-btn');
    if (!pop || !btn) return;
    jumpPop = pop;
    var items = jumpItems();
    if (!items.length) {
      pop.innerHTML = '<div class="nat-jump-empty">当前层级无可下钻项。<br>请先返回上一级。</div>';
      return;
    }
    /* 副标题只在【提供额外信息】时才显示。
       shortName('福州市')='福州'、sub='福州市' —— 直接并列会显示成
       「福州 福州市」这种同义重复（实测列表里 9 个福建市全是这个样子）。
       规则：sub 去掉尾部「市/县/区/地区/盟/州」后若与 t 相同，则不显示副标题。 */
    function subUseful(t, sub) {
      if (!sub || sub === t) return '';
      var bare = String(sub).replace(/(市|县|区|地区|盟|自治州|自治县|旗|盟|县|市辖区)$/g, '');
      if (bare === t || bare === String(t).replace(/(市|县|区)$/g, '')) return '';
      return sub;
    }
    var pending = items.some(function (it) { return it.pending; });
    if (pending) {
      pop.innerHTML = '<div class="nat-jump-grp">地级市</div>' +
        '<div class="nat-jump-empty">正在加载本市下辖区县数据…<br>' +
        '若持续无内容，请返回上级后重试（网络较慢时需数秒）。</div>';
      /* 数据到齐后自动重建，用户不用手动再点一次 */
      clearInterval(buildJump._t);
      var tries = 0;
      buildJump._t = setInterval(function () {
        if (tries++ > 40) { clearInterval(buildJump._t); return; }
        var l = N.cityCache[N.curProvince] || [];
        if (!l.length) return;
        clearInterval(buildJump._t);
        if (jumpPop && !jumpPop.hidden) { buildJump(); }
      }, 500);
      return;
    }
    pop.innerHTML = items.map(function (it, i) {
      if (it.grp) return '<div class="nat-jump-grp">' + it.grp + '</div>';
      var sb = subUseful(it.t, it.sub);
      return '<button type="button" data-j="' + i + '">' + it.t +
        (sb ? '<small>' + sb + '</small>' : '') + '</button>';
    }).join('');
    $$('#nat-jump-pop button').forEach(function (b) {
      b.addEventListener('click', function () {
        var it = items[Number(b.dataset.j)];
        closeJump();
        if (it && it.act) it.act();
      });
    });
  }

  function initJump() {
    var btn = $('#nat-jump-btn');
    if (!btn || btn._hooked) return;
    btn._hooked = true;
    /* 点地图任意处关闭。用 document 捕获阶段监听，
       但【不能】让按钮自己被它拦掉—— 所以这里判一下事件目标：
       命中按钮（或按钮内部元素）时直接 return，交给按钮自己的 handler。
       ⚠️ 实测踩坑：原先在按钮 handler 里调 e.stopPropagation()，
          而地图监听挂在祖先的捕获阶段 —— 捕获先于目标阶段执行，
          stopPropagation 拦不住它，于是点第二下时
          「按钮 handler 先展开 → 立刻又被地图监听 closeJump()」，
          表现为【点开后再点收不起来】（实测 3 次点击 open 恒为 true）。 */
    document.addEventListener('click', function (e) {
      if (btn.contains(e.target)) return;      // 点按钮本身不关
      var pop = $('#nat-jump-pop');
      if (pop && !pop.hidden && e.target.closest && e.target.closest('#nat-jump-pop')) return;
      closeJump();
    }, true);
    btn.addEventListener('click', function () {
      var pop = $('#nat-jump-pop');
      if (!pop) return;
      if (!pop.hidden) { closeJump(); return; }
      buildJump();
      pop.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeJump();
    });
  }

  /* ---------- 交互 ---------- */
  function pickProvince(code) {
    closeJump();
    var p = GP.provinces.filter(function (x) { return String(x.c) === String(code); })[0];
    if (p) renderProvince(p.c);
  }
  // 点市 → 进入市级（县级下钻）
  function pickCity(code) {
    closeJump();
    var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var list = N.cityCache[N.curProvince]; if (!pv || !list) return;
    var c = list.filter(function (x) { return String(x.c) === String(code); })[0];
    if (c) renderCity(pv, c);
  }
  // 点县 → 进入县级（大比例尺遥感长势影像）；已在该县时再点则出详情
  function pickCounty(code) {
    closeJump();
    var k = KB[String(code)];
    var kn = countyName(code);
    if (!kn) return;
    k = k || { n: kn, c: String(code) };
    k.c = k.c != null ? k.c : String(code);   // 县界数据无 c 字段，统一补上 adcode
    var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var list = N.cityCache[N.curProvince] || [];
    var cityObj = list.filter(function (x) { return String(code).slice(0, 4) === String(x.c).slice(0, 4); })[0];
    if (N.level === 'county' && String(N.curCounty) === String(code)) {
      showCountyInfo(k, cityObj, pv); return;
    }
    if (N.level === 'town' && String(N.curCounty) === String(code)) { renderCounty(pv, cityObj, code); return; }
    renderCounty(pv, cityObj, code);
  }

  // 乡镇拾取：县/乡镇视图下点乡镇 → 进入乡镇级大比例尺遥感
  function pickTown(code, ti) {
    var k = KB[String(code)];
    var kn = countyName(code); if (!kn) return;
    k = k || { n: kn, c: String(code) };
    var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var list = N.cityCache[N.curProvince] || [];
    var cityObj = list.filter(function (x) { return String(code).slice(0, 4) === String(x.c).slice(0, 4); })[0];
    var tf = townOf(code, kn, cityObj ? cityObj.n : '');
    if (!tf || !tf.t[ti]) { showCountyInfo(k, cityObj, pv); return; }
    if (N.level === 'town' && String(N.curCounty) === String(code) && Number(N.curTown) === Number(ti)) {
      showTownInfo(tf, ti, k, cityObj, pv, code); return;
    }
    renderTown(pv, cityObj, k, ti, code);
  }

  /* 点击村 → 村级视图（第 5 级）
     vi 为村在该乡镇桶内的下标，vk 为桶键 "<县码>-<乡镇下标>"。*/
  function pickVillage(code, ti, vi, vk) {
    var k = KB[String(code)];
    var kn = countyName(code); if (!kn) return;
    k = k || { n: kn, c: String(code) };
    var pv = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var list = N.cityCache[N.curProvince] || [];
    var cityObj = list.filter(function (x) { return String(code).slice(0, 4) === String(x.c).slice(0, 4); })[0];
    var tf = townOf(code, kn, cityObj ? cityObj.n : '');
    if (!vk) vk = String(code) + '-' + ti;
    if (N.level === 'village' && String(N.curCounty) === String(code)
      && Number(N.curTown) === Number(ti) && String(N.curVillageKey) === String(vk)
      && Number(N.curVillage) === Number(vi)) {
      showVillageInfoByCode(code, ti, vi, vk, pv, cityObj, k); return;
    }
    renderVillage(pv, cityObj, k, ti, vi, vk, code);
  }

  function showVillageInfoByCode(code, ti, vi, vk, pv, cityObj, k) {
    var vv = V[String(code)];
    if (!vv || !vv.g[vk] || !vv.g[vk][vi]) return;
    var rings = absVill(vv)[vk][vi];
    if (!rings) return;
    var tf = townOf(code, countyName(code), cityObj ? cityObj.n : '');
    var townName = (tf && tf.t[ti]) ? tf.t[ti].n : '';
    showVillageInfo(vv.g[vk][vi], rings, ringBBox(rings), pv, cityObj, k, townName, code);
  }

  function showProvinceInfo(p) {
    var info = NAT.provInfo(p.c) || {};
    var d = NAT.disasterField(p.c);
    // 保费规模：已核实省份填真实值+来源；未核实省份显示「未核实」而非 0.0（避免误读为"零保费"）
    var premTxt = (info.prem === null || info.prem === undefined)
      ? '未核实（省级公开口径未获取）'
      : info.prem.toFixed(1) + ' 亿元';
    var rows = [
      ['行政区域', p.n], ['行政区划代码', p.c],
      ['耕地面积（参考值）', fmt(info.farm || 0, 0) + ' 千亩'],
      ['保费规模（2024公开数据）', premTxt],
      ['保费同比增速（2024）', (typeof info.growth === 'number')
        ? (info.growth > 0 ? '+' : '') + info.growth + '%'
        : '未获取'],
      ['综合成本率（模拟测算）', (info.cor || 0) + '%'],
      ['主导作物', info.crop || '—'],
      ['综合风险指数（模拟测算）', (info.risk || 3).toFixed(1)],
      ['主要灾种', info.haz || '—']
    ];
    if (d) rows.push(['当前灾情', d.name + ' · ' + d.level + '预警']);
    // 数据来源逐省标注（用户要求"规模信息必须准确有依据"）
    var srcHtml = info.src
      ? '<div class="note" style="margin-top:10px;padding:8px 10px;border-left:2px solid var(--brand);background:rgba(255,255,255,.03)">' +
        '<b>保费数据来源</b><br>' + info.src + '</div>'
      : '<div class="note" style="margin-top:10px;padding:8px 10px;border-left:2px solid #64748b;background:rgba(255,255,255,.03)">' +
        '<b>保费数据来源</b><br>该省 2024 年农险保费收入<b>尚未取得省级公开口径</b>，此处不显示数值，' +
        '以免以估算值误导判断。待补充官方数据后自动显示。</div>';
    window.__APP__.detail(p.n, '省级遥感概况 · 保费为公开数据／其余为模拟测算',
      rows.map(function (r) { return '<div class="kv"><span>' + r[0] + '</span><b>' + r[1] + '</b></div>'; }).join('') +
      srcHtml +
      '<div class="note" style="margin-top:10px"><b>下钻说明</b>：' + p.n +
      ((N._cfList && N._cfList.length)
        ? '本省已由<b>乡镇边界聚合出 ' + N._cfList.length + ' 个县区</b>，可直接点县区进入乡镇级遥感影像。'
        : '本省暂无市级边界数据，将由乡镇边界聚合出县区后下钻。') +
      '</div>' +
      '<div class="note warn" style="margin-top:8px"><b>数据口径</b>：业务指标为模拟测算演示数据，不代表阳光财险真实经营数据。</div>');
  }

  /* 拾取落空时的反馈 —— 绝不静默吞掉用户的点击。
     实测问题：全国视图下海南、台湾两省的 bbox 中心被"南海诸岛"示意面
     （181x273，比两省都大）盖住，内蒙古狭长形体的 bbox 中心落在框外，
     真实鼠标点这 4 个省一点反应都没有。改为：
       ① 明确说明"该区域无下级边界数据"
       ② 给出两条替代路径：放大后重试 / 用右上角「点选」按名称直接下钻
       ③ 仍然展示该省概况，至少让这次点击有产出。*/
  /* 拾取落空 → 就近吸附到最近的可下级要素。
     做法：按当前层级筛出候选面，采样每个面的顶点与中点，
     取屏幕距离最小且在 70px 内的那个。
     ⚠️ 只用 bbox 中心做距离是不对的 —— 凹形行政区（内蒙古、海南）
        的 bbox 中心是空白，中心点不代表该面的位置。*/
  function nearestPick(p) {
    var host = document.querySelector('#nat-map');
    if (!host) return null;
    var wantKind = N.level === 'country' ? 'prov'
      : N.level === 'province' ? 'city'
        : N.level === 'city' ? 'county'
          : N.level === 'county' ? 'town' : null;
    if (!wantKind) return null;
    var list = document.querySelectorAll('#nat-map [data-pick][data-kind="' + wantKind + '"]');
    if (!list.length) return null;
    var cx = (p && p.cx != null) ? p.cx : null, cy = (p && p.cy != null) ? p.cy : null;
    if (cx == null) return null;
    var best = null, bestD = 70;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var b = el.getBoundingClientRect();
      var cand = [[b.x + b.width / 2, b.y + b.height / 2]];
      /* 再补几个沿边取样点，提高命中凹形面的概率 */
      cand.push([b.x + b.width * 0.25, b.y + b.height * 0.3]);
      cand.push([b.x + b.width * 0.75, b.y + b.height * 0.7]);
      cand.push([b.x + b.width * 0.5, b.y + b.height * 0.15]);
      cand.push([b.x + b.width * 0.5, b.y + b.height * 0.85]);
      for (var k = 0; k < cand.length; k++) {
        var d = Math.hypot(cand[k][0] - cx, cand[k][1] - cy);
        if (d < bestD) { bestD = d; best = el; }
      }
    }
    if (!best) return null;
    var out = { id: best.dataset.id, kind: best.dataset.kind };
    if (best.dataset.ti != null) out.ti = Number(best.dataset.ti);
    if (best.dataset.vi != null) out.vi = Number(best.dataset.vi);
    if (best.dataset.vk) out.vk = best.dataset.vk;
    return out;
  }

  function pickNoop(p) {
    if (!p) return;
    var name = null, pv = null;
    if (p.kind === 'prov' && p.id) {
      pv = GP.provinces.filter(function (x) { return String(x.c) === String(p.id); })[0];
      name = pv && pv.n;
    } else if (p.id) {
      var c = KB[String(p.id)];
      name = c && c.n;
    }
    /* 点在空白处、就近吸附也没找到任何面：给最直接的指引 */
    if (!p.kind) {
      var lv = N.level === 'country' ? '省' : N.level === 'province' ? '市'
        : N.level === 'city' ? '县' : N.level === 'county' ? '乡镇' : '区域';
      window.__APP__.detail('此处没有可下钻的区域',
        '点击落点提示 · 当前层级：' + lv + '级',
        '<div class="note warn">你点的位置在' + lv + '级边界之外（' + lv +
        '级边界之间存在空隙，或该面被相邻大面覆盖）。</div>' +
        '<div class="dt-sub" style="margin-top:10px">可以这样继续</div>' +
        '<div class="note" style="padding:8px 10px">① 用鼠标<b>滚轮放大</b>后，在色块上重新点击。</div>' +
        '<div class="note" style="padding:8px 10px">② 点地图右上角的 <b>⌖ 点选</b> 按钮，' +
        '按名称直接下钻，无需在地图上找位置。</div>');
      return;
    }
    if (!name) name = '该区域';
    /* 若只是"已在这一级"（重复点当前层），那属于正常行为：
       上面已经把该省的详情给出来了，这里不再打扰。*/
    if (pv && String(N.curProvince) === String(p.id) && N.level === 'province') {
      showProvinceInfo(pv);
      return;
    }
    var scopeTxt = p.kind === 'prov' ? '省级' : p.kind === 'city' ? '市级' :
      p.kind === 'county' ? '县级' : p.kind === 'town' ? '乡镇级' : '该级';
    window.__APP__.detail(name, scopeTxt + '下钻 · 未进入下一级',
      '<div class="note warn"><b>' + name + '</b> 暂无可下钻的' + scopeTxt + '边界数据。</div>' +
      '<div class="dt-sub" style="margin-top:10px">可以这样继续</div>' +
      '<div class="note" style="padding:8px 10px">① 用鼠标<b>滚轮放大</b>到该区域后重新点击（当前视野下它被' +
      '更大的示意面或相邻面覆盖，中心点不在它身上）。</div>' +
      '<div class="note" style="padding:8px 10px">② 点地图右上角的 <b>⌖ 点选</b> 按钮，' +
      '按名称直接进入，无需在地图上找位置。</div>' +
      (pv ? '<div class="note" style="padding:8px 10px">③ 点左侧<b>省域排名</b>里的 ' + name +
        '，也可直接下钻。</div>' : ''));
    if (pv) showProvinceInfo(pv);
  }

  function showCityInfo(c, pcode) {
    var pv = GP.provinces.filter(function (p) { return p.c == pcode; })[0];
    var v = NAT.topicValue(N.activeLayer, c.c);
    var L = NAT.LAYERS[N.activeLayer];
    var d = NAT.disasterField(pcode);
    var ct = G.labelAnchor(abs(c));
    var html =
      '<div class="kv"><span>城市</span><b>' + c.n + '</b></div>' +
      '<div class="kv"><span>所属省份</span><b>' + (pv ? pv.n : pcode) + '</b></div>' +
      '<div class="kv"><span>行政区划代码</span><b>' + c.c + '</b></div>' +
      '<div class="kv"><span>中心经纬度</span><b>' + G.yToLat(ct[1]).toFixed(3) + '°N, ' + G.xToLng(ct[0]).toFixed(3) + '°E</b></div>' +
      '<div class="dt-sub">' + (L ? L.name : '遥感专题') + '</div>' +
      '<div class="kv"><span>专题值</span><b>' + (v * 100).toFixed(0) + ' / 100</b></div>' +
      '<div class="bar"><i style="width:' + (v * 100).toFixed(0) + '%;background:' + ramp(layerStops(N.activeLayer), v) + '"></i></div>' +
      (L ? '<div class="note" style="margin-top:9px"><b>指标说明</b>：' + L.desc + '<br><b>数据来源</b>：' + L.source + '</div>' : '') +
      (d ? '<div class="note warn" style="margin-top:8px"><b>当前灾情</b>：' + d.name + ' ' + d.level + '预警，影响范围含本省</div>' : '') +
      '<div class="note warn" style="margin-top:8px"><b>演示数据</b>：专题值为按区域代码生成的稳定模拟值，用于演示图层渲染，不代表实际遥感监测结果。</div>';
    window.__APP__.detail(c.n + ' · 遥感专题', (pv ? pv.n : '') + ' · 模拟测算', html);
  }

  /* ---------- 面板 ---------- */
  function buildLayerPanel() {
    var keys = Object.keys(NAT.LAYERS);
    var TAG = { ndvi: 'tag-green', drought: 'tag-orange', flood: 'tag-blue', hail: 'tag-purple',
      biomass: 'tag-green', gdd: 'tag-yellow', soilMoisture: 'tag-teal', lst: 'tag-red' };
    // 遥感观测类专题（栅格影像）放一组；业务分级类（矢量色块）另置一组，避免混淆口径
    /* 图层面板：五组，每项独立开关、可叠加、可全关。
       ⚠️ 原来是"单选列表"——点一个专题就把其余全取消（classList.remove('on')），
       用户没法同时看 NDVI 和灾情，也没法"全关只剩底图"。
       现在改为复选语义：
         遥感专题  栅格影像，多选叠加，按 LAYERS 顺序渲染
         业务专题  矢量色块，多选叠加
         基础底图  卫星影像 / 纯矢量
         行政边界 省市区县乡界线
         地名标注  各行政区名称
       主专题（activeLayer）= 勾选中的第一个遥感专题，供图例与详情用。*/
    /* 遥感专题条目：**左侧专题配色块 + 名称 + 下方小字说明**
       （2026-10-15 按用户要求改版）
       ⚠️ 原来只有一个文字标签（推荐/遥感），
          八个专题看上去一模一样，用户完全分不出差别。
       现在每项左侧加一条该专题的**真实色带**（取 legend 中段色），
       与图上的专题颜色一一对应 —— 认色即可选，不用读文字。
       小字说明也从 desc（整段技术描述）压缩为一句业务用途。*/
    var rsItems = keys.map(function (k) {
      var L = NAT.LAYERS[k];
      var on = !!N.rasterSet[k];
      /* 该专题的代表色：取色带中段（视觉上最有代表性的一档） */
      var swatch = '';
      if (L.legend && L.legend.length) {
        var mid = L.legend[Math.floor(L.legend.length / 2)];
        var c1 = mid.c, c2 = (L.legend[Math.min(L.legend.length - 1,
                         Math.floor(L.legend.length / 2) + 1)] || mid).c;
        swatch = '<i class="laychip" style="background:linear-gradient(135deg,' + c1 + ' 0%,' + c1 + ' 50%,' + c2 + ' 100%)"></i>';
      }
      /* ★准确性提升 2026-12-14：卡片上直接标注真实数据源与空间分辨率/适用尺度，
         让用户一眼知道这份数据的精度边界（不用翻 README）。 */
      var src = window.NasaReal && window.NasaReal.SOURCES && window.NasaReal.SOURCES[k];
      var acc = '';
      if (src) {
        acc = '<div class="layacc">✓ ' + (src.provider || 'NASA') + ' · ' +
              (src.resolution || '分辨率待核') + ' · ' +
              (src.level || '') + '</div>';
      }
      return '<div class="layrow' + (on ? ' on' : '') + '" data-lay="' + k + '" data-kind="raster" role="checkbox" aria-checked="' + on + '" tabindex="0">' +
        '<i class="laybox"></i>' + swatch +
        '<div class="laytx"><div class="laynm">' + L.name + '</div>' +
        '<div class="layds ell">' + shortDesc(L) + '</div>' + acc + '</div>' +
        '</div>';
    }).join('');
    var bizItems =
      '<div class="layrow' + (N.bizSet.cover ? ' on' : '') + '" data-lay="cover" data-kind="biz" role="checkbox" aria-checked="' + !!N.bizSet.cover + '" tabindex="0">' +
      '<i class="laybox"></i><div class="laytx"><div class="laynm">承保热力分布</div>' +
      '<div class="layds">按保费规模分级渲染（矢量）</div></div>' +
      '<span class="tag tag-yellow">业务</span></div>' +
      '<div class="layrow' + (N.bizSet.disaster ? ' on' : '') + '" data-lay="disaster" data-kind="biz" role="checkbox" aria-checked="' + !!N.bizSet.disaster + '" tabindex="0">' +
      '<i class="laybox"></i><div class="laytx"><div class="laynm">灾情分布场</div>' +
      '<div class="layds">在监预警影响范围（矢量）</div></div>' +
      '<span class="tag tag-red">业务</span></div>';
    var geoItems =
      '<div class="layrow' + (N.showBase ? ' on' : '') + '" data-lay="base" role="checkbox" aria-checked="' + !!N.showBase + '" tabindex="0">' +
      '<i class="laybox"></i><div class="laytx"><div class="laynm">卫星影像底图</div>' +
      '<div class="layds">Esri World Imagery 真实影像</div></div><span class="tag tag-blue">底图</span></div>' +
      '<div class="layrow' + (N.showEdge ? ' on' : '') + '" data-lay="edge" role="checkbox" aria-checked="' + !!N.showEdge + '" tabindex="0">' +
      '<i class="laybox"></i><div class="laytx"><div class="laynm">行政边界</div>' +
      '<div class="layds">省 / 市 / 县 / 乡镇界线</div></div><span class="tag tag-grey">矢量</span></div>' +
      '<div class="layrow' + (N.showLabel ? ' on' : '') + '" data-lay="label" role="checkbox" aria-checked="' + !!N.showLabel + '" tabindex="0">' +
      '<i class="laybox"></i><div class="laytx"><div class="laynm">地名标注</div>' +
      '<div class="layds">各行政区名称与引线避让</div></div><span class="tag tag-grey">矢量</span></div>';

    $('#nat-layers').innerHTML =
      '<div class="lay-bar">' +
      '<button class="laybtn" data-act="solo" title="只保留这一层">仅此层</button>' +
      '<button class="laybtn" data-act="all" title="全部遥感专题叠加">全选遥感</button>' +
      '<button class="laybtn" data-act="none" title="关闭全部专题，只留底图">清空专题</button>' +
      '<span class="laycnt" id="lay-cnt"></span></div>' +
      '<div class="lay-group">遥感观测专题 · 可多选叠加</div>' + rsItems +
      '<div class="lay-group">业务分级专题 · 可多选叠加</div>' + bizItems +
      '<div class="lay-group">底图与地理要素</div>' + geoItems;

    bindLayerPanel();
    updateLayerCount();
  }

  /* 专题一句话说明（用于图层列表的小字）
     取 desc 第一句、去掉公式符号，压到 30 字以内 —— 
     侧栏空间有限，写全了会挤成两三行，反而更难读。 */
  function shortDesc(L) {
    if (!L) return '';
    if (L.brief) return L.brief;
    var d = (L.desc || '').split(/[。；;]/)[0] || L.desc || '';
    d = d.replace(/\([^)]*[ρ=+\-][^)]*\)/g, '').replace(/\s+/g, ' ').trim();
    return d.length > 28 ? d.slice(0, 28) + '…' : d;
  }

  /* 勾选数量提示：让用户随时知道"现在叠了几层" */
  function updateLayerCount() {
    var el = $('#lay-cnt'); if (!el) return;
    var n = Object.keys(N.rasterSet).filter(function (k) { return N.rasterSet[k]; }).length +
            Object.keys(N.bizSet).filter(function (k) { return N.bizSet[k]; }).length;
    el.textContent = n ? ('已叠加 ' + n + ' 个专题') : '未叠加专题';
    el.classList.toggle('zero', n === 0);
    updateLayerHUD();
  }

  /* ★图层系统升级 2026-12-14：更新地图左上角「当前图层构成」说明条。
     把底图/边界/地名/各专题如实列出，每项带色点，根治"图层没分清"。 */
  function updateLayerHUD() {
    var el = $('#nat-layer-hud'); if (!el) return;
    var chips = [];
    if (N.showBase) chips.push('<span class="lh-chip lh-base"><i style="background:#5b9bd5;color:#5b9bd5"></i>卫星影像底图</span>');
    if (N.showEdge) chips.push('<span class="lh-chip"><i style="background:#cbd5e1;color:#cbd5e1"></i>行政边界</span>');
    if (N.showLabel) chips.push('<span class="lh-chip"><i style="background:#fff;color:#fff"></i>地名标注</span>');
    var rsOn = Object.keys(NAT.LAYERS).filter(function (k) { return N.rasterSet[k]; });
    rsOn.forEach(function (k) {
      var L = NAT.LAYERS[k], c = (L.legend && L.legend[0] && L.legend[0].c) || '#52c41a';
      chips.push('<span class="lh-chip"><i style="background:' + c + ';color:' + c + '"></i>' + L.name + '</span>');
    });
    if (N.bizSet.cover) chips.push('<span class="lh-chip"><i style="background:#f59e0b;color:#f59e0b"></i>承保热力</span>');
    if (N.bizSet.disaster) chips.push('<span class="lh-chip"><i style="background:#f87171;color:#f87171"></i>灾情分布</span>');
    if (!rsOn.length && !N.bizSet.cover && !N.bizSet.disaster)
      chips.push('<span class="lh-chip lh-none">未叠加专题 · 纯净底图视图</span>');
    el.innerHTML = chips.join('');
  }

  /* 集合为空时把所有栅格 canvas 彻底隐藏。
     ⚠️ 必须在 redrawCurrent【之后】调用，且不能放在 updateLayerCount 里 ——
       updateLayerCount 先跑、redrawCurrent 后跑，而 redrawCurrent → renderRaster
       会把主专题再打开一次（实测全选8层后点"清空专题"，
       canvas#0 仍是 display:block、alpha=140，专题"复活"了）。
     用独立函数、在重绘完成后再扫一遍，顺序才对。*/
  function hideAllRaster() {
    if (!RS || !RS.layers) return;
    var any = Object.keys(N.rasterSet).some(function (k) { return N.rasterSet[k]; });
    if (any || !N.rasterOn) return;
    Object.keys(RS.layers).forEach(function (k) {
      RS.setVisible(k, false);
      var c = RS.layers[k] && RS.layers[k].canvas;
      if (c) c.style.display = 'none';
    });
  }

  /* 轻量 toast 提示（不依赖任何 UI 框架） */
  var _toastTimer = null;
  function natToast(msg, ms) {
    ms = ms || 3200;
    var box = document.getElementById('nat-toast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'nat-toast';
      box.style.cssText = 'position:fixed;left:50%;bottom:42px;transform:translateX(-50%);' +
        'max-width:78%;z-index:99999;background:rgba(17,24,39,.92);color:#fff;' +
        'padding:11px 18px;border-radius:10px;font-size:13.5px;line-height:1.5;' +
        'box-shadow:0 6px 24px rgba(0,0,0,.28);opacity:0;transition:opacity .25s,transform .25s;' +
        'pointer-events:none;text-align:center;font-family:inherit;';
      document.body.appendChild(box);
    }
    box.textContent = msg;
    requestAnimationFrame(function () {
      box.style.opacity = '1';
      box.style.transform = 'translateX(-50%) translateY(0)';
    });
    if (_toastTimer) clearTimeout(_toastTimer);
    _toastTimer = setTimeout(function () {
      box.style.opacity = '0';
      box.style.transform = 'translateX(-50%) translateY(8px)';
    }, ms);
  }

  /* 主开关 rasterOn 必须与 rasterSet 集合保持一致：集合非空即开，全空即关。
     ⚠️ 之前漏了这一步 —— toggleLayer 只改集合、不动 rasterOn，
     在 rasterOn 默认 false 时点了专题行也只是"勾上"却不渲染（按钮像失效）。
     统一用本函数同步，避免散落各处手动维护。 */
  function syncRasterOn() {
    N.rasterOn = Object.keys(N.rasterSet).some(function (k) { return N.rasterSet[k]; });
  }

  /* 切换某个专题的显示，并把主专题指向"勾选中的第一个" */
  function toggleLayer(el) {
    var kind = el.dataset.kind, lay = el.dataset.lay;
    var set = kind === 'biz' ? N.bizSet : N.rasterSet;
    var next = !set[lay];
    set[lay] = next;
    el.classList.toggle('on', next);
    el.setAttribute('aria-checked', String(next));
    if (kind !== 'biz') syncRasterOn();
    // 在省级/全国层级勾选遥感专题：此时不渲染栅格，给出明确引导，避免"按钮失效"错觉
    if (kind !== 'biz' && next && !rasterAllowed()) {
      natToast('「' + ((NAT.LAYERS[lay] || {}).name || '遥感专题') +
        '」需在 市 / 县 / 乡 层级查看 —— 请下钻到具体行政区后再叠加专题影像');
    }
    // 遥感专题：主专题跟随「第一个勾选项」，保证图例/详情与画面一致
    if (kind !== 'biz') {
      var first = Object.keys(NAT.LAYERS).filter(function (k) { return N.rasterSet[k]; })[0];
      if (first && !N.rasterSet[N.activeLayer]) N.activeLayer = first;
    }
    // 勾掉了主专题但还有别的 → 主专题让位；一个都没勾 → 保留记忆值供图例回显
    if (kind !== 'biz') {
      var cur = Object.keys(NAT.LAYERS).filter(function (k) { return N.rasterSet[k]; })[0];
      if (cur) N.activeLayer = cur;
    }
    updateLayerCount();
    buildLegend();
    if (window.__APP__ && window.__APP__.closeDetail) window.__APP__.closeDetail();
    redrawCurrent();
  }

  function bindLayerPanel() {
    var box = $('#nat-layers');
    $$('#nat-layers .layrow').forEach(function (el) {
      el.addEventListener('click', function () {
        var lay = el.dataset.lay;
        if (lay === 'base') { N.showBase = !N.showBase; applyBaseVisibility(); updateLayerHUD(); return; }
        if (lay === 'edge') { N.showEdge = !N.showEdge; el.classList.toggle('on', N.showEdge);
          el.setAttribute('aria-checked', String(N.showEdge)); redrawCurrent(); updateLayerHUD(); return; }
        if (lay === 'label') {
          N.showLabel = !N.showLabel;
          el.classList.toggle('on', N.showLabel);
          el.setAttribute('aria-checked', String(N.showLabel));
          /* ⚠️ 实测 bug：关掉"地名标注"后状态确实翻转了
             （layrow 的 on 去掉、N.showLabel=false），
             但地图上 32 个省名一个都没消失 —— 关掉是"假动作"。
             原因：renderCountry 等绘制函数里的 clearLayer('lab') 排在
             画标签之前，重画时又按 N.showLabel 补画了标签；
             而 redrawCurrent 在部分层级下不会重建 lab 层，
             上一帧的标签元素就原地留了下来。
             正解：关标注时先把 lab 层与描边层克隆标签一起清掉，
             交给下一次重画决定要不要再画。*/
          if (!N.showLabel) {
            if (MI) { try { DM.clearLayer(MI, 'lab'); } catch (e) { } }
            if (RS && MI && MI.host) { try { RS.clearOverlayLabels(MI.host); } catch (e2) { } }
          }
          redrawCurrent();
          updateLayerHUD();
          return;
        }
        toggleLayer(el);
      });
      el.addEventListener('keydown', function (e) {
        if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); el.click(); }
      });
    });
    $$('#nat-layers .laybtn').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        var act = b.dataset.act;
        if (act === 'none') {
          N.rasterSet = {}; N.bizSet = {};
        } else if (act === 'all') {
          N.rasterSet = {}; Object.keys(NAT.LAYERS).forEach(function (k) { N.rasterSet[k] = true; });
          N.activeLayer = 'ndvi';
        } else if (act === 'solo') {
          var on = el_currentLayerKey();
          if (on) { N.rasterSet = {}; N.bizSet = {}; N.rasterSet[on] = true; N.activeLayer = on; }
        }
        syncRasterOn();
        syncLayerPanelUI();
        updateLayerCount();
        buildLegend();
        if (window.__APP__ && window.__APP__.closeDetail) window.__APP__.closeDetail();
        redrawCurrent();
        hideAllRaster();     // 同上：清空后必须再扫一遍
      });
    });
  }
  /* 当前"主专题"对应的图层行（用于"仅此层"） */
  function el_currentLayerKey() {
    var el = $('#nat-layers .layrow[data-kind="raster"][data-lay="' + N.activeLayer + '"]');
    return el && el.classList.contains('on') ? N.activeLayer
      : (Object.keys(NAT.LAYERS).filter(function (k) { return N.rasterSet[k]; })[0] || null);
  }
  /* 状态变了但 DOM 也要跟着变（"全选/清空"是批量操作） */
  function syncLayerPanelUI() {
    $$('#nat-layers .layrow').forEach(function (el) {
      var lay = el.dataset.lay, on;
      if (el.dataset.kind === 'biz') on = !!N.bizSet[lay];
      else if (lay === 'base') on = !!N.showBase;
      else if (lay === 'edge') on = !!N.showEdge;
      else if (lay === 'label') on = !!N.showLabel;
      else on = !!N.rasterSet[lay];
      el.classList.toggle('on', on);
      el.setAttribute('aria-checked', String(on));
    });
  }

  /* 底图显隐：关掉影像时只留纯色矢量底 */
  function applyBaseVisibility() {
    var el = $('#nat-layers .layrow[data-lay="base"]');
    if (el) { el.classList.toggle('on', N.showBase); el.setAttribute('aria-checked', String(N.showBase)); }
    if (MI && MI.esri) { try { MI.esri.host.style.display = N.showBase ? '' : 'none'; } catch (e) { } }
    if (MI && MI.tmapHost) MI.tmapHost.style.display = N.showBase ? '' : 'none';
    redrawCurrent();
  }

  /* 栅格影像模式：给容器加 has-raster，让 SVG 层背景透明
     —— 否则 z-index 更高的 SVG 层不透明底色会把栅格整片盖住 */
  function applyRasterMode() {
    var host = $('#nat-map');
    if (!host) return;
    /* 有专题才进栅格模式。
       ⚠️ 判断必须看【勾选集合】而不是 activeLayer：
       用户把全部专题取消后 activeLayer 仍保留记忆值，
       若仍按它判断，容器会保持 has-raster（SVG 背景被清成透明），
       画面变成"没有底图也没有专题"的空白。*/
    var any = Object.keys(N.rasterSet).some(function (k) { return N.rasterSet[k]; });
    /* ⚠️ 必须同时满足三个条件（2026-10-15 修正）：
       ① 开关打开  ② 至少勾了一个专题  ③ 当前层级允许栅格
       此前漏了 ③ —— 全国/省级也挂上了 has-raster，
       而 has-raster 会清掉 SVG 层与 #nat-map 的不透明底色，
       结果全国视图没有专题色块、底图也一起没了（画面发灰/空白）。 */
    var on = N.rasterOn && any && rasterAllowed();
    host.classList.toggle('has-raster', on);
    if (MI && MI.host) MI.host.classList.toggle('has-raster', on);
  }

  // 按当前层级重绘
  function redrawCurrent() {
    /* 图例必须随专题/层级一起重画（PPT 第2/4/5页）。
       ⚠️ 此前只在 paintCrumb() 里调，但 redrawCurrent 的多数分支
       （如 renderCountry）并不经过 paintCrumb ——
       实测切到 TVDI 后图例仍显示 NDVI 的内容（items=9 而非 5）。*/
    try { buildLegend(); } catch (e) { }
    var pv0 = GP.provinces.filter(function (x) { return String(x.c) === String(N.curProvince); })[0];
    var list0 = N.cityCache[N.curProvince] || [];
    if ((N.level === 'town' || N.level === 'village') && N.curCounty != null && N.curTown != null) {
      var kn0 = countyName(N.curCounty);
      var k0 = KB[String(N.curCounty)] || { n: kn0, c: String(N.curCounty) };
      var co0 = list0.filter(function (x) {
        return String(N.curCounty).slice(0, 4) === String(x.c).slice(0, 4);
      })[0];
      if (kn0) {
        if (N.level === 'village' && N.curVillage != null) {
          renderVillage(pv0, co0, k0, N.curTown, N.curVillage,
            N.curVillageKey || (String(N.curCounty) + '-' + N.curTown), N.curCounty);
        } else {
          renderTown(pv0, co0, k0, N.curTown, N.curCounty);
        }
        return;
      }
    }
    if (N.level === 'county' && N.curCounty) {
      var pv = pv0;
      var cityObj = list0.filter(function (x) {
        return String(N.curCounty).slice(0, 4) === String(x.c).slice(0, 4);
      })[0];
      if (countyName(N.curCounty)) { renderCounty(pv, cityObj, N.curCounty); return; }
    }
    if (N.level === 'city' && N.curCity) {
      var c2 = list0.filter(function (x) { return String(x.c) === String(N.curCity); })[0];
      if (pv0 && c2) { renderCity(pv0, c2); return; }
    }
    if (N.level === 'province' && N.curProvince) { renderProvince(N.curProvince); return; }
    renderCountry();
  }

  function buildLegend() {
    var k = N.activeLayer;
    var box = $('#nat-legend');
    if (!box) return;

    /* ★图层系统升级 2026-12-14：图例顶部「当前视图构成」说明，
       把专题色阶与底图/边界分开表述，避免把专题色误读成风险色。 */
    var rsN = Object.keys(NAT.LAYERS).filter(function (x) { return N.rasterSet[x]; }).length;
    var bizN = (N.bizSet.cover ? 1 : 0) + (N.bizSet.disaster ? 1 : 0);
    var viewNote = '<div class="lg-view-note">' +
      '<div class="lvn-t">当前视图构成</div>' +
      '<div class="lvn-r"><span class="lvn-k">底图</span><span>' + (N.showBase ? '卫星影像（Esri）' : '纯色矢量') + '</span></div>' +
      '<div class="lvn-r"><span class="lvn-k">行政边界</span><span>' + (N.showEdge ? '省/市/县界线' : '已隐藏') + '</span></div>' +
      '<div class="lvn-r"><span class="lvn-k">专题叠加</span><span>' +
        (rsN || bizN ? ('遥感 ' + rsN + ' 层 · 业务 ' + bizN + ' 层') : '无 · 纯净底图') + '</span></div></div>';
    if (!rsN && !bizN && k !== 'cover' && k !== 'disaster') {
      box.innerHTML = viewNote +
        '<div class="note" style="margin-top:9px">当前为<b>纯净底图视图</b>：只显示卫星影像与行政边界，未叠加专题色块。<br>在「遥感专题图层」勾选项目后，此处显示对应色阶图例。</div>';
      return;
    }

    /* ════════════════════════════════════════════════════════════
       图例面板增强（2026-10-15，按《3S平台完善》PPT 第2/4/5/6/7页落地）
       ------------------------------------------------------------
       PPT 原文要求：
         ·「增加黄绿渐变色带和数值图例」
         ·「每个专题明确"颜色代表什么"，跨日期比较时保持相同色标范围」
         ·「标注具体数值区间」
         ·「水体、不透水面等单独标识（这些位置通常无 NDVI 数据）」
         ·「标注单位、有效范围和计算口径」
         ·「采用与指标含义对应的专题表达」
       原实现只输出纯色块列表：看不到色带连续性、没有单位、
       没写数值区间含义、没有无数据符号，也没有色标锁定说明。
       ════════════════════════════════════════════════════════════ */

    /* ---- ① 灾种模式：保持原有圆点图例 ---- */
    if (k === 'disaster') {
      box.innerHTML = viewNote + NAT.DISASTERS.map(function (d) {
        var cls = { '红色': 'tag-red', '橙色': 'tag-orange', '黄色': 'tag-yellow', '蓝色': 'tag-blue' }[d.level];
        return '<div class="lg-item"><i class="lg-sw" style="background:rgba(248,113,113,.5);border-radius:50%"></i>' +
          '<b class="lg-v">' + d.name + '</b>' +
          '<em class="lg-d"><span class="' + cls + '">' + d.level + '</span></em></div>';
      }).join('');
      return;
    }

    /* ---- ② 业务分级模式（cover）：保费规模 ---- */
    if (k === 'cover') {
      var ps = Object.keys(NAT.PROV)
        .map(function (c) { return NAT.PROV[c].prem; })
        .filter(function (v) { return typeof v === 'number' && v > 0; });
      if (!ps.length) { box.innerHTML = viewNote + '<div class="lg-empty">暂无可溯源的保费规模数据</div>'; return; }
      var lo = Math.min.apply(null, ps), hi = Math.max.apply(null, ps);
      box.innerHTML = viewNote +
        '<div class="lg-head"><b>保费规模</b><span class="lg-unit">单位：亿元</span></div>' +
        '<div class="lg-ramp"><div class="lg-bar" style="background:linear-gradient(90deg,#1e3a5f,#3b82f6,#fbbf24,#f87171)"></div>' +
        '<div class="lg-ax"><span>低 ' + lo.toFixed(1) + ' 亿</span><span>高 ' + hi.toFixed(1) + ' 亿</span></div></div>' +
        '<div class="lg-note"><b>口径</b>：2024 年省级农险保费收入，共 ' + ps.length +
        ' 个已核实省份；仅用于识别业务集中区，未核实省份不着色。</div>';
      return;
    }

    /* ---- ③ 遥感专题：PPT 要求的完整图例 ---- */
    var L = NAT.LAYERS[k];
    if (!L) { box.innerHTML = viewNote + '<div class="lg-empty">当前为矢量分级模式，暂无专题图例</div>'; return; }
    var NR = window.NasaReal;
    var S = NR && NR.SOURCES[k];
    var html = '';

    /* 专题名 + 单位（PPT：标注单位） */
    html += '<div class="lg-head"><b>' + L.name + '</b>' +
            '<span class="lg-unit">' + (L.unit ? '单位：' + L.unit : '无量纲') + '</span></div>';

    /* 色带条（PPT 第2页：黄绿渐变，而非离散色块列表） */
    var lg = L.legend || [];
    if (lg.length > 1) {
      var parts = lg.map(function (g, i) {
        return g.c + ' ' + (i / (lg.length - 1) * 100).toFixed(0) + '%';
      });
      var ends = (k === 'tvdi') ? ['0（湿）', '1（干）'] : [lg[0].t, lg[lg.length - 1].t];
      html += '<div class="lg-ramp"><div class="lg-bar" style="background:linear-gradient(90deg,' +
              parts.join(',') + ')"></div>' +
              '<div class="lg-ax"><span>' + ends[0] + '</span><span>' + ends[1] + '</span></div></div>';
    }

    /* 逐档：数值区间 + 业务含义（PPT 第4页：标注具体数值区间） */
    html += '<div class="lg-items">';
    lg.forEach(function (g) {
      html += '<div class="lg-item"><i class="lg-sw" style="background:' + g.c + '"></i>' +
              '<b class="lg-v">' + g.t + '</b>' +
              (g.d ? '<em class="lg-d">' + g.d + '</em>' : '') + '</div>';
    });
    html += '</div>';

    /* 无数据 / 水体 / 云 单独标识（PPT 第2页明确要求） */
    if (L.legendExtra && L.legendExtra.length) {
      html += '<div class="lg-sec">无数据区</div><div class="lg-items">';
      L.legendExtra.forEach(function (g) {
        html += '<div class="lg-item"><i class="lg-sw" style="background:' + g.c + '"></i>' +
                '<b class="lg-v">' + g.t + '</b><em class="lg-d">' + g.d + '</em></div>';
      });
      html += '</div>';
    }

    /* 计算口径（PPT 第6页附录要求：公式与口径要写清） */
    if (L.desc) html += '<div class="lg-note"><b>计算口径</b>：' + L.desc + '</div>';

    /* 数据来源 + 分辨率（PPT 第7页） */
    if (S) {
      html += '<div class="lg-note"><b>数据来源</b>：' + S.provider +
              '<br><b>分辨率</b>：' + S.resolution + '　<b>更新</b>：' + S.cadence + '</div>';
    } else if (L.source) {
      html += '<div class="lg-note"><b>数据来源</b>：' + L.source + '</div>';
    }

    /* 使用提示（低值含义、需本地验证等） */
    if (L.note) html += '<div class="lg-note warn"><b>使用提示</b>：' + L.note + '</div>';
    if (S && S.level) html += '<div class="lg-note warn"><b>使用边界</b>：' + S.level + '</div>';

    /* 色标锁定（PPT 第4/5页核心：跨日期比较时保持相同色标范围） */
    if (L.range) {
      html += '<div class="lg-note lock"><b>色标已锁定</b>：固定 ' +
              (L.unit ? L.unit + ' ' : '') + L.range[0] + ' ~ ' + L.range[1] +
              '；切换日期时色标不变，数值才可直接跨期对比</div>';
    }
    box.innerHTML = viewNote + html;
  }

  function buildProvinceRank() {
    // 仅列出有真实保费数据的省；未核实的不参与排名（宁缺毋滥）
    var arr = GP.provinces.map(function (p) {
      return { n: p.n, c: p.c, info: NAT.provInfo(p.c) || { prem: null, risk: 3, cor: 0 } };
    }).filter(function (x) { return typeof x.info.prem === 'number' && x.info.prem > 0; });

    if (!arr.length) {
      $('#nat-rank').innerHTML = '<div class="note">暂无可溯源的保费规模数据</div>';
      $('#nat-rank-tabs').innerHTML = '';
      return;
    }

    var tabs = [['prem', '保费规模'], ['growth', '保费增速'], ['cor', '综合成本率'], ['risk', '风险指数']];
    $('#nat-rank-tabs').innerHTML = tabs.map(function (t, i) {
      return '<span class="rk-tab' + (i === 0 ? ' on' : '') + '" data-k="' + t[0] + '">' + t[1] + '</span>';
    }).join('');

    function paint(k) {
      // 增速可能为负：排序与条长均按绝对值处理（增长与萎缩都值得关注）
      var isG = (k === 'growth');
      var pool = isG ? GP.provinces.map(function (p) {
        var inf = NAT.provInfo(p.c);
        return (inf && typeof inf.growth === 'number')
          ? { n: p.n, c: p.c, info: inf } : null;
      }).filter(Boolean) : arr;
      if (!pool.length) {
        $('#nat-rank').innerHTML = '<div class="note">暂无该指标数据</div>';
        return;
      }
      var s = pool.slice().sort(function (a, b) {
        return Math.abs(b.info[k]) - Math.abs(a.info[k]);
      }).slice(0, 12);
      var mxa = s.reduce(function (m, x) { return Math.max(m, Math.abs(x.info[k])); }, 1);
      $('#nat-rank').innerHTML = s.map(function (x) {
        var w = (Math.abs(x.info[k]) / mxa * 100).toFixed(0);
        var col, v;
        if (k === 'growth') {
          col = x.info.growth >= 0
            ? 'linear-gradient(90deg,#34d399,#22c55e)'
            : 'linear-gradient(90deg,#f87171,#ef4444)';
          v = (x.info.growth > 0 ? '+' : '') + x.info.growth + '%';
        } else if (k === 'cor') {
          col = x.info.cor >= 85 ? '#f87171' : x.info.cor >= 80 ? '#fb923c' : '#34d399';
          v = x.info.cor + '%';
        } else if (k === 'risk') {
          col = riskColor(x.info.risk);
          v = x.info.risk.toFixed(1);
        } else {
          col = 'linear-gradient(90deg,#3b82f6,#22d3ee)';
          v = x.info.prem.toFixed(1) + '亿';
        }
        // 数据溯源：保费/增速为公开数据（悬停看来源）；COR/风险指数为模拟测算
        var tip = '';
        if (k === 'prem') {
          tip = ' title="' + (x.info.src || '省级公开口径未获取，暂不参与排名').replace(/"/g, '&quot;') + '"';
        } else if (k === 'growth') {
          tip = ' title="' + (NAT.GROWTH_SRC || '2024年各地区农业保险保费同比增速').replace(/"/g, '&quot;') + '"';
        }
        var mark = (k === 'cor' || k === 'risk')
          ? '<span style="font-size:9px;opacity:.6;margin-left:4px">模拟测算</span>' : '';
        return '<div class="hbar hbar-click" data-code="' + x.c + '"' + tip + '>' +
          '<div class="hbar-n">' + x.n + '</div>' +
          '<div class="hbar-t"><i style="width:' + w + '%;background:' + col + '"></i></div>' +
          '<div class="hbar-v">' + v + mark + '</div></div>';
      }).join('');
      // 各 tab 的口径说明（区分公开数据与模拟测算）
      if (k === 'prem') {
        $('#nat-rank').innerHTML += '<div class="note" style="font-size:10px;margin-top:8px;line-height:1.6">' +
          '数据口径：<b>2024年省级农业保险保费收入</b>，取自各省财政厅/农业农村厅/统计公报/金融监管局公开披露；' +
          '悬停条目可查看该省具体来源。仅列已核实省份，' + arr.length + ' 个省。</div>';
      } else if (k === 'growth') {
        $('#nat-rank').innerHTML += '<div class="note" style="font-size:10px;margin-top:8px;line-height:1.6">' +
          '数据口径：<b>2024年各地区农业保险保费同比增速</b>（行业研报整理，覆盖31 地区）。' +
          '<b>绿色为增长、红色为负增长</b>——负增长省份市场收缩，需重点关注。' +
          '注：增速为相对值，与下方「保费规模」（绝对值）口径不同，不可直接相加比较。</div>';
      }
      /* 省域排名条：下钻 + 同时给出该省详情。
         ⚠️ 原来只调 pickProvince（下钻），详情浮层不打开、标题还留着
            上一次的残留文字。用户点完只看到地图变了，
            不知道这个省的保费/增速/成本率究竟是多少 —— 排名条本身是"查数"的入口，
            却只能下钻、查不到数。现改为下钻与详情同时给出。*/
      $$('#nat-rank .hbar').forEach(function (el) {
        el.addEventListener('click', function () {
          pickProvince(el.dataset.code);
          var p = GP.provinces.filter(function (x) { return String(x.c) === String(el.dataset.code); })[0];
          if (p) setTimeout(function () { showProvinceInfo(p); }, 260);
        });
      });
    }
    paint('prem');
    $$('#nat-rank-tabs .rk-tab').forEach(function (t) {
      t.addEventListener('click', function () {
        $$('#nat-rank-tabs .rk-tab').forEach(function (x) { x.classList.remove('on'); });
        t.classList.add('on'); paint(t.dataset.k);
      });
    });
  }

  function buildStats() {
    var s = NAT.provSummary();
    var cityN = CITY_IDX.reduce(function (a, g) { return a + g.c; }, 0);
    $('#nat-kpi').innerHTML =
      kcard('纳入省级', String(GP.provinces.length), '个', '全覆盖', '#3b82f6') +
      kcard('市级下钻', String(cityN), '个', CITY_IDX.length + ' 个农业大省', '#34d399') +
      kcard('耕地面积', wan(s.farm), '万亩', '模拟测算', '#ffd35a') +
      kcard('平均成本率', s.cor.toFixed(1), '%', '健康线<85%', s.cor < 85 ? '#34d399' : '#fb923c');
  }
  function kcard(l, v, u, d, c) {
    return '<div class="kpi" style="--c:' + c + '"><div class="kpi-l">' + l + '</div>' +
      '<div class="kpi-v">' + v + '<small>' + u + '</small></div><div class="kpi-d">' + d + '</div></div>';
  }

  function buildDisasterList() {
    $('#nat-disasters').innerHTML = NAT.DISASTERS.map(function (d, i) {
      var cls = { '红色': 'tag-red', '橙色': 'tag-orange', '黄色': 'tag-yellow', '蓝色': 'tag-blue' }[d.level];
      return '<div class="row row-click" data-didx="' + i + '"><div class="row-h"><div class="row-t">' + d.name + '</div>' +
        '<span class="tag ' + cls + '">' + d.level + '</span></div>' +
        '<div class="row-m"><span>' + d.region + '</span></div>' +
        '<div class="row-m"><span>农户 <b>' + fmt(d.farmers, 0) + '</b></span>' +
        '<span>涉及 <b>' + wan(d.mu) + '万亩</b></span><span>损失 <b>' + d.loss + '亿</b></span></div></div>';
    }).join('');
    /* ⚠️ 原来这 6 行完全没有绑定任何事件（审计：6 项全死链）。
       用户看到"全国在监灾情"这一栏，以为能点进去看详情、或者点一下能
       定位到灾区 —— 结果毫无反应。这是"各项功能无法使用"最直观的来源。
       现在：点开给出灾情详情，并提供"定位到该灾情省份"的下钻入口。*/
    $$('#nat-disasters .row').forEach(function (el) {
      el.addEventListener('click', function () {
        $$('#nat-disasters .row').forEach(function (r) { r.classList.toggle('on', r === el); });
        disasterDetail(Number(el.dataset.didx));
      });
    });
  }

  /* 在监灾情详情：交代灾情本身 + 与农险工作的关联 + 一键下钻定位 */
  function disasterDetail(i) {
    var d = (NAT.DISASTERS || [])[i];
    if (!d) return;
    /* ⚠️ 这里原来拿 d.region 去字符串匹配省名（"江淮·长江中下游".indexOf("江苏")），
       而 region 是【地理区域描述】、不含任何省名 → 永远匹配不到 → 
       "定位到该省"按钮从不出现（实测 6 条灾情全部无按钮）。
       数据里本来就有精确的 provinces 省码数组，直接用它，
       既是准确口径，也不需要任何名称映射表。*/
    var codes = Array.isArray(d.provinces) ? d.provinces : [];
    var hits = [];
    (GP.provinces || []).forEach(function (p) {
      if (codes.indexOf(Number(p.c)) >= 0 || codes.indexOf(String(p.c)) >= 0) hits.push(p);
    });
    /* 去重（源数据 provinces 数组里有重复项，如 W02 的 410000 出现两次）*/
    var seen = {}, uniq = [];
    hits.forEach(function (p) { if (!seen[p.c]) { seen[p.c] = 1; uniq.push(p); } });
    hits = uniq;
    var html =
      '<div class="kv"><span>灾情</span><b>' + d.name + '</b></div>' +
      '<div class="kv"><span>预警等级</span><b>' + d.level + '</b></div>' +
      '<div class="kv"><span>影响区域</span><b>' + d.region + '</b></div>' +
      '<div class="kv"><span>涉及省份</span><b>' +
        (hits.length ? hits.map(function (p) { return p.n; }).join('、') : '—') +
        '（' + hits.length + ' 个）</b></div>' +
      '<div class="kv"><span>受灾农户</span><b>' + fmt(d.farmers, 0) + ' 户</b></div>' +
      '<div class="kv"><span>涉及面积</span><b>' + wan(d.mu) + ' 万亩</b></div>' +
      '<div class="kv"><span>预估损失</span><b>' + d.loss + ' 亿元</b></div>' +
      '<div class="dt-sub">农险端应做的工作</div>' +
      '<div class="note"><b>① 报案响应</b>：核实承保范围内受灾面积与农户数，建立灾情台账<br>' +
      '<b>② 查勘排班</b>：按损失量级与承保密度安排查勘力量，优先重灾区<br>' +
      '<b>③ 遥感支撑</b>：调取灾区当期影像做初筛，圈定疑似受灾图斑<br>' +
      '<b>④ 理赔时效</b>：预启动赔付流程，重大灾情开通绿色通道</div>' +
      /* 一条灾情通常影响多个省（源数据 provinces 最多 6 个），
         所以给【全部受影响省份】的入口，而不是只给一个。*/
      (hits.length
        ? '<div class="dt-sub">定位到受影响省份</div>' +
          '<div class="nat-dis-go" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px">' +
          hits.map(function (p) {
            /* 用简称而非全称：全称会出现"新疆维吾尔自治区""内蒙古自治区"
               这类冗长文字，按钮里挤成一排很难看（shortName 已在
               全国省名标注中统一使用，这里保持一致）。*/
            return '<button class="uw-btn" type="button" data-dis-code="' + p.c + '">' +
              shortName(p.n) + ' ›</button>';
          }).join('') + '</div>'
        : '') +
      '<div class="note warn" style="margin-top:8px"><b>数据说明</b>：灾情为平台在监模拟数据，' +
      '用于说明预警—查勘—理赔的衔接流程，不代表真实灾情。</div>';
    /* ⚠️ 必须走 window.__APP__.detail：详情弹层是 app.js 的 IIFE 私有函数，
       national-view 与它不同作用域，直接调 detail() 会抛
       "detail is not defined"（实测 6 处报错，正是这里）。
       同文件内其他 show*Info 也是这么调的，保持一致。*/
    window.__APP__.detail(d.name, '全国在监灾情 · ' + d.level + '预警', html);
    $$('#detail [data-dis-code]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        if (window.__APP__ && window.__APP__.closeDetail) window.__APP__.closeDetail();
        try { pickProvince(btn.dataset.disCode); } catch (e) { }
      });
    });
  }
  function setEngine(ok, text) {
    var e = $('#nat-engine'); if (!e) return;
    e.textContent = text; e.className = ok ? 'engine-ok' : 'engine-warn';
  }

  /* 统一设置地图标题。
     CSS 里 .nat-title 用了 text-overflow:ellipsis（窄窗口下标题过长会被省略，
     否则会把 HUD 撑出容器、被裁掉左侧 —— 用户截图就是这个现象），
     所以必须同步写 title 属性，让完整名称可悬停查看。*/
  function setTitle(t) {
    var e = $('#nat-title'); if (!e) return;
    e.textContent = t; e.title = t;
  }

  /* ---------- 下钻加载指示 ----------
     ⚠️ 用户报障「一直在加载 / 点不到乡镇」。实测数据链路其实很快
       （省→市→县→乡镇 每级 0.3s 就绪，5 级全通），真正的观感问题是：
       下钻期间地图上没有任何变化提示，只有标题里一句「加载中…」，
       用户无法区分"正在加载"与"卡死了"，于是反复点击、以为点不动。
       这里加一个显式的加载指示（半透明遮罩 + 进度条），
       并在超过 1.2s 才出现（快到看不见，不闪烁），2.5s 后给出
       「仍在加载，可点此重试」的可操作提示，而不是干等。*/
  function loadingOn(label) {
    var el = $('#nat-loading'); if (!el) return;
    var tx = $('#nat-loading-t'); if (tx) tx.textContent = label || '正在加载下级边界…';
    el.classList.add('on');
    if (loadTimer) clearTimeout(loadTimer);
    if (loadSlow) clearTimeout(loadSlow);
    if (loadWatch) clearInterval(loadWatch);
    // 0.25s 内完成则不显示，避免每次下钻都闪一下
    loadTimer = setTimeout(function () { el.classList.add('show'); }, 250);
    loadSlow = setTimeout(function () { el.classList.add('slow'); }, 2500);
    /* 兜底自动收起：下钻的出口分散在 6 个 draw 系列函数里（各有 return），
       逐个插 loadingOff() 极易漏一处，漏了就是"一直转圈"——
       正是用户报的"一直在加载"。改为轮询检测画面是否真的到位。

       ⚠️ 三轮实测踩到的判据坑，全部记在这里：
         ① 不能用「面数 > 1」：乡镇级视图只有 1 个面（点它就是进村），
            用 > 1 会永远等不到、指示器卡死（实测残留 'nat-loading on'）。
         ② 不能用「N.level 变了」：直辖市（北京）省→市 时 level 由
            province 变 city，看似成立；但省→省（renderCountry 重画）
            level 不变，面已换 → 会误判为"还在加载"。
         ③ 也不能只依赖 paintCrumb() 里的 loadingOff()：直辖市进市时
            paintCrumb 先执行、面后绘制，此刻仍有旧面残留 → 判据成立、
            提前收起，随后新面画完又被新的 loadingOn 打开 → 最终 on 残留。
       正解：以【可拾取面集合】发生变化为唯一判据 —— 只要面的
       id+kind 组合与进入加载态时不同，就说明数据已到位。
       再加 9 秒硬上限，任何情况下都不会无限转圈。*/
    var snap0 = faceSig();
    loadWatch = setInterval(function () {
      var n = document.querySelectorAll('#nat-map path.gs-area[data-pick]').length;
      if (n >= 1 && faceSig() !== snap0) loadingOff();
    }, 120);
    /* 兜底上限：任何情况下 9 秒必须收起，绝不允许"一直转圈" */
    loadHard = setTimeout(function () { loadingOff(); }, 9000);
  }
  /* 当前画面上可拾取面的指纹（kind:id 排序后拼接）。
     面集合一变 = 视图内容真的换了，比看 level/scope 文案可靠得多。*/
  function faceSig() {
    var out = [];
    var ps = document.querySelectorAll('#nat-map path.gs-area[data-pick]');
    for (var i = 0; i < ps.length; i++) {
      var d = ps[i].dataset || {};
      out.push((d.kind || '') + ':' + (d.id || ''));
    }
    out.sort();
    return out.join(',');
  }
  function loadingOff() {
    var el = $('#nat-loading'); if (!el) return;
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
    if (loadSlow) { clearTimeout(loadSlow); loadSlow = null; }
    if (loadWatch) { clearInterval(loadWatch); loadWatch = null; }
    if (loadHard) { clearTimeout(loadHard); loadHard = null; }
    el.classList.remove('on', 'show', 'slow');
  }

  window.__NAT_VIEW__ = {
    init: init, render: function () { DM.resize(MI); }, state: N,
    renderCountry: renderCountry, renderProvince: renderProvince,
    renderCity: renderCity, renderCounty: renderCounty,
    pickProvince: pickProvince, pickCity: pickCity, pickCounty: pickCounty,
    /* 乡镇级入口此前没有导出，导致外部（核验脚本、外部集成）
       只能停在县级、无法验证第 5 级下钻是否真的可用。
       一并导出 renderTown 与 pickVillage，供全链路核验使用。*/
    pickTown: pickTown, pickVillage: pickVillage,
    renderTown: renderTown, renderVillage: renderVillage,
    showProvinceInfo: showProvinceInfo,
    /* 补齐各级详情与真实S2 相关函数导出。
       此前只导出省级详情，导致县级/乡镇级详情无法被自动化核验
       （本轮想核验"县级真实反演详情"时才发现）。 */
    showCountyInfo: showCountyInfo,
    showTownInfo: showTownInfo,
    showVillageInfo: showVillageInfo,
    s2Of: s2Of,
    s2Caliber: s2Caliber,
    redraw: redrawCurrent
  };
})();