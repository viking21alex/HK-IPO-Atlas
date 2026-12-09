// Generated on demand from the selected PDF's page payload; no duplicate text asset needed.
export function markdownFromPages(document, pages, baseUrl) {
  const title = String(document.title || document.name_cn || document.name_en || document.sha256 || '招股书');
  const fields = {title,source_url:String(document.source_url || ''),source_pdf_sha256:String(document.sha256 || '')};
  const frontmatter = Object.entries(fields).map(([key,value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
  let official = '';
  try {
    const url = new URL(document.source_url || '');
    if (['https:', 'http:'].includes(url.protocol)) official = url.href.split('#')[0];
  } catch { /* Historical local archives may have no live official URL. */ }
  const body = pages.map(page => {
    const number = Number(page.page);
    const source = official ? `\n\n[打开官方 PDF 第 ${number} 页](${official}#page=${number})` : '';
    const text = String(page.text || '').replace(/(!\[[^\]\n]+\]\()\.\.\/(figures\/[a-f0-9]{64}-\d+-\d+\.png)(\))/g,
      (_,start,path,end)=>start+(baseUrl ? new URL(path,baseUrl).href : '../'+path)+end);
    return `<a id="page-${number}"></a>\n\n## PDF 第 ${number} 页${source}\n\n${text}`;
  }).join('\n\n');
  return `---\n${frontmatter}\n---\n\n# ${title.replace(/[\r\n]+/g,' ')}\n\n${body}\n`;
}
