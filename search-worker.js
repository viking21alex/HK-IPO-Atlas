/* One shard at a time: only the current shard and at most 200 snippets are retained. */
export function parseQuery(value) {
  return [...String(value).matchAll(/"([^"]+)"|“([^”]+)”|(\S+)/gu)].map(m => (m[1] || m[2] || m[3]).trim().toLocaleLowerCase()).filter(Boolean);
}
export function matches(text, terms) { const normalized = String(text).toLocaleLowerCase(); return terms.length > 0 && terms.every(term => normalized.includes(term)); }
export function excerpt(text, terms, width = 230) {
  const lower = text.toLocaleLowerCase(); const positions = terms.map(t => lower.indexOf(t)).filter(p => p >= 0);
  const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 65);
  return `${start ? '…' : ''}${text.slice(start, start + width)}${start + width < text.length ? '…' : ''}`;
}
if (typeof self !== 'undefined' && typeof document === 'undefined' && typeof self.postMessage === 'function') self.onmessage = async ({data}) => {
  const {query, shards, allowed, base} = data; const terms = parseQuery(query); const ids = new Set(allowed);
  let total = 0, scanned = 0, records = 0; const results = [];
  try {
    if (!terms.length) { self.postMessage({type:'done',total,results,scanned,records}); return; }
    if (typeof DecompressionStream === 'undefined') throw new Error('此浏览器不支持 gzip 流式解压，请使用近期版本的 Chrome、Edge、Firefox 或 Safari。');
    const eligibleShards = shards.filter(shard => !shard.sha256 || ids.has(shard.sha256));
    for (const shard of eligibleShards) {
      const url = new URL(shard.url, base); if (url.origin !== new URL(base).origin) throw new Error('索引必须与阅读器位于同一站点。');
      const response = await fetch(url); if (!response.ok) throw new Error(`索引读取失败 (${response.status})：${shard.url}`);
      // Inspect magic bytes: some static hosts transparently decompress .gz responses.
      let body = response.body; if (!body) throw new Error('浏览器未提供索引数据流。');
      const reader = body.getReader(); const first = await reader.read();
      let chunks = first.value ? [first.value] : []; let size = first.value?.length || 0;
      while (size < 2 && !first.done) { const next = await reader.read(); if(next.done) break; chunks.push(next.value); size += next.value.length; }
      const prefix = new Uint8Array(size); let offset=0; for(const c of chunks){prefix.set(c,offset);offset+=c.length;}
      body = new ReadableStream({start(controller){if(prefix.length)controller.enqueue(prefix);},async pull(controller){const next=await reader.read();if(next.done)controller.close();else controller.enqueue(next.value);},cancel(reason){return reader.cancel(reason);}});
      if(prefix[0]===0x1f && prefix[1]===0x8b) body=body.pipeThrough(new DecompressionStream('gzip'));
      const payload = JSON.parse(await new Response(body).text());
      if(shard.sha256 && payload.sha256 && shard.sha256!==payload.sha256) throw new Error('索引文件与目录标识不一致。');
      const sourceRecords = Array.isArray(payload.records) ? payload.records : payload.pages;
      if(!Array.isArray(sourceRecords)) throw new Error('索引缺少页面数据。');
      for (const item of sourceRecords) {
        const record = payload.records ? item : {...item,sha256:payload.sha256};
        records++; if (ids.has(record.sha256) && matches(record.text,terms)) {
          total++; if(results.length<200) results.push({sha256:record.sha256,page:record.page,text:excerpt(record.text,terms)});
        }
      }
      scanned++; self.postMessage({type:'progress',total,scanned,records,shards:eligibleShards.length});
    }
    self.postMessage({type:'done',total,results,scanned,records});
  } catch(error) { self.postMessage({type:'error',message:error.message,scanned,total}); }
};
