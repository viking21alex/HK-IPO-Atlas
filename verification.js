const STATUS_LABELS = {
  complete: '完整（中英招股章程）',
  listing_document: '介绍上市文件',
  partial: '只有一語',
  missing: '未取到',
  na_no_document: '官方無招股章程日期'
};
const STATUS_ORDER = ['missing', 'partial', 'na_no_document', 'listing_document', 'complete'];
const EXTRA_LABELS = {
  listing_not_proceeded: '全球发售及上市未能进行',
  postponed: '全球发售已延期',
  listed_after_cutoff: '已公布配售结果，上市晚于报告截止日',
  pending_listing: '招股章程已发布，上市晚于报告截止日／待上市',
  earlier_version: '同一公司较早的招股章程',
  not_in_report_manual: '官方报告未列，需人工确认'
};
const SOURCE_LABELS = {
  application: '上市申请页（AP／PHIP）',
  listed: '上市公司资料',
  official: '官方来源'
};
const $ = id => document.getElementById(id);
const state = { data: null, year: '', status: '', query: '' };

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function fmt(value) { return value == null || value === '' ? '—' : String(value); }
function localHost() {
  return ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}
function readerLink(sha) {
  return './#doc=' + encodeURIComponent(sha) + '&page=1';
}
function officialLink(url, label) {
  const a = node('a', label, 'verify-link');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function localCell(doc) {
  const cell = node('td');
  if (!doc) { cell.textContent = '—'; return cell; }
  const head = node('span');
  const reader = node('a', `${fmt(doc.pages)} 页`, 'verify-link');
  reader.href = readerLink(doc.sha256);
  reader.title = doc.url || '';
  head.append(reader);
  if (doc.url) head.append(document.createTextNode(' · '), officialLink(doc.url, '原件 ↗'));
  cell.append(head);
  cell.append(node('span', `${fmt(doc.published)} · ${doc.kind === 'ListingDocument' ? '介绍上市文件' : '招股章程'}`, 'verify-sub'));
  cell.append(node('span', String(doc.sha256 || '').slice(0, 12), 'verify-sha'));
  return cell;
}
function sourceCell(row) {
  const cell = node('td');
  cell.append(node('span', `Excel 年表 ${row.row_cn || '—'} / ${row.row_en || '—'} 行`, 'verify-sub'));
  const codes = [...new Set(Object.values(row.local).map(doc => doc.source).filter(Boolean))];
  for (const code of codes) cell.append(node('span', SOURCE_LABELS[code] || code, 'src-tag ' + code));
  if (!codes.length) cell.append(node('span', '官方 N/A · 本机无文件', 'verify-sub'));
  return cell;
}
function renderCards() {
  const s = state.data.summary;
  const cards = [
    ['官方新上市报告公司', s.official, 'info', `${state.data.official.years.join(' / ')} 年`],
    ['完整（中英招股章程）', s.complete, 'ok', `${s.complete_pct}% of 有招股章程日期`],
    ['介绍上市文件', s.listing_document, 'info', '非正式招股章程'],
    ['未取到', s.missing, s.missing ? 'bad' : 'ok', '官方有日期但本机没有'],
    ['官方无招股章程日期', s.na_no_document, '', '介绍上市／转板／De-SPAC'],
    ['本机招股章程', s.local_prospectus_docs, '', `对应官方 ${s.matched_prospectus_docs} · 额外 ${s.extra_docs} · 较早 ${s.extra_version_docs}`]
  ];
  const wrap = $('verify-cards');
  wrap.replaceChildren();
  for (const [label, value, tone, note] of cards) {
    const card = node('div', null, 'verify-card ' + (tone || ''));
    card.append(node('strong', Number(value).toLocaleString()), node('span', label), node('small', note, 'verify-sub'));
    wrap.append(card);
  }
}
function renderPeriod() {
  const s = state.data.summary;
  const cutoffs = Object.entries(state.data.cutoffs || {})
    .sort().map(([year, value]) => `${year} 年：${value || '未标示'}`).join(' · ');
  $('verify-stamp').textContent = `核对于 ${state.data.generated_at.replace('T', ' ').slice(0, 16)}（香港时间）`;
  $('verify-period').textContent = `官方报告截止日：${cutoffs} · 官方文件 ${state.data.official.files.length} 份 · 官方公司 ${s.official} 家 · 本机招股章程 ${s.local_prospectus_docs} 份。`;
  const pct = s.complete_pct;
  $('verify-conclusion').textContent =
    `结论：官方新上市报告列入 ${s.official} 家，其中 ${s.complete} 家中英招股章程齐全（${pct}%），` +
    `${s.listing_document} 家为介绍上市／转板文件而非招股章程，${s.na_no_document} 家官方标示无招股章程日期，` +
    `${s.missing} 家未取到；另有 ${s.extra_stocks} 家招股章程已归档但官方报告未列（全球发售延期／不进行或上市晚于截止日），` +
    `${s.extra_versions} 份同一公司较早版本单独保留。`;
}
function fillFilters() {
  const year = $('verify-year');
  for (const item of state.data.official.years) {
    const option = node('option', `${item} 年`);
    option.value = String(item);
    year.append(option);
  }
  const status = $('verify-status');
  for (const code of STATUS_ORDER) {
    const count = state.data.rows.filter(row => row.status === code).length;
    if (!count) continue;
    const option = node('option', `${STATUS_LABELS[code]}（${count}）`);
    option.value = code;
    status.append(option);
  }
}
function rowText(row) {
  return [row.code, row.name_cn, row.name_en, row.prospectus_date, row.listing_date,
    ...(row.channels || []), ...(row.reasons || []).map(reason => reason.label)].join(' ').toLowerCase();
}
function renderRows() {
  const body = $('verify-body');
  body.replaceChildren();
  const rows = state.data.rows.filter(row => {
    if (state.year && String(row.year) !== state.year) return false;
    if (state.status && row.status !== state.status) return false;
    if (state.query && !rowText(row).includes(state.query)) return false;
    return true;
  });
  $('verify-count').textContent = `符合条件 ${rows.length} 家 / 全部 ${state.data.rows.length} 家`;
  for (const row of rows) {
    const tr = node('tr');
    tr.append(node('td', row.code));
    const company = node('td');
    company.append(node('strong', row.name_cn || row.name_en));
    if (row.name_cn && row.name_en) company.append(node('span', row.name_en, 'verify-sub'));
    tr.append(company);
    tr.append(node('td', fmt(row.listing_date)));
    tr.append(node('td', fmt(row.prospectus_date)));
    tr.append(sourceCell(row));
    tr.append(localCell(row.local.CN));
    tr.append(localCell(row.local.EN));
    const result = node('td');
    result.append(node('span', STATUS_LABELS[row.status], 'badge ' + row.status));
    for (const reason of row.reasons || []) {
      result.append(node('span', reason.label, 'verify-sub'));
    }
    tr.append(result);
    body.append(tr);
  }
  if (!rows.length) {
    const tr = node('tr');
    const td = node('td', '没有符合条件的记录。', 'hint');
    td.colSpan = 8;
    tr.append(td);
    body.append(tr);
  }
}
function renderExtras() {
  const body = $('verify-extra-body');
  body.replaceChildren();
  $('verify-extra-count').textContent = `${state.data.extras.length} 家 · ${state.data.summary.extra_docs} 份文件`;
  for (const extra of state.data.extras) {
    const tr = node('tr');
    tr.append(node('td', extra.code));
    const company = node('td');
    company.append(node('strong', extra.name_cn || extra.name_en || extra.name));
    if (extra.name_en && extra.name_en !== extra.name_cn) company.append(node('span', extra.name_en, 'verify-sub'));
    tr.append(company);
    tr.append(node('td', extra.prospectus_dates.join(' / ')));
    const langs = extra.languages.map(lang => `${lang} ${extra.pages[lang] || '?'} 页`).join(' / ');
    const sources = [...new Set(Object.values(extra.sources || {}))].join('、');
    tr.append(node('td', sources ? `${langs} · ${sources}` : langs));
    tr.append(node('td', extra.reason, 'verify-reason'));
    const evidence = node('td');
    for (const item of extra.evidence || []) {
      const line = node('div', null, 'verify-evidence');
      line.append(node('span', `${item.date || ''} `, 'verify-sha'));
      line.append(officialLink(item.url, item.title.length > 78 ? item.title.slice(0, 78) + '…' : item.title));
      evidence.append(line);
    }
    if (!evidence.childElementCount) evidence.textContent = '—';
    tr.append(evidence);
    body.append(tr);
  }
}
function renderVersions() {
  const body = $('verify-version-body');
  body.replaceChildren();
  for (const version of state.data.extra_versions) {
    const tr = node('tr');
    tr.append(node('td', version.code));
    tr.append(node('td', version.name_cn));
    tr.append(node('td', version.prospectus_date));
    tr.append(node('td', version.official_date));
    tr.append(node('td', version.language));
    tr.append(node('td', fmt(version.pages)));
    const link = node('td');
    link.append(officialLink(version.url, '官方原件 ↗'));
    tr.append(link);
    body.append(tr);
  }
  if (!body.childElementCount) {
    const tr = node('tr');
    const td = node('td', '没有较早版本。', 'hint');
    td.colSpan = 7;
    tr.append(td);
    body.append(tr);
  }
}
function renderChannels() {
  const body = $('verify-channel-body');
  if (!body) return;
  body.replaceChildren();
  for (const channel of state.data.source_channels || []) {
    const tr = node('tr');
    tr.append(node('td', channel.label));
    tr.append(node('td', channel.use));
    const example = node('td');
    example.append(officialLink(channel.example, channel.example_text));
    example.append(node('span', channel.example, 'verify-sha'));
    tr.append(example);
    tr.append(node('td', channel.note, 'verify-reason'));
    body.append(tr);
  }
}
function renderExample() {
  const example = state.data.example;
  const body = $('verify-example-body');
  if (!body || !example) return;
  if (example.name) $('verify-example-name').textContent = `${example.name} ${example.code}`;
  body.replaceChildren();
  for (const row of example.rows || []) {
    const tr = node('tr');
    tr.append(node('td', row.label));
    tr.append(node('td', (row.dates || []).join(' / ')));
    for (const language of ['CN', 'EN']) {
      const cell = node('td');
      const doc = (row.docs || {})[language];
      if (doc) {
        cell.append(node('span', doc.source, 'src-tag ' + (doc.source_code || 'official')));
        cell.append(node('span', doc.published, 'verify-sub'));
        cell.append(officialLink(doc.url, '官方原件 ↗'));
      } else {
        cell.textContent = '—';
      }
      tr.append(cell);
    }
    body.append(tr);
  }
}
function renderSources() {
  const body = $('verify-source-body');
  body.replaceChildren();
  for (const file of state.data.official.files) {
    const tr = node('tr');
    tr.append(node('td', file.year));
    tr.append(node('td', file.language));
    const cell = node('td');
    cell.append(officialLink(file.url, file.url.split('/').pop()));
    tr.append(cell);
    tr.append(node('td', file.fetched_at_hkt || (file.fetched_at || '').replace('T', ' ').slice(0, 16)));
    tr.append(node('td', fmt(file.rows)));
    tr.append(node('td', fmt(file.cutoff)));
    const sha = node('td', String(file.sha256 || '').slice(0, 24), 'verify-sha');
    sha.title = file.sha256 || '';
    tr.append(sha);
    body.append(tr);
  }
}
function setupExcel() {
  if (!localHost() || !state.data.workbook) return;
  const link = $('verify-excel');
  link.href = '/local-export/' + encodeURIComponent(state.data.workbook);
  link.hidden = false;
}
async function init() {
  try {
    const response = await fetch(new URL('verification.json', document.baseURI));
    if (!response.ok) throw new Error(`核对数据读取失败 (${response.status})`);
    state.data = await response.json();
    renderPeriod();
    renderCards();
    fillFilters();
    renderRows();
    renderExtras();
    renderVersions();
    renderChannels();
    renderExample();
    renderSources();
    setupExcel();
    $('verify-year').addEventListener('change', event => { state.year = event.target.value; renderRows(); });
    $('verify-status').addEventListener('change', event => { state.status = event.target.value; renderRows(); });
    $('verify-query').addEventListener('input', event => { state.query = event.target.value.trim().toLowerCase(); renderRows(); });
  } catch (error) {
    $('verify-stamp').textContent = '核对数据未就绪';
    $('verify-conclusion').textContent = error.message;
  }
}
init();
