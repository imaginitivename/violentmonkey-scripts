// ==UserScript==
// @name         Goodreads Amazon Purchases Sorter
// @namespace    goodreads-amazon-purchases-sorter
// @version      1.1.0
// @description  Load every book on Goodreads' "Add your Amazon books" page into one sortable, filterable table (rating, popularity, weighted score, purchase order, published year, title, author) with CSV and Obsidian Markdown export.
// @match        https://www.goodreads.com/amazon_purchases*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // Goodreads still ships Prototype.js, which patches built-ins. Avoid spread/Array.from
  // on NodeLists and guard JSON.stringify against Array.prototype.toJSON.
  const toArr = (x) => Array.prototype.slice.call(x || []);
  const safeStringify = (v) => {
    const saved = Array.prototype.toJSON;
    if (saved) delete Array.prototype.toJSON;
    try { return JSON.stringify(v); } finally { if (saved) Array.prototype.toJSON = saved; }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const CACHE_KEY = 'grAmzSorter.books.v1';
  const STATE_KEY = 'grAmzSorter.state.v1';
  const CACHE_MAX_AGE_MS = 12 * 60 * 60 * 1000; // reuse loaded data for 12 hours
  const PRIOR_WEIGHT = 500; // "m" in the Bayesian weighted score: ratings needed before a book's own average dominates

  const COLUMNS = [
    { key: 'idx', label: '#', title: 'Position in the Amazon purchases list (1 = top of the page, usually the most recent purchase)', num: true },
    { key: 'cover', label: '', sortable: false },
    { key: 'title', label: 'Title' },
    { key: 'author', label: 'Author' },
    { key: 'avg', label: 'Avg', title: 'Average Goodreads rating', num: true },
    { key: 'count', label: 'Ratings', title: 'Number of ratings (popularity)', num: true },
    { key: 'score', label: 'Score', title: 'Bayesian weighted rating: average pulled toward the list mean until a book has plenty of ratings', num: true },
    { key: 'year', label: 'Published', num: true },
  ];

  // ---------- data loading ----------

  function unescapeJs(s) {
    return s.replace(/\\(u[0-9a-fA-F]{4}|[\s\S])/g, (m, c) => {
      if (c.length > 1) return String.fromCharCode(parseInt(c.slice(1), 16));
      return { n: '\n', r: '\r', t: '\t' }[c] !== undefined ? { n: '\n', r: '\r', t: '\t' }[c] : c;
    });
  }

  function parseTip(html, b) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const t = doc.querySelector('a.bookTitle');
    if (t) b.title = t.textContent.trim();
    const authors = toArr(doc.querySelectorAll('a.authorName')).map((a) => a.textContent.trim()).filter(Boolean);
    if (authors.length) b.author = authors.join(', ');
    const meta = doc.querySelector('.smallText');
    const metaText = meta ? meta.textContent.replace(/\s+/g, ' ') : '';
    const r = metaText.match(/([\d.]+)\s+avg rating\s*\S\s*([\d,]+)\s+rating/);
    if (r) { b.avg = parseFloat(r[1]); b.count = parseInt(r[2].replace(/,/g, ''), 10); }
    const y = metaText.match(/published\s+(-?\d{1,4})/);
    if (y) b.year = parseInt(y[1], 10);
    const full = doc.querySelector('[id^="freeText"]:not([id^="freeTextContainer"])') || doc.querySelector('[id^="freeTextContainer"]') || doc.querySelector('.addBookTipDescription');
    if (full) b.desc = full.textContent.replace(/\s+/g, ' ').trim();
  }

  function parseBatch(html) {
    const tips = {};
    const re = /new Tip\(\$\('bookCover\d+_(\d+)'\),\s*"((?:[^"\\]|\\[\s\S])*)"/g;
    let m;
    while ((m = re.exec(html))) tips[m[1]] = unescapeJs(m[2]);

    const doc = new DOMParser().parseFromString(html, 'text/html');
    const books = toArr(doc.querySelectorAll('div.leftAlignedImage[id^="bookBox_"]')).map((box) => {
      const id = box.id.replace('bookBox_', '');
      const a = box.querySelector('a[href*="/book/show/"]');
      const img = box.querySelector('img.bookImage');
      const b = {
        id,
        url: a ? new URL(a.getAttribute('href'), location.origin).href : 'https://www.goodreads.com/book/show/' + id,
        cover: img ? img.getAttribute('src') : '',
        title: img ? img.getAttribute('alt') || '' : '',
        author: '', avg: null, count: null, year: null, desc: '',
      };
      if (tips[id]) { try { parseTip(tips[id], b); } catch (e) { /* keep basic data */ } }
      return b;
    });
    return { books, rows: doc.querySelectorAll('.coverRow').length };
  }

  async function loadAll(onProgress) {
    let token = '', row = 0, all = [];
    for (let guard = 0; guard < 400; guard++) {
      const url = '/amazon_purchases/books?next_page_token=' + encodeURIComponent(token) + '&last_row=' + row + '&origin=standalone';
      const res = await fetch(url, { credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json, text/javascript, */*' } });
      if (!res.ok) throw new Error('Goodreads returned HTTP ' + res.status);
      const json = await res.json();
      const batch = parseBatch(json.rate_books_body || '');
      all = all.concat(batch.books);
      row += batch.rows;
      onProgress(all.length);
      if (!json.next_page_token || !batch.books.length) break;
      token = json.next_page_token;
      await sleep(250); // be gentle
    }
    const seen = {};
    all = all.filter((b) => (seen[b.id] ? false : (seen[b.id] = true)));
    all.forEach((b, i) => { b.idx = i + 1; });
    return all;
  }

  function addScores(books) {
    const rated = books.filter((b) => b.count > 0 && b.avg != null);
    const mean = rated.length ? rated.reduce((s, b) => s + b.avg, 0) / rated.length : 0;
    books.forEach((b) => {
      b.score = b.avg == null ? null : (b.count * b.avg + PRIOR_WEIGHT * mean) / ((b.count || 0) + PRIOR_WEIGHT);
    });
  }

  function readCache() {
    try {
      const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (c && c.books && Date.now() - c.t < CACHE_MAX_AGE_MS) return c;
    } catch (e) { /* ignore */ }
    return null;
  }
  function writeCache(books) {
    try { localStorage.setItem(CACHE_KEY, safeStringify({ t: Date.now(), books })); } catch (e) { /* quota etc. */ }
  }

  // ---------- Obsidian export ----------

  // Pairs with `cssclasses: [gr-table]` in the exported note. Save as
  // <vault>/.obsidian/snippets/goodreads-table.css and enable it under Appearance → CSS snippets.
  const OBSIDIAN_CSS = `/* Goodreads Amazon purchases table: styles notes with  cssclasses: [gr-table]  */
.gr-table {
  --file-line-width: 1100px;            /* let this note use a wider column */
  --table-border-width: 0;
  --table-header-background: transparent;
  --table-header-background-hover: transparent;
  --table-row-alt-background: transparent;
  --table-row-background-hover: transparent;
  --gr-link: #00635d;
  --gr-head-line: #d8d8d8;
  --gr-row-line: #eeeeee;
  --gr-hover: #faf8f3;
  --gr-muted: #666666;
}
.theme-dark .gr-table {
  --gr-link: #5fbfb5;
  --gr-head-line: var(--background-modifier-border-hover);
  --gr-row-line: var(--background-modifier-border);
  --gr-hover: var(--background-secondary);
  --gr-muted: var(--text-muted);
}
.gr-table table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
.gr-table th, .gr-table td {
  border: none !important;
  border-bottom: 1px solid var(--gr-row-line) !important;
  padding: 6px 8px;
  vertical-align: middle;
}
.gr-table th { border-bottom: 2px solid var(--gr-head-line) !important; font-weight: 600; white-space: nowrap; }
.gr-table tbody tr:hover td { background: var(--gr-hover); }
.gr-table td img { width: 36px; min-width: 36px; max-width: 36px; height: auto; display: block; margin: 0 auto; border-radius: 2px; }
.gr-table td a, .gr-table td a.external-link {
  color: var(--gr-link); font-weight: 700; text-decoration: none;
  background-image: none; padding-right: 0;   /* drop Obsidian's external-link icon */
}
.gr-table td a:hover { text-decoration: underline; }
.gr-table td br { display: none; }          /* the blurb below is a block; <br> is only a no-CSS fallback */
.gr-table .gr-desc {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  margin-top: 2px; color: var(--gr-muted); font-size: 12px; font-weight: normal; line-height: 1.45;
}
.gr-table .gr-meta { color: var(--gr-muted); font-size: 12px; }
`;

  // Escape text so neither Markdown, Obsidian syntax (#tags, %%comments%%, ==highlights==, $math$)
  // nor the table's | separators can be triggered by a title or blurb.
  const MD_ENT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '|': '&#124;', '[': '&#91;', ']': '&#93;', '*': '&#42;', _: '&#95;', '`': '&#96;', '~': '&#126;', '=': '&#61;', $: '&#36;', '#': '&#35;', '\\': '&#92;', '^': '&#94;', '%': '&#37;' };
  const mdText = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().replace(/[&<>|[\]*_`~=$#\\^%]/g, (c) => MD_ENT[c]);
  const mdUrl = (u) => String(u || '').replace(/[\s()<>|]/g, (c) => encodeURIComponent(c));
  const clip = (s, n) => { s = String(s || ''); if (s.length <= n) return s; const cut = s.slice(0, n); return cut.slice(0, Math.max(cut.lastIndexOf(' '), n - 20)).replace(/[\s,.;:–-]+$/, '') + '…'; };
  const pad2 = (n) => (n < 10 ? '0' : '') + n;
  const isoDate = (d) => d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());

  function buildObsidianNote(list, info) {
    const now = new Date();
    const fm = [
      '---',
      'cssclasses:',
      '  - gr-table',
      'source: https://www.goodreads.com/amazon_purchases',
      'exported: ' + isoDate(now),
      'books: ' + list.length,
      'sorted_by: "' + info.sortLabel.replace(/"/g, "'") + '"',
      '---',
    ];
    const lines = fm.concat([
      '',
      '# Goodreads: Amazon purchases',
      '',
      '<span class="gr-meta">' + mdText(
        list.length + (info.total !== list.length ? ' of ' + info.total : '') + ' books · sorted by ' + info.sortLabel +
        (info.filters ? ' · filters: ' + info.filters : '') +
        ' · exported ' + now.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) +
        ' · Score is the average rating weighted by number of ratings'
      ) + '</span>',
      '',
      '| # |  | Title | Author | Avg | Ratings | Score | Published |',
      '| --: | :-: | :-- | :-- | --: | --: | --: | --: |',
    ]);
    list.forEach((b) => {
      const cover = b.cover ? '![](' + mdUrl(b.cover) + ')' : '';
      const title = '**[' + mdText(b.title) + '](' + mdUrl(b.url) + ')**' +
        (b.desc ? '<br><span class="gr-desc">' + mdText(clip(b.desc, 260)) + '</span>' : '');
      lines.push('| ' + [
        b.idx,
        cover,
        title,
        mdText(b.author),
        b.avg == null ? '' : b.avg.toFixed(2),
        b.count == null ? '' : b.count.toLocaleString('en-US'),
        b.score == null ? '' : b.score.toFixed(2),
        b.year == null ? '' : b.year,
      ].join(' | ') + ' |');
    });
    return lines.join('\n') + '\n';
  }

  function download(filename, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---------- state ----------

  const defaults = { sort: 'score', dir: 'desc', q: '', minAvg: '', minCount: '', hideOriginal: false };
  let state;
  try { state = Object.assign({}, defaults, JSON.parse(localStorage.getItem(STATE_KEY) || '{}')); } catch (e) { state = Object.assign({}, defaults); }
  const saveState = () => { try { localStorage.setItem(STATE_KEY, safeStringify(state)); } catch (e) { /* ignore */ } };

  let books = [];
  let loadedAt = null;

  // ---------- UI ----------

  const css = `
  #gras { margin: 16px 0 24px; font-family: inherit; color: #333; }
  #gras .gras-bar { position: sticky; top: var(--gras-top, 0px); z-index: 10; box-shadow: 0 2px 4px rgba(0,0,0,.06); display: flex; flex-wrap: wrap; gap: 8px 14px; align-items: center; padding: 10px 12px; background: #f4f1ea; border: 1px solid #d8d8d8; border-radius: 4px; }
  #gras .gras-bar label { display: flex; align-items: center; gap: 5px; font-size: 13px; }
  #gras .gras-bar input[type=search] { width: 200px; }
  #gras .gras-bar input[type=number] { width: 70px; }
  #gras .gras-bar input, #gras .gras-bar select { padding: 3px 5px; font-size: 13px; }
  #gras .gras-bar button { padding: 4px 10px; font-size: 13px; cursor: pointer; border: 1px solid #b9b0a1; background: #fff; border-radius: 3px; }
  #gras .gras-bar button:hover { background: #ede6d6; }
  #gras .gras-bar .gras-primary { background: #409d69; color: #fff; border-color: #3b8f60; }
  #gras .gras-bar .gras-primary:hover { background: #3b8f60; }
  #gras .gras-status { font-size: 12px; color: #767676; margin-left: auto; }
  #gras table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
  #gras th { text-align: left; padding: 6px 8px; border-bottom: 2px solid #d8d8d8; white-space: nowrap; user-select: none; }
  #gras th.gras-sortable { cursor: pointer; }
  #gras th.gras-sortable:hover { color: #00635d; }
  #gras th.gras-num, #gras td.gras-num { text-align: right; font-variant-numeric: tabular-nums; }
  #gras td { padding: 5px 8px; border-bottom: 1px solid #eee; vertical-align: middle; }
  #gras tr:hover td { background: #faf8f3; }
  #gras td.gras-cover img { width: 36px; height: auto; display: block; border-radius: 2px; }
  #gras td.gras-title a { color: #00635d; font-weight: bold; text-decoration: none; }
  #gras td.gras-title a:hover { text-decoration: underline; }
  #gras .gras-desc { color: #666; font-size: 12px; margin-top: 2px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; max-width: 640px; }
  #gras .gras-empty { padding: 20px; text-align: center; color: #767676; }
  `;

  function mount() {
    // #rateBooksList holds Goodreads' own cover grid; it exists before its books arrive by XHR.
    const original = document.getElementById('rateBooksList');
    const loadMore = document.getElementById('amazonLoadMore');
    const anchor = document.getElementById('amazonPurchaseImport') || document.querySelector('.mainContent, #bodycontainer') || document.body;

    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    const root = document.createElement('div');
    root.id = 'gras';
    root.innerHTML = `
      <div class="gras-bar">
        <button class="gras-primary" data-act="load">Load all &amp; sort</button>
        <label>Sort
          <select data-k="sort">
            <option value="score">Weighted score</option>
            <option value="avg">Average rating</option>
            <option value="count">Popularity (ratings)</option>
            <option value="idx">Purchase list order</option>
            <option value="year">Published year</option>
            <option value="title">Title</option>
            <option value="author">Author</option>
          </select>
        </label>
        <button data-act="dir" title="Toggle ascending / descending"></button>
        <label>Search <input type="search" data-k="q" placeholder="title, author, blurb"></label>
        <label>Min avg <input type="number" data-k="minAvg" min="0" max="5" step="0.1"></label>
        <label>Min ratings <input type="number" data-k="minCount" min="0" step="100"></label>
        <label><input type="checkbox" data-k="hideOriginal"> Hide original grid</label>
        <button data-act="csv">Export CSV</button>
        <button data-act="obsidian" title="Download the current view (sort + filters) as an Obsidian note">Export for Obsidian</button>
        <button data-act="obsidian-css" title="Download the CSS snippet that styles the Obsidian note (one-off)">Obsidian CSS</button>
        <span class="gras-status"></span>
      </div>
      <div class="gras-results"></div>`;

    if (original) original.parentElement.insertBefore(root, original);
    else anchor.insertBefore(root, anchor.firstChild);

    const $ = (sel) => root.querySelector(sel);
    const status = (t) => { $('.gras-status').textContent = t; };

    // Initialise controls from saved state
    $('[data-k=sort]').value = state.sort;
    $('[data-k=q]').value = state.q;
    $('[data-k=minAvg]').value = state.minAvg;
    $('[data-k=minCount]').value = state.minCount;
    $('[data-k=hideOriginal]').checked = !!state.hideOriginal;
    const applyHide = () => {
      [original, loadMore].forEach((el) => { if (el && !root.contains(el)) el.style.display = state.hideOriginal ? 'none' : ''; });
    };
    const dirLabel = () => { $('[data-act=dir]').textContent = state.dir === 'desc' ? '↓ Desc' : '↑ Asc'; };
    dirLabel();

    const defaultDir = (key) => (['title', 'author'].indexOf(key) >= 0 || key === 'idx' ? 'asc' : 'desc');

    function filtered() {
      const q = state.q.trim().toLowerCase();
      const minAvg = parseFloat(state.minAvg);
      const minCount = parseInt(state.minCount, 10);
      const list = books.filter((b) => {
        if (q && (b.title + ' ' + b.author + ' ' + b.desc).toLowerCase().indexOf(q) < 0) return false;
        if (!isNaN(minAvg) && !(b.avg >= minAvg)) return false;
        if (!isNaN(minCount) && !(b.count >= minCount)) return false;
        return true;
      });
      const k = state.sort, mult = state.dir === 'asc' ? 1 : -1;
      list.sort((a, b) => {
        const va = a[k], vb = b[k];
        const na = va == null || va === '', nb = vb == null || vb === '';
        if (na && nb) return a.idx - b.idx;
        if (na) return 1; // blanks always last
        if (nb) return -1;
        const c = typeof va === 'string' ? va.localeCompare(vb, undefined, { sensitivity: 'base' }) : va - vb;
        return c ? c * mult : a.idx - b.idx;
      });
      return list;
    }

    function render() {
      applyHide();
      const out = $('.gras-results');
      if (!books.length) { out.innerHTML = ''; return; }
      const list = filtered();
      const head = COLUMNS.map((c) => {
        const sortable = c.sortable !== false;
        const arrow = state.sort === c.key ? (state.dir === 'desc' ? ' ▼' : ' ▲') : '';
        return `<th class="${sortable ? 'gras-sortable' : ''} ${c.num ? 'gras-num' : ''}" ${sortable ? `data-sort="${c.key}"` : ''} title="${esc(c.title || '')}">${esc(c.label)}${arrow}</th>`;
      }).join('');
      const rows = list.map((b) => `
        <tr>
          <td class="gras-num">${b.idx}</td>
          <td class="gras-cover">${b.cover ? `<a href="${esc(b.url)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(b.cover)}" alt=""></a>` : ''}</td>
          <td class="gras-title"><a href="${esc(b.url)}" target="_blank" rel="noopener">${esc(b.title)}</a>${b.desc ? `<div class="gras-desc" title="${esc(b.desc)}">${esc(b.desc)}</div>` : ''}</td>
          <td>${esc(b.author)}</td>
          <td class="gras-num">${b.avg == null ? '' : b.avg.toFixed(2)}</td>
          <td class="gras-num">${b.count == null ? '' : b.count.toLocaleString()}</td>
          <td class="gras-num">${b.score == null ? '' : b.score.toFixed(2)}</td>
          <td class="gras-num">${b.year == null ? '' : b.year}</td>
        </tr>`).join('');
      out.innerHTML = list.length
        ? `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`
        : '<div class="gras-empty">No books match these filters.</div>';
      const when = loadedAt ? ' · loaded ' + new Date(loadedAt).toLocaleString() : '';
      status(`Showing ${list.length} of ${books.length}${when}`);
    }

    async function load(force) {
      const cached = !force && readCache();
      if (cached) {
        books = cached.books; loadedAt = cached.t;
      } else {
        const btn = $('[data-act=load]');
        btn.disabled = true;
        try {
          books = await loadAll((n) => status(`Loading… ${n} books`));
          loadedAt = Date.now();
          addScores(books);
          writeCache(books);
        } catch (e) {
          status('Load failed: ' + e.message);
          btn.disabled = false;
          return;
        }
        btn.disabled = false;
      }
      $('[data-act=load]').textContent = 'Refresh';
      render();
    }

    function exportCsv() {
      const list = filtered();
      const cols = ['idx', 'title', 'author', 'avg', 'count', 'score', 'year', 'url', 'desc'];
      const cell = (v) => { const s = v == null ? '' : typeof v === 'number' && v % 1 ? v.toFixed(3) : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const csv = [cols.join(',')].concat(list.map((b) => cols.map((c) => cell(b[c])).join(','))).join('\n');
      download('goodreads-amazon-purchases.csv', '﻿' + csv, 'text/csv;charset=utf-8');
    }

    function exportObsidian() {
      const sel = $('[data-k=sort]');
      const sortName = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : state.sort;
      const filters = [];
      if (state.q.trim()) filters.push('search "' + state.q.trim() + '"');
      if (state.minAvg !== '' && !isNaN(parseFloat(state.minAvg))) filters.push('avg ≥ ' + state.minAvg);
      if (state.minCount !== '' && !isNaN(parseInt(state.minCount, 10))) filters.push('ratings ≥ ' + state.minCount);
      const note = buildObsidianNote(filtered(), {
        sortLabel: sortName + (state.dir === 'desc' ? ' (high to low)' : ' (low to high)'),
        filters: filters.join(', '),
        total: books.length,
      });
      download('Goodreads Amazon purchases.md', note, 'text/markdown;charset=utf-8');
    }
    root.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]');
      const th = e.target.closest('th[data-sort]');
      if (th) {
        const k = th.getAttribute('data-sort');
        state.dir = state.sort === k ? (state.dir === 'desc' ? 'asc' : 'desc') : defaultDir(k);
        state.sort = k;
        $('[data-k=sort]').value = k;
        dirLabel(); saveState(); render();
      } else if (act) {
        const a = act.getAttribute('data-act');
        if (a === 'load') load(books.length > 0);
        else if (a === 'dir') { state.dir = state.dir === 'desc' ? 'asc' : 'desc'; dirLabel(); saveState(); render(); }
        else if (a === 'csv') { if (books.length) exportCsv(); }
        else if (a === 'obsidian') { if (books.length) exportObsidian(); }
        else if (a === 'obsidian-css') download('goodreads-table.css', OBSIDIAN_CSS, 'text/css;charset=utf-8');
      }
    });
    root.addEventListener('input', (e) => {
      const k = e.target.getAttribute('data-k');
      if (!k) return;
      if (k === 'hideOriginal') state.hideOriginal = e.target.checked;
      else if (k === 'sort') { state.sort = e.target.value; state.dir = defaultDir(state.sort); dirLabel(); }
      else state[k] = e.target.value;
      saveState(); render();
    });

    // Keep the toolbar just below Goodreads' fixed header (its height changes with banners).
    let ticking = false;
    const syncTop = () => {
      ticking = false;
      const h = document.querySelector('.siteHeader');
      const r = h ? h.getBoundingClientRect() : null;
      const top = r && getComputedStyle(h).position === 'fixed' ? Math.max(0, r.bottom) : 0;
      root.style.setProperty('--gras-top', top + 'px');
    };
    const queueSync = () => { if (!ticking) { ticking = true; requestAnimationFrame(syncTop); } };
    window.addEventListener('scroll', queueSync, { passive: true });
    window.addEventListener('resize', queueSync);
    syncTop();

    applyHide();
    if (readCache()) load(false); // instant view if loaded recently
    else status('Click "Load all & sort" to fetch every book (about one request per 25 books).');
  }

  if (!document.getElementById('gras')) mount();
})();
