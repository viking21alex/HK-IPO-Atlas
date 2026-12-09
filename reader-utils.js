export function buildPdfUrl(rawUrl, page = 1) {
  if (!rawUrl) return '';
  const base = String(rawUrl).split('#')[0];
  const number = Math.max(1, Math.floor(Number(page) || 1));
  return `${base}#page=${number}&navpanes=0&toolbar=1&view=FitH`;
}

const listStart = /^(?:\([a-z0-9一二三四五六七八九十]+\)|[0-9]+(?:\.(?!\d)|[、)])|[•·▪■-]\s)/i;
const chineseHeading = /^(?:概要|業務|业务|風險因素|风险因素|財務資料|财务资料|公司資料|公司资料|全球發售|全球发售|附錄|附录|董事及參與各方|董事及参与各方|我們的客戶及供應商|我们的客户及供应商)$/;

function joinLines(left, right) {
  if (/[-‐‑]$/.test(left) && /^[a-z]/.test(right)) return left + right;
  if (/^[,.;:!?，。！？；：）】\]]/.test(right) || /[（(【\[]$/.test(left)) return left + right;
  if (/[\u3400-\u9fff，、]$/.test(left) && /^[\u3400-\u9fff0-9]/.test(right)) return left + right;
  return left + ' ' + right;
}

export function reflowPdfText(rawText) {
  const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
  const paragraphs = [];
  let buffer = '';
  const flush = () => { if (buffer.trim()) paragraphs.push(buffer.trim()); buffer = ''; };
  for (let i=0;i<lines.length;i++) {
    const raw=lines[i];
    const line = raw.trim();
    if (footer.test(line)) continue;
    if (!line) continue;
    const list = listStart.test(line);
    const heading = chineseHeading.test(line) || (/^[A-Z][A-Z\s&/\-]{2,}$/.test(line) && line.length < 55);
    const tableRow = /\t|\s{3,}/.test(line) && (line.match(/\d[\d,.]*/g)||[]).length>=2;
    if (list || heading || tableRow) flush();
    buffer = buffer ? joinLines(buffer, line) : line;
    const endsSentence=/[。！？.!?"”」]$/.test(line);
    const next=lines.slice(i+1).find(value=>value.trim() && !footer.test(value.trim()))?.trim() || '';
    const continues=/^[a-z0-9]|^(?:and|or|but|of|in|for|with|to)\b/.test(next);
    if (heading || tableRow || (endsSentence && !continues && !lines[i+1]?.trim())) flush();
  }
  flush();
  return paragraphs;
}

const financialRow = /(?:\d[\d,]*(?:\.\d+)?%?|[—–-]|千元|千港元|百萬元|百万元|每單位|每单位)/;
const footer = /^[-–—]\s*([ivxlcdm]+(?:\s*[-–—]\s*\d+)?|\d+)\s*[-–—]$/i;
const printedLabel = '(?:[IVXLCDM]+[-–—]\\s*\\d+|\\d+|[IVXLCDM]+)';
const contentsLine = new RegExp('^(.+?)(?:(?:\\s*[.…·．]){3,}\\s*|\\s{2,})('+printedLabel+')$', 'i');
const contentsHeading = /^\s*(?:目\s*[錄录]|(?:table of )?contents)\s*$/im;
function likelyTableLine(line) {
  return /\t|\s{2,}/.test(line) || (financialRow.test(line) && (line.match(/\d[\d,]*(?:\.\d+)?%?/g) || []).length >= 2);
}
export function extractPdfBlocks(rawText) {
  const text=String(rawText || '').replace(/\r\n?/g,'\n').split('\n').filter(line=>!footer.test(line.trim())).join('\n');
  const isContents=contentsHeading.test(text);
  const chunks = text.replace(new RegExp('([.…·．]\\s*){3,}\\n\\s*('+printedLabel+')(?=\\s*(?:\\n|$))','gi'), match=>match.replace(/\n\s*/g,' ')).split(/\n[^\S\n]*\n/).map(chunk=>chunk.trim()).filter(Boolean);
  const blocks = [];
  for (const chunk of chunks) {
    const figure = chunk.match(/^!\[([^\]\n]+)\]\(\.\.\/(figures\/[a-f0-9]{64}-\d+-\d+\.png)\)$/);
    if (figure) {
      blocks.push({type:'figure',alt:figure[1],path:figure[2]});
      continue;
    }
    const lines = chunk.split('\n');
    const markdown = lines.length>=3 && lines.every(line=>/^\s*\|/.test(line)) && /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[1]);
    if (markdown) {
      const rows = [lines[0],...lines.slice(2)].map(line=>line.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(cell=>cell.trim().replace(/\\\|/g,'|')));
      if (rows.every(row=>row.length===rows[0].length)) { blocks.push({type:'markdown-table',rows}); continue; }
    }
    let prose=[],table=[];
    const flushProse=()=>{
      if (prose.length) {
        const previous=blocks.at(-1);
        const continuation=previous?.type==='paragraph' && !chineseHeading.test(previous.text) &&
          !/^[A-Z][A-Z\s&/-]{2,}$/.test(previous.text) && !listStart.test(prose[0].trim()) &&
          !chineseHeading.test(prose[0].trim()) &&
          (!/[。！？.!?"”」]$/.test(previous.text) || /^[a-z0-9]/.test(prose[0].trim()));
        for (const [i,text] of reflowPdfText(prose.join('\n')).entries()) {
          if (!i && continuation) previous.text=joinLines(previous.text,text);
          else blocks.push({type:'paragraph',text});
        }
      }
      prose=[];
    };
    const flushTable=()=>{
      if (!table.length) return;
      const rows = table.map(line => line.trim().split(/\t+|\s{2,}/).map(cell => cell.trim()).filter(Boolean));
    const columns = rows[0].length;
    if (columns >= 2 && rows.every(row => row.length === columns)) blocks.push({type:'table',rows});
    else blocks.push({type:'pre',text:table.join('\n')});
    table = [];
    };
    for (let i=0;i<lines.length;i++) {
      const raw=lines[i];
      const entry=raw.trim().match(contentsLine);
      if (entry && (isContents || /(?:\s*[.…·．]){3,}/.test(raw))) {
        flushTable();flushProse();
        blocks.push({type:'contents-entry',title:entry[1].trim(),pageLabel:entry[2]});
        continue;
      }
      const leader=raw.trim().match(/^(.+?)(?:\.{5,}|…{2,})\s*$/);
      const next=lines[i+1]?.trim();
      if (leader && /^(?:\d+|[ivxlcdm]+)$/i.test(next || '')) {
        flushTable();flushProse();
        blocks.push({type:'contents-entry',title:leader[1].trim(),pageLabel:next});
        i++;
        continue;
      }
      if (likelyTableLine(raw) && (table.length || likelyTableLine(lines[i+1] || ''))) { flushProse(); table.push(raw); }
      else { flushTable(); prose.push(raw); }
    }
    flushTable();flushProse();
  }
  return blocks;
}

const chapters = [
  ['预期时间表',/^(?:預期時間表|预期时间表|EXPECTED\s+TIMETABLE)$/i],
  ['概要',/^(?:概要|摘要|SUMMARY)$/i],
  ['释义',/^(?:釋義|释义|DEFINITIONS|GLOSSARY)$/i],
  ['风险因素',/^(?:風險因素|风险因素|RISK\s+FACTORS)$/i],
  ['历史及重组',/^(?:歷史(?:、|及|與)重組|历史(?:、|及|与)重组|HISTORY(?:,?\s+AND)?\s+(?:REORGANISATION|REORGANIZATION))$/i],
  ['行业概览',/^(?:行業概覽|行业概览|INDUSTRY\s+OVERVIEW)$/i],
  ['业务',/^(?:業務|业务|BUSINESS)$/i],
  ['财务资料',/^(?:財務資料|财务资料|FINANCIAL\s+INFORMATION)$/i],
  ['董事及参与各方',/^(?:董事及參與各方|董事及参与各方|DIRECTORS\s+AND\s+PARTIES\s+INVOLVED.*)$/i],
  ['会计师报告',/^(?:會計師報告|会计师报告|ACCOUNTANTS[’']?\s+REPORT|REPORTING\s+ACCOUNTANTS[’']?\s+REPORT)$/i]
];
export function extractProspectusToc(pages) {
  const labels=new Map(), entries=[], contentsPages=new Set();
  const normalizeLabel=value=>value.toUpperCase().replace(/\s+/g,'').replace(/[–—]/g,'-');
  for (const page of pages) {
    const lines=page.text.split(/\r?\n/);
    const label=page.printed_page || lines.slice(-8).map(line=>line.trim().match(footer)?.[1]).filter(Boolean).at(-1);
    if (label && !labels.has(normalizeLabel(label))) labels.set(normalizeLabel(label),page.page);
    if (page.page>15) continue;
    const source=page.contents_text || page.text;
    if (!contentsHeading.test(source)) continue;
    const rows=extractPdfBlocks(source).filter(block=>block.type==='contents-entry');
    if (rows.length) {
      contentsPages.add(page.page);
      entries.push(...rows);
    }
  }
  if (entries.length) {
    const offsets=new Map();
    for (const [label,page] of labels) if (/^\d+$/.test(label)) {
      const offset=page-Number(label);
      offsets.set(offset,(offsets.get(offset)||0)+1);
    }
    let offset=[...offsets].sort((a,b)=>b[1]-a[1])[0]?.[0];
    if (offset===undefined) {
      const summary=entries.find(entry=>/^(?:概要|summary)$/i.test(entry.title));
      const first=pages.find(page=>page.page>Math.max(...contentsPages) && /^\s*(?:概\s*要|summary)\s*$/im.test(page.text.split('\n').slice(0,7).join('\n')));
      if (summary && first && /^\d+$/.test(summary.pageLabel)) offset=first.page-Number(summary.pageLabel);
    }
    const result=[];
    for (const entry of entries) {
      const label=normalizeLabel(entry.pageLabel);
      const page=labels.get(label) ?? (/^\d+$/.test(label) && offset!==undefined ? Number(label)+offset : undefined);
      if (!page || page>pages.length || result.some(item=>item.page===page && item.title===entry.title)) continue;
      result.push({title:entry.title,page,printed:label});
    }
    if (result.length>=3) return result.sort((a,b)=>a.page-b.page);
  }
  const candidates = new Map(chapters.map(([title])=>[title,[]]));
  for (const page of pages || []) {
    const number=Number(page.page);
    if (!Number.isInteger(number) || number<=10) continue;
    for (const raw of String(page.text || '').split(/\r?\n/).slice(0, 5)) {
      const trimmed=raw.trim();
      if (!trimmed || trimmed.length>30) continue;
      const line = trimmed.replace(/\s+/g,' ');
      for (const [title,pattern] of chapters) {
        if (pattern.test(line)) candidates.get(title).push(number);
      }
    }
  }
  const result=[];
  let lastPage=10;
  for (const [title] of chapters) {
    const page=candidates.get(title).find(number=>number>lastPage);
    if (page) { result.push({title,page}); lastPage=page; }
  }
  return result;
}

function normal(value) { return String(value || '').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu,''); }
export function mapParagraphsToItems(paragraphs, items) {
  const result = [];
  let cursor = 0;
  for (const para of paragraphs) {
    const target = normal(para), indices = [];
    if (target.length < 5) { result.push(indices); continue; }
    let combined = '';
    for (let i=cursor;i<items.length && i<cursor+120;i++) {
      const piece = normal(items[i]);
      if (!piece) continue;
      const next = combined + piece;
      if (!target.startsWith(next) && !next.startsWith(target)) {
        if (!indices.length) continue;
        break;
      }
      combined = next; indices.push(i);
      if (combined.length >= target.length) { cursor=i+1; break; }
    }
    result.push(combined.length >= target.length*0.9 ? indices : []);
  }
  return result;
}

export function locatePageFraction(rects, offset) {
  if (!rects.length) return {page:1,fraction:0};
  const rect = rects.findLast(r => r.top <= offset) || rects[0];
  return {page:Number(rect.page),fraction:Math.max(0,Math.min(1,(offset-rect.top)/Math.max(1,rect.height)))};
}
