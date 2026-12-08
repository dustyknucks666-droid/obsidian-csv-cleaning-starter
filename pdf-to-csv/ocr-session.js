// This code only runs for image-only pages. The text parser consumes the same PDF-space geometry.
const base = new URL("ocr/", document.baseURI);
let library;

function loadEngine() {
  if (!library) library = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("tesseract.min.js", base).href;
    script.onload = () => resolve(window.Tesseract);
    script.onerror = () => { library = null; reject(Error("The local OCR engine could not load.")); };
    document.head.append(script);
  });
  return library;
}

function preprocessHeaderBands(ctx, width, height) {
  const img = ctx.getImageData(0, 0, width, height), d = img.data;
  const x0 = Math.floor(width * 0.04), x1 = Math.ceil(width * 0.96);
  const samples4 = Math.max(1, Math.floor((x1 - x0) / 4));
  const darkRow = new Uint8Array(height);
  const rowDark = new Uint16Array(height), rowMid = new Uint16Array(height), rowWhite = new Uint16Array(height);
  for (let y = 0; y < height; y++) {
    let dark = 0, mid = 0, white = 0, ro = y * width * 4;
    for (let x = x0; x < x1; x += 4) {
      const i = ro + x * 4;
      const luma = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      if (luma < 115) dark++;
      else if (luma < 195) mid++;
      else if (luma > 240) white++;
    }
    rowDark[y] = dark; rowMid[y] = mid; rowWhite[y] = white;
    if (dark > samples4 * 0.45) darkRow[y] = 1;
  }
  let changed = false, y = 0;
  const minH = Math.round(height * 0.008), maxH = Math.round(height * 0.08);
  while (y < height) {
    if (!darkRow[y]) { y++; continue; }
    let endY = y;
    while (endY < height && darkRow[endY]) endY++;
    if (endY - y >= minH && endY - y <= maxH) {
      const mid = ((y + endY) >> 1) * width * 4;
      let bx0 = width, bx1 = -1;
      for (let x = 0; x < width; x++) {
        const i = mid + x * 4;
        if (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < 128) {
          if (x < bx0) bx0 = x;
          bx1 = x;
        }
      }
      if (bx1 - bx0 > width * 0.35) {
        for (let py = y; py < endY; py++) {
          const ro = py * width * 4;
          for (let px = bx0; px <= bx1; px++) {
            const idx = ro + px * 4;
            d[idx] = 255 - d[idx]; d[idx + 1] = 255 - d[idx + 1]; d[idx + 2] = 255 - d[idx + 2];
          }
        }
        changed = true;
      }
    }
    y = endY;
  }
  // Muted-grey-only text strips on white paper (e.g. CSS grey column headers with zero dark ink) get erased by global Otsu.
  // Require tall character vertical span (>=45% of strip rows active) and no horizontal rule row (maxMid < 25% width).
  const winH = Math.max(12, Math.round(height * 0.0085)), stepH = Math.max(6, winH >> 1);
  const tot = winH * samples4, minRowGlyph = Math.max(3, Math.round(samples4 * 0.01)), minTall = Math.round(winH * 0.45);
  const mutedRow = new Uint8Array(height);
  let hasMuted = false;
  for (let sy = 0; sy + winH <= height; sy += stepH) {
    let sDark = 0, sWhite = 0, maxMid = 0, tall = 0;
    for (let k = sy; k < sy + winH; k++) {
      sDark += rowDark[k]; sWhite += rowWhite[k];
      if (rowMid[k] > maxMid) maxMid = rowMid[k];
      if (rowMid[k] >= minRowGlyph) tall++;
    }
    if (sDark < tot * 0.002 && sWhite > tot * 0.78 && maxMid < samples4 * 0.25 && tall >= minTall) {
      const a = Math.max(0, sy - 2), b = Math.min(height, sy + winH + 2);
      for (let k = a; k < b; k++) if (!darkRow[k]) { mutedRow[k] = 1; hasMuted = true; }
    }
  }
  if (hasMuted) {
    for (let py = 0; py < height; py++) {
      if (!mutedRow[py]) continue;
      const ro = py * width * 4;
      for (let px = x0; px < x1; px++) {
        const idx = ro + px * 4;
        const r = d[idx], g = d[idx + 1], b = d[idx + 2];
        if (r < 200 || g < 200 || b < 200) {
          const luma = r * 0.299 + g * 0.587 + b * 0.114;
          if (luma > 45 && luma < 200) {
            const nl = Math.max(0, Math.round(200 - (200 - luma) * 4.5));
            d[idx] = d[idx + 1] = d[idx + 2] = nl;
            changed = true;
          }
        }
      }
    }
  } else {
    // Clear isolated 1D horizontal dotted/dashed/solid separator rules (<=0.34% page height) so OCR does not fuse them with adjacent rows.
    const maxRuleH = Math.max(4, Math.round(height * 0.0034));
    const rowInk = new Uint16Array(height);
    for (let py = 0; py < height; py++) {
      if (darkRow[py]) { rowInk[py] = samples4; continue; }
      let cnt = 0, ro = py * width * 4;
      for (let px = x0; px < x1; px += 2) {
        const idx = ro + px * 4;
        if (d[idx] * 0.299 + d[idx + 1] * 0.587 + d[idx + 2] * 0.114 < 205) cnt++;
      }
      rowInk[py] = cnt;
    }
    let ry = 0;
    const spanW = x1 - x0;
    while (ry < height) {
      if (rowInk[ry] <= 4 || darkRow[ry]) { ry++; continue; }
      let re = ry;
      while (re < height && rowInk[re] > 4 && !darkRow[re]) re++;
      const rh = re - ry;
      if (rh <= maxRuleH) {
        let activeCols = 0, trans = 0, prev = 0;
        for (let px = x0; px < x1; px++) {
          let hit = 0;
          for (let py = ry; py < re; py++) {
            const idx = (py * width + px) * 4;
            if (d[idx] * 0.299 + d[idx + 1] * 0.587 + d[idx + 2] * 0.114 < 205) { hit = 1; break; }
          }
          if (hit) activeCols++;
          if (hit !== prev) { trans++; prev = hit; }
        }
        if (activeCols >= spanW * 0.14 && (trans >= 45 || activeCols >= spanW * 0.35)) {
          for (let py = ry; py < re; py++) {
            const ro = py * width * 4;
            for (let px = x0; px < x1; px++) {
              const idx = ro + px * 4;
              d[idx] = d[idx + 1] = d[idx + 2] = 255;
            }
          }
          changed = true;
        }
      }
      ry = re;
    }
    // Sharpen JPEG-softened thin strokes and decimal dots (<183.5 luma) without touching >=184 shading/rules/paper.
    for (let py = 0; py < height; py++) {
      if (darkRow[py]) continue;
      const ro = py * width * 4;
      for (let px = x0; px < x1; px++) {
        const idx = ro + px * 4;
        const r = d[idx], g = d[idx + 1], b = d[idx + 2];
        if (r < 184 || g < 184 || b < 184) {
          const luma = r * 0.299 + g * 0.587 + b * 0.114;
          if (luma > 45 && luma < 183.5) {
            const nl = Math.max(0, Math.round(183.5 - (183.5 - luma) * 3.4));
            d[idx] = d[idx + 1] = d[idx + 2] = nl;
            changed = true;
          }
        }
      }
    }
  }
  if (changed) ctx.putImageData(img, 0, 0);
}

function readLines(tsv, scale, height) {
  const words = [];
  for (const entry of tsv.split(/\r?\n/)) {
    const [level,,,,,,left,top,width,h,confidence,...content] = entry.split("\t");
    const text = content.join(" ").trim();
    if (level !== "5" || !text) continue;
    const x = Number(left)/scale, y = height - (Number(top)+Number(h)/2)/scale;
    words.push({x,y,width:Number(width)/scale,height:Number(h)/scale,text,confidence:Number(confidence)});
  }
  words.sort((a,b) => b.y-a.y || a.x-b.x);
  const lines = [];
  for (const word of words) {
    // Sparse-text OCR may divide one physical row into separate Tesseract blocks.
    const line = lines.findLast(l => Math.abs(word.y-l.y) < 0.55*Math.max(l.height,word.height));
    if (line) line.words.push(word);
    else lines.push({y:word.y,height:word.height,words:[word]});
  }
  return lines.map((line,i) => {
    line.words.sort((a,b) => a.x-b.x);
    const h=line.words.findIndex((w,k,a)=>/^running$/i.test(w.text) && /^balance$/i.test(a[k+1]?.text) && a[k+1].x-w.x-w.width<9);
    if(h>=0){const [left,right]=line.words.splice(h,2);line.words.splice(h,0,{...left,text:left.text+" "+right.text,width:right.x+right.width-left.x,confidence:Math.min(left.confidence,right.confidence)});}
    return {...line,line:i+1,text:line.words.map(w=>w.text).join(" ")};
  });
}

export function scanSession(signal, status) {
  let worker, pageNumber, count = 0, renderTask;
  const aborted = new Promise((_,reject) => signal.addEventListener("abort", () => {
    renderTask?.cancel();
    worker?.terminate();
    worker = null;
    reject(new DOMException("Cancelled","AbortError"));
  },{once:true}));
  aborted.catch(()=>{});
  async function recognize(page, n) {
    signal.throwIfAborted();
    if (++count > 10) throw Error("The limit is 10 scanned pages per file.");
    pageNumber = n;
    status("Reading scan on page "+n+"...");
    const scale = 300/72, viewport = page.getViewport({scale});
    const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
    if (!(width>0 && height>0 && width*height<=14000000 && Math.max(width,height)<=8192))
      throw Error("The scanned page exceeds the 14-megapixel or 8192-pixel side limit at 300 DPI.");
    if (!worker) {
      const engine = await loadEngine();
      signal.throwIfAborted();
      const created = await engine.createWorker("eng",1,{
        workerPath:new URL("worker.min.js",base).href, corePath:base.href, langPath:base.href.replace(/\/$/,""),
        workerBlobURL:false, cacheMethod:"none",
        logger:m=>{if(!signal.aborted && m.status==="recognizing text") status("Reading scan on page "+pageNumber+" - "+Math.round(100*m.progress)+"%");}
      });
      if(signal.aborted){await created.terminate(); signal.throwIfAborted();}
      worker = created;
      await worker.setParameters({tessedit_pageseg_mode:"6",user_defined_dpi:"300",preserve_interword_spaces:"1"});
    }
    const canvas = document.createElement("canvas");
    canvas.width=width; canvas.height=height;
    try {
      const ctx=canvas.getContext("2d",{alpha:false,willReadFrequently:true});
      renderTask=page.render({canvasContext:ctx,viewport});
      await renderTask.promise;
      renderTask=null;
      preprocessHeaderBands(ctx,width,height);
      signal.throwIfAborted();
      const {data}=await worker.recognize(canvas,{rotateAuto:true}, {tsv:true,text:false});
      return {lines:readLines(data.tsv,scale,height/scale),view:[0,0,width/scale,height/scale]};
    } finally {canvas.width=0; canvas.height=0; renderTask=null;}
  }
  return {page:(page,n)=>Promise.race([recognize(page,n),aborted]), close:async()=>{if(worker) await worker.terminate(); worker=null;}};
}
