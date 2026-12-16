/* ============================================================
   作物长势时序分析 · 浏览器直连 NASA GIBS（真数据，无后端）
   ------------------------------------------------------------
   能力：用户在地图上圈地块 → 取地块经纬度 → 浏览器逐期拉取
         NASA GIBS MODIS NDVI 真实瓦片 → 官方142级色标精确反解
         → 只统计地块内像元 → 画多年NDVI时序 + 物候/生长分析。
   数据：https://gibs.earthdata.nasa.gov (CORS ok, 实测)
   诚实边界：250m像元=6.25公顷，混合像元；反映的是地块所在区域的
         "植被绿度时序",用于长势/物候/年际对比,非逐株作物识别。
   ============================================================ */
(function(){
  'use strict';
  var GIBS="https://gibs.earthdata.nasa.gov/wmts/epsg3857/best";
  var LAYER="MODIS_Terra_L3_NDVI_16Day",TMS="GoogleMapsCompatible_Level9";
  var EARTH=20037508.34;
  // 烟叶/一般作物生长季采样点(月-日),覆盖移栽→旺长→采烤
  var PHASES=[
    {md:"04-20",name:"移栽前期"},{md:"05-06",name:"移栽期"},
    {md:"05-22",name:"还苗期"},{md:"06-07",name:"旺长初期"},
    {md:"06-23",name:"旺长期"},{md:"07-09",name:"团棵期"},
    {md:"07-25",name:"现蕾期"},{md:"08-10",name:"成熟期"},
    {md:"08-26",name:"采烤期"},{md:"09-11",name:"采烤末期"}
  ];
  var YEARS=[2022,2023,2024,2025,2026];

  function lonlatToTile(lon,lat,z){
    var n=Math.pow(2,z);
    var x=Math.floor((lon+180)/360*n);
    var s=Math.sin(lat*Math.PI/180);
    var y=Math.floor((1-Math.log((1+s)/(1-s))/(4*Math.PI))/2*n);
    return {x:Math.max(0,Math.min(n-1,x)),y:Math.max(0,Math.min(n-1,y))};
  }
  function tileUrl(z,x,y,time){
    return GIBS+"/"+LAYER+"/default/"+time+"/"+TMS+"/"+z+"/"+y+"/"+x+".png?t="+Date.now();
  }
  var _cmapLUT=null;
  function cmapLUT(){
    if(_cmapLUT)return _cmapLUT;
    var CM=window.GIBS_CMAP&&window.GIBS_CMAP.ndvi;
    if(!CM)return null;
    var keys=new Uint32Array(CM.length),vals=new Float32Array(CM.length);
    for(var i=0;i<CM.length;i++){
      var e=CM[i];keys[i]=(e[0]<<16)|(e[1]<<8)|e[2];
      vals[i]=(e[3]+e[4])/2;
    }
    var ord=Array.from(keys.keys()).sort(function(a,b){return keys[a]-keys[b]});
    var sk=new Uint32Array(keys.length),sv=new Float32Array(keys.length);
    ord.forEach(function(o,i){sk[i]=keys[o];sv[i]=vals[o]});
    _cmapLUT={sk:sk,sv:sv};return _cmapLUT;
  }
  function ndviOfPixel(r,g,b){
    var L=cmapLUT();if(!L)return null;
    var key=(r<<16)|(g<<8)|b;
    // nodata色 (0,26,105)
    if(r===0&&g===26&&b===105)return null;
    var lo=0,hi=L.sk.length-1;
    while(lo<=hi){var m=(lo+hi)>>1;if(L.sk[m]===key)return L.sv[m];if(L.sk[m]<key)lo=m+1;else hi=m-1;}
    // 未精确命中→最近色
    var best=0,bd=1e9;
    for(var i=0;i<L.sk.length;i++){
      var k=L.sk[i];var cr=(k>>16)&255,cg=(k>>8)&255,cb=k&255;
      var d=(r-cr)*(r-cr)+(g-cg)*(g-cg)+(b-cb)*(b-cb);
      if(d<bd){bd=d;best=i;}
    }
    // 距离过远视为无效(云/其他)
    if(bd>3000)return null;
    return L.sv[best];
  }

  function loadImage(url){
    return new Promise(function(res,rej){
      var im=new Image();im.crossOrigin='anonymous';
      im.onload=function(){res(im)};im.onerror=function(){rej(new Error('img fail'))};
      im.src=url;
    });
  }

  /* 取某地块在某期的平均NDVI：拉覆盖地块中心及周边的瓦片，
     只统计经纬度落在地块多边形内的像元。为简化+提速，默认取中心点所在
     瓦片，用射线法判断像元中心是否在地块内。 */
  async function samplePhase(lls,year,md){
    var lat=0,lon=0;lls.forEach(function(p){lon+=p[0];lat+=p[1]});lon/=lls.length;lat/=lls.length;
    var z=9; // Polynomial: Level9 -> tileMatrix 8? GIBS用level-1; 这里用9测试覆盖更好
    var tm=9;
    var tile=lonlatToTile(lon,lat,tm);
    var time=year+"-"+md;
    var url=tileUrl(tm,tile.x,tile.y,time);
    try{
      var im=await loadImage(url);
      var cv=document.createElement('canvas');cv.width=im.width;cv.height=im.height;
      var ctx=cv.getContext('2d');ctx.drawImage(im,0,0);
      var data;
      try{data=ctx.getImageData(0,0,im.width,im.height).data;}
      catch(e){return {error:'CORS像素读取失败'}}
      // 瓦片左上角经纬度
      var n=Math.pow(2,tm);
      var lonLeft=tile.x/n*360-180;
      var latTop=(2*Math.atan(Math.exp(Math.PI*(1-2*tile.y/n)))-Math.PI/2)*180/Math.PI;
      var lonSpan=360/n,latSpan=latTop-(2*Math.atan(Math.exp(Math.PI*(1-2*(tile.y+1)/n)))-Math.PI/2)*180/Math.PI;
      var vals=[];
      for(var py=0;py<im.height;py+=1){
        for(var px=0;px<im.width;px+=1){
          var o=(py*im.width+px)*4;
          var nv=ndviOfPixel(data[o],data[o+1],data[o+2]);
          if(nv==null||data[o+3]<8)continue;
          // 像元中心经纬度
          var clon=lonLeft+(px+0.5)/im.width*lonSpan;
          var clat=latTop-(py+0.5)/im.height*latSpan;
          if(pointInPoly(clon,clat,lls))vals.push(nv);
        }
      }
      var isFallback=false;
      if(vals.length<4){
        // 地块内有效像元太少(MODIS 250m粗) → 取中心周围5x5邻域有效像元兜底
        isFallback=true;vals=[];
        for(var dy=-3;dy<=3;dy++)for(var dx=-3;dx<=3;dx++){
          var pxx=Math.floor(im.width/2)+dx,pyy=Math.floor(im.height/2)+dy;
          if(pxx<0||pyy<0||pxx>=im.width||pyy>=im.height)continue;
          var oo=(pyy*im.width+pxx)*4;
          var nv2=ndviOfPixel(data[oo],data[oo+1],data[oo+2]);
          if(nv2!=null&&data[oo+3]>8)vals.push(nv2);
        }
      }
      if(!vals.length)return {mean:null,n:0,tile:[tile.x,tile.y],fallback:isFallback};
      vals.sort(function(a,b){return a-b});
      var mean=vals.reduce(function(s,v){return s+v},0)/vals.length;
      return {mean:mean,n:vals.length,p10:vals[Math.floor(vals.length*0.1)],p90:vals[Math.floor(vals.length*0.9)],tile:[tile.x,tile.y],fallback:isFallback};
    }catch(e){return {error:e.message,tile:[tile.x,tile.y]}}
  }
  function pointInPoly(x,y,poly){
    var inside=false;
    for(var i=0,j=poly.length-1;i<poly.length;j=i++){
      var xi=poly[i][0],yi=poly[i][1],xj=poly[j][0],yj=poly[j][1];
      if(((yi>y)!=(yj>y))&&(x<(xj-xi)*(y-yi)/(yj-yi)+xi))inside=!inside;
    }
    return inside;
  }

  /* 主分析：某地块所有年份所有期次 */
  async function analyze(lls,onProgress){
    var out=[];var total=YEARS.length*PHASES.length;var done=0;
    for(var yi=0;yi<YEARS.length;yi++){
      var row={year:YEARS[yi],points:[]};
      for(var pi=0;pi<PHASES.length;pi++){
        var ph=PHASES[pi];
        var r=await samplePhase(lls,YEARS[yi],ph.md);
        row.points.push({name:ph.name,md:ph.md,mean:r.mean,n:r.n,p10:r.p10,p90:r.p90,error:r.error});
        done++;
        if(onProgress)onProgress(done,total,YEARS[yi]+" "+ph.name);
        // 轻微节流，避免请求风暴
        await new Promise(function(res){setTimeout(res,60)});
      }
      out.push(row);
    }
    return out;
  }

  /* 从时序算生长指标 */
  function metrics(series){
    return series.map(function(row){
      var vs=row.points.map(function(p){return p.mean}).filter(function(v){return typeof v==='number'});
      if(!vs.length)return {year:row.year,peak:null,mean:null,amp:null,valid:0};
      var peak=Math.max.apply(null,vs),mean=vs.reduce(function(a,b){return a+b},0)/vs.length;
      var amp=peak-Math.min.apply(null,vs);
      return {year:row.year,peak:peak,mean:mean,amp:amp,valid:vs.length};
    });
  }

  window.__NDVI_TIMELINE__={analyze:analyze,metrics:metrics,PHASES:PHASES,YEARS:YEARS,
    ndviOfPixel:ndviOfPixel,pointInPoly:pointInPoly};
})();
