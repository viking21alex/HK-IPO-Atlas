import { parseQuery, matches } from './search-worker.js';
import { markdownFromPages } from './markdown.js?v=reader8';
import { buildPdfUrl, reflowPdfText, extractPdfBlocks, extractProspectusToc, mapParagraphsToItems } from './reader-utils.js?v=reader8';
import { PdfCanvasReader } from './pdf-reader.js?v=reader7';

const $ = id => document.getElementById(id);
const PAGE_SIZE = 50;
const institutions = ['accountants', 'sponsors', 'issuer_lawyers', 'sponsor_lawyers'];

const state = {
  catalog: null,
  filtered: [],
  page: 1,
  mode: 'metadata',
  selected: null,
  pages: [],
  worker: null,
  loadController: null,
  currentMatches: [],
  matchIndex: -1,
  currentPage: 1,
  readerMode: 'pdf',
  tocLanguage: null,
  pairedChapters: [],
  pairDoc: null,
  exactPairDoc: null,
  pairExact: false,
  pairPages: [],
  pairPage: 1,
  pdfDoc: null,
  toolsOpen: false,
  tocOpen: true,
  syncScroll: true,
  chapters: []
};
let coverageLimit = 50;
let lazyObserver = null;
let pairLazyObserver = null;
let pdfSyncTimer = null;
let pdfReader = null;
let scrollLock = null;
let scrollLockTimer = null;
let scrollPauseUntil = 0;
let hoveredBlock = null;

function plain(value) {
  if (Array.isArray(value)) return value.map(plain).filter(Boolean).join(' · ');
  if (value && typeof value === 'object') return Object.values(value).map(plain).filter(Boolean).join(' ');
  return value == null ? '' : String(value).trim();
}
function listItems(value) {
  if (Array.isArray(value)) return value.flatMap(listItems).filter(Boolean);
  if (value && typeof value === 'object') return Object.values(value).flatMap(listItems).filter(Boolean);
  return String(value || '').split(/[\/、,，;；·]+/).map(s => s.trim()).filter(Boolean);
}
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function title(doc) {
  return plain(doc.title || doc.name_cn || doc.name_en || doc.stock_code || doc.id);
}
function metadata(doc) {
  return [doc.title, doc.name_cn, doc.name_en, doc.name_note, doc.stock_code, doc.industry, doc.listing_rules, doc.kind, doc.language, ...institutions.map(k => doc[k])].map(plain).join(' ');
}
function asset(path) {
  const url = new URL(path, document.baseURI);
  if (url.origin !== location.origin || !url.pathname.startsWith(new URL('.', document.baseURI).pathname)) throw new Error('资料路径超出当前阅读器目录。');
  return url.href;
}
function safeOfficial(raw) {
  try { const url = new URL(raw); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; } catch { return null; }
}
function safeLocalPdf(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try { const url = new URL(raw, document.baseURI); return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url.href : null; } catch { return null; }
}
function pdfLink(doc, page = null) {
  const official = safeOfficial(doc.source_url);
  const local = safeLocalPdf(doc.local_pdf);
  const base = official || (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) ? local : null);
  return base ? (page ? base.split('#')[0] + '#page=' + page : base) : null;
}
function localPdfLink(doc, page = null) {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return null;
  const local = safeLocalPdf(doc.local_pdf);
  return local ? (page ? local.split('#')[0] + '#page=' + page : local) : null;
}
function sourceAnchor(url, label, cls = '') {
  const link = node('a', label, cls);
  link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
  return link;
}
async function responseText(response) {
  if (!response.ok) throw new Error(`资料读取失败 (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') throw new Error('浏览器不支持压缩文档，请使用近期版本浏览器。');
    return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  }
  return new TextDecoder().decode(bytes);
}
function highlighted(el, text, terms) {
  el.replaceChildren();
  const value = String(text), lower = value.toLocaleLowerCase(), spans = [];
  for (const term of terms) {
    if (!term) continue;
    let offset = 0;
    while (offset < value.length) {
      const at = lower.indexOf(term, offset);
      if (at < 0) break;
      spans.push([at, at + term.length]);
      offset = at + Math.max(1, term.length);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push(span);
  }
  let at = 0;
  for (const [start, end] of merged) {
    el.append(document.createTextNode(value.slice(at, start)), node('mark', value.slice(start, end)));
    at = end;
  }
  el.append(document.createTextNode(value.slice(at)));
}

/* 视图切换 */
function switchView(view) {
  const isReader = view === 'reader';
  $('view-library').hidden = isReader;
  $('view-reader').hidden = !isReader;
  $('nav-library').classList.toggle('active', !isReader);
  $('nav-reader').classList.toggle('active', isReader);
  window.scrollTo(0, 0);
}

/* 分类汇总看板统计 */
function renderBarList(containerId, entries, maxVal, onClick) {
  const el = $(containerId);
  el.replaceChildren();
  if (!entries.length) { el.append(node('p', '暂无数据', 'hint')); return; }
  for (const [label, count] of entries) {
    const btn = node('button', null, 'bar-item');
    btn.type = 'button';
    btn.append(node('span', label, 'bar-label'), node('span', count.toLocaleString(), 'bar-count'));
    const track = node('div', null, 'bar-track');
    const fill = node('div', null, 'bar-fill');
    fill.style.width = `${Math.max(4, Math.round((count / maxVal) * 100))}%`;
    track.append(fill);
    btn.append(track);
    btn.addEventListener('click', () => onClick(label));
    el.append(btn);
  }
}

function updateDashboard() {
  const docs = state.catalog.documents;
  $('kpi-total').textContent = docs.length.toLocaleString();
  $('kpi-filtered').textContent = state.filtered.length.toLocaleString();

  const langCounts = {};
  const kindCounts = {};
  const accCounts = {};
  const sponCounts = {};
  const instSet = new Set();

  for (const d of docs) {
    const lang = plain(d.language) || '未知';
    langCounts[lang] = (langCounts[lang] || 0) + 1;
    const kind = plain(d.kind);
    if (kind) kindCounts[kind] = (kindCounts[kind] || 0) + 1;
    for (const a of listItems(d.accountants)) { accCounts[a] = (accCounts[a] || 0) + 1; instSet.add(a); }
    for (const s of listItems(d.sponsors)) { sponCounts[s] = (sponCounts[s] || 0) + 1; instSet.add(s); }
    for (const l of [...listItems(d.issuer_lawyers), ...listItems(d.sponsor_lawyers)]) instSet.add(l);
  }

  $('kpi-lang').textContent = Object.entries(langCounts).map(([k, v]) => `${k} ${v}`).join(' / ');
  $('kpi-institutions').textContent = instSet.size.toLocaleString();

  const top = obj => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const topKind = top(kindCounts);
  const topAcc = top(accCounts);
  const topSpon = top(sponCounts);

  renderBarList('chart-kind', topKind, topKind[0]?.[1] || 1, val => { $('kind-filter').value = val; onFilterChange(); });
  renderBarList('chart-accountants', topAcc, topAcc[0]?.[1] || 1, val => { $('institution-filter').value = val; onFilterChange(); });
  renderBarList('chart-sponsors', topSpon, topSpon[0]?.[1] || 1, val => { $('institution-filter').value = val; onFilterChange(); });
}

function updateCoverage() {
  const coverage = state.catalog.coverage || {};
  const start = coverage.document_date_start || '未记录';
  const end = coverage.document_date_end || '未记录';
  const stamp = state.catalog.generated_at ? new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date(state.catalog.generated_at)) : '未知';
  $('coverage-period').textContent = `统计截止：${stamp}（香港时间） · 抓取范围：2025—2026 年公开申请与新上市资料，并合并历史目录 · 已归档文件披露日期：${start} 至 ${end} · 未记录披露日期 ${Number(coverage.undated_documents || 0).toLocaleString()} 份。统计是目录生成时的快照。`;
  $('coverage-heading').textContent = `${Number(coverage.missing_version_groups || 0).toLocaleString()} 个版本组待核对 · 点击展开`;
  const summary = $('coverage-summary');
  summary.replaceChildren();
  for (const [label, value] of [
    ['已归档 PDF（按 SHA 去重）', state.catalog.documents.length],
    ['官方披露记录', coverage.disclosure_records],
    ['其中官方无可下载链接', coverage.unavailable_records],
    ['待补齐版本组', coverage.missing_version_groups],
    ['归档文件无可核对官网直链', coverage.documents_without_official_url]
  ]) {
    const card = node('div', null, 'coverage-card');
    card.append(node('strong', Number(value || 0).toLocaleString()), node('span', label));
    summary.append(card);
  }
  renderCoverageLegend();
  renderCoverageRows();
  const special = $('special-listings-body');
  special.replaceChildren();
  for (const item of coverage.special_listing_cases || []) {
    const row = node('p');
    row.append(node('span', `${plain(item.stock_code)} · ${plain(item.name_cn || item.name_en)} · 上市 ${plain(item.listing_date)} · 招股章程日期 N/A · `));
    const official = safeOfficial(item.url_en || item.url_cn);
    if (official) row.append(sourceAnchor(official, '官方新上市报告'));
    special.append(row);
  }
  $('special-listings').hidden = !special.childElementCount;
}
function renderCoverageLegend() {
  const coverage = state.catalog.coverage || {};
  const counts = coverage.reason_summary || {};
  const legend = $('coverage-legend');
  if (!legend) return;
  legend.replaceChildren();
  for (const item of coverage.reason_definitions || []) {
    const card = node('div', null, 'reason-legend-item');
    const head = node('div', null, 'reason-legend-head');
    head.append(node('span', item.label, 'reason-tag ' + item.code),
      node('strong', `${Number(counts[item.code] || 0).toLocaleString()} 个语言版本`, 'reason-count'));
    card.append(head, node('p', item.detail, 'hint'));
    legend.append(card);
  }
}
const languageName = value => value === 'CN' ? '中文' : value === 'EN' ? '英文' : plain(value);
function renderCoverageRows() {
  const rows = state.catalog.coverage?.missing || [];
  const query = $('coverage-query').value.trim().toLocaleLowerCase();
  const filter = $('coverage-filter').value;
  const matchesRows = rows.filter(row => {
    const absent = row.missing_languages || [];
    if (filter === 'both' && absent.length !== 2) return false;
    if (filter && filter !== 'both' && !absent.includes(filter)) return false;
    return !query || [row.name_cn, row.name_en, row.stock_code, row.kind, row.published, row.reason].map(plain).join(' ').toLocaleLowerCase().includes(query);
  });
  $('coverage-count').textContent = `符合条件 ${matchesRows.length.toLocaleString()} 个版本组；显示前 ${Math.min(coverageLimit, matchesRows.length).toLocaleString()} 个。`;
  const body = $('coverage-body');
  body.replaceChildren();
  for (const row of matchesRows.slice(0, coverageLimit)) {
    const tr = node('tr');
    const company = node('td');
    const related = state.catalog.documents.filter(d => d.profile_id === row.profile_id);
    const exact = related.find(d => d.kind === row.kind && d.published === row.published);
    const available = exact || related.sort((a, b) => plain(b.published).localeCompare(plain(a.published)))[0];
    const companyName = [plain(row.name_cn || row.name_en), plain(row.stock_code)].filter(Boolean).join(' · ');
    if (available) {
      const button = node('button', companyName, 'coverage-company');
      button.type = 'button';
      button.title = exact ? '打开该阶段已归档文件' : '打开同企业其他已归档文件';
      button.addEventListener('click', () => openDocument(available, 1));
      company.append(button);
      if (!exact) company.append(node('span', '同企业其他版本', 'doc-sub'));
    } else {
      company.append(node('span', companyName), node('span', '暂无可阅读的归档 PDF', 'doc-sub'));
    }
    const reasonCell = node('td');
    for (const reason of row.reasons || []) {
      const line = node('div', null, 'reason-line');
      line.append(node('span', `${reason.language === 'CN' ? '中文版' : '英文版'} · ${reason.label}`, 'reason-tag ' + reason.code));
      if (reason.detail) line.append(node('span', reason.detail, 'reason-detail'));
      reasonCell.append(line);
    }
    if (!(row.reasons || []).length) reasonCell.textContent = plain(row.reason) || '—';
    tr.append(company,
      node('td', [plain(row.kind), plain(row.published || '日期待核')].join(' · ')),
      node('td', (row.available_languages || []).join(' / ') || '—'),
      node('td', (row.missing_languages || []).join(' / ') || '—'),
      reasonCell);
    const source = node('td');
    const official = safeOfficial(row.source_url);
    if (official) source.append(sourceAnchor(official, '官方直链 ↗'));
    for (const version of row.related_versions || []) {
      const label = `同公司其他版本：${languageName(version.language)} ${plain(version.kind)} ${plain(version.published)}`;
      const doc = state.catalog.documents.find(item => item.sha256 === version.sha256);
      if (doc) {
        const button = node('button', label, 'link-btn');
        button.type = 'button';
        button.title = '在阅读器打开该阶段已归档版本';
        button.addEventListener('click', () => openDocument(doc, 1));
        source.append(button);
      } else {
        const target = safeOfficial(version.url);
        if (target) source.append(sourceAnchor(target, label + ' ↗'));
      }
    }
    if (!source.childElementCount) source.textContent = '无可用直链';
    tr.append(source);
    body.append(tr);
  }
  $('coverage-more').hidden = matchesRows.length <= coverageLimit;
}

/* 筛选与表格渲染 */
function fillOptions(id, key) {
  const select = $(id);
  const values = [...new Set(state.catalog.documents.map(d => plain(d[key])).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  for (const value of values) {
    const option = node('option', value);
    option.value = value;
    select.append(option);
  }
}

function renderActiveFilters() {
  const wrap = $('active-filters');
  wrap.replaceChildren();
  const pairs = [
    ['name-filter', '公司'],
    ['institution-filter', '机构'],
    ['language-filter', '语言'],
    ['kind-filter', '类型'],
    ['industry-filter', '行业'],
    ['rule-filter', '规则']
  ];
  let count = 0;
  for (const [id, label] of pairs) {
    const val = $(id).value.trim();
    if (!val) continue;
    count++;
    const chip = node('span', `${label}：${val}`, 'chip');
    const rm = node('button', '×');
    rm.type = 'button';
    rm.addEventListener('click', () => { $(id).value = ''; onFilterChange(); });
    chip.append(rm);
    wrap.append(chip);
  }
  wrap.hidden = count === 0;
}

function filterCatalogue() {
  const query = state.mode === 'metadata' ? parseQuery($('query').value) : [];
  const name = $('name-filter').value.trim().toLocaleLowerCase();
  const inst = $('institution-filter').value.trim().toLocaleLowerCase();

  state.filtered = state.catalog.documents.filter(doc => {
    if (query.length && !matches(metadata(doc), query)) return false;
    if (name && ![doc.name_cn, doc.name_en, doc.title, doc.stock_code, doc.name_note].map(plain).join(' ').toLocaleLowerCase().includes(name)) return false;
    if (inst && !institutions.map(k => plain(doc[k])).join(' ').toLocaleLowerCase().includes(inst)) return false;
    if ($('language-filter').value && plain(doc.language) !== $('language-filter').value) return false;
    if ($('kind-filter').value && plain(doc.kind) !== $('kind-filter').value) return false;
    if ($('industry-filter').value && plain(doc.industry) !== $('industry-filter').value) return false;
    if ($('rule-filter').value && plain(doc.listing_rules) !== $('rule-filter').value) return false;
    return true;
  });

  const sort = $('sort-select').value;
  state.filtered.sort((a, b) => {
    if (sort === 'date-desc') return plain(b.published).localeCompare(plain(a.published));
    if (sort === 'date-asc') return plain(a.published).localeCompare(plain(b.published));
    return title(a).localeCompare(title(b), 'zh-CN');
  });

  state.page = 1;
  const groups = new Map();
  for (const doc of state.filtered) {
    const key = doc.pair_key && doc.published ? doc.pair_key : doc.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  state.versionRows = [...groups.values()].flatMap(group => {
    const languages = new Set(group.map(d => d.language));
    return group.length === 2 && languages.has('CN') && languages.has('EN') ? [group] : group.map(doc => [doc]);
  });
  $('kpi-filtered').textContent = state.filtered.length.toLocaleString();
  $('table-count').textContent = state.versionRows.length.toLocaleString();
  renderActiveFilters();
  renderTable();
}

function renderTable() {
  const tbody = $('doc-tbody');
  tbody.replaceChildren();
  if (!state.filtered.length) {
    const tr = node('tr');
    const td = node('td', '没有符合条件的招股书，请调整筛选条件。', 'hint');
    td.colSpan = 7;
    td.style.textAlign = 'center';
    td.style.padding = '32px';
    tr.append(td);
    tbody.append(tr);
    $('pagination').replaceChildren();
    return;
  }

  const start = (state.page - 1) * PAGE_SIZE;
  const slice = state.versionRows.slice(start, start + PAGE_SIZE);

  for (const versions of slice) {
    const doc = versions.find(item=>item.language==='CN') || versions[0];
    const tr = node('tr');

    const tdTitle = node('td');
    const companyLink = node('button', title(doc), 'doc-title');
    companyLink.type = 'button';
    companyLink.addEventListener('click', () => openDocument(doc, 1));
    tdTitle.append(companyLink);
    const sub = [doc.stock_code, doc.name_en && doc.name_en !== title(doc) ? doc.name_en : ''].map(plain).filter(Boolean).join(' · ');
    if (sub) tdTitle.append(node('span', sub, 'doc-sub'));

    const tdTags = node('td');
    for (const item of versions) {
      const lang=plain(item.language);
      if (lang) tdTags.append(node('span', lang, 'tag ' + (lang==='CN' ? 'lang-cn' : 'lang-en')));
    }
    if (plain(doc.kind)) tdTags.append(node('span', plain(doc.kind), 'tag kind'));

    const tdDate = node('td', plain(doc.published) || '—');
    const tdInd = node('td', [plain(doc.industry), plain(doc.listing_rules)].filter(Boolean).join(' / ') || '—');
    const tdSpon = node('td', plain(doc.sponsors) || '—');
    const tdAcc = node('td', plain(doc.accountants) || '—');

    const tdAct = node('td');
    const acts = node('div', null, 'row-actions');
    const btnDetail = node('button', '档案', 'btn subtle small');
    btnDetail.type = 'button';
    btnDetail.addEventListener('click', () => openDrawer(doc));
    acts.append(btnDetail);
    for (const language of ['CN','EN']) {
      const item=versions.find(d=>d.language===language);
      if (!item) continue;
      const button=node('button',language==='CN'?'打开中文':'打开英文','btn primary small');
      button.type='button';
      button.addEventListener('click',()=>openDocument(item,1));
      acts.append(button);
      const original = pdfLink(item);
      if (original) acts.append(sourceAnchor(original, language==='CN'?'中文 PDF ↗':'英文 PDF ↗', 'btn subtle small'));
    }
    if (!versions.some(d=>['CN','EN'].includes(d.language))) {
      const button=node('button','打开','btn primary small');
      button.type='button';
      button.addEventListener('click',()=>openDocument(doc,1));
      acts.append(button);
    }
    tdAct.append(acts);

    tr.append(tdTitle, tdTags, tdDate, tdInd, tdSpon, tdAcc, tdAct);
    tbody.append(tr);
  }

  renderPagination();
}

function renderPagination() {
  const pag = $('pagination');
  pag.replaceChildren();
  const totalPages = Math.ceil(state.versionRows.length / PAGE_SIZE);
  if (totalPages <= 1) return;

  const prev = node('button', '上一页', 'btn subtle small');
  prev.disabled = state.page <= 1;
  prev.addEventListener('click', () => { state.page--; renderTable(); window.scrollTo(0, 320); });

  const info = node('span', `第 ${state.page} / ${totalPages} 页`, 'hint');

  const next = node('button', '下一页', 'btn subtle small');
  next.disabled = state.page >= totalPages;
  next.addEventListener('click', () => { state.page++; renderTable(); window.scrollTo(0, 320); });

  pag.append(prev, info, next);
}

/* 右侧企业基本档案抽屉 */
function openDrawer(doc) {
  const content = $('drawer-content');
  content.replaceChildren();

  content.append(node('h3', title(doc)));
  const topActions = node('div', null, 'row-actions');
  const readBtn = node('button', '进入阅览室阅读', 'btn primary');
  readBtn.addEventListener('click', () => { closeDrawer(); openDocument(doc, 1); });
  topActions.append(readBtn);

  const official = safeOfficial(doc.source_url), local = safeLocalPdf(doc.local_pdf);
  if (official) topActions.append(sourceAnchor(official, '官方 PDF ↗', 'btn subtle'));
  if (localPdfLink(doc)) topActions.append(sourceAnchor(local, '本地原件 ↗', 'btn subtle'));
  content.append(topActions);
  if (!official && !local) content.append(node('p', '该历史文件没有可核对的官方 PDF 直链；本地归档仍保留。', 'hint'));
  else if (!official) content.append(node('p', '官方直链暂缺；当前可打开本机归档 PDF。', 'hint'));

  const fields = [
    ['中文名称', doc.name_cn],
    ['英文名称', doc.name_en],
    ['股票代码', doc.stock_code],
    ['语言 / 文件类型', [plain(doc.language), plain(doc.kind)].filter(Boolean).join(' · ')],
    ['发布 / 递表日期', doc.published],
    ['行业候选', doc.industry],
    ['上市规则候选', doc.listing_rules],
    ['申报会计师', doc.accountants],
    ['保荐券商', doc.sponsors],
    ['发行人律师', doc.issuer_lawyers],
    ['保荐人律师', doc.sponsor_lawyers],
    ['中英文归档情况', doc.language_note],
    ['备注', doc.name_note]
  ];
  const list = node('div', null, 'meta-list');
  for (const [label, val] of fields) {
    const text = plain(val);
    if (!text) continue;
    const item = node('div', null, 'meta-item');
    item.append(node('label', label), node('div', text));
    list.append(item);
  }
  content.append(list);

  const companyDocs = state.catalog.documents.filter(item => item.profile_id === doc.profile_id)
    .sort((a, b) => plain(b.published).localeCompare(plain(a.published)));
  if (companyDocs.length) {
    content.append(node('h3', `已归档文件 · ${companyDocs.length} 份`));
    const documents = node('div', null, 'drawer-documents');
    for (const item of companyDocs.slice(0, 30)) {
      const button = node('button', `${plain(item.published) || '日期待核'} · ${plain(item.kind)} · ${plain(item.language)} · ${Number(item.pages_count || 0)} 页`, 'drawer-document');
      button.type = 'button';
      button.addEventListener('click', () => { closeDrawer(); openDocument(item, 1); });
      documents.append(button);
    }
    content.append(documents);
    if (companyDocs.length > 30) content.append(node('p', '只显示最近 30 份；可在资料库按企业名称筛选全部版本。', 'hint'));
  }

  if (doc.pair_key) {
    const pairs = state.catalog.documents.filter(o => o.id !== doc.id && o.pair_key === doc.pair_key && o.language !== doc.language);
    if (pairs.length) {
      const box = node('div', null, 'meta-item');
      box.append(node('label', '已确认对应语言版本'));
      for (const p of pairs) {
        const b = node('button', `${plain(p.language)} · ${title(p)}`, 'btn subtle small');
        b.style.marginTop = '6px';
        b.addEventListener('click', () => { closeDrawer(); openDocument(p, 1); });
        box.append(b);
      }
      content.append(box);
    }
  }

  $('drawer-backdrop').hidden = false;
  $('detail-drawer').hidden = false;
}
function closeDrawer() {
  $('drawer-backdrop').hidden = true;
  $('detail-drawer').hidden = true;
}

/* 全文检索 */
function cancelSearch(message = '已停止搜索。') {
  if (state.worker) {
    state.worker.terminate();
    state.worker = null;
    $('search-status').textContent = message;
  }
  $('cancel-search').hidden = true;
  $('search-progress-wrap').hidden = true;
}

function renderResults(data, query) {
  const container = $('result-list');
  container.replaceChildren();
  const lookup = new Map(state.catalog.documents.map(d => [d.sha256, d]));
  const terms = parseQuery(query);
  $('result-count').textContent = `${data.total.toLocaleString()} 页${data.total > 200 ? '（展示前 200 页）' : ''}`;

  for (const result of data.results) {
    const doc = lookup.get(result.sha256);
    if (!doc) continue;
    const item = node('button', null, 'result-item');
    item.type = 'button';
    const head = node('div', null, 'result-head');
    head.append(node('strong', title(doc)), node('span', `PDF 第 ${result.page} 页`, 'tag lang-cn'));
    const text = node('p', null, 'result-snippet');
    highlighted(text, result.text, terms);
    item.append(head, text);
    item.addEventListener('click', () => openDocument(doc, result.page, query));
    container.append(item);
  }
  if (!data.total) container.append(node('p', '当前筛选范围内未发现符合全部关键词的页面。', 'hint'));
}

function startSearch() {
  cancelSearch('');
  filterCatalogue();
  if (state.mode !== 'full') {
    $('table-section').hidden = false;
    $('search-results-section').hidden = true;
    $('search-status').textContent = `目录检索完成：共匹配 ${state.filtered.length.toLocaleString()} 份文件。`;
    return;
  }
  const query = $('query').value.trim();
  if (!parseQuery(query).length) { $('search-status').textContent = '请输入正文关键词。'; return; }
  const shards = state.catalog.search_shards || [];
  if (!shards.length) { $('search-status').textContent = '全文索引尚未生成，请使用目录搜索。'; return; }

  const worker = new Worker(new URL('./search-worker.js', import.meta.url), { type: 'module' });
  state.worker = worker;
  $('cancel-search').hidden = false;
  $('search-progress-wrap').hidden = false;
  $('search-progress-bar').style.width = '5%';
  $('table-section').hidden = true;
  $('search-results-section').hidden = false;
  $('result-list').replaceChildren();
  $('search-status').textContent = `正在扫描当前筛选范围内的 ${state.filtered.length.toLocaleString()} 份文件…`;

  worker.onmessage = ({ data }) => {
    if (state.worker !== worker) return;
    if (data.type === 'progress') {
      const pct = data.shards ? Math.round((data.scanned / data.shards) * 100) : 0;
      $('search-progress-bar').style.width = `${pct}%`;
      $('search-status').textContent = `已扫描 ${data.scanned}/${data.shards} 分片（${data.records.toLocaleString()} 页），命中 ${data.total.toLocaleString()} 页…`;
      return;
    }
    if (data.type === 'done') {
      renderResults(data, query);
      cancelSearch(`正文检索完成：共命中 ${data.total.toLocaleString()} 页${data.total > 200 ? '，显示前 200 页' : ''}。`);
    } else if (data.type === 'error') {
      cancelSearch(`搜索未完成：${data.message}`);
    }
  };
  worker.onerror = () => cancelSearch('无法运行全文搜索，请确认通过本地服务或 HTTPS 访问。');
  worker.postMessage({ query, shards, allowed: state.filtered.map(d => d.sha256), base: document.baseURI });
}

/* 阅览室逻辑 */
async function downloadMarkdown(doc, link, event) {
  if (doc.markdown_from_pages) {
    event.preventDefault();
    const text = markdownFromPages(doc, state.pages, document.baseURI);
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const a = node('a'); a.href = url; a.download = `${doc.sha256}.md`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    return;
  }
  if (!/\.gz(?:$|\?)/i.test(doc.markdown)) return;
  event.preventDefault();
  const label = link.textContent; link.textContent = '准备中…';
  try {
    const text = await responseText(await fetch(asset(doc.markdown)));
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const a = node('a'); a.href = url; a.download = `${doc.sha256}.md`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { $('document-find-status').textContent = `下载失败：${e.message}`; }
  finally { link.textContent = label; }
}

function setHash(doc, page, replace = false) {
  const next = `#doc=${encodeURIComponent(doc.id)}&page=${page}`;
  if (location.hash !== next) history[replace ? 'replaceState' : 'pushState'](null, '', next);
}
function fillPageText(section, record, isPair = false) {
  const text = section.querySelector('.page-text');
  if (!text || text.dataset.loaded === 'yes') return;
  text.replaceChildren();
  const blocks = extractPdfBlocks(record.text || '本页未提取到文字；请查看 PDF 原件。');
  const terms = isPair ? [] : parseQuery($('document-query').value);
  let index = 0;
  for (const block of blocks) {
    if (block.type === 'figure') {
      const figure = node('figure',null,'reader-figure');
      const image = node('img');
      image.src=asset(block.path);
      image.alt=block.alt;
      image.loading='lazy';
      figure.append(image);
      text.append(figure);
    } else if (block.type === 'markdown-table' || block.type === 'table') {
      const table = node('table', null, block.type === 'markdown-table' ? 'md-table' : 'extracted-table');
      const body = node('tbody');
      const header = block.type === 'markdown-table' ? node('thead') : null;
      for (const [rowIndex,row] of block.rows.entries()) {
        const tr = node('tr');
        for (const cell of row) {
          const element = node(block.type === 'markdown-table' && rowIndex === 0 ? 'th' : 'td');
          const strong = cell.match(/^\*\*(.+)\*\*$/);
          const value = strong ? strong[1] : cell;
          if (strong) element.classList.add('table-total');
          if (/^(?:[−+\-(]?[\d,]+(?:\.\d+)?%?\)?|[—–-])$/.test(value.trim())) element.classList.add('numeric');
          element.dataset.raw = value;
          highlighted(element,value,terms);
          tr.append(element);
        }
        (header && rowIndex === 0 ? header : body).append(tr);
      }
      if (header) table.append(header);
      table.append(body);
      if (block.type === 'markdown-table') { const wrap=node('div',null,'md-table-scroll'); wrap.append(table); text.append(wrap); }
      else text.append(table);
    } else if (block.type === 'contents-entry') {
      const entry=node('div',null,'contents-entry');
      const label=node('span'); label.dataset.raw=block.title; highlighted(label,block.title,terms);
      const leader=node('span',null,'contents-leader');
      const number=node('span',null,'contents-page'); number.dataset.raw=block.pageLabel; highlighted(number,block.pageLabel,terms);
      entry.append(label,leader,number); text.append(entry);
    } else if (block.type === 'pre') {
      text.append(node('pre', block.text, 'table-pre'));
    } else {
      const paragraph = node('p', null, 'clean-para');
      paragraph.dataset.raw = block.text;
      if (!isPair) paragraph.dataset.blockId = `p${record.page}-b${index++}`;
      highlighted(paragraph, block.text, terms);
      text.append(paragraph);
    }
  }
  text.dataset.loaded = 'yes';
}
function createPageSection(doc, record, total, isPair = false, continuous = false) {
  const section = node('section', null, 'pdf-page');
  section.id = isPair ? `pair-page-${record.page}` : `page-${record.page}`;
  section.dataset.page = String(record.page);
  const head = node('div', null, 'pdf-page-head');
  head.append(node('h3', `${doc.language === 'CN' ? '中文' : '英文'} · ${plain(doc.kind)} · ${plain(doc.published)} · PDF 第 ${record.page} / ${total} 页${record.heading ? ' · ' + record.heading : ''}`));
  const source = pdfLink(doc, record.page);
  const sourceLink=sourceAnchor(source || '#', '打开原始 PDF 此页 ↗', 'btn subtle small reader-page-source');
  sourceLink.dataset.page=String(record.page);
  sourceLink.hidden=!source;
  head.append(sourceLink);
  if (!isPair) {
    const locate = node('button', '定位右侧 PDF', 'btn subtle small');
    locate.type = 'button';
    locate.addEventListener('click', async () => {
      if (state.readerMode !== 'pdf') await setReaderMode('pdf');
      jumpPage(record.page);
      syncPdfToPage(record.page, 0, true);
    });
    head.append(locate);
  }
  const cite = node('button', '复制引用', 'btn subtle small');
  cite.type = 'button';
  cite.addEventListener('click', () => navigator.clipboard?.writeText(`《${title(doc)}》，${plain(doc.kind)}，PDF 第 ${record.page} 页`));
  head.append(cite);
  const text = node('div', null, 'page-text');
  text.dataset.language = doc.language || '';
  section.append(head, text);
  if (!continuous) {
    const nav = node('div', null, 'page-navigation');
    const previous = node('button', '← 上一页', 'btn subtle small');
    previous.type = 'button'; previous.disabled = record.page <= 1;
    previous.addEventListener('click', () => isPair ? jumpPairPage(record.page - 1) : jumpPage(record.page - 1));
    const next = node('button', '下一页 →', 'btn subtle small');
    next.type = 'button'; next.disabled = record.page >= total;
    next.addEventListener('click', () => isPair ? jumpPairPage(record.page + 1) : jumpPage(record.page + 1));
    nav.append(previous, node('span', '中英文页码各自独立；请按原文核对内容'), next);
    section.append(nav);
    fillPageText(section, record, isPair);
  }
  return section;
}
function renderTextPage(container, doc, page, isPair = false) {
  const pages = isPair ? state.pairPages : state.pages;
  const record = pages.find(p => p.page === Number(page));
  container.replaceChildren();
  if (!record) { container.append(node('p', '该页暂无可读取文字。', 'hint')); return; }
  const section = createPageSection(doc, record, pages.length, isPair);
  container.append(section);
}
function disconnectReaderObservers() {
  for (const observer of [lazyObserver, pairLazyObserver]) observer?.disconnect();
  lazyObserver = pairLazyObserver = null;
  clearTimeout(pdfSyncTimer);
}
function renderContinuousPages(isPair = false) {
  const pages = isPair ? state.pairPages : state.pages;
  const doc = isPair ? state.pairDoc : state.selected;
  const pane = $(isPair ? 'reader-pair' : 'reader-body');
  const container = $(isPair ? 'reader-pair-body' : 'reader-body');
  if (!pages.length || !doc) return;
  if (isPair) pairLazyObserver?.disconnect();
  else lazyObserver?.disconnect();
  const fragment = document.createDocumentFragment();
  const byPage = new Map(pages.map(record => [Number(record.page), record]));
  for (const record of pages) fragment.append(createPageSection(doc, record, pages.length, isPair, true));
  container.replaceChildren(fragment);
  const current = isPair ? state.pairPage : state.currentPage;
  const target = container.querySelector(`#${isPair ? 'pair-' : ''}page-${current}`);
  if (target) {
    fillPageText(target, byPage.get(Number(current)), isPair);
    pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top - (isPair ? 42 : 0);
  }
  const lazy = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) {
      const section = entry.target;
      const record = byPage.get(Number(section.dataset.page));
      if (record) fillPageText(section, record, isPair);
      lazy.unobserve(section);
    }
  }, { root: pane, rootMargin: '550px 0px 550px 0px' });
  for (const section of container.querySelectorAll('.pdf-page')) lazy.observe(section);
  if (isPair) pairLazyObserver = lazy;
  else lazyObserver = lazy;
}
function jumpPairPage(page) {
  if (!state.pairPages.some(p => p.page === Number(page))) return;
  state.pairPage = Number(page);
  $('pair-page-select').value = String(page);
  if (state.readerMode === 'dual' && $(`pair-page-${page}`)) {
    const target = $(`pair-page-${page}`);
    if (target) {
      fillPageText(target, state.pairPages.find(p => p.page === Number(page)), true);
      const pane = $('reader-pair');
      pane.scrollTop = Math.max(0,target.offsetTop-34);
    }
  } else renderTextPage($('reader-pair-body'), state.pairDoc, page, true);
}
function renderToc() {
  const list = $('reader-toc-list'); list.replaceChildren();
  if (!state.chapters.length) { list.append(node('p','未识别固定章节；可使用页码跳转。','hint')); return; }
  const choices = $('toc-language-switch');
  const language = state.tocLanguage || state.selected.language;
  for (const button of choices.querySelectorAll('button')) {
    const value = button.dataset.language;
    button.disabled = value !== state.selected.language && !state.pairedChapters.length;
    button.classList.toggle('active', value === language);
    button.setAttribute('aria-pressed', String(value === language));
  }
  const otherByLabel = new Map(state.pairedChapters.filter(item=>item.printed).map(item=>[item.printed,item]));
  for (const [index,chapter] of state.chapters.entries()) {
    const other = otherByLabel.get(chapter.printed) ||
      (state.pairedChapters.length === state.chapters.length ? state.pairedChapters[index] : null) ||
      state.pairedChapters.find(item=>item.title===chapter.title);
    const cn = state.selected.language==='CN' ? chapter.title : other?.title;
    const en = state.selected.language==='EN' ? chapter.title : other?.title;
    const label = language==='BOTH' ? [...new Set([cn,en].filter(Boolean))].join(' / ') :
      (language==='EN' ? en : cn) || chapter.title;
    const targetPage = state.readerMode==='original' && state.pdfDoc!==state.selected ? other?.page : chapter.page;
    if (!targetPage) continue;
    const button = node('button',label);
    button.type = 'button'; button.dataset.page = String(targetPage);
    button.append(node('span',`P.${targetPage}`));
    button.addEventListener('click',()=>{
      if (state.readerMode === 'dual') {
        const pairChapter=state.pairExact ? other : extractProspectusToc(state.pairPages).find(item=>item.title===chapter.title);
        if (pairChapter) {
          scrollPauseUntil=Date.now()+500;
          jumpPage(chapter.page);
          jumpPairPage(pairChapter.page);
          return;
        }
      }
      jumpPage(targetPage);
    });
    list.append(button);
  }
  updateActiveChapter(state.currentPage);
}
function updateActiveChapter(page) {
  const active = [...$('reader-toc-list').querySelectorAll('button')].map(button=>Number(button.dataset.page)).filter(number=>number<=page).sort((a,b)=>a-b).at(-1);
  for (const button of $('reader-toc-list').querySelectorAll('button')) button.classList.toggle('active',Number(button.dataset.page)===active);
}
function linkPdfBlocks(page,items) {
  if (state.readerMode!=='pdf' || state.pdfDoc?.id !== state.selected?.id) return;
  const section = $(`page-${page}`);
  const record = state.pages.find(p=>Number(p.page)===page);
  if (!section || !record) return;
  fillPageText(section,record);
  const paragraphs = [...section.querySelectorAll('.clean-para')];
  const groups = mapParagraphsToItems(paragraphs.map(p=>p.dataset.raw),items.map(item=>item.text));
  groups.forEach((indices,index)=>{
    if (!indices.length) return;
    const id = paragraphs[index].dataset.blockId;
    for (const position of indices) items[position].element.dataset.blockId = id;
  });
}
function setHoverBlock(id) {
  if (hoveredBlock === id) return;
  if (hoveredBlock) for (const el of document.querySelectorAll(`[data-block-id="${hoveredBlock}"]`)) el.classList.remove('hover-linked');
  hoveredBlock = id;
  if (id) for (const el of document.querySelectorAll(`[data-block-id="${id}"]`)) el.classList.add('hover-linked');
}
function pageAtScroll(pane) {
  const children = pane === $('reader-pair') ? $('reader-pair-body').children : pane.children;
  if (!children.length) return {page:1,fraction:0};
  const offset = pane.scrollTop + 36;
  let low=0,high=children.length-1;
  while (low<high) {
    const mid=Math.ceil((low+high)/2);
    if (children[mid].offsetTop<=offset) low=mid; else high=mid-1;
  }
  const section=children[low];
  return {page:Number(section.dataset.page)||1,fraction:Math.max(0,Math.min(1,(offset-section.offsetTop)/Math.max(1,section.offsetHeight)))};
}
function lockScroll(source,duration=140) {
  scrollLock=source;
  clearTimeout(scrollLockTimer);
  scrollLockTimer=setTimeout(()=>{scrollLock=null;},duration);
}
function onReaderScroll(source) {
  const paused = Date.now()<scrollPauseUntil;
  if (!paused && source==='left' && state.readerMode!=='original' && $('reader-body').firstElementChild?.dataset.page) {
    const {page}=pageAtScroll($('reader-body'));
    state.currentPage=page;
    $('page-select').value=String(page);
    updateActiveChapter(page);
    if (state.selected) setHash(state.selected,page,true);
  }
  if (!paused && source==='pair' && state.readerMode==='dual' && $('reader-pair-body').children.length) {
    state.pairPage=pageAtScroll($('reader-pair')).page;
    $('pair-page-select').value=String(state.pairPage);
  }
  if (source==='right' && pdfReader?.pdf && scrollLock!=='right') {
    const {page}=pageAtScroll($('reader-pdf-pages'));
    updatePdfPageField(page);
    if (state.readerMode==='original') {
      state.currentPage=page;
      updateActiveChapter(page);
      if (state.pdfDoc===state.selected) setHash(state.selected,page,true);
      return;
    }
  }
  if (!state.syncScroll || scrollLock === source || Date.now()<scrollPauseUntil) return;
  const left=$('reader-body');
  if (state.readerMode==='dual' && (source==='left' || source==='pair')) {
    const pair=$('reader-pair');
    const from=source==='left'?left:pair, to=source==='left'?pair:left;
    const targetLock=source==='left'?'pair':'left';
    let top;
    if (state.pages.length===state.pairPages.length) {
      const position=pageAtScroll(from);
      const section=$(source==='left'?`pair-page-${position.page}`:`page-${position.page}`);
      if (section) top=section.offsetTop+section.offsetHeight*position.fraction-(source==='left'?42:0);
    }
    if (top===undefined) top=from.scrollTop/Math.max(1,from.scrollHeight-from.clientHeight)*Math.max(0,to.scrollHeight-to.clientHeight);
    lockScroll(targetLock);
    to.scrollTo({top,behavior:'instant'});
    return;
  }
  if (state.readerMode!=='pdf' || !['left','right'].includes(source)) return;
  const right=$('reader-pdf-pages');
  if (!right.children.length) return;
  if (state.pdfDoc?.id!==state.selected?.id) {
    const from=source==='left'?left:right, to=source==='left'?right:left;
    const fraction=from.scrollTop/Math.max(1,from.scrollHeight-from.clientHeight);
    lockScroll(source==='left'?'right':'left');
    to.scrollTo({top:fraction*Math.max(0,to.scrollHeight-to.clientHeight),behavior:'instant'});
    return;
  }
  const position=pageAtScroll(source==='left'?left:right);
  if (source==='left') {
    syncPdfToPage(position.page,position.fraction,true);
  } else {
    const section=$(`page-${position.page}`);
    if (!section) return;
    lockScroll('left');
    left.scrollTo({top:section.offsetTop+section.offsetHeight*position.fraction-36,behavior:'instant'});
    state.currentPage=position.page;
    $('page-select').value=String(position.page);
    updateActiveChapter(position.page);
    if (state.selected) setHash(state.selected,position.page,true);
  }
}
function hasPdfMode() { return state.readerMode==='pdf' || state.readerMode==='original'; }
function updatePdfPageField(page) {
  $('pdf-page-number-input').value=page;
  const raw=pdfRawUrl(state.pdfDoc);
  if (raw) $('reader-pdf-open').href=buildPdfUrl(raw,page);
}
function pdfRawUrl(doc) { return doc ? localPdfLink(doc) || safeOfficial(doc.source_url) : null; }
function refreshPdfLinks() {
  const doc=hasPdfMode() ? state.pdfDoc : state.selected;
  const raw=pdfRawUrl(doc);
  const max=hasPdfMode() && pdfReader?.pdf ? pdfReader.pdf.numPages : Infinity;
  const current=Math.min(state.currentPage,max);
  const open=$('reader-pdf-open');
  open.hidden=!raw;
  if (raw) open.href=buildPdfUrl(raw,current);
  for (const link of $('reader-body').querySelectorAll('.reader-page-source')) {
    const page=Math.min(Number(link.dataset.page),max);
    link.hidden=!raw;
    if (raw) link.href=buildPdfUrl(raw,page);
  }
}
async function renderPdfPanel() {
  if (!state.selected || !hasPdfMode()) return;
  const doc=state.pdfDoc || state.selected;
  const requestedPage=state.currentPage;
  const local=localPdfLink(doc);
  const raw=pdfRawUrl(doc);
  const pair=state.exactPairDoc;
  $('reader-mode-note').textContent=state.readerMode==='original' ? '纯 PDF 原件 · 按实际页码阅读' : doc.id===state.selected.id ? '左侧为提取文字，右侧为同一份原始 PDF。' : `左侧${state.selected.language==='CN'?'中文':'英文'}正文，右侧${doc.language==='CN'?'中文':'英文'}原件；两种语言页码不逐页对应。`;
  $('pdf-language-switch').hidden=!pair;
  for (const language of ['CN','EN']) {
    const button=$('pdf-language-'+language.toLowerCase());
    const candidate=[state.selected,pair].find(item=>item?.language===language);
    button.classList.toggle('active',doc.language===language);
    button.disabled=!candidate || !pdfRawUrl(candidate);
  }
  const localHost=['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  if (!localHost && raw) {
    // Official HKEX PDFs do not allow cross-origin reads from a public page, so
    // do not make a doomed fetch attempt; keep the original-PDF link instead.
    $('reader-pdf-note').textContent='公开页面不直接加载官方 PDF（跨站限制）；请点右上「在新标签打开」查看原件。';
    $('reader-pdf-pages').replaceChildren();
    refreshPdfLinks();
    return;
  }
  $('reader-pdf-note').textContent = raw ? 'PDF.js 正在读取原件…' : '该历史文件暂缺可核对的公开 PDF 直链。';
  refreshPdfLinks();
  pdfReader ||= new PdfCanvasReader($('reader-pdf-pages'),{
    onText:linkPdfBlocks,
    onScroll:()=>onReaderScroll('right'),
    onError:error=>{ $('reader-pdf-note').textContent=`PDF.js 无法显示：${error.message}。请打开原件链接。`; }
  });
  await pdfReader.open(raw);
  if (hasPdfMode() && state.pdfDoc===doc && raw && pdfReader.pdf) {
    $('reader-pdf-note').textContent=`PDF.js · ${pdfReader.pdf.numPages} 页 · ${local?'本机归档':'官方原件'}`;
    $('pdf-zoom-label').textContent='100%';
    $('pdf-page-number-input').max=pdfReader.pdf.numPages;
    renderToc();
    refreshPdfLinks();
    syncPdfToPage(state.readerMode==='original' ? requestedPage : state.currentPage,0,true);
  }
}
function syncPdfToPage(page,fraction=0,immediate=false) {
  if (!hasPdfMode() || !state.pdfDoc || !pdfReader?.pdf) return;
  const raw=pdfRawUrl(state.pdfDoc);
  if (!raw) return;
  const targetPage=Math.max(1,Math.min(Number(page)||1,pdfReader.pdf.numPages));
  clearTimeout(pdfSyncTimer);
  const align = () => {
    lockScroll('right');
    const pane = $('reader-pdf-pages');
    const section = $(`pdf-canvas-page-${targetPage}`);
    if (section) pane.scrollTop=section.offsetTop+section.offsetHeight*fraction-(fraction ? 36 : 0);
    updatePdfPageField(targetPage);
  };
  if (immediate) align();
  else pdfSyncTimer=setTimeout(align,80);
}
async function setReaderMode(mode) {
  const requestedDocument = state.selected;
  if (mode === 'dual') {
    if (!state.pairDoc) { $('reader-mode-note').textContent = '同企业尚无可阅读的另一语言 PDF。'; return; }
    if (!state.pairPages.length) {
      const pair = state.pairDoc;
      $('reader-mode-note').textContent = '正在读取另一语言版本…';
      try {
        const res = await fetch(asset(pair.pages));
        const payload = JSON.parse(await responseText(res));
        if (state.pairDoc !== pair || state.selected !== requestedDocument) return;
        if (payload.sha256 !== pair.sha256 || !Array.isArray(payload.pages)) throw new Error('对应版本校验失败');
        state.pairPages = payload.pages;
        const select = $('pair-page-select'); select.replaceChildren();
        for (const page of payload.pages) { const opt = node('option', `第 ${page.page} 页`); opt.value = String(page.page); select.append(opt); }
        state.pairPage = 1;
      } catch (error) { $('reader-mode-note').textContent = `对应版本无法读取：${error.message}`; return; }
    }
    $('reader-pair-label').textContent = `${state.pairDoc.language === 'CN' ? '中文' : '英文'} · ${plain(state.pairDoc.kind)} · ${plain(state.pairDoc.published)} · ${title(state.pairDoc)}`;
    $('reader-mode-note').textContent = state.pairExact ? '同申请、阶段和日期的中英文原文；页码独立，不代表逐段对齐。' : '同企业其他日期或阶段的语言版本；仅供比较，不视为同一披露版本。';
  } else if (!hasPdfMode()) {
    state.pdfDoc=state.selected;
  }
  state.readerMode = mode;
  if (mode==='dual') scrollPauseUntil=Date.now()+400;
  disconnectReaderObservers();
  state.toolsOpen = false;
  $('reader-layout').classList.add('split-mode');
  $('reader-layout').classList.remove('tools-open');
  $('reader-tools-toggle').hidden = mode === 'original';
  $('reader-sync-toggle').hidden = mode === 'original';
  $('reader-sync-toggle').textContent=`同步滚动：${state.syncScroll?'开':'关'}`;
  $('reader-tools-toggle').textContent = '显示工具栏';
  $('reader-stage').classList.toggle('dual', mode === 'dual');
  $('reader-stage').classList.toggle('pdf-mode', mode !== 'dual');
  $('reader-stage').classList.toggle('original-mode', mode === 'original');
  $('reader-body').hidden = mode === 'original';
  $('reader-pair').hidden = mode !== 'dual';
  $('reader-pdf').hidden = mode === 'dual';
  for (const key of ['original', 'dual', 'pdf']) $('reader-mode-' + key).classList.toggle('active', mode === key);
  if (mode !== 'original') {
    renderContinuousPages();
    if (mode === 'dual') renderContinuousPages(true);
  }
  renderToc();
  if (hasPdfMode()) await renderPdfPanel();
  else { pdfReader?.disposeDocument(); refreshPdfLinks(); }
}
function jumpPage(page, writeHash = true) {
  page=Number(page);
  if (state.readerMode==='original') {
    const max=pdfReader?.pdf?.numPages || state.pages.length;
    page=Math.max(1,Math.min(max,page||1));
  } else if (!state.pages.some(p=>p.page===page)) return;
  state.currentPage=page;
  if (state.readerMode !== 'original' && $(`page-${page}`)) {
    const target = $(`page-${page}`);
    const pane = $('reader-body');
    fillPageText(target, state.pages.find(p => p.page === Number(page)));
    lockScroll('left');
    pane.scrollTop=target.offsetTop;
  }
  $('page-select').value = String(page);
  updateActiveChapter(Number(page));
  if (hasPdfMode()) syncPdfToPage(page,0,true);
  if (state.readerMode === 'pdf') refreshPdfLinks();
  if (writeHash && state.selected) setHash(state.selected, page);
}
function updateFind(scroll = false) {
  const terms = parseQuery($('document-query').value);
  state.currentMatches = terms.length ? state.pages.filter(p => matches(reflowPdfText(p.text || '').join(' '), terms)).map(p => p.page) : [];
  for (const element of $('reader-body').querySelectorAll('.clean-para,.contents-entry [data-raw],.md-table [data-raw],.extracted-table [data-raw]')) highlighted(element, element.dataset.raw || '', terms);
  state.matchIndex = -1;
  $('document-find-status').textContent = terms.length ? `共 ${state.currentMatches.length} 页命中` : '输入关键词或引号短语';
  $('previous-match').disabled = $('next-match').disabled = !state.currentMatches.length;
  if (scroll && state.currentMatches.length) jumpPage(state.currentMatches[0]);
}
function cycleMatch(step) {
  if (!state.currentMatches.length) return;
  state.matchIndex = state.matchIndex < 0 ? (step > 0 ? 0 : state.currentMatches.length - 1) : (state.matchIndex + step + state.currentMatches.length) % state.currentMatches.length;
  jumpPage(state.currentMatches[state.matchIndex]);
  $('document-find-status').textContent = `第 ${state.matchIndex + 1} / ${state.currentMatches.length} 个命中页`;
}

async function openDocument(doc, page = 1, query = '', writeHash = true) {
  switchView('reader');
  $('nav-reader').hidden = false;
  $('nav-reader-title').textContent = title(doc);

  if (state.selected?.id === doc.id && state.pages.length) {
    if (state.readerMode==='pdf' && state.pdfDoc?.id!==doc.id) { state.pdfDoc=doc; await renderPdfPanel(); }
    $('document-query').value = query;
    updateFind();
    jumpPage(page, writeHash);
    return;
  }

  state.loadController?.abort();
  disconnectReaderObservers();
  const controller = new AbortController();
  state.loadController = controller;
  state.selected = doc;
  state.pdfDoc = doc;
  state.pages = [];
  const exactPair = state.catalog.documents.find(o => o.id !== doc.id && o.pair_key && o.pair_key === doc.pair_key && o.language !== doc.language);
  const alternatives = state.catalog.documents.filter(o => o.id !== doc.id && o.profile_id === doc.profile_id && o.language !== doc.language);
  state.pairExact = Boolean(exactPair);
  state.exactPairDoc = exactPair || null;
  state.pairDoc = exactPair || alternatives.find(o => o.kind === doc.kind) || alternatives[0] || null;
  state.pairPages = [];
  state.pairPage = 1;
  $('reader-pair-body').replaceChildren();
  pdfReader?.disposeDocument();
  $('reader-mode-dual').disabled = !state.pairDoc;
  if (state.readerMode === 'dual' && !state.pairDoc) state.readerMode='pdf';
  $('reader-body').replaceChildren(node('p', '正在载入文档…', 'hint'));

  try {
    const res = await fetch(asset(doc.pages), { signal: controller.signal });
    const payload = JSON.parse(await responseText(res));
    if (controller.signal.aborted) return;
    if (payload.sha256 !== doc.sha256 || !Array.isArray(payload.pages)) throw new Error('正文与目录标识不一致。');
    state.pages = payload.pages;
    state.chapters = extractProspectusToc(state.pages);
    state.pairedChapters = [];
    state.tocLanguage = null;
    renderToc();
    if (state.exactPairDoc) {
      const pair = state.exactPairDoc;
      fetch(asset(pair.pages), {signal:controller.signal}).then(responseText).then(JSON.parse).then(payload=>{
        if (controller.signal.aborted || payload.sha256!==pair.sha256 || !Array.isArray(payload.pages)) return;
        state.pairedChapters=extractProspectusToc(payload.pages);
        renderToc();
      }).catch(()=>{});
    }

    const head = $('reader-header');
    head.replaceChildren(node('h2', title(doc)));
    const acts = node('div', null, 'row-actions');
    const official = safeOfficial(doc.source_url), local = localPdfLink(doc);
    if (official) acts.append(sourceAnchor(official, '官方 PDF ↗', 'btn subtle small'));
    if (local) acts.append(sourceAnchor(local, '本地原件 ↗', 'btn subtle small'));
    const dl = node('a', '下载 Markdown', 'btn subtle small');
    dl.href = doc.markdown_from_pages ? '#' : asset(doc.markdown);
    dl.download = `${doc.sha256}.md`;
    dl.addEventListener('click', e => downloadMarkdown(doc, dl, e));
    acts.append(dl);
    head.append(acts);

    const toc = $('page-select');
    toc.replaceChildren();
    for (const p of state.pages) {
      const opt = node('option', `第 ${p.page} 页${p.heading ? ' · ' + p.heading : ''}`);
      opt.value = String(p.page);
      toc.append(opt);
    }

    const meta = $('reader-meta');
    meta.replaceChildren();
    const metaFields = [['发布日期', doc.published], ['行业', doc.industry], ['上市规则', doc.listing_rules], ['申报会计师', doc.accountants], ['保荐券商', doc.sponsors]];
    for (const [k, v] of metaFields) if (plain(v)) meta.append(node('p', `${k}：${plain(v)}`));
    if (!official) meta.append(node('p', '官网 PDF 直链暂缺；本地原件可在 PDF 对照模式查看。', 'hint'));
    if (state.pairDoc) {
      const b = node('button', `打开 ${plain(state.pairDoc.language)} 版本`, 'btn subtle small');
      b.style.marginTop = '8px';
      b.addEventListener('click', () => openDocument(state.pairDoc, 1));
      meta.append(b);
    }

    $('document-query').value = query;
    updateFind();
    if (state.pages.length) jumpPage(state.pages.some(p => p.page === Number(page)) ? Number(page) : state.pages[0].page, writeHash);
    if (state.readerMode === 'dual') await setReaderMode('dual');
    else if (hasPdfMode()) await setReaderMode(state.readerMode);
  } catch (e) {
    if (e.name !== 'AbortError') $('reader-body').replaceChildren(node('p', e.message, 'hint'));
  }
}

/* 事件绑定与初始化 */
function onFilterChange() {
  cancelSearch('筛选已更改，请重新搜索正文。');
  $('table-section').hidden = false;
  $('search-results-section').hidden = true;
  filterCatalogue();
}

async function restoreHash() {
  if (!state.catalog) return;
  const params = new URLSearchParams(location.hash.slice(1));
  const doc = state.catalog.documents.find(d => d.id === params.get('doc'));
  if (doc) await openDocument(doc, Math.max(1, Number(params.get('page')) || 1), '', false);
  else switchView('library');
}

async function initialize() {
  try {
    const res = await fetch(new URL('catalog.json', document.baseURI));
    if (!res.ok) throw new Error(`目录读取失败 (${res.status})`);
    const catalog = await res.json();
    if (!Array.isArray(catalog.documents)) throw new Error('目录格式错误');
    state.catalog = catalog;

    $('stats').textContent = `${catalog.documents.length.toLocaleString()} 份文件 · ${catalog.generated_at ? '更新于 ' + String(catalog.generated_at).slice(0, 10) : '本地资料库'}`;
    fillOptions('language-filter', 'language');
    fillOptions('kind-filter', 'kind');
    fillOptions('industry-filter', 'industry');
    fillOptions('rule-filter', 'listing_rules');

    filterCatalogue();
    updateDashboard();
    updateCoverage();

    $('coverage-query').addEventListener('input', () => { coverageLimit = 50; renderCoverageRows(); });
    $('coverage-filter').addEventListener('change', () => { coverageLimit = 50; renderCoverageRows(); });
    $('coverage-more').addEventListener('click', () => { coverageLimit += 50; renderCoverageRows(); });

    // 模式切换
    for (const btn of document.querySelectorAll('.mode-switch .mode-btn')) {
      btn.addEventListener('click', () => {
        state.mode = btn.dataset.mode;
        document.querySelectorAll('.mode-switch .mode-btn').forEach(b => b.classList.toggle('active', b === btn));
        if (state.mode === 'metadata') {
          cancelSearch('');
          $('table-section').hidden = false;
          $('search-results-section').hidden = true;
          filterCatalogue();
        }
      });
    }

    $('search-form').addEventListener('submit', e => { e.preventDefault(); startSearch(); });
    $('query').addEventListener('input', () => { if (state.mode === 'metadata') filterCatalogue(); });
    $('cancel-search').addEventListener('click', () => cancelSearch());
    $('back-to-table').addEventListener('click', () => { $('search-results-section').hidden = true; $('table-section').hidden = false; });

    for (const id of ['name-filter', 'institution-filter', 'language-filter', 'kind-filter', 'industry-filter', 'rule-filter', 'sort-select']) {
      $(id).addEventListener($(id).tagName === 'INPUT' ? 'input' : 'change', onFilterChange);
    }
    $('reset-filters').addEventListener('click', () => {
      for (const id of ['name-filter', 'institution-filter', 'language-filter', 'kind-filter', 'industry-filter', 'rule-filter']) $(id).value = '';
      $('query').value = '';
      onFilterChange();
    });

    $('toggle-dashboard').addEventListener('click', () => {
      const body = $('dashboard-body');
      body.hidden = !body.hidden;
      $('toggle-dashboard').textContent = body.hidden ? '展开看板' : '收起看板';
    });

    $('nav-library').addEventListener('click', () => { history.pushState(null, '', '#'); switchView('library'); });
    $('brand-home').addEventListener('click', () => { history.pushState(null, '', '#'); switchView('library'); });
    $('nav-reader').addEventListener('click', () => switchView('reader'));
    $('reader-back').addEventListener('click', () => { history.pushState(null, '', '#'); switchView('library'); });

    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer-backdrop').addEventListener('click', closeDrawer);
    $('page-select').addEventListener('change', () => jumpPage(Number($('page-select').value)));
    $('pair-page-select').addEventListener('change', () => jumpPairPage(Number($('pair-page-select').value)));
    for (const mode of ['original', 'dual', 'pdf']) $('reader-mode-' + mode).addEventListener('click', () => setReaderMode(mode));
    $('reader-tools-toggle').addEventListener('click', () => {
      state.toolsOpen = !state.toolsOpen;
      $('reader-layout').classList.toggle('tools-open', state.toolsOpen);
      $('reader-tools-toggle').textContent = state.toolsOpen ? '隐藏工具栏' : '显示工具栏';
    });
    $('toc-language-switch').addEventListener('click',event=>{
      const button=event.target.closest('button[data-language]');
      if (button && !button.disabled) {
        state.tocLanguage=button.dataset.language;
        renderToc();
      }
    });
    $('pdf-page-number-input').addEventListener('change',event=>jumpPage(event.target.value));
    $('reader-toc-toggle').addEventListener('click',()=>{
      state.tocOpen=!state.tocOpen;
      $('reader-layout').classList.toggle('toc-closed',!state.tocOpen);
      $('reader-toc-toggle').textContent=state.tocOpen?'收起章节':'显示章节';
      if (hasPdfMode()) requestAnimationFrame(()=>pdfReader?.setZoom(pdfReader.zoom));
    });
    $('reader-sync-toggle').addEventListener('click',()=>{
      state.syncScroll=!state.syncScroll;
      $('reader-sync-toggle').textContent=`同步滚动：${state.syncScroll?'开':'关'}`;
    });
    $('reader-body').addEventListener('scroll',()=>onReaderScroll('left'),{passive:true});
    $('reader-pair').addEventListener('scroll',()=>onReaderScroll('pair'),{passive:true});
    $('reader-body').addEventListener('pointerover',event=>setHoverBlock(event.target.closest('[data-block-id]')?.dataset.blockId || null));
    $('reader-body').addEventListener('pointerout',event=>{if (!event.relatedTarget?.closest?.('[data-block-id]')) setHoverBlock(null);});
    $('reader-pdf-pages').addEventListener('pointerover',event=>setHoverBlock(event.target.closest('[data-block-id]')?.dataset.blockId || null));
    $('reader-pdf-pages').addEventListener('pointerout',event=>{if (!event.relatedTarget?.closest?.('[data-block-id]')) setHoverBlock(null);});
    $('reader-body').addEventListener('click',event=>{
      const id=event.target.closest('[data-block-id]')?.dataset.blockId;
      const target=id&&$('reader-pdf-pages').querySelector(`[data-block-id="${id}"]`);
      if (!target || state.readerMode!=='pdf') return;
      lockScroll('right',800);
      $('reader-pdf-pages').scrollTo({top:target.getBoundingClientRect().top-$('reader-pdf-pages').getBoundingClientRect().top+$('reader-pdf-pages').scrollTop-$('reader-pdf-pages').clientHeight/2,behavior:'smooth'});
    });
    $('reader-pdf-pages').addEventListener('click',event=>{
      const id=event.target.closest('[data-block-id]')?.dataset.blockId;
      const target=id&&$('reader-body').querySelector(`[data-block-id="${id}"]`);
      if (!target) return;
      lockScroll('left',800);
      $('reader-body').scrollTo({top:target.getBoundingClientRect().top-$('reader-body').getBoundingClientRect().top+$('reader-body').scrollTop-$('reader-body').clientHeight/2,behavior:'smooth'});
    });
    $('pdf-zoom-out').addEventListener('click',()=>{if(pdfReader){pdfReader.setZoom(pdfReader.zoom/1.2);$('pdf-zoom-label').textContent=`${Math.round(pdfReader.zoom*100)}%`;}});
    $('pdf-zoom-in').addEventListener('click',()=>{if(pdfReader){pdfReader.setZoom(pdfReader.zoom*1.2);$('pdf-zoom-label').textContent=`${Math.round(pdfReader.zoom*100)}%`;}});
    $('pdf-fit-width').addEventListener('click',()=>{if(pdfReader){pdfReader.fitWidth();$('pdf-zoom-label').textContent='100%';}});
    for (const language of ['CN','EN']) $('pdf-language-'+language.toLowerCase()).addEventListener('click',async()=>{
      const doc=[state.selected,state.exactPairDoc].find(item=>item?.language===language);
      if (!doc || !pdfRawUrl(doc) || state.pdfDoc?.id===doc.id) return;
      state.pdfDoc=doc;
      scrollPauseUntil=Date.now()+500;
      await renderPdfPanel();
    });
    $('document-query').addEventListener('input', () => updateFind());
    $('document-query').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); cycleMatch(e.shiftKey ? -1 : 1); } });
    $('previous-match').addEventListener('click', () => cycleMatch(-1));
    $('next-match').addEventListener('click', () => cycleMatch(1));

    window.addEventListener('hashchange', restoreHash);
    window.addEventListener('popstate', restoreHash);
    await restoreHash();
  } catch (error) {
    $('stats').textContent = '资料库未就绪';
    $('doc-tbody').innerHTML = `<tr><td colspan="7" style="padding:24px;color:#dc2626">${error.message}</td></tr>`;
  }
}

initialize();
