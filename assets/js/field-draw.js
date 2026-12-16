/* ============================================================
   地块圈画与面积量测工具 · 3S平台
   ------------------------------------------------------------
   能力：选县 → 在地图上点击圈画地块 → 真实算面积 → 人工确定作物 → 保存/导出
   面积算法：球面多边形（经纬度 shoelace + 纬度余弦修正），非屏幕像素估算。
   作物属性：由使用者确定（人工标注），不冒充AI识别——无标注样本无法真识别。
   数据：localStorage 持久化，可导出 GeoJSON。
   ============================================================ */
(function () {
  'use strict';
  var SVGNS = 'http://www.w3.org/2000/svg';
  var KEY = 'sf3s_fields_v1';
  var CROPS = ['玉米','水稻','小麦','甘蔗','茶叶','咖啡','橡胶','蔬菜','水果','其他'];
  var state = { active: false, pts: [], fields: [], curName: '' };

  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }

  /* 屏幕坐标 → 经纬度（用地图实例的真实变换） */
  function screenToLL(sx, sy) {
    var MI = window.__NAT_VIEW__ && window.__NAT_VIEW__.MI;
    if (!MI || !MI.svg || !MI.svg.toWorld) return null;
    var host = $('#nat-map'); if (!host) return null;
    var r = host.getBoundingClientRect();
    var px = sx - r.left, py = sy - r.top;
    var w = MI.svg.toWorld(px, py);
    var G = window.G;
    if (!G) return null;
    return [G.xToLng(w.x), G.yToLat(w.y)];
  }

  /* 球面多边形面积（平方米）—— 经纬度 shoelace，按平均纬度修正 */
  function areaM2(lls) {
    if (lls.length < 3) return 0;
    var R = 6371008.8, rad = Math.PI / 180;
    var s = 0;
    for (var i = 0, j = lls.length - 1; i < lls.length; j = i++) {
      var x1 = lls[j][0] * rad, y1 = lls[j][1] * rad;
      var x2 = lls[i][0] * rad, y2 = lls[i][1] * rad;
      s += (x2 - x1) * (2 + Math.sin(y1) + Math.sin(y2));
    }
    return Math.abs(s * R * R / 2);
  }
  function fmtArea(m2) {
    var mu = m2 / 666.6667;          // 亩
    if (mu < 1000) return mu.toFixed(1) + ' 亩 (' + (m2 / 10000).toFixed(2) + ' 公顷)';
    return (mu / 10000).toFixed(3) + ' 万亩 (' + (m2 / 1e6).toFixed(2) + ' km²)';
  }
  function llCenter(lls) {
    var la = 0, lo = 0;
    lls.forEach(function (p) { lo += p[0]; la += p[1]; });
    return [lo / lls.length, la / lls.length];
  }

  /* 当前行政区名（从HUD标题取） */
  function curRegion() {
    var t = $('#nat-title');
    return t ? t.textContent.split('·')[0].trim() : '未知区域';
  }

  /* ===== 阳光资质体系：1422经营资质 + 271政策性资格（来自08库台账,基准2026-08-14） =====
     按 adcode 查询某县是否在阳光资质清单里，返回资格标签与归属机构。
     找不到 adcode 时，尝试按当前县名/市名匹配。 */
  var _qualIdx = null;
  function qualIndex() {
    if (_qualIdx) return _qualIdx;
    _qualIdx = { byCode: {}, byName: {} };
    var Q = window.__QUAL__;
    if (!Q) return _qualIdx;
    (Q.qual || []).forEach(function (r) {
      var e = _qualIdx.byCode[String(r.c)] || { qual: false, pol: [], name: r.n, p: r.p, ct: r.ct, org: [] };
      e.qual = true; e.name = r.n; e.p = r.p; e.ct = r.ct;
      e.org.push([r.o, r.z, r.b].filter(Boolean).join(' / '));
      _qualIdx.byCode[String(r.c)] = e;
      _qualIdx.byName[r.n] = String(r.c);
    });
    (Q.pol || []).forEach(function (r) {
      var c = String(r.c);
      var e = _qualIdx.byCode[c] || { qual: false, pol: [], name: r.n, p: '', ct: '', org: [] };
      e.pol.push(r.t || '政策性'); e.name = e.name || r.n;
      if (r.k) e.polDetail = (e.polDetail || '') + r.k + '；';
      _qualIdx.byCode[c] = e;
    });
    return _qualIdx;
  }
  function qualOf(code, name) {
    var idx = qualIndex();
    var c = String(code || '');
    if (!idx.byCode[c] && name) c = idx.byName[name] || '';
    var e = idx.byCode[c];
    if (!e) return { has: false, code: c, label: '非阳光资质清单内' };
    var tags = [];
    if (e.qual) tags.push('经营资质');
    if (e.pol.length) tags.push('政策性资格(' + e.pol.join('+') + ')');
    return { has: true, code: c, qual: !!e.qual, pol: e.pol, tags: tags.join(' / '),
      name: e.name, p: e.p, ct: e.ct, org: e.org.slice(0, 2), polDetail: e.polDetail || '' };
  }
  /* 当前地图所在县/市的 adcode（从标题或 state 推断） */
  function curAdcode() {
    var N = window.__NAT__;
    if (!N) return { code: '', name: '' };
    // 优先用最深层的已选行政区，不依赖 level（异步渲染可能滞后改变 level）
    if (N.curCounty) return { code: String(N.curCounty), name: countyNameFromTitle() };
    if (N.curCity) return { code: String(N.curCity), name: countyNameFromTitle() };
    if (N.curProvince) return { code: String(N.curProvince), name: countyNameFromTitle() };
    return { code: '', name: countyNameFromTitle() };
  }
  function countyNameFromTitle() {
    var t = $('#nat-title');
    return t ? t.textContent.split('·')[0].trim() : '';
  }

  function load() {
    try { state.fields = JSON.parse(localStorage.getItem(KEY) || '[]'); }
    catch (e) { state.fields = []; }
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state.fields)); } catch (e) {}
  }

  /* 在SVG上画一个多边形（屏幕坐标） */
  function drawTemp(ptsLL) {
    var D = window.__NAT_VIEW__ && window.__NAT_VIEW__.MI;
    var svg = D && D.svg && (D.svg.svg || (D.svg.host && D.svg.host.querySelector('.gs-svg')));
    if (!svg) return;
    var old = document.getElementById('fd-temp'); if (old) old.remove();
    if (!ptsLL.length) return;
    var MI = window.__NAT_VIEW__.MI, G = window.G;
    var host = $('#nat-map'), r = host.getBoundingClientRect();
    var screen = ptsLL.map(function (ll) {
      var wx = G.lngToX(ll[0]), wy = G.mercY(ll[1]);
      // 世界坐标 → 屏幕像素
      return MI.svg.toPx ? MI.svg.toPx(wx, wy) : { x: wx * MI.scale + MI.tx, y: MI.ty - wy * MI.scale };
    });
    var d = screen.map(function (p, i) { return (i ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1); }).join(' ');
    if (screen.length > 2) d += ' Z';
    var path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('id', 'fd-temp');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'rgba(255,180,40,.28)');
    path.setAttribute('stroke', '#ffd166');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-dasharray', '6,3');
    path.setAttribute('pointer-events', 'none');
    svg.appendChild(path);
    // 顶点
    screen.forEach(function (p, i) {
      var c = document.createElementNS(SVGNS, 'circle');
      c.setAttribute('cx', p.x); c.setAttribute('cy', p.y); c.setAttribute('r', '4');
      c.setAttribute('fill', '#fff'); c.setAttribute('stroke', '#e8a33d'); c.setAttribute('stroke-width', '2');
      c.setAttribute('pointer-events', 'none'); c.setAttribute('class', 'fd-vtx');
      svg.appendChild(c);
    });
  }
  function clearTemp() {
    var D = window.__NAT_VIEW__ && window.__NAT_VIEW__.MI;
    var svg = D && D.svg && (D.svg.svg || (D.svg.host && D.svg.host.querySelector('.gs-svg')));
    if (!svg) return;
    document.querySelectorAll('#fd-temp,.fd-vtx').forEach(function (e) { e.remove(); });
  }

  /* 画已保存的地块（视图变化时重画） */
  function renderSaved() {
    var D = window.__NAT_VIEW__ && window.__NAT_VIEW__.MI;
    var svg = D && D.svg && (D.svg.svg || (D.svg.host && D.svg.host.querySelector('.gs-svg')));
    if (!svg) return;
    document.querySelectorAll('.fd-saved').forEach(function (e) { e.remove(); });
    var MI = window.__NAT_VIEW__.MI, G = window.G;
    state.fields.forEach(function (f, idx) {
      var screen = f.lls.map(function (ll) {
        var wx = G.lngToX(ll[0]), wy = G.mercY(ll[1]);
        return MI.svg.toPx ? MI.svg.toPx(wx, wy) : { x: wx * MI.scale + MI.tx, y: MI.ty - wy * MI.scale };
      });
      var d = screen.map(function (p, i) { return (i ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1); }).join(' ') + ' Z';
      var path = document.createElementNS(SVGNS, 'path');
      path.setAttribute('class', 'fd-saved');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'rgba(81,207,102,.20)');
      path.setAttribute('stroke', '#52d679');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('pointer-events', 'stroke');
      path.setAttribute('data-idx', idx);
      path.addEventListener('click', function (e) { e.stopPropagation(); showField(idx); });
      svg.appendChild(path);
    });
  }

  /* 打开圈画模式 */
  function toggleDraw() {
    state.active = !state.active;
    var btn = $('#fd-toggle');
    if (btn) btn.classList.toggle('on', state.active);
    var fin = $('#fd-finish');
    if (fin) fin.style.display = state.active ? 'inline-block' : 'none';
    var lst = $('#fd-list');
    var map = $('#nat-map');
    if (map) map.classList.toggle('fd-drawing', state.active);
    if (state.active) { state.pts = []; clearTemp(); if (lst) lst.style.display = 'none'; setHint('点击地图逐点圈画地块，双击或点「完成」闭合'); }
    else { clearTemp(); setHint(''); if (lst) lst.style.display = ''; }
  }

  function setHint(txt) {
    var h = $('#fd-hint'); if (!h) return;
    h.textContent = txt; h.style.display = txt ? 'block' : 'none';
  }

  /* 点击地图：加点 */
  function onMapClick(e) {
    if (!state.active) return;
    // 忽略控件上的点击
    if (e.target.closest('.gs-ctl,.nat-hud,.fd-panel,.nat-raster-toggle,.fd-toggle,.fd-finish,.fd-listbtn,.fd-findbtn')) return;
    // ★关键：圈画模式下阻止点击穿透到地图下钻（否则点着点着就从县跳回省了）
    e.stopPropagation(); e.preventDefault();
    var ll = screenToLL(e.clientX, e.clientY);
    if (!ll) return;
    state.pts.push(ll);
    drawTemp(state.pts);
    setHint('已取 ' + state.pts.length + ' 点 · 面积 ' + fmtArea(areaM2(state.pts)) + ' · 双击或点「完成」');
  }

  /* 完成圈画 → 弹出作物选择 */
  function finishDraw() {
    if (state.pts.length < 3) { setHint('至少需要3个点才能构成地块'); return; }
    var m2 = areaM2(state.pts), ll = llCenter(state.pts);
    var opts = CROPS.map(function (c) { return '<option value="' + c + '">' + c + '</option>'; }).join('');
    var ac = curAdcode(), q = qualOf(ac.code, ac.name);
    var qualHtml = q.has
      ? '<span class="fd-qual-yes">✓ ' + q.tags + '</span>'
      : '<span class="fd-qual-no">非阳光资质清单内</span>';
    var html = '<div class="fd-mask"><div class="fd-panel">' +
      '<h3>地块信息</h3>' +
      '<div class="fd-row"><span>所在区域</span><b>' + curRegion() + '</b></div>' +
      '<div class="fd-row"><span>阳光资质</span><b>' + qualHtml + '</b></div>' +
      '<div class="fd-row"><span>量测面积</span><b class="fd-area">' + fmtArea(m2) + '</b></div>' +
      '<div class="fd-row"><span>中心坐标</span><b>' + ll[1].toFixed(5) + '°N, ' + ll[0].toFixed(5) + '°E</b></div>' +
      '<div class="fd-row"><label>作物类型（人工确定）</label>' +
      '<select id="fd-crop">' + opts + '</select></div>' +
      '<div class="fd-row"><label>地块名称</label><input id="fd-name" value="地块 ' + (state.fields.length + 1) + '" maxlength="20"></div>' +
      '<div class="fd-btns"><button id="fd-save">保存地块</button><button id="fd-cancel">取消</button></div>' +
      '</div></div>';
    var wrap = document.createElement('div'); wrap.id = 'fd-dialog'; wrap.innerHTML = html;
    document.body.appendChild(wrap);
    $('#fd-save').onclick = function () {
      var ac = curAdcode();
      var q = qualOf(ac.code, ac.name);
      state.fields.push({
        id: Date.now(), name: $('#fd-name').value || '地块', crop: $('#fd-crop').value,
        region: curRegion(), adcode: ac.code, area_m2: m2, lls: state.pts.slice(),
        qual: q.has ? q.tags : '非阳光资质清单内', qualOrg: q.org || [],
        time: new Date().toISOString()
      });
      save(); renderSaved(); closeDialog(); state.active = false;
      var btn = $('#fd-toggle'); if (btn) btn.classList.remove('on');
      var map = $('#nat-map'); if (map) map.classList.remove('fd-drawing');
      clearTemp(); setHint(''); openList();
    };
    $('#fd-cancel').onclick = closeDialog;
  }
  function closeDialog() { var d = $('#fd-dialog'); if (d) d.remove(); }

  /* ===== 资质县区快速定位：搜索县名/adcode → 直接跳到该县 ===== */
  function openFinder() {
    var old = $('#fd-finder'); if (old) { old.remove(); return; }
    if (!window.__QUAL__) {
      // 资质数据是懒加载的（qual视图首次打开才注入），这里主动加载
      if (window.__QUAL_LOADING__) {
        var t = setInterval(function () {
          if (window.__QUAL__) { clearInterval(t); openFinder(); }
        }, 150);
        setTimeout(function () { clearInterval(t); }, 8000);
        return;
      }
      window.__QUAL_LOADING__ = true;
      var s = document.createElement('script');
      s.src = 'assets/data/sunshine-qualification.js';
      s.onload = function () { openFinder(); };
      s.onerror = function () { window.__QUAL_LOADING__ = false; alert('资质数据加载失败，请刷新重试'); };
      document.head.appendChild(s);
      return;
    }
    _qualIdx = null;  // 数据可能刚加载，重建索引
    var el = document.createElement('div');
    el.id = 'fd-finder'; el.className = 'fd-finder';
    el.innerHTML = '<div class="fd-finder-h">阳光资质县区定位 <span>1422经营资质 / 271政策性</span>' +
      '<button id="fd-finder-close">✕</button></div>' +
      '<input id="fd-finder-q" placeholder="输入县名 / 市名 / 6位adcode，如：思茅 或 530802" autocomplete="off">' +
      '<div class="fd-finder-tip" id="fd-finder-tip">输字即搜 · 点击结果直接跳转到该县地图</div>' +
      '<div class="fd-finder-results" id="fd-finder-results"></div>';
    document.body.appendChild(el);
    $('#fd-finder-close').onclick = function () { el.remove(); };
    var inp = $('#fd-finder-q');
    inp.addEventListener('input', function () { renderFinderResults(inp.value.trim()); });
    renderFinderResults('');
    setTimeout(function () { inp.focus(); }, 100);
  }
  function renderFinderResults(q) {
    var box = $('#fd-finder-results'); if (!box) return;
    var Q = window.__QUAL__; if (!Q) return;
    var polSet = {}; (Q.pol || []).forEach(function (p) { polSet[String(p.c)] = p.t || '政策性'; });
    var all = Q.qual || [];
    var list = all.filter(function (r) {
      if (!q) return false;
      q = q.toLowerCase();
      return String(r.c).indexOf(q) >= 0 || (r.n || '').toLowerCase().indexOf(q) >= 0 ||
             (r.ct || '').toLowerCase().indexOf(q) >= 0 || (r.p || '').toLowerCase().indexOf(q) >= 0;
    }).slice(0, 40);
    if (!q) {
      box.innerHTML = '<div class="fd-finder-empty">常用：输入“思茅”“墨江”“潍坊”或直接输入6位县码</div>';
      return;
    }
    if (!list.length) { box.innerHTML = '<div class="fd-finder-empty">未找到匹配县区</div>'; return; }
    box.innerHTML = list.map(function (r) {
      var pol = polSet[String(r.c)];
      return '<div class="fd-finder-row" data-code="' + r.c + '">' +
        '<b>' + r.n + '</b><span>' + r.p + ' · ' + r.ct + ' · ' + r.c + '</span>' +
        (pol ? '<em>政策性' + pol + '</em>' : '<em class="q">经营资质</em>') + '</div>';
    }).join('');
    $$('.fd-finder-row', box).forEach(function (row) {
      row.onclick = function () { jumpToCounty(row.getAttribute('data-code')); };
    });
  }
  /* 跨省跨市跳到指定县：省→市→县，每步等渲染 */
  function jumpToCounty(code) {
    code = String(code);
    var V = window.__NAT_VIEW__, N = window.__NAT__;
    if (!V || !N) return;
    var pcode = code.slice(0, 2) + '0000';
    var ccode = code.slice(0, 4) + '00';
    var finder = $('#fd-finder'); if (finder) finder.remove();
    setHint('正在定位 ' + code + ' …');
    /* 逐级下钻：每级给足时间让异步 geo 数据加载与渲染完成。
       实测 2.2s/级可靠；失败时重试一次整条链路。 */
    function drill(attempt) {
      try { V.pickProvince(pcode); } catch (e) {}
      setTimeout(function () {
        try { V.pickCity(ccode); } catch (e) {}
        setTimeout(function () {
          try { V.pickCounty(code); } catch (e) {}
          setTimeout(function () {
            if (String(N.curCounty) === code) {
              var q = qualOf(code);
              setHint('✓ 已定位 ' + (q.name || code) + (q.has ? ' · ' + q.tags : ''));
              setTimeout(function () { setHint(''); }, 4500);
            } else if (attempt < 1) {
              drill(attempt + 1);
            } else {
              setHint('定位失败：' + code + ' 的市/县边界数据加载超时，请手动下钻到该县');
              setTimeout(function () { setHint(''); }, 6000);
            }
          }, 1800);
        }, 2400);
      }, 2400);
    }
    drill(0);
  }

  /* 地块列表 */
  function openList() {
    var old = $('#fd-list'); if (old) old.remove();
    if (!state.fields.length) return;
    var rows = state.fields.map(function (f, i) {
      var qc = f.qual || '';
      var qcls = qc.indexOf('政策性') >= 0 ? 'q-pol' : (qc.indexOf('经营资质') >= 0 ? 'q-qual' : 'q-none');
      return '<tr data-i="' + i + '"><td>' + f.name + '</td><td>' + f.crop + '</td>' +
             '<td>' + fmtArea(f.area_m2) + '</td><td>' + f.region + '</td>' +
             '<td><span class="fd-qtag ' + qcls + '">' + (qc || '-') + '</span></td>' +
             '<td><button class="fd-analyze" data-i="' + i + '" title="分析该地块22-26年真实NDVI长势">📈长势</button>' +
             '<button class="fd-del" data-i="' + i + '">删</button></td></tr>';
    }).join('');
    var el = document.createElement('div'); el.id = 'fd-list'; el.className = 'fd-list';
    el.innerHTML = '<div class="fd-list-h">已圈地块 <span>' + state.fields.length + '</span> ' +
      '<button id="fd-export">导出GeoJSON</button><button id="fd-close">收起</button></div>' +
      '<table><thead><tr><th>名称</th><th>作物</th><th>面积</th><th>区域</th><th>阳光资质</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>';
    document.body.appendChild(el);
    $('#fd-close').onclick = function () { el.remove(); };
    $('#fd-export').onclick = exportGeoJSON;
    $$('.fd-del', el).forEach(function (b) {
      b.onclick = function () { state.fields.splice(+b.dataset.i, 1); save(); renderSaved(); el.remove(); openList(); };
    });
    $$('.fd-analyze', el).forEach(function (b) {
      b.onclick = function () { analyzeField(+b.dataset.i); };
    });
  }
  function showField(i) { openList(); }

  /* ===== 真实NDVI长势时序分析：浏览器直连NASA GIBS ===== */
  async function analyzeField(i) {
    var f = state.fields[i]; if (!f) return;
    var T = window.__NDVI_TIMELINE__;
    if (!T) { alert('长势分析模块未加载，请刷新页面'); return; }
    var old = $('#fd-analysis'); if (old) old.remove();
    var el = document.createElement('div'); el.id = 'fd-analysis'; el.className = 'fd-analysis';
    el.innerHTML = '<div class="fd-an-h">📈 ' + f.name + ' · 真实NDVI长势时序' +
      '<button id="fd-an-close">✕</button></div>' +
      '<div class="fd-an-meta">作物：' + f.crop + ' · 面积：' + fmtArea(f.area_m2) +
      ' · 区域：' + f.region + '</div>' +
      '<div id="fd-an-prog" class="fd-an-prog">正在连接 NASA GIBS 拉取真实观测…<div class="fd-an-bar"><i id="fd-an-bar-i"></i></div></div>' +
      '<div id="fd-an-chart" class="fd-an-chart"></div>' +
      '<div id="fd-an-metrics" class="fd-an-metrics"></div>' +
      '<div class="fd-an-note">数据来源：NASA GIBS MODIS_Terra_L3_NDVI_16Day（官方142级色标精确反解）。' +
      '像元250m，反映地块所在区域植被绿度时序，用于长势/物候/年际对比，非逐株作物识别。</div>';
    document.body.appendChild(el);
    $('#fd-an-close').onclick = function () { el.remove(); };
    var prog = $('#fd-an-prog');
    try {
      var series = await T.analyze(f.lls, function (d, t, label) {
        prog.firstChild.textContent = '拉取真实观测 ' + d + '/' + t + ' · ' + label;
        var bar = $('#fd-an-bar-i'); if (bar) bar.style.width = Math.round(d / t * 100) + '%';
      });
      prog.style.display = 'none';
      drawNdviChart($('#fd-an-chart'), series);
      var met = T.metrics(series);
      showMetrics($('#fd-an-metrics'), met);
    } catch (e) {
      prog.textContent = '分析失败：' + e.message;
    }
  }
  function drawNdviChart(host, series) {
    var W = 620, H = 280, pad = 40;
    var canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    canvas.style.width = '100%'; canvas.style.maxWidth = W + 'px';
    host.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    var colors = ['#7a8fa6','#5b9bd5','#52d679','#ffd166','#f87171'];
    var years = series.map(function (s) { return s.year; });
    // 找全局min/max
    var lo = 0, hi = 1;
    series.forEach(function (s) { s.points.forEach(function (p) {
      if (typeof p.mean === 'number') { lo = Math.min(lo, p.mean); hi = Math.max(hi, p.mean); }
    }); });
    function X(i) { return pad + i * (W - 2 * pad) / (series[0].points.length - 1); }
    function Y(v) { return H - pad - (v - lo) / (hi - lo || 1) * (H - 2 * pad); }
    // 网格
    ctx.strokeStyle = 'rgba(140,170,205,.18)'; ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var yy = pad + g * (H - 2 * pad) / 4;
      ctx.beginPath(); ctx.moveTo(pad, yy); ctx.lineTo(W - pad, yy); ctx.stroke();
      ctx.fillStyle = '#8fa9c8'; ctx.font = '10px sans-serif';
      ctx.fillText((hi - g * (hi - lo) / 4).toFixed(2), 4, yy + 3);
    }
    // 每年一条曲线
    series.forEach(function (s, si) {
      ctx.strokeStyle = colors[si % colors.length]; ctx.lineWidth = si === series.length - 1 ? 2.5 : 1.5;
      ctx.beginPath(); var started = false;
      s.points.forEach(function (p, pi) {
        if (typeof p.mean !== 'number') { started = false; return; }
        if (!started) { ctx.moveTo(X(pi), Y(p.mean)); started = true; }
        else ctx.lineTo(X(pi), Y(p.mean));
      });
      ctx.stroke();
    });
    // X轴标签(期次)
    ctx.fillStyle = '#8fa9c8'; ctx.font = '10px sans-serif';
    series[0].points.forEach(function (p, i) {
      if (i % 2 === 0) ctx.fillText(p.md, X(i) - 12, H - pad + 16);
    });
    // 图例
    series.forEach(function (s, si) {
      ctx.fillStyle = colors[si % colors.length]; ctx.fillRect(pad + si * 95, 8, 12, 3);
      ctx.fillStyle = '#cfe0f5'; ctx.font = '11px sans-serif'; ctx.fillText(s.year, pad + si * 95 + 16, 12);
    });
  }
  function showMetrics(host, met) {
    var html = '<div class="fd-an-mt-title">年际生长指标（峰值/均值/振幅）</div>' +
      '<table><thead><tr><th>年份</th><th>NDVI峰值</th><th>季均</th><th>振幅</th><th>有效观测</th></tr></thead><tbody>';
    met.forEach(function (m) {
      html += '<tr><td>' + m.year + '</td><td>' + (m.peak != null ? m.peak.toFixed(3) : '-') +
        '</td><td>' + (m.mean != null ? m.mean.toFixed(3) : '-') +
        '</td><td>' + (m.amp != null ? m.amp.toFixed(3) : '-') + '</td><td>' + m.valid + '/10</td></tr>';
    });
    html += '</tbody></table>';
    host.innerHTML = html;
  }

  function exportGeoJSON() {
    var fc = { type: 'FeatureCollection', features: state.fields.map(function (f) {
      var ring = f.lls.map(function (p) { return [p[0], p[1]]; });
      if (ring.length && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) ring.push(ring[0].slice());
      return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] },
        properties: { name: f.name, crop: f.crop, region: f.region, adcode: f.adcode || '',
          sun_qualification: f.qual || '', org: (f.qualOrg || []).join('；'),
          area_m2: f.area_m2, time: f.time,
          note: '面积由球面多边形算法量测；作物类型由使用者人工确定；资质标签来自08库台账(基准2026-08-14)' } };
    }) };
    var blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = '3S圈画地块_' + new Date().toISOString().slice(0, 10) + '.geojson';
    a.click(); URL.revokeObjectURL(a.href);
  }

  /* 初始化：加按钮 + 绑定事件 */
  function init() {
    load();
    // 资质数据是懒加载的（qual视图首次打开才注入）。圈地块需要实时标注资质，
    // 所以这里主动预加载一次（内部脱敏小文件，~250KB，不影响首屏）。
    if (!window.__QUAL__ && !window.__QUAL_LOADING__) {
      window.__QUAL_LOADING__ = true;
      var qs = document.createElement('script');
      qs.src = 'assets/data/sunshine-qualification.js';
      qs.onload = function () { _qualIdx = null; };
      qs.onerror = function () { window.__QUAL_LOADING__ = false; };
      document.head.appendChild(qs);
    }
    var nat = $('#nat-map');
    var ctl = (nat && nat.parentElement) || nat;
    if (!ctl) return;
    var btn = document.createElement('button');
    btn.id = 'fd-toggle'; btn.className = 'fd-toggle';
    btn.title = '圈画地块：量测面积 + 确定作物';
    btn.innerHTML = '⬡ <span>圈地块</span>';
    ctl.appendChild(btn);

    var fin = document.createElement('button');
    fin.id = 'fd-finish'; fin.className = 'fd-finish';
    fin.textContent = '完成'; fin.style.display = 'none';
    ctl.appendChild(fin);

    var hint = document.createElement('div');
    hint.id = 'fd-hint'; hint.className = 'fd-hint'; hint.style.display = 'none';
    ctl.appendChild(hint);

    btn.onclick = toggleDraw;
    fin.onclick = finishDraw;
    var map = $('#nat-map');
    if (map) {
      map.addEventListener('click', onMapClick, true);
      map.addEventListener('dblclick', function (e) { e.preventDefault(); if (state.active) finishDraw(); }, true);
    }
    // 已保存地块：常驻清单按钮 + 定时重画（应对视图变化）
    var listBtn = document.createElement('button');
    listBtn.id = 'fd-listbtn'; listBtn.className = 'fd-listbtn';
    listBtn.innerHTML = '▤ 地块清单';
    listBtn.onclick = function () {
      var l = $('#fd-list'); if (l) l.remove(); else openList();
    };
    ctl.appendChild(listBtn);

    // 资质县区快速定位按钮
    var findBtn = document.createElement('button');
    findBtn.id = 'fd-findbtn'; findBtn.className = 'fd-findbtn';
    findBtn.title = '在阳光1422个资质县区中搜索并直接定位';
    findBtn.innerHTML = '⌕ 资质县区定位';
    findBtn.onclick = openFinder;
    ctl.appendChild(findBtn);

    if (state.fields.length) setTimeout(openList, 600);
    setInterval(function () { if (state.fields.length) renderSaved(); }, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.__FIELD_DRAW__ = { state: state, finish: finishDraw, openList: openList,
    areaM2: areaM2, qualOf: qualOf, openFinder: openFinder, jumpToCounty: jumpToCounty };
})();
