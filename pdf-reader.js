// PDF.js display layer; the worker and module are pinned together in web/.
export class PdfCanvasReader {
  constructor(container, {onText, onScroll, onError} = {}) {
    this.container = container;
    this.onText = onText;
    this.onScroll = onScroll;
    this.onError = onError;
    this.zoom = 1;
    this.generation = 0;
    this.renderTasks = new Map();
    this.scrollHandler = () => this.onScroll?.();
    container.addEventListener('scroll', this.scrollHandler, {passive:true});
    this.resizeObserver = new ResizeObserver(()=>{
      clearTimeout(this.resizeTimer);
      this.resizeTimer=setTimeout(()=>{
        if (this.pdf && Math.abs(this.lastWidth-this.container.clientWidth)>2) this.setZoom(this.zoom);
      },120);
    });
    this.resizeObserver.observe(container);
  }

  async open(url) {
    this.disposeDocument();
    if (!url) return;
    const generation = ++this.generation;
    this.container.replaceChildren();
    try {
      this.pdfjs ||= await import('./pdf.min.mjs');
      if (generation !== this.generation) return;
      this.pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;
      const task = this.pdfjs.getDocument({
        url,withCredentials:false,
        cMapUrl:new URL('./cmaps/',import.meta.url).href,cMapPacked:true,
        standardFontDataUrl:new URL('./standard_fonts/',import.meta.url).href,
        useSystemFonts:true
      });
      this.loadingTask = task;
      const pdf = await task.promise;
      if (generation !== this.generation) { await pdf.destroy(); return; }
      this.pdf = pdf;
      const first = await pdf.getPage(1);
      if (generation !== this.generation) return;
      const ratio = first.getViewport({scale:1}).height / first.getViewport({scale:1}).width;
      this.ratio = ratio;
      const fragment = document.createDocumentFragment();
      for (let number=1;number<=pdf.numPages;number++) {
        const section = document.createElement('section');
        section.className = 'pdf-canvas-page';
        section.id = `pdf-canvas-page-${number}`;
        section.dataset.page = String(number);
        section.append(Object.assign(document.createElement('span'), {className:'pdf-page-number',textContent:String(number)}));
        fragment.append(section);
      }
      this.container.append(fragment);
      this.setZoom(1, false);
    } catch (error) {
      if (generation === this.generation) this.onError?.(error);
    }
  }

  fitWidth() { this.setZoom(1); }
  setZoom(value, preservePosition = true) {
    this.zoom = Math.max(0.5,Math.min(2.5,Number(value)||1));
    if (!this.pdf) return;
    let anchor=null;
    for (const section of this.container.children) {
      if (section.offsetTop<=this.container.scrollTop+30) anchor=section;
      else break;
    }
    const position=preservePosition && anchor ? {page:Number(anchor.dataset.page),fraction:Math.max(0,Math.min(1,(this.container.scrollTop-anchor.offsetTop)/Math.max(1,anchor.offsetHeight)))} : null;
    this.observer?.disconnect();
    for (const task of this.renderTasks.values()) task.cancel();
    this.renderTasks.clear();
    const width = Math.max(120,(this.container.clientWidth-22)*this.zoom);
    this.lastWidth=this.container.clientWidth;
    for (const section of this.container.children) {
      section.style.width = `${width}px`;
      section.style.height = `${width*this.ratio}px`;
      section.querySelectorAll('canvas,.pdf-hotspots').forEach(el=>el.remove());
      section.dataset.rendered = '';
    }
    const generation = ++this.generation;
    this.observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) this.renderPage(Number(entry.target.dataset.page),generation);
    },{root:this.container,rootMargin:'650px 0px 650px 0px'});
    for (const section of this.container.children) this.observer.observe(section);
    if (position) this.scrollToPage(position.page,position.fraction);
  }

  async renderPage(number,generation=this.generation) {
    const section = this.container.querySelector(`#pdf-canvas-page-${number}`);
    if (!section || section.dataset.rendered || !this.pdf) return;
    section.dataset.rendered = 'loading';
    try {
      const page = await this.pdf.getPage(number);
      if (generation !== this.generation) return;
      const base = page.getViewport({scale:1});
      const viewport = page.getViewport({scale:section.clientWidth/base.width});
      const outputScale = Math.min(window.devicePixelRatio||1,2);
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width*outputScale);
      canvas.height = Math.floor(viewport.height*outputScale);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      section.style.height = `${viewport.height}px`;
      section.prepend(canvas);
      const task = page.render({canvas,canvasContext:canvas.getContext('2d'),viewport,transform:[outputScale,0,0,outputScale,0,0]});
      this.renderTasks.set(number,task);
      await task.promise;
      this.renderTasks.delete(number);
      if (generation !== this.generation) return;
      section.dataset.rendered = 'yes';
      const content = await page.getTextContent();
      if (generation !== this.generation) return;
      const overlay = document.createElement('div');
      overlay.className = 'pdf-hotspots';
      const items = [];
      for (const item of content.items) {
        if (!item.str?.trim() || !item.transform) continue;
        const transform = this.pdfjs.Util.transform(viewport.transform,item.transform);
        const height = Math.max(3,Math.hypot(transform[2],transform[3]));
        const width = Math.max(3,item.width*viewport.scale);
        const hot = document.createElement('span');
        hot.className = 'pdf-hotspot';
        hot.style.left = `${Math.max(0,transform[4])}px`;
        hot.style.top = `${Math.max(0,transform[5]-height)}px`;
        hot.style.width = `${Math.min(width,viewport.width-transform[4])}px`;
        hot.style.height = `${height}px`;
        hot.title = item.str;
        overlay.append(hot);
        items.push({text:item.str,element:hot});
      }
      section.append(overlay);
      this.onText?.(number,items);
    } catch (error) {
      if (error?.name !== 'RenderingCancelledException' && generation === this.generation) {
        section.dataset.rendered = '';
        this.onError?.(error);
      }
    }
  }

  scrollToPage(page,fraction=0,behavior='instant') {
    const section = this.container.querySelector(`#pdf-canvas-page-${page}`);
    if (!section) return;
    this.container.scrollTo({top:section.offsetTop+section.offsetHeight*Math.max(0,Math.min(1,fraction)),behavior});
  }

  disposeDocument() {
    this.generation++;
    this.observer?.disconnect(); this.observer = null;
    for (const task of this.renderTasks.values()) task.cancel();
    this.renderTasks.clear();
    this.loadingTask?.destroy(); this.loadingTask = null;
    this.pdf = null;
    this.container.replaceChildren();
  }
  destroy() { this.disposeDocument(); clearTimeout(this.resizeTimer); this.resizeObserver.disconnect(); this.container.removeEventListener('scroll',this.scrollHandler); }
}
