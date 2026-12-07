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
      renderTask=page.render({canvasContext:canvas.getContext("2d",{alpha:false}),viewport});
      await renderTask.promise;
      renderTask=null;
      signal.throwIfAborted();
      const {data}=await worker.recognize(canvas,{rotateAuto:true}, {tsv:true,text:false});
      return {lines:readLines(data.tsv,scale,height/scale),view:[0,0,width/scale,height/scale]};
    } finally {canvas.width=0; canvas.height=0; renderTask=null;}
  }
  return {page:(page,n)=>Promise.race([recognize(page,n),aborted]), close:async()=>{if(worker) await worker.terminate(); worker=null;}};
}
