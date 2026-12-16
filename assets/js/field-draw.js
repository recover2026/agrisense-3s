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
    if (e.target.closest('.gs-ctl,.nat-hud,.fd-panel,.nat-raster-toggle')) return;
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
    var html = '<div class="fd-mask"><div class="fd-panel">' +
      '<h3>地块信息</h3>' +
      '<div class="fd-row"><span>所在区域</span><b>' + curRegion() + '</b></div>' +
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
      state.fields.push({
        id: Date.now(), name: $('#fd-name').value || '地块', crop: $('#fd-crop').value,
        region: curRegion(), area_m2: m2, lls: state.pts.slice(), time: new Date().toISOString()
      });
      save(); renderSaved(); closeDialog(); state.active = false;
      var btn = $('#fd-toggle'); if (btn) btn.classList.remove('on');
      var map = $('#nat-map'); if (map) map.classList.remove('fd-drawing');
      clearTemp(); setHint(''); openList();
    };
    $('#fd-cancel').onclick = closeDialog;
  }
  function closeDialog() { var d = $('#fd-dialog'); if (d) d.remove(); }

  /* 地块列表 */
  function openList() {
    var old = $('#fd-list'); if (old) old.remove();
    if (!state.fields.length) return;
    var rows = state.fields.map(function (f, i) {
      return '<tr data-i="' + i + '"><td>' + f.name + '</td><td>' + f.crop + '</td>' +
             '<td>' + fmtArea(f.area_m2) + '</td><td>' + f.region + '</td>' +
             '<td><button class="fd-del" data-i="' + i + '">删</button></td></tr>';
    }).join('');
    var el = document.createElement('div'); el.id = 'fd-list'; el.className = 'fd-list';
    el.innerHTML = '<div class="fd-list-h">已圈地块 <span>' + state.fields.length + '</span> ' +
      '<button id="fd-export">导出GeoJSON</button><button id="fd-close">收起</button></div>' +
      '<table><thead><tr><th>名称</th><th>作物</th><th>面积</th><th>区域</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>';
    document.body.appendChild(el);
    $('#fd-close').onclick = function () { el.remove(); };
    $('#fd-export').onclick = exportGeoJSON;
    $$('.fd-del', el).forEach(function (b) {
      b.onclick = function () { state.fields.splice(+b.dataset.i, 1); save(); renderSaved(); el.remove(); openList(); };
    });
  }
  function showField(i) { openList(); }

  function exportGeoJSON() {
    var fc = { type: 'FeatureCollection', features: state.fields.map(function (f) {
      var ring = f.lls.map(function (p) { return [p[0], p[1]]; });
      if (ring.length && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) ring.push(ring[0].slice());
      return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] },
        properties: { name: f.name, crop: f.crop, region: f.region, area_m2: f.area_m2, time: f.time,
          note: '面积由球面多边形算法量测；作物类型由使用者人工确定' } };
    }) };
    var blob = new Blob([JSON.stringify(fc, null, 2)], { type: 'application/geo+json' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = '3S圈画地块_' + new Date().toISOString().slice(0, 10) + '.geojson';
    a.click(); URL.revokeObjectURL(a.href);
  }

  /* 初始化：加按钮 + 绑定事件 */
  function init() {
    load();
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
    if (state.fields.length) setTimeout(openList, 600);
    setInterval(function () { if (state.fields.length) renderSaved(); }, 1200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.__FIELD_DRAW__ = { state: state, finish: finishDraw, openList: openList, areaM2: areaM2 };
})();
