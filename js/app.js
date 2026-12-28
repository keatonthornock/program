// js/app.js
// Enhanced: load Administrative + Agenda CSVs, render agenda items, and handle conference events
const $ = s => document.querySelector(s);
const cfgPath = './config.json';

async function loadConfig(){
  try {
    const r = await fetch(cfgPath + '?_cb=' + Date.now(), { cache: 'no-store' });
    if(!r.ok) throw new Error(`Missing ${cfgPath}. Edit this file in your repository and add your Google Sheets settings.`);
    const cfg = await r.json();
    return cfg;
  } catch(e){
    showError('Cannot load config.json. ' + e.message);
    throw e;
  }
}

function buildCsvUrl(sheetId, gid){
  return `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
}

function sleep(ms){
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Fetch CSV with timeout + small retry budget to reduce transient first-load failures.
// Uses no-store and a cache-busting param per attempt to avoid stale cached responses.
async function fetchCsvText(url, label, { timeoutMs = 8000, retries = 2, signal } = {}){
  let lastErr = null;
  for(let attempt = 0; attempt <= retries; attempt++){
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) throw signal.reason;
    signal?.addEventListener('abort', cancel, { once: true });
    const timeoutId = setTimeout(cancel, timeoutMs);
    try {
      const u = new URL(url, window.location.href);
      u.searchParams.set('_cb', `${Date.now()}-${attempt}`);

      const resp = await fetch(u.toString(), {
        cache: 'no-store',
        signal: controller.signal
      });
      if(!resp.ok) throw new Error(`${label} sheet fetch failed: HTTP ${resp.status}`);

      const text = await resp.text();
      if(/<html|doctype html/i.test((text || '').slice(0, 200))){
        throw new Error(`${label} sheet returned HTML instead of CSV`);
      }

      return text;
    } catch(err){
      if (signal?.aborted) throw err;
      lastErr = err;
      const isLastAttempt = attempt >= retries;
      if(isLastAttempt) break;
      await sleep(300 * (attempt + 1));
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', cancel);
    }
  }

  throw new Error(`${label} sheet failed after ${retries + 1} attempt(s): ${lastErr ? lastErr.message : 'Unknown error'}`);
}

// Helper: create a compact display string for a URL (origin + truncated path)
function getDisplayUrl(rawUrl, maxLen = 48){
  try {
    const u = new URL(rawUrl);
    const origin = u.hostname.replace(/^www\./,'');
    let path = (u.pathname === '/' ? '' : u.pathname);
    if(u.search) path += u.search;
    // normalize
    path = path.replace(/\/$/,'');
    let display = origin + (path ? path : '');
    if(display.length <= maxLen) return display;
    // truncate: keep origin + leading part of path
    const remaining = maxLen - origin.length - 1; // leave room for slash/ellipsis
    if(remaining <= 6) return origin;
    const truncated = path.slice(0, Math.max(remaining-1, 0));
    return origin + (truncated ? truncated + '…' : '…');
  } catch(e) {
    // fallback: trim and ellipsize raw
    return rawUrl.length > maxLen ? rawUrl.slice(0, maxLen-1) + '…' : rawUrl;
  }
}

function stripBOM(s){ return s && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s; }

function parseCSVtoRows(text, { keepBlankRows = false } = {}) {
  text = stripBOM(text || '');
  const rows = [];
  let row = [], field = '', quoted = false;

  // Only unquoted separators end a field or record. Keep embedded line breaks.
  for(let i = 0; i <= text.length; i++){
    const ch = text[i];
    if(ch === '"' && quoted && text[i + 1] === '"'){
      field += '"';
      i++;
    } else if(ch === '"' && (quoted || !field.trim())){
      quoted = !quoted;
    } else if(!quoted && ch === ','){
      row.push(field.trim());
      field = '';
    } else if(i === text.length || (!quoted && (ch === '\r' || ch === '\n'))){
      if(keepBlankRows || row.length || field.trim()) rows.push([...row, field.trim()]);
      row = [];
      field = '';
      if(ch === '\r' && text[i + 1] === '\n') i++;
    } else {
      field += ch;
    }
  }
  return rows;
}

/* ---------- hymn/url helpers ---------- */
function slugify(text){
  if(!text) return '';
  return text.toString()
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .trim()
    .replace(/^[0-9]{1,4}[a-z]?\s*\.\s*/i,'')
    .replace(/[’'"\.:,;!?\(\)\[\]\/]/g,'')
    .replace(/[^a-zA-Z0-9\s-]/g,'')
    .toLowerCase()
    .replace(/\s+/g,'-')
    .replace(/-+/g,'-')
    .replace(/^-|-$/g,'');
}

function normalizeHymnCollection(extraInfo){
  const raw = (extraInfo || '').toString();
  const normalized = raw
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g,'')
    .replace(/[—–-]/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if(!normalized) return null;

  if(
    normalized.includes("children's songbook") ||
    normalized.includes('children s songbook') ||
    normalized.includes('children s song book') ||
    normalized.includes('childrens songbook') ||
    normalized.includes('children songbook') ||
    normalized.includes('children song book') ||
    (normalized.includes('child') && normalized.includes('songbook'))
  ){
    return 'childrens_songbook';
  }

  if(
    normalized.includes('hymns for home and church') ||
    normalized.includes('hymns for homes and church') ||
    normalized.includes('for home and church') ||
    normalized.includes('home and church') ||
    normalized.includes('hfhc') ||
    (normalized.includes('hymns') && normalized.includes('home') && normalized.includes('church'))
  ){
    return 'hymns_for_home_and_church';
  }

  if(normalized === 'hymns' || normalized.includes(' hymn')){
    return 'hymns';
  }

  return null;
}

/* ---------- ensure external links have a scheme so the browser doesn't treat them as relative ---------- */

function normalizeHref(value){
  const raw = (value || '').trim();
  if(!raw || /[\x00-\x1f]/.test(raw)) return '';
  try {
    const url = new URL(/^[a-z][\w+.-]*:/i.test(raw) ? raw : 'https://' + raw.replace(/^\/\//,''));
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

function getHymnUrl(title, hymnNumber, extraInfo, slugOverride){
  const rawOverride = (slugOverride || '').toString().trim();
  const hymnId = (hymnNumber || '').toString().trim().toLowerCase();
  const t = (title || '').toString().trim();
  const idMatch = hymnId.match(/^([0-9]{1,4})([a-z]?)$/i);
  const numericPart = idMatch ? parseInt(idMatch[1], 10) : null;
  const hasLetterSuffix = idMatch ? Boolean(idMatch[2]) : false;
  const collection = normalizeHymnCollection(extraInfo);
  let resolvedCollection = collection;
  if(typeof numericPart === 'number' && numericPart >= 1000){
    resolvedCollection = 'hymns_for_home_and_church';
  }
  const duplicateTitleExceptionUrlMap = {
    '173': 'https://www.churchofjesuschrist.org/media/music/songs/while-of-these-emblems-we-partake-saul?crumbs=hymns&lang=eng',
    '174': 'https://www.churchofjesuschrist.org/media/music/songs/while-of-these-emblems-we-partake-aeolian?crumbs=hymns&lang=eng',
    '176': 'https://www.churchofjesuschrist.org/media/music/songs/tis-sweet-to-sing-the-matchless-love-meredith?crumbs=hymns&lang=eng',
    '177': 'https://www.churchofjesuschrist.org/media/music/songs/tis-sweet-to-sing-the-matchless-love-hancock?crumbs=hymns&lang=eng'
  };
  const shouldUseDuplicateTitleException = (collection === 'hymns' || !collection);
  const shouldTreatAsStandardHymns = (resolvedCollection === 'hymns' || !resolvedCollection);
  const exceptionUrl = (shouldUseDuplicateTitleException && shouldTreatAsStandardHymns)
    ? (duplicateTitleExceptionUrlMap[hymnId] || null)
    : null;
  const safeSlug = rawOverride ? slugify(rawOverride) : slugify(title);
  const searchQuery = `${hymnId ? `${hymnId} ` : ''}${t}`.trim();

  if(/^(https?:)?\/\//i.test(rawOverride)){
    const fullUrl = normalizeHref(rawOverride);
    return fullUrl;
  }

  if(rawOverride.startsWith('/')){
    const relativeUrl = `https://www.churchofjesuschrist.org${rawOverride}`;
    return relativeUrl;
  }

  if(resolvedCollection === 'childrens_songbook'){
    if(safeSlug){
      const url = `https://www.churchofjesuschrist.org/study/manual/childrens-songbook/${safeSlug}?lang=eng`;
      return url;
    }
    if(idMatch){
      const url = `https://www.churchofjesuschrist.org/study/manual/childrens-songbook/${hymnId}?lang=eng`;
      return url;
    }
  }

  if(resolvedCollection === 'hymns_for_home_and_church'){
    if(safeSlug){
      const url = `https://www.churchofjesuschrist.org/media/music/songs/${safeSlug}?crumbs=hymns-for-home-and-church&lang=eng`;
      return url;
    }
    if(typeof numericPart === 'number' && numericPart >= 1000){
      const url = `https://www.churchofjesuschrist.org/study/music/hymns-for-home-and-church?lang=eng#${numericPart}`;
      return url;
    }
  }

  if(shouldTreatAsStandardHymns){
    if(exceptionUrl){
      return exceptionUrl;
    }
    if(safeSlug){
      const url = `https://www.churchofjesuschrist.org/study/manual/hymns/${safeSlug}?lang=eng`;
      return url;
    }
    if(typeof numericPart === 'number' && numericPart <= 341 && !hasLetterSuffix){
      const url = `https://www.churchofjesuschrist.org/study/manual/hymns/${numericPart}?lang=eng`;
      return url;
    }
  }

  if(searchQuery){
    const searchUrl = `https://www.churchofjesuschrist.org/search?q=${encodeURIComponent(searchQuery)}`;
    return searchUrl;
  }

  return null;
}
function parseHymnName(name){
  const raw = (name || '').toString().trim();
  const match = raw.match(/^([0-9]{1,4}[a-z]?)\s*\.\s*(.+)$/i);
  if(!match) return null;
  return {
    hymnNumber: (match[1] || '').toLowerCase(),
    hymnTitle: (match[2] || '').trim()
  };
}

// small html-escape helper for safe insertion of text
function escapeHtml(s){
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// find executive secretary row from leadership rows array (rows = parseCSVtoRows result)
function findExecutiveSecretaryFromRows(rows){
  if(!Array.isArray(rows)) return null;
  let start = 0;
  if(rows[0] && rows[0][0]){
    const h = rows[0][0].toString().toLowerCase();
    if(h.includes('role') || h.includes('key') || h.includes('name') || h.includes('contact')) start = 1;
  }
  for(let i = start; i < rows.length; i++){
    const r = rows[i];
    if(!r || !r[0]) continue;
    const role = (r[0]||'').toString().trim().toLowerCase();
    if(/executive secretary|exec(utive)? sec|ward executive/i.test(role)){
      const name = (r[1]||'').toString().trim();
      const contact = (r[2]||'').toString().trim();
      if(contact) return { name, contact };
    }
  }
  return null;
}

let loadFailurePromptInitialized = false;

function showLoadFailurePrompt(message){
  if (!document.querySelector('.hero img').hasAttribute('src')) applySeasonalThemeFromAdminDate({});
  const prompt = document.getElementById('load-failure-prompt');
  const messageEl = document.getElementById('load-failure-message');
  if(!prompt) return;
  if(messageEl && message) messageEl.textContent = message;
  prompt.hidden = false;
  $('#program-content').replaceChildren();
  $('#load-failure-refresh').focus();
}

function hideLoadFailurePrompt(){
  const prompt = document.getElementById('load-failure-prompt');
  if(prompt) prompt.hidden = true;
}

function initLoadFailurePrompt(){
  if(loadFailurePromptInitialized) return;
  const refreshBtn = document.getElementById('load-failure-refresh');
  if(refreshBtn){
    refreshBtn.addEventListener('click', () => {
      window.location.reload();
    });
  }
  hideLoadFailurePrompt();
  loadFailurePromptInitialized = true;
}

/* ---------- small UI helpers ---------- */
function showError(msg){
  const n = $('#info-note');
  if(n) {
    n.hidden = false;
    n.textContent = msg;
    n.dataset.mode = 'error';
  } else {
    console.warn(msg);
  }
}
function clearError(){
  const n = $('#info-note');
  if(n && n.dataset.mode === 'error') {
    n.hidden = true;
    n.textContent = '';
    delete n.dataset.mode;
  }
}

function normalizeItemKey(s){ return (s||'').toString().trim().toLowerCase(); }

function getSpecialMeetingTitleFromAgenda(agRows){
  if(!Array.isArray(agRows)) return '';
  for(const r of agRows){
    if(!r || !r[0]) continue;
    const itemKey = normalizeItemKey(r[0]);
    if(itemKey !== 'special meeting') continue;
    return (r[1] || '').toString().trim();
  }
  return '';
}

function shouldSkipAgendaItemForSpecialMeeting(key){
  if(!key) return false;

  // Always keep core opening/sacrament/closing structure.
  if(
    key.includes('opening hymn') ||
    key.includes('invocation') ||
    key.includes('opening prayer') ||
    key.includes('sacrament hymn') ||
    key.includes('administration of the sacrament') ||
    key.includes('closing hymn') ||
    key.includes('closing prayer') ||
    key.includes('benediction')
  ){
    return false;
  }

  // Suppress middle-program/body items by normalized type, regardless of data in other columns.
  if(/^speaker(\s+\d+)?$/.test(key) || key.startsWith('speaker')) return true;
  if(key.includes('musical')) return true;
  if(key.includes('intermediate hymn')) return true;
  if(key === 'testimony' || key.includes('testimon')) return true;
  if(key.includes('ward business') || key.includes('business')) return true;
  if(key.includes('release') || key.includes('sustain')) return true;

  return false;
}

function isSpecialMeetingResumeItem(key){
  if(!key) return false;
  return (
    key.includes('closing hymn') ||
    key.includes('closing prayer') ||
    key.includes('benediction')
  );
}


function updateFooterWardWebsite(wardName, wardWebsiteRaw, stake) {
  const website = normalizeHref(wardWebsiteRaw);
  // A homepage needs a web host, even when a browser accepts escaped spaces.
  const href = /^https?:\/\//.test(website) && !/%20/i.test(new URL(website).hostname)
    ? website : '';
  const identity = () => href ? external(href, wardName) : node('span', '', wardName);
  for (const brand of document.querySelectorAll('.brand')) {
    brand.replaceChildren(identity());
    if (stake) brand.append(node('small', '', stake));
  }
  const home = $('#side-ward-homepage');
  home.hidden = !href;
  if (href) home.href = href;
  else home.removeAttribute('href');

  $('#footer-ward-site').replaceChildren(
    identity(),
    external('https://github.com/keatonthornock/program', 'Set up your own digital ward program'),
  );
}

function shouldRenderAgendaItem(key, meetingType){

  const isTestimony = meetingType.includes('testimony');
  const isSpecialMeeting = meetingType === 'special meeting';
  const isSacrament = meetingType.includes('sacrament') || meetingType === '' || meetingType === 'sacrament meeting' || isSpecialMeeting;

  // If it's neither sacrament nor testimony, agenda items are not rendered
  if(!isSacrament && !isTestimony){
    return false;
  }

  // Testimony meeting rules
  if(isTestimony){

    // remove speakers
    if(key.includes('speaker')) return false;

    // remove musical numbers
    if(key.includes('musical')) return false;

    // only allow opening / sacrament / closing hymns
    if(key.includes('hymn') && !/opening|sacrament|closing/i.test(key)){
      return false;
    }

  }

  return true;
}

// Administrative data may continue immediately after the announcement section.
const adminSectionKeys = new Set([
  'ward', 'stake', 'title', 'ward website',
  'meeting type', 'meeting time', 'upcoming sunday', 'upcoming sunday date',
  'presiding', 'conducting', 'chorister', 'organist', 'event', 'events',
  'timing', 'meeting participants', 'participants', 'meeting information',
  'ward information', 'administrative', 'agenda', 'announcements', 'calendar',
  'ward leadership', 'calendarconfig', 'hymn directory', 'ward name', 'stake name',
]);

function isAdminBoundary(row, text, url) {
  const key = text.toLowerCase().replace(/\s+/g, ' ').replace(/\s*:\s*$/, '')
    .replace(/\s*\(optional\)$/, '');
  if (adminSectionKeys.has(key)) return true;
  if (/^(?:(?:general|stake) )?conference(?: events?(?: and timing)?| timing| schedule| dates?)?$/.test(key)) return true;
  // Weekend dates can be generic or qualified by a conference or session.
  if (/\b(?:saturday|sunday)\b/.test(key) && /(?:^date\b|\bdate$)/.test(key)) return true;
  if (/^(?:[\w-]+ )*(?:settings?|configuration|config|metadata|admin keys?)$/.test(key)) return true;

  // Legacy notices occupy only A (text) and optionally B (a link). Stop at
  // other tables or unknown setting/value rows, even without a blank line.
  if (row.slice(2).some(cell => String(cell ?? '').trim())) return true;
  if (!url) return false;
  const href = normalizeHref(url);
  if (!href) return true;
  if (/^(?:mailto|tel):/i.test(href)) return false;
  // normalizeHref also accepts bare words and numeric dates as hostnames.
  const link = new URL(href);
  return !!link.username || !!link.password || /%20/i.test(link.hostname) ||
    !/\.[a-z][a-z0-9-]*$/i.test(link.hostname);
}

function parseAnnouncements(rows, dedicated = true) {
  if (!Array.isArray(rows)) return [];
  const notices = [];
  let started = false;
  for (const row of rows) {
    const text = String(row?.[0] ?? '').trim();
    const url = String(row?.[1] ?? '').trim();
    if (!text) {
      if (started && !dedicated) break;
      continue;
    }
    if (!started) {
      // An independent tab may also contain a headerless paste.
      const header = /^(?:ward\s+)?announcements?(?:\s+(?:text|message|\(optional\)))?:?$/i.test(text);
      if (!dedicated && !header) continue;
      started = true;
      const linkHeader = /^(?:announcement\s+)?(?:url|link|hyperlink)(?:\s*\(optional\))?$/i.test(url);
      if (header && (!dedicated || !url || linkHeader)) continue;
    }
    if (!dedicated && isAdminBoundary(row, text, url)) break;
    notices.push({ text, url });
  }
  return notices;
}

// Only standalone audience names qualify. Unknown labels remain ordinary cards.
function isAudienceLabel(text) {
  if (/[\r\n]/.test(text)) return false;
  const label = text.replace(/\s+/g, ' ');
  return /^(?:ALL MEMBERS|YOUNG SINGLE ADULTS|\d{2}\+ SINGLE ADULTS|SNAP\s*[-–—]\s*SPECIAL NEEDS ACTIVITIES PROGRAM)$/.test(label);
}

function asTruthy(value){
  const v = (value || '').toString().trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === 'y' || v === '1';
}

function parseCalendarEvents(rows){
  if(!Array.isArray(rows) || !rows.length) return [];

  const normalizedRows = rows.map(r => (Array.isArray(r) ? r : []));
  const first = normalizedRows[0].map(c => (c || '').toString().trim().toLowerCase());
  const hasHeaderRow = first.includes('event id') && first.includes('show on site');

  let startIndex = 0;
  const index = {
    eventId: 0,
    showOnSite: 1,
    calendarType: -1,
    title: 2,
    start: 3,
    end: 4,
    allDay: 5,
    location: 6,
    description: 7,
    lastSynced: 8
  };

  if(hasHeaderRow){
    startIndex = 1;
    const findIndex = (...names) => first.findIndex(c => names.includes(c));
    const mapped = {
      eventId: findIndex('event id'),
      showOnSite: findIndex('show on site'),
      calendarType: findIndex('calendar'),
      title: findIndex('title'),
      start: findIndex('start'),
      end: findIndex('end'),
      allDay: findIndex('all day'),
      location: findIndex('location'),
      description: findIndex('description'),
      url: findIndex('url','event url','link'),
      lastSynced: findIndex('last synced')
    };

    Object.keys(mapped).forEach((key) => {
      index[key] = mapped[key];
    });
  }

  const out = [];
  for(let i = startIndex; i < normalizedRows.length; i++){
    const r = normalizedRows[i] || [];
    const showOnSite = asTruthy(r[index.showOnSite]);
    if(!showOnSite) continue;

    const eventCalendarType = (index.calendarType >= 0 ? (r[index.calendarType] || '') : '').toString().trim();

    const ev = {
      url: normalizeHref(r[index.url]),
      eventId: (r[index.eventId] || '').toString().trim(),
      calendarType: eventCalendarType,
      title: (r[index.title] || '').toString().trim(),
      start: (r[index.start] || '').toString().trim(),
      end: (r[index.end] || '').toString().trim(),
      allDay: asTruthy(r[index.allDay]),
      location: (r[index.location] || '').toString().trim(),
      description: (r[index.description] || '').toString().trim(),
      lastSynced: (r[index.lastSynced] || '').toString().trim()
    };

    if(ev.title || ev.start || ev.end || ev.location || ev.description) out.push(ev);
  }

  return out;
}

function formatEventDateRange(startRaw, endRaw, isAllDay){
  const start = startRaw ? calendarDate(startRaw) : null;
  const end = endRaw ? calendarDate(endRaw) : null;
  const startValid = start && !Number.isNaN(start.getTime());
  const endValid = end && !Number.isNaN(end.getTime());

  if(!startValid && !endValid){
    const fallback = [startRaw, endRaw].filter(Boolean).join(' - ').trim();
    return fallback || 'Date/time unavailable';
  }

  const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

  const startDate = startValid ? dateFmt.format(start) : '';
  const endDate = endValid ? dateFmt.format(end) : '';
  const sameDay = startValid && endValid && start.toDateString() === end.toDateString();

  if(isAllDay){
    if(!startValid) return endDate + " (All day)";
    if(sameDay || !endValid) return `${startDate} (All day)`;
    return `${startDate} - ${endDate} (All day)`;
  }

  const startTime = startValid ? timeFmt.format(start) : '';
  const endTime = endValid ? timeFmt.format(end) : '';
  if(sameDay){
    return `${startDate} · ${startTime}${endTime ? ` - ${endTime}` : ''}`;
  }

  const startText = startValid ? `${startDate}${startTime ? ` · ${startTime}` : ''}` : '';
  const endText = endValid ? `${endDate}${endTime ? ` · ${endTime}` : ''}` : '';
  return [startText, endText].filter(Boolean).join(' - ');
}

function createDescriptionWithInlineLinks(rawText, options = {}){
  const source = (rawText || '').toString();
  if(!source.trim()) return '';

  const buttonLinks = options.buttonLinks !== false;
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(0, options.maxChars) : Infinity;
  const urlRe = /((?:https?:\/\/|www\.)[^\s]+|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?)/gi;

  let visibleCount = 0;
  let cursor = 0;
  let out = '';

  const appendText = (txt) => {
    if(!txt || visibleCount >= maxChars) return;
    const remaining = maxChars - visibleCount;
    const chunk = txt.slice(0, remaining);
    out += escapeHtml(chunk);
    visibleCount += chunk.length;
  };

  const appendEllipsis = () => {
    if(Number.isFinite(maxChars) && visibleCount >= maxChars) out += '…';
  };

  for(const m of source.matchAll(urlRe)){
    if(visibleCount >= maxChars) break;

    const full = m[0] || '';
    const matchIndex = m.index || 0;
    const cleaned = full.replace(/[),.;!?]+$/, '');
    const trailing = full.slice(cleaned.length);

    appendText(source.slice(cursor, matchIndex));
    if(visibleCount >= maxChars){
      appendEllipsis();
      break;
    }

    if(cleaned.includes('@')){
      appendText(full);
      if(visibleCount >= maxChars){
        appendEllipsis();
        break;
      }
    } else {
      const normalized = normalizeHref(cleaned);
      const label = getDisplayUrl(normalized, 34);
      if(buttonLinks){
        out += `<a class="activity-inline-link" href="${escapeHtml(normalized)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(normalized)}">${escapeHtml(label)}</a>`;
      } else {
        out += `<a class="activity-preview-link" href="${escapeHtml(normalized)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(normalized)}">${escapeHtml(label)}</a>`;
      }
      visibleCount += cleaned.length;
      appendText(trailing);
      if(visibleCount >= maxChars){
        appendEllipsis();
        break;
      }
    }

    cursor = matchIndex + full.length;
  }

  if(visibleCount < maxChars){
    appendText(source.slice(cursor));
    if(Number.isFinite(maxChars) && source.length > maxChars) appendEllipsis();
  }

  return out;
}

function parseConferenceEvents(admRows){
  if(!Array.isArray(admRows)) return [];
  const headerNames = ['event','location','date','time','address'];
  for(let i=0;i<admRows.length;i++){
    const row = admRows[i].map(c => (c||'').toString().trim().toLowerCase());
    // require row[0] === 'event' or includes 'event' to be robust
    if(row[0] && row[0].includes('event')){
      // check next columns for at least 'location' or 'date' to be confident
      if(row[1] && (row[1].includes('location') || row[1].includes('loc'))) {
        const events = [];
        for(let j=i+1;j<admRows.length;j++){
          const r = admRows[j];
          if(!r || !r[0] || r[0].toString().trim() === '') break;
          const ev = {
            event: (r[0]||'').toString().trim(),
            location: (r[1]||'').toString().trim(),
            date: (r[2]||'').toString().trim(),
            time: (r[3]||'').toString().trim(),
            address: (r[4]||'').toString().trim()
          };
          if(ev.event || ev.location || ev.date || ev.time || ev.address) events.push(ev);
        }
        return events;
      }
    }
  }
  return [];
}

function createEventCard(ev){
  const el = document.createElement('div');
  el.className = 'event-card conference-card hymn-button';
  const mapHref = ev.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(ev.address)}` : '';
  const locationInfo = [
    ev.location,
    ev.date || ev.time ? `${ev.date ? ev.date : ''}${ev.date && ev.time ? ' · ' : ''}${ev.time ? ev.time : ''}` : ''
  ].filter(Boolean).map(escapeHtml).join(' <span class="agenda-separator">·</span> ');

  el.innerHTML = `
    <div class="gc-card-left">
      <div class="icon">
        <img src="./icons/map.png" class="event-icon" alt="" aria-hidden="true">
      </div>
      <div class="gc-card-text">
        <div class="event-title">${escapeHtml(ev.event)}</div>
        ${locationInfo ? `<div class="agenda-textline conference-subtext">${locationInfo}</div>` : ''}
        ${ev.address ? `<div class="conference-subtext"><a href="${mapHref}" target="_blank" rel="noopener">${escapeHtml(ev.address)}</a></div>` : ''}
      </div>
    </div>
    <div class="event-right">
      <svg class="hymn-arrow" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>
    </div>
  `;
  if(mapHref){
    el.addEventListener('click', (e) => {
      // let native anchor clicks behave normally
      const a = e.target.closest('a');
      if(a) return;
      window.open(mapHref, '_blank', 'noopener');
    });
    el.style.cursor = 'pointer';
  }
  return el;
}

/* ---------- Leadership rendering ---------- */
function parseAdminDateToDateOnly(value){
  // Parse a sheet date into a local date-only object (midnight local) to avoid timezone drift.
  if(value instanceof Date && !isNaN(value)){
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }

  const raw = (value || '').toString().trim();
  if(!raw) return null;

  // Supports ISO forms like YYYY-MM-DD or YYYY/MM/DD.
  let match = raw.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
  if(match){
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const d = new Date(year, month - 1, day);
    return (d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day) ? d : null;
  }

  // Supports U.S. forms like M/D/YYYY.
  match = raw.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if(match){
    const month = Number(match[1]);
    const day = Number(match[2]);
    const year = Number(match[3]);
    const d = new Date(year, month - 1, day);
    return (d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day) ? d : null;
  }

  // Fallback: let Date parse, then normalize to date-only.
  const parsed = new Date(raw);
  if(isNaN(parsed)) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

function getEasterSundayForYear(year){
  // Anonymous Gregorian algorithm.
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3=March, 4=April
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

function isDateWithinLentWindow(dateOnly){
  if(!(dateOnly instanceof Date) || isNaN(dateOnly)) return false;

  const easterSunday = getEasterSundayForYear(dateOnly.getFullYear());
  const lentStart = new Date(easterSunday);
  lentStart.setDate(lentStart.getDate() - 46);

  const time = dateOnly.getTime();
  return time >= lentStart.getTime() && time <= easterSunday.getTime();
}

function applySeasonalThemeFromAdminDate(adminMap){
  const body = document.body;
  if(!body) return;

  const adminDateRaw = adminMap && (adminMap['upcoming sunday date'] || adminMap['upcoming sunday']);
  const currentDate = parseAdminDateToDateOnly(adminDateRaw);
  const useLentTheme = currentDate ? isDateWithinLentWindow(currentDate) : false;

  const christmas = currentDate && currentDate.getMonth() === 11 && currentDate.getDate() <= 25;
  const theme = useLentTheme ? 'lent' : christmas ? 'christmas' : 'default';
  body.dataset.theme = theme;

  const hero = document.querySelector('.hero img');
  function restoreBanner() {
    hero.onerror = null;
    hero.alt = hero.dataset.defaultAlt;
    hero.src = hero.dataset.defaultSrc;
  }
  if (theme === 'default') return restoreBanner();

  hero.onerror = restoreBanner;
  hero.alt = useLentTheme
    ? 'The resurrected Savior walking into the light outside the tomb'
    : 'A shepherd with his flock looking toward the star of Bethlehem';
  hero.src = useLentTheme ? 'images/lent.jpeg' : 'images/christmas.avif';
}

function findUtcForTimeZoneLocal(year, month, day, hour, minute = 0, timeZone = 'America/Denver'){
  // Return a Date object (UTC instant) that maps to the requested wall-clock in the given timeZone.
  function partsFor(date, tz){
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    });
    const parts = {};
    for(const p of fmt.formatToParts(date)){
      if(p.type !== 'literal') parts[p.type] = p.value;
    }
    return parts;
  }

  const utcBase = Date.UTC(year, month - 1, day, hour, minute, 0);
  // search +/- 12 hours for the instant that matches the requested wall-clock in the timezone
  for(let offset = -12; offset <= 12; offset++){
    const cand = new Date(utcBase + offset * 3600 * 1000);
    const p = partsFor(cand, timeZone);
    const py = Number(p.year), pm = Number(p.month), pd = Number(p.day), ph = Number(p.hour), pmin = Number(p.minute);
    if(py === year && pm === month && pd === day && ph === hour && pmin === minute){
      return cand;
    }
  }
  return new Date(utcBase); // fallback
}

function formatLocalForInstant(date /* Date object */, locales){
  // short time and abbreviated weekday+month/day
  try{
    return new Intl.DateTimeFormat(locales || undefined, {
      weekday: 'short', month:'short', day:'numeric',
      hour:'numeric', minute:'2-digit'
    }).format(date);
  }catch(e){
    return date.toLocaleString();
  }
}

function getConferenceWeekendDates(adminMap, conferenceType){
  const keys = Object.keys(adminMap || {});
  function dateFor(day, specific){
    const key = keys.find(key => key.includes(day) && key.includes('date') &&
      (specific ? key.includes(conferenceType) : !/general|stake/.test(key)));
    return parseAdminDateToDateOnly(adminMap[key]);
  }

  // Advance calendar days, not elapsed hours, across daylight saving changes.
  function shiftDate(date, days){
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  }

  // Choose one source for the weekend. A generic date may be from another week.
  let satDate = dateFor('saturday', true);
  let sunDate = dateFor('sunday', true);
  if(!satDate && !sunDate){
    satDate = dateFor('saturday', false);
    sunDate = dateFor('sunday', false) || parseAdminDateToDateOnly(adminMap['upcoming sunday']);
  }
  if(!satDate && !sunDate){
    const today = new Date();
    satDate = shiftDate(today, today.getDay() === 0 ? -1 : 6 - today.getDay());
  }
  if(!satDate) satDate = shiftDate(sunDate, -1);
  if(!sunDate) sunDate = shiftDate(satDate, 1);

  return { satDate, sunDate };
}

function renderGeneralConference(adminMap, admRows){
  const pc = document.getElementById('program-content');
  if(!pc) return;

  // build or replace GC wrapper (we use stake-wrapper styles for consistent look)
  // remove any existing GC wrapper first to avoid duplicates
  const existingGc = pc.querySelector('.gc-wrapper');
  if(existingGc) existingGc.remove();

  const wrapper = document.createElement('div');
  wrapper.className = 'stake-wrapper gc-wrapper';
  
  const { satDate, sunDate } = getConferenceWeekendDates(adminMap, 'general');

  // Build schedule table (no Saturday Evening session)
  const table = document.createElement('table');
  table.className = 'gc-schedule';
  table.style.width = '100%';
  table.style.borderCollapse = 'collapse';
  table.style.marginBottom = '8px';

  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  ['Date','Session','Time'].forEach(h=>{
    const th = document.createElement('th');
    th.textContent = h;
    th.style.textAlign = 'left';
    th.style.padding = '8px 6px';
    th.style.color = 'var(--muted)';
    th.style.fontSize = '13px';
    th.style.fontWeight = 700;
    htr.appendChild(th);
  });
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');

  const sessions = [
    { session: 'Saturday Morning Session', date: satDate, hour: 10 },
    { session: 'Saturday Afternoon Session', date: satDate, hour: 14 },
    { session: 'Sunday Morning Session', date: sunDate, hour: 10 },
    { session: 'Sunday Afternoon Session', date: sunDate, hour: 14 }
  ];

  const userLocales = navigator.languages && navigator.languages.length ? navigator.languages[0] : navigator.language || 'en-US';

  sessions.forEach(s => {
    const tr = document.createElement('tr');
    tr.style.borderBottom = '1px solid rgba(0,0,0,0.04)';

    const tdDate = document.createElement('td');
    tdDate.style.padding = '10px 6px';
    if(s.date && s.date instanceof Date){
      tdDate.textContent = new Intl.DateTimeFormat(userLocales, { weekday:'short', month:'short', day:'numeric' }).format(s.date);
    } else {
      tdDate.textContent = '';
    }

    const tdSession = document.createElement('td');
    tdSession.style.padding = '10px 6px';
    tdSession.textContent = s.session;

    const tdTime = document.createElement('td');
    tdTime.style.padding = '10px 6px';
    if(s.date){
      const y = s.date.getFullYear();
      const m = s.date.getMonth() + 1;
      const d = s.date.getDate();
      const instant = findUtcForTimeZoneLocal(y, m, d, s.hour, 0, 'America/Denver');
      // Keep the date column in conference order and disambiguate overnight broadcasts.
      const localDate = instant.toDateString() === s.date.toDateString()
        ? {} : { weekday:'short', month:'short', day:'numeric' };
      const userTimeString = new Intl.DateTimeFormat(userLocales, {
        ...localDate, hour:'numeric', minute:'2-digit', timeZoneName:'short'
      }).format(instant);
      const mountainTimeString = new Intl.DateTimeFormat('en-US', { hour:'numeric', minute:'2-digit', timeZone:'America/Denver', timeZoneName:'short' }).format(instant);
      tdTime.textContent = `${userTimeString} (${mountainTimeString})`;
    } else {
      tdTime.textContent = '—';
    }

    tr.appendChild(tdDate);
    tr.appendChild(tdSession);
    tr.appendChild(tdTime);
    tbody.appendChild(tr);
  });

  table.appendChild(tbody);
  wrapper.appendChild(table);

  // subtitle & watch cards (reuse same platform list as before)
  const subtitle = document.createElement('div');
  subtitle.className = 'gc-watch-title';
  subtitle.style.fontWeight = 700;
  subtitle.style.color = 'var(--muted)';
  subtitle.style.margin = '24px 4px 12px 4px';
  subtitle.textContent = 'Where can I watch General Conference?';
  wrapper.appendChild(subtitle);

  const platforms = [
    { name: 'Church Broadcasts', url: 'https://www.churchofjesuschrist.org/media/broadcasts?lang=eng' },
    { name: 'General Conference', url: 'https://www.churchofjesuschrist.org/study/general-conference?lang=eng' },
    { name: 'Ways to Watch', url: 'https://www.churchofjesuschrist.org/learn/ways-to-watch-general-conference?lang=eng' },
    { name: 'YouTube', url: 'https://www.youtube.com/churchofjesuschrist' },
    { name: 'Gospel Stream / Apps', url: 'https://www.churchofjesuschrist.org/learn/gospel-stream-mobile-and-ott-app?lang=eng' },
    { name: 'BYUtv', url: 'https://www.byutv.org/live' },
    { name: 'Deseret News', url: 'https://www.deseret.com/faith/general-conference/' },
    { name: 'KSL', url: 'https://www.ksl.com/news/general-conference' },
    { name: 'LDS Living', url: 'https://www.ldsliving.com/tag/general-conference' },
    { name: 'Church News', url: 'https://www.thechurchnews.com/general-conference/' }
  ];

  const cardsContainer = document.createElement('div');
  cardsContainer.id = 'gc-watch-cards';
  cardsContainer.style.display = 'flex';
  cardsContainer.style.flexDirection = 'column';
  cardsContainer.style.gap = '12px';
  cardsContainer.style.marginTop = '0';

  platforms.forEach(p => {
    const el = document.createElement('div');
    el.className = 'event-card hymn-button';
    el.style.cursor = 'pointer';
    el.style.alignItems = 'center';

    const left = document.createElement('div');
    left.className = 'gc-card-left';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'icon';

    const img = document.createElement('img');
    try{
      const urlObj = new URL(p.url);
      img.src = `https://www.google.com/s2/favicons?sz=64&domain=${urlObj.origin}`;
    }catch(e){
      img.src = './icons/link.svg';
    }
    img.alt = '';
    img.style.width = '36px';
    img.style.height = '36px';
    img.style.borderRadius = '8px';
    img.style.background = '#fff';
    img.style.padding = '6px';
    img.style.objectFit = 'contain';
    left.appendChild(iconWrap);
    iconWrap.appendChild(img);

    const txt = document.createElement('div');
    txt.className = 'gc-card-text';

    const nameEl = document.createElement('div');
    nameEl.className = 'gc-card-name';
    nameEl.textContent = p.name;
    txt.appendChild(nameEl);

    const urlEl = document.createElement('div');
    urlEl.className = 'gc-url-wrap';
    const a = document.createElement('a');
    a.href = p.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.className = 'gc-url';
    a.textContent = getDisplayUrl(p.url, 38);  // shortened display
    a.title = p.url;                       // full URL on hover
    urlEl.appendChild(a);
    txt.appendChild(urlEl);

    left.appendChild(txt);

    const right = document.createElement('div');
    right.innerHTML = `<svg class="hymn-arrow" viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>`;
    right.style.marginLeft = '8px';

    el.appendChild(left);
    el.appendChild(right);

    el.addEventListener('click', () => {
      window.open(p.url, '_blank', 'noopener');
    });

    cardsContainer.appendChild(el);
  });

  wrapper.appendChild(cardsContainer);

  // Insert wrapper at top of program content (so title + table + subtitle + cards appear inside the program card)
  pc.insertBefore(wrapper, pc.firstChild);
}

/* New renderHeaderFromAdmin that calls stake/general handlers and also hides meta when appropriate */
function renderHeaderFromAdmin(map, admRows){
  const title = map['title'] || 'The Church of Jesus Christ of Latter-day Saints';
  const ward = map['ward'] || '';
  const stake = map['stake'] || '';
  const dateRaw = map['upcoming sunday date'] || map['upcoming sunday'] || '';
  const presiding = map['presiding'] || '';
  const conducting = map['conducting'] || '';
  const meetingTypeRaw = (map['meeting type'] || '').toString();
  const meetingType = meetingTypeRaw.trim();
  const chorister = map['chorister'] || '';
  const organist = map['organist'] || '';
  const wardWebsite = map['ward website (optional)'] || '';

  const headingMeetingType = normalizeItemKey(meetingTypeRaw) === 'special meeting'
    ? 'Sacrament Meeting'
    : (meetingType || 'Sacrament Meeting');
  $('#meeting-heading').textContent = headingMeetingType;
  $('#meeting-date').textContent = dateRaw ? parseAdminDateToDateOnly(dateRaw)?.toLocaleDateString(undefined, { weekday:'long', month:'long', day:'numeric', year:'numeric' }) || dateRaw : '';


  document.title = [headingMeetingType, ward, title].filter(Boolean).join(' — ');
  updateFooterWardWebsite(ward || title, wardWebsite, stake);
  const meetingTime = map['meeting time'] || '';
  const meetingTimeEl = $('#meeting-time');
  const mtLower = meetingType.toLowerCase();
  const isStakeConference = mtLower.includes('stake conference') || mtLower.includes('stake meeting') || mtLower === 'stake conference' || mtLower === 'stake';
  const isGeneralConference = mtLower.includes('general conference') || mtLower === 'general conference' || mtLower.includes('general');

  if (isStakeConference || isGeneralConference) {
    const { satDate, sunDate } = getConferenceWeekendDates(map, isGeneralConference ? 'general' : 'stake');
    const fmt = new Intl.DateTimeFormat(undefined, { weekday:'short', month:'short', day:'numeric', year:'numeric' });
    const satLabel = satDate ? `Saturday: ${fmt.format(satDate)}` : '';
    const sunLabel = sunDate ? `Sunday: ${fmt.format(sunDate)}` : '';
    $('#meeting-date').textContent = [satLabel, sunLabel].filter(Boolean).join(' • ');
    meetingTimeEl.style.display = 'none';
  } else if (meetingTime) {
    meetingTimeEl.textContent = meetingTime;
    meetingTimeEl.style.display = '';
  } else {
    meetingTimeEl.style.display = 'none';
  }

  $('#roles').replaceChildren();
  if(!isStakeConference && !isGeneralConference){
    for(const [label, value] of Object.entries({Presiding:presiding, Conducting:conducting, Chorister:chorister, Organist:organist})){
      if(value){
        const role = node('div','role',label);
        role.append(node('span','',value));
        $('#roles').append(role);
      }
    }
  }
  const hasRoles = !!$('#roles').childElementCount;
  $('#team').hidden = !hasRoles;
  if (hasRoles) {
    const heading = node('h3', '', 'Meeting participants');
    heading.insertAdjacentHTML('afterbegin', icon('users'));
    $('#roles').prepend(heading);
  }
  syncParticipants();
  $('.meta i').hidden = !$('#meeting-date').textContent || !meetingTimeEl.textContent;
  $('#service').textContent = [headingMeetingType, $('#meeting-date').textContent, meetingTimeEl.textContent].filter(Boolean).join(' · ');
  if (isStakeConference) {
    const events = parseConferenceEvents(admRows);
    let container = document.getElementById('conference-events');
    if (!container) {
      container = document.createElement('div');
      container.id = 'conference-events';
      container.className = 'conference-events-body';
  
      const program = document.getElementById('program');
      const progContent = program ? program.querySelector('#program-content') : null;
  
      if (progContent) {
        // Only remove any existing conference-events container to avoid duplicates.
        // Don't remove other wrappers (meeting-placeholder, stake-wrapper, etc.) — they may
        // contain other important content like Activities or Ward Leadership.
        const existingEvents = progContent.querySelector('#conference-events');
        if (existingEvents) existingEvents.remove();
  
        const placeholder = progContent.querySelector('.meeting-placeholder');
        if (placeholder) {
          placeholder.after(container);
        } else {
          progContent.appendChild(container);
        }
      } else if (program && program.parentNode) {
        program.parentNode.insertBefore(container, program.nextSibling);
      } else {
        document.querySelector('.app').appendChild(container);
      }
    }
  
    container.innerHTML = '';
    if (events && events.length) {
      events.forEach(ev => container.appendChild(createEventCard(ev)));
    } else {
      container.innerHTML = `<div class="muted small">No stake conference events found in Administrative sheet.</div>`;
    }
  } else {
    const container = document.getElementById('conference-events');
    if (container && container.parentNode) container.parentNode.removeChild(container);
  }
  
  // General conference behavior (place schedule + watch cards inside the program card)
  if (isGeneralConference) {
    // Only remove an existing GC wrapper to avoid duplicates.
    // Do NOT touch other wrappers (meeting-placeholder / stake-wrapper) so Activities / Leadership stay.
    const pc = document.getElementById('program-content');
    if (pc) {
      const existingGC = pc.querySelector('.gc-wrapper');
      if (existingGC) existingGC.remove();
    }
  
    // call renderer (renderGeneralConference should create .gc-wrapper inside #program-content)
    renderGeneralConference(map, admRows);
  } else {
    // remove any general-conference wrapper if present
    const pc = document.getElementById('program-content');
    if (pc) {
      const existingGC = pc.querySelector('.gc-wrapper');
      if (existingGC) existingGC.remove();
    }
  }
  
    document.body.dataset.meetingType = meetingType.toLowerCase();
  }

/* ---------- main run flow ---------- */
async function run(){
  const lifecycle = meetingLifecycle();
  clearError();
  hideLoadFailurePrompt();
  let config;
  try {
    config = await loadConfig();
  } catch(e){
    showLoadFailurePrompt('The page was unable to finish loading. Please refresh and try again.');
    return;
  }

  let adminCsvUrl = config.admin_csv_url || (config.sheet_id && config.admin_gid != null ? buildCsvUrl(config.sheet_id, config.admin_gid) : null);
  let agendaCsvUrl = config.agenda_csv_url || (config.sheet_id && config.agenda_gid != null ? buildCsvUrl(config.sheet_id, config.agenda_gid) : null);
  let leadershipCsvUrl = config.leadership_csv_url || (config.sheet_id && config.leadership_gid != null ? buildCsvUrl(config.sheet_id, config.leadership_gid) : null);
  let announcementsCsvUrl = config.announcements_csv_url || (config.sheet_id && config.announcements_gid != null ? buildCsvUrl(config.sheet_id, config.announcements_gid) : null);
  let calendarCsvUrl = config.calendar_csv_url || (config.sheet_id && config.calendar_gid != null ? buildCsvUrl(config.sheet_id, config.calendar_gid) : null);
 
  if(!adminCsvUrl){
    showError('No admin CSV URL available. Set admin_gid or admin_csv_url in config.json');
    showLoadFailurePrompt('The page was unable to finish loading. Please refresh and try again.');
    return;
  }
  if(!agendaCsvUrl){
    showError('No agenda CSV URL available. Set agenda_gid or agenda_csv_url in config.json');
    showLoadFailurePrompt('The page was unable to finish loading. Please refresh and try again.');
    return;
  }

  try {
    // Required sheets: fail startup if either one cannot be loaded.
    const [admText, agText] = await Promise.all([
      fetchCsvText(adminCsvUrl, 'Admin'),
      fetchCsvText(agendaCsvUrl, 'Agenda')
    ]);

    // Optional sheets: startup continues even if one fails.
    const optionalJobs = [];
    if (leadershipCsvUrl) optionalJobs.push({ key: 'leadership', label: 'Leadership', url: leadershipCsvUrl });
    if (announcementsCsvUrl) optionalJobs.push({ key: 'announcements', label: 'Announcements', url: announcementsCsvUrl });
    if (calendarCsvUrl) optionalJobs.push({ key: 'calendar', label: 'Calendar', url: calendarCsvUrl });

    const optionalResults = await Promise.allSettled(
      optionalJobs.map(job => fetchCsvText(job.url, job.label))
    );

    let leadText = null;
    let annText = null;
    let calText = null;
    optionalResults.forEach((result, idx) => {
      const job = optionalJobs[idx];
      if(result.status === 'fulfilled'){
        if(job.key === 'leadership') leadText = result.value;
        if(job.key === 'announcements') annText = result.value;
        if(job.key === 'calendar') calText = result.value;
      } else {
        console.warn(`[app] Optional ${job.label} sheet failed to load:`, result.reason);
      }
    });

    const program = prepareProgram(admText, agText);
    const leadRows = leadText ? parseCSVtoRows(leadText) : null;
    const updates = { announcementsCsvUrl, calendarCsvUrl };
    prepareUpdates(program, admText, annText, calText);
    const saved = readPosition();
    installProgram(program);
    renderLeadership(leadRows || []);
    updateAppointmentsInfoBox(findExecutiveSecretaryFromRows(leadRows));
    renderAnnouncements(program.notices);

    renderActivities(program.events);
    restoreView(saved, program);
    watchMeeting(program, adminCsvUrl, agendaCsvUrl, updates, lifecycle);

    clearError();

    hideLoadFailurePrompt();

  } catch(err){
    console.error('[app] error', err);
    showError('Failed to fetch sheets: ' + err.message);
    showLoadFailurePrompt('The page was unable to finish loading. Please refresh and try again.');
  }
}


// Build detached rows with exactly the same visibility and hymn rules as the live view.
function prepareProgram(admText, agText) {
    const admRows = parseCSVtoRows(admText);
    const agRows = parseCSVtoRows(agText);
    // build admin map
    const adminMap = {};
    for(let i=0;i<admRows.length;i++){
      const r = admRows[i];
      if(!r) continue;
      if(!r[0]) continue;
      adminMap[(r[0]||'').toString().trim().toLowerCase()] = (r[1]||'').toString().trim();
    }

    // parse and render agenda rows in order
    const container = document.createDocumentFragment();

    const meetingType = normalizeItemKey(adminMap['meeting type']);
    const isSpecialMeeting = meetingType === 'special meeting';
    const specialMeetingTitle = getSpecialMeetingTitleFromAgenda(agRows);
    const isTestimony = meetingType.includes('testimony');
    const isSacrament = meetingType.includes('sacrament') || meetingType === '' || meetingType === 'sacrament meeting' || isSpecialMeeting;

    const ordinary = isSacrament || isTestimony;
    let suppressSpecialMeetingMiddleSection = false;
    for (let i = 0; i < agRows.length; i++) {
      const r = agRows[i];
      if (!r || !r[0]) continue;
      const colA = (r[0] || '').toString().trim();
      const colB = (r[1] || '').toString().trim();
      const colC = (r[2] || '').toString().trim();
      const colD = (r[3] || '').toString().trim();

      const aKey = colA.toLowerCase();
      const bKey = colB.toLowerCase();
      const cKey = colC.toLowerCase();
      const looksLikeHeader = aKey === 'item' || bKey === 'name' || cKey === 'extra info' || (aKey.includes('item') && bKey.includes('name'));
      if (looksLikeHeader) continue;

      const itemRaw = colA;
      const displayItem = itemRaw.replace(/\s*\(\s*optional\s*\)\s*$/i, '').trim();
      const item = displayItem;
      const name = colB;
      const extra = colC;
      const slugOverride = colD;
      const itemKey = normalizeItemKey(item);

      // Control/content row: never render as a standard agenda item.
      if(itemKey === 'special meeting'){
        continue;
      }

      // Administration divider special
      if(itemKey.includes('administration of the sacrament')){
        if(isSacrament || isTestimony){
          container.appendChild(createDivider(item));

          if(isSpecialMeeting){
            const specialMeetingLabel = (specialMeetingTitle || '').toString().trim();
            if(specialMeetingLabel){
              container.appendChild(createSingleLineRow(specialMeetingLabel, 'special'));
            }
            suppressSpecialMeetingMiddleSection = true;
          }
        }
        if(isTestimony){
          container.appendChild(createSingleLineRow('Testimonies of the Congregation', 'testimony'));
        }
        continue;
      }

      if(!name) continue;

      const key = itemKey;

      if(isSpecialMeeting && suppressSpecialMeetingMiddleSection){
        if(!isSpecialMeetingResumeItem(key)){
          continue;
        }
        suppressSpecialMeetingMiddleSection = false;
      }

      if(isSpecialMeeting && shouldSkipAgendaItemForSpecialMeeting(key)){
        continue;
      }

      if(!shouldRenderAgendaItem(key, meetingType)){
        continue;
      }

      // hymn handling
      if(key.includes('hymn')){
        const parsedHymn = parseHymnName(name);
        if(!parsedHymn){
          container.appendChild(createRow(item, name, extra, 'music'));
          continue;
        }

        const hymnNumber = parsedHymn.hymnNumber;
        const hymnTitle = parsedHymn.hymnTitle;
        const hymnUrl = getHymnUrl(hymnTitle, hymnNumber, extra, slugOverride);
        container.appendChild(createHymnCard(hymnTitle, hymnNumber, item, hymnUrl, extra));
        continue;
      }

      if(key.startsWith('speaker') || key === 'testimony' || key.includes('testimon')){
        container.appendChild(createRow('Speaker', name, '', 'speaker'));
        continue;
      }

      if(key.includes('invocation') || key.includes('opening prayer') || key.includes('closing prayer') || key.includes('benediction') || key.includes('closing')){
        container.appendChild(createRow(item, name, '', 'prayer'));
        continue;
      }

      if(key.includes('musical')){
        if(!isTestimony){
          container.appendChild(createRow('Musical Number', name, extra, 'music'));
        }
        continue;
      }

      // fallback generic
      container.appendChild(createRow(item, name, extra));
    }

    const date = parseAdminDateToDateOnly(adminMap['upcoming sunday date'] || adminMap['upcoming sunday']);
    const time = adminMap['meeting time'] || '';
    const start = meetingStart(date, time);
    const fields = ['ward', 'stake', 'meeting type', 'presiding', 'conducting', 'chorister', 'organist'];
    const signature = JSON.stringify([
      date?.getTime(), start ?? time, ...fields.map(key => adminMap[key] || ''),
      ...Array.from(container.children, row => [row.innerHTML, row.getAttribute('href')]),
    ]).replace(/\s+/g, ' ');
    return { adminMap, admRows, container, ordinary, start, signature };
}

function installProgram({ adminMap, admRows, container: rows, ordinary }) {
    applySeasonalThemeFromAdminDate(adminMap);
    $('#order').hidden = !ordinary;
    const container = $('#program-content');
    container.replaceChildren(rows);
    // If meeting type is neither sacrament nor testimony -> show centered placeholder with meeting-type text
    if(!ordinary){
      const pc = document.getElementById('program-content');
      if(pc){
        // If it's a Stake Conference, render the title + events in a single wrapper inside the program card
        const isStakeConference = (adminMap['meeting type'] || '').toString().toLowerCase().includes('stake');
        if(isStakeConference){
          // clear any existing content
          pc.innerHTML = '';
    
          // wrapper that contains the title and the events (keeps them inside the same card)
          const stakeWrapper = document.createElement('div');
          stakeWrapper.className = 'stake-wrapper';
    
          // events container (cards will be appended here)
          const eventsContainer = document.createElement('div');
          eventsContainer.id = 'conference-events';
          eventsContainer.className = 'conference-events-body';
    
          // parse events from admin rows and render them here
          const events = parseConferenceEvents(admRows);
          if(events && events.length){
            events.forEach(ev => eventsContainer.appendChild(createEventCard(ev)));
          } else {
            const no = document.createElement('div');
            no.className = 'muted small';
            no.textContent = 'No stake conference events found in Administrative sheet.';
            eventsContainer.appendChild(no);
          }
    
          stakeWrapper.appendChild(eventsContainer);
    
          // append wrapper to program content (so title sits above the cards, both inside the same card)
          pc.appendChild(stakeWrapper);
        } else if ((adminMap['meeting type'] || '').toString().toLowerCase().includes('general conference')) {
          // General Conference content is rendered by renderGeneralConference().
          // Suppress the fallback placeholder so "General Conference" does not appear twice.
          pc.innerHTML = '';
        } else {
          // generic non-sacrament non-testimony placeholder (unchanged)
          pc.innerHTML = `<div class="meeting-placeholder"><div class="placeholder-text">${escapeHtml(adminMap['meeting type'])}</div></div>`;
        }
      }
    }

    if(ordinary && !container.childElementCount){
      container.innerHTML = '<div class="placeholder"><p class="muted">No agenda items found in Agenda sheet.</p></div>';
    }

    renderHeaderFromAdmin(adminMap, admRows);
}

// Local wall time, consistent with the existing date-only meeting display.
function meetingStart(date, time) {
  const match = time.match(/^(\d{1,2})(?::([0-5]\d)(?::([0-5]\d))?)?\s*(?:([ap])\.?m\.?)?$/i);
  if (!date || !match) return null;
  const [, h, m, s, suffix] = match;
  if (suffix ? (+h < 1 || +h > 12) : (+h > 23 || m == null)) return null;
  const hour = suffix ? +h % 12 + (/p/i.test(suffix) ? 12 : 0) : +h;
  const start = new Date(date);
  return start.setHours(hour, +m || 0, +s || 0, 0);
}

// A small non-sensitive comparison marker for this history entry. Live
// comparisons use the complete normalized program, never this short marker.
function marker(text) {
  let n = 0;
  for (let i = 0; i < text.length; i++) n = Math.imul(31, n) + text.charCodeAt(i) | 0;
  return n.toString(36);
}

const positionKey = 'wardReadingPosition';
let displayedVersion;
const reloadKey = positionKey + ':' + location.pathname + location.search;
function readPosition() {
  // A navigation can snapshot history.state before pagehide fires. Use the
  // tab's last position only for a true reload, never for a new visit.
  try {
    if (performance.getEntriesByType('navigation')[0]?.type === 'reload') {
      const raw = sessionStorage.getItem(reloadKey);
      if (raw) return JSON.parse(raw);
    }
  } catch {}
  try { return history.state?.[positionKey]; } catch { return null; }
}

function initPosition() {
  if ('scrollRestoration' in history && readPosition()) history.scrollRestoration = 'manual';
  function remember() {
    if (!displayedVersion) return;
    const state = {
      view: current, version: displayedVersion, ...readingPlace(),
      participants: $('#team').getAttribute('aria-expanded') === 'true',
      disclosures: Array.from(document.querySelectorAll('#ward details[open]'), d => d.id || 'appointment'),
      filters: Array.from(document.querySelectorAll('.filters button[aria-pressed=true]'))
        .filter(b => b.previousElementSibling).map(b => marker(b.textContent)),
      cards: Array.from(document.querySelectorAll('#cards details[open]'), el => el.dataset.key),
    };
    try { sessionStorage.setItem(reloadKey, JSON.stringify(state)); } catch {}
    try { history.replaceState({ ...history.state, [positionKey]: state }, ''); } catch {}
  }
  // Home Screen apps lack the browser's reload control. Save the reading
  // position explicitly before requesting a full reload of all sheets.
  if (isRunningStandalone()) {
    $('#install').onclick = () => {
      if (!navigator.onLine) {
        updateInstallStatus('You’re offline. Reconnect to refresh the program.');
        return;
      }
      dismiss(() => {
        remember();
        window.location.reload();
      });
    };
  }
  window.addEventListener('pagehide', remember);
  document.addEventListener('visibilitychange', () => { if (document.hidden) remember(); });
}

// Identify the first readable item below the sticky controls. Fall back to
// the same role when a title changes, then to the original scroll offset.
function visibleItems() {
  const selector = {
    program: '#program-content > .row, #program-content > .sacrament',
    events: '#cards .event',
    ward: '#ward details > summary, #ward .notice, #ward .person',
  }[current];
  return Array.from(document.querySelectorAll(selector)).filter(el => el.getClientRects().length);
}
function itemKey(el) {
  return el.dataset.key || marker(el.textContent);
}
function itemRole(el) {
  return el.querySelector('small')?.textContent || el.className;
}
function readingPlace() {
  const place = { y: window.scrollY };
  const bar = $('.sectionBar').getBoundingClientRect();
  if (!place.y || bar.top > (desktop.matches ? 1 : mast.offsetHeight + 1)) return place;
  const items = visibleItems();
  const index = items.findIndex(el => el.getBoundingClientRect().bottom > bar.bottom + 2);
  if (index < 0) return place;
  const el = items[index];
  const offset = el.getBoundingClientRect().top - bar.bottom;
  if (offset > 36) return place;
  return { ...place, index, offset, key: itemKey(el), role: marker(itemRole(el)) };
}
function returnToPlace(place, changed) {
  window.scrollTo(0, place.y);
  if (place.index == null) return;
  const items = visibleItems();
  let el = items[place.index];
  if (changed && (!el || itemKey(el) !== place.key)) {
    const nearby = items.map((node, i) => ({ node, distance: Math.abs(i - place.index) }))
      .sort((a, b) => a.distance - b.distance);
    el = nearby.find(x => itemKey(x.node) === place.key)?.node ||
         nearby.find(x => marker(itemRole(x.node)) === place.role)?.node;
  }
  if (!el) return;
  const top = $('.sectionBar').getBoundingClientRect().bottom;
  const rect = el.getBoundingClientRect();
  const offset = Math.max(place.offset, 1 - rect.height);
  window.scrollBy(0, rect.top - top - offset);
}

function restoreView(saved, program) {
  displayedVersion = marker(program.signature);
  if (!saved || !['program', 'events', 'ward'].includes(saved.view)) return;
  // Reload already fetched every sheet. Do not ask for a second refresh.
  const changed = saved.version !== displayedVersion || saved.view !== 'program';
  switchView(saved.view);
  $('#team').setAttribute('aria-expanded', String(saved.participants));
  syncParticipants();
  for (const panel of document.querySelectorAll('#ward details'))
    panel.open = saved.disclosures.includes(panel.id || 'appointment');
  for (const button of document.querySelectorAll('.filters button:not(:first-child)'))
    if (saved.filters.includes(marker(button.textContent))) button.click();
  for (const card of document.querySelectorAll('#cards details'))
    card.open = saved.cards.includes(card.dataset.key);
  measure();
  returnToPlace(saved, changed);
  const y = window.scrollY;
  document.fonts.ready.then(() => {
    if (current === saved.view && Math.abs(window.scrollY - y) < 2) {
      measure();
      returnToPlace(saved, changed);
    }
  });
}

// Compare the same parsed entries the member can see. Keep the fallback
// section's blank-row boundaries and ignore sync metadata and excluded rows.
function prepareUpdates(program, adminText, annText, calText) {
  program.dedicated = annText != null;
  const rows = program.dedicated
    ? parseCSVtoRows(annText)
    : parseCSVtoRows(adminText, { keepBlankRows: true });
  program.notices = parseAnnouncements(rows, program.dedicated);
  program.events = parseCalendarEvents(calText ? parseCSVtoRows(calText) : []);
  for (const event of program.events) event.calendarType ||= 'Other';
  program.noticeKey = JSON.stringify(program.notices.map(n => [n.text, normalizeHref(n.url)]));
  program.eventKey = JSON.stringify(program.events.map(({ lastSynced, eventId, ...visible }) => visible));
}

// Listen before the first request. During startup, coalesce real returns
// without treating the initial focus or pageshow as a second launch.
function meetingLifecycle() {
  let watcher;
  let paused = document.hidden || !navigator.onLine;
  let away = paused, returned = false;
  function pause() {
    paused = away = true;
    watcher?.pause();
  }
  function wake() {
    if (document.hidden || !navigator.onLine) return;
    if (away) returned = true;
    paused = away = false;
    watcher?.wake();
  }
  document.addEventListener('visibilitychange', () => document.hidden ? pause() : wake());
  // A real departure can occur within the wake burst, even without pagehide.
  // Keep the visible timer running while the window is merely unfocused.
  window.addEventListener('blur', () => { away = true; watcher?.blur(); });
  window.addEventListener('focus', wake);
  window.addEventListener('online', wake);
  window.addEventListener('offline', pause);
  window.addEventListener('pagehide', pause);
  window.addEventListener('pageshow', event => { if (event.persisted || paused) wake(); });
  document.addEventListener('resume', wake);

  return {
    connect(handlers) {
      watcher = handlers;
      if (paused) watcher.pause();
      else if (returned) watcher.wake();
      else watcher.schedule();
    },
  };
}

function watchMeeting(initial, adminUrl, agendaUrl, updates, lifecycle = meetingLifecycle()) {
  const notice = $('#program-update');
  const message = $('#update-message');
  const apply = $('#apply-update');
  const status = $('#update-status');
  // The initial load uses the agenda live region. Announce subsequent changes
  // concisely, without having a screen reader recite the entire new agenda.
  $('#program-content').setAttribute('aria-live', 'off');
  let baseline = initial, pending, dismissed, timer, busy = false, failures = 0;
  let refreshRequested = false, resumeRequested = false, paused = false;
  let active, started = 0, lastWake = -Infinity, includeExtras = true;
  // Keep pending secondary edits visible between full reads.
  let latest = initial;
  const minute = 60000;
  function show(text = '') {
    if (message.textContent === text) return;
    const place = readingPlace();
    const hadFocus = notice.contains(document.activeElement);
    notice.hidden = !text;
    message.textContent = text;
    status.textContent = text === 'Program updated' ? 'Program updated. Refresh available.' : text;
    if (hadFocus && !text)
      $('nav [aria-pressed="true"]').focus({ preventScroll: true });
    returnToPlace(place, false);
  }

  function schedule(immediate = false) {
    clearTimeout(timer);
    if (busy || paused || document.hidden || !navigator.onLine || !baseline.ordinary || baseline.start == null) return;
    const remaining = baseline.start - Date.now();
    if (remaining <= -90 * minute) return;
    if (remaining > 30 * minute) {
      // Spread the simultaneous window opening over the first few seconds.
      timer = setTimeout(() => schedule(true), Math.min(remaining - 30 * minute + Math.random() * 5000, 86400000));
      return;
    }
    // Start-to-start timing. A shorter first delay spreads visitors across a cycle.
    const interval = started ? 28000 + Math.random() * 2000 : 5000 + Math.random() * 25000;
    const elapsed = started ? Date.now() - started : 0;
    const delay = failures ? minute * 2 ** Math.min(failures - 1, 2) * (.95 + Math.random() * .1)
                           : Math.max(0, interval - elapsed);
    timer = setTimeout(() => check(false), immediate ? 0 : delay);
  }

  function pause() {
    paused = true;
    lastWake = -Infinity;
    clearTimeout(timer);
    active?.abort();
  }

  function wake() {
    if (document.hidden || !navigator.onLine) return;
    paused = false;
    // Focus, visibility and pageshow can all describe the same return.
    const now = performance.now();
    if (now - lastWake < 1000) return;
    lastWake = now;
    if (busy) {
      resumeRequested = true;
      return;
    }
    includeExtras = true;
    schedule(true);
  }

  async function check(manual) {
    if (busy) {
      if (manual && !apply.hasAttribute('aria-busy')) refreshRequested = true;
      return;
    }
    if (!manual && (paused || document.hidden || !navigator.onLine || Date.now() < baseline.start - 30 * minute ||
                    Date.now() >= baseline.start + 90 * minute)) return;
    clearTimeout(timer);
    busy = true;
    started = Date.now();
    const full = manual || includeExtras;
    active = manual ? null : new AbortController();
    if (manual) {
      apply.setAttribute('aria-busy', 'true');
      show('Refreshing…');
    }
    try {
      // Settle the entire batch before applying anything or scheduling another check.
      const requests = new Map();
      function read(url, label) {
        if (!url) return null;
        if (!requests.has(url)) requests.set(url, fetchCsvText(url, label, { retries: 0, signal: active?.signal }));
        return requests.get(url);
      }
      const [admin, agenda, announcements, calendar] = await Promise.allSettled([
        read(adminUrl, 'Admin'), read(agendaUrl, 'Agenda'),
        read(full && updates?.announcementsCsvUrl, 'Announcements'),
        read(full && updates?.calendarCsvUrl, 'Calendar'),
      ]);
      if (active?.signal.aborted) return;
      if (admin.status === 'rejected' || agenda.status === 'rejected')
        throw new Error('Incomplete update');
      const next = prepareProgram(admin.value, agenda.value);
      if (updates) {
        const keepNotices = updates.announcementsCsvUrl &&
          (!full || announcements.value === '' || (latest.dedicated && announcements.status === 'rejected'));
        const keepEvents = updates.calendarCsvUrl &&
          (!full || calendar.value === '' || calendar.status === 'rejected');
        // Never clear a working list on a failed or skipped optional read.
        // A manual refresh must reconfirm any pending change before applying it.
        if (manual && ((keepNotices && latest.noticeKey !== baseline.noticeKey) ||
                       (keepEvents && latest.eventKey !== baseline.eventKey)))
          throw new Error('Pending change unavailable');
        prepareUpdates(next, admin.value, announcements.value, calendar.value);
        if (keepNotices) {
          next.dedicated = latest.dedicated;
          next.notices = latest.notices;
          next.noticeKey = latest.noticeKey;
        }
        if (keepEvents) {
          next.events = latest.events;
          next.eventKey = latest.eventKey;
        }
      }
      const programChanged = next.signature !== baseline.signature;
      const noticesChanged = next.noticeKey !== baseline.noticeKey;
      const eventsChanged = next.eventKey !== baseline.eventKey;
      if (next.start == null || !next.container.childElementCount ||
          (!next.adminMap.ward && baseline.adminMap.ward))
        throw new Error('Incomplete program');
      failures = 0;
      if (!manual && (paused || document.hidden || !navigator.onLine)) return;
      latest = next;
      includeExtras = !full;
      if (manual) {
        const place = readingPlace();
        if (programChanged) installProgram(next);
        if (noticesChanged) renderAnnouncements(next.notices);
        if (eventsChanged) renderActivities(next.events);
        baseline = next;
        displayedVersion = marker(next.signature);
        pending = dismissed = null;
        show();
        status.textContent = 'Program refreshed.';
        measure();
        returnToPlace(place, true);
      } else if (!programChanged && !noticesChanged && !eventsChanged) {
        pending = null;
        show();
      } else {
        pending = JSON.stringify([next.signature, next.noticeKey, next.eventKey]);
        show(pending === dismissed ? '' : 'Program updated');
      }
    } catch {
      if (active?.signal.aborted) return;
      failures++;
      if (manual && !notice.hidden) show('Couldn’t update. Try again.');
    } finally {
      apply.removeAttribute('aria-busy');
      active = null;
      busy = false;
      const resume = resumeRequested;
      resumeRequested = false;
      if (resume) includeExtras = true;
      if (refreshRequested) {
        refreshRequested = false;
        check(true);
      } else schedule(resume);
    }
  }
  apply.onclick = () => check(true);
  $('#dismiss-update').onclick = () => {
    refreshRequested = false;
    dismissed = pending;
    show();
  };
  lifecycle.connect({ pause, wake, schedule, blur() { lastWake = -Infinity; } });
}


function detectInstallPlatform(){
  const ua = (navigator.userAgent || '').toLowerCase();
  const isIos = /iphone|ipad|ipod/.test(ua) || (ua.includes("macintosh") && navigator.maxTouchPoints > 1);
  const isAndroid = /android/.test(ua);
  return { isIos, isAndroid };
}

let deferredInstallPrompt = null;
let installPromptEventSeen = false;

function updateInstallStatus(msg){
  const statusEl = document.getElementById('side-install-status');
  if(!statusEl) return;
  if(msg){
    statusEl.hidden = false;
    statusEl.textContent = msg;
    statusEl.scrollIntoView({block:'nearest'});
  } else {
    statusEl.hidden = true;
    statusEl.textContent = '';
  }
}

function isRunningStandalone(){
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

async function handleInstallAppClick(){
  if(isRunningStandalone()){
    updateInstallStatus('This app is already installed on your device.');
    return;
  }

  if(deferredInstallPrompt){
    deferredInstallPrompt.prompt();
    const choice = await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    if(choice && choice.outcome === 'accepted'){
      updateInstallStatus('Great! Follow your device prompts to finish installing.');
    } else {
      updateInstallStatus('Install cancelled. You can try again anytime.');
    }
    return;
  }

  const { isIos, isAndroid } = detectInstallPlatform();
  if(isIos){
    updateInstallStatus('On iPhone/iPad: tap Share, then choose “Add to Home Screen”.');
    return;
  }

  if(isAndroid && installPromptEventSeen){
    updateInstallStatus('Install is not available yet. Visit this page again after browsing for a bit, then tap Install.');
    return;
  }

  if(isAndroid){
    updateInstallStatus('If no install prompt appears, open your browser menu and tap “Install app” or “Add to Home screen”.');
  } else {
    updateInstallStatus('Use your browser menu to install this app to your device.');
  }
}

function initPwaInstall(){
  const installBtn = document.getElementById('install');
  if(!installBtn || installBtn.dataset.boundInstall === 'true') return;

  if (isRunningStandalone()) {
    installBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v6h-6M20 11a8 8 0 1 0-1 5"/></svg>Refresh program';
    installBtn.dataset.boundInstall = 'true';
    return;
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    installPromptEventSeen = true;
    event.preventDefault();
    deferredInstallPrompt = event;
    updateInstallStatus('Ready to install — tap the button above.');
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updateInstallStatus('App installed successfully.');
  });

  const installSupportDetected = window.matchMedia('(display-mode: browser)').matches || detectInstallPlatform().isAndroid || detectInstallPlatform().isIos;
  if(!installSupportDetected){
    installBtn.disabled = true;
    installBtn.setAttribute('aria-disabled', 'true');
    updateInstallStatus('This browser does not support installing this app from the menu button.');
  }

  installBtn.addEventListener('click', () => {
    handleInstallAppClick().catch(() => {
      updateInstallStatus('Unable to start install right now. Please use your browser menu.');
    });
  });

  installBtn.dataset.boundInstall = 'true';
}

const paths = {
  check: 'M4 12l5 5L20 6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  phone:
    'M6 3h2l2 5-2.5 2.5a16 16 0 0 0 6 6L16 14l5 2v2a3 3 0 0 1-3.5 3C11 20 4 13 3 6.5A3 3 0 0 1 6 3Z',
  message:
    'M21 11.5a9 8.5 0 0 1-9 8.5 10 10 0 0 1-4.5-1L3 21l1.2-4.8A8.5 8.5 0 0 1 3 11.5a9 8.5 0 1 1 18 0ZM8 10h8M8 14h5',
  page: 'M5 2h14a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1ZM8 7h8M8 12h8M8 17h5',
  home: 'M3 10 12 3l9 7v10H3zM9 20v-7h6v7',
  plus: 'M3 4h18v16H3zM7 12h10M12 7v10',
  pin: 'M19 10c0 5-7 12-7 12S5 15 5 10a7 7 0 1 1 14 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  cross: 'M5 12h14M12 5v14',
  share: 'M12 15V2m-4 4 4-4 4 4M7 10H4v11h16V10h-3',
  star: 'M12 0L13.6 10 21 12 13.6 14 12 24 10.4 14 3 12 10.4 10Z',
  people:
    'M14 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 20v-1q0-5 8-5t8 5v1M17 5q5 3 0 6M19 15q3 1 3 5',
  music:
    'M9 17V6l11-3v12M9 9l11-3M9 17a3.2 2.6-20 1 1-6 2 3.2 2.6-20 1 1 6-2M20 15a3.2 2.6-20 1 1-6 2 3.2 2.6-20 1 1 6-2',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  talk: 'M3 10h18l-2 4H5zM7 14l1 7h8l1-7M15 10V6l-3-2M10 3l2 1',
  chev: 'M9 6l6 6-6 6',
  close: 'M6 6l12 12M18 6 6 18',
  wheat:
    'M12 23V9M12 9Q7 5 12 1Q17 5 12 9ZM12 14Q5 14 5 7Q11 8 12 14ZM12 14Q19 14 19 7Q13 8 12 14ZM12 20Q5 20 4 14Q10 14 12 20ZM12 20Q19 20 20 14Q14 14 12 20Z',
  bell: 'M3 18h18q-3-3-3-8a6 6 0 0 0-12 0q0 5-3 8M10 21q2 2 4 0M12 2v2',
  calendar: 'M3 5h18v16H3zM3 10h18M8 3v4M16 3v4',
};
const illustrations = {
  'tab-book': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6Q8 3 2 4v15q6-1 10 2 4-3 10-2V4q-6-1-10 2v15"/></svg>',
  'tab-calendar': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 2v5m11-5v5M3 10h18M5 4.5h14q2 0 2 2v13q0 2-2 2H5q-2 0-2-2v-13q0-2 2-2ZM7 14h.1m4.9 0h.1m4.9 0h.1M7 18h.1m4.9 0h.1"/></svg>',
  'tab-chapel': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M2 21h20M3 21V12l6-4m6 0 6 4v9M8 21V10l4-3.5 4 3.5v11M10 8V5l2-4 2 4v3m-3.7 13v-5.5a1.7 1.7 0 1 1 3.4 0V21"/></svg>',
  'down': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m5 9 7 7 7-7"/></svg>',
  'lectern': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8h20l-2.5 5h-15L2 8ZM7 13l1 8m9-8-1 8M5 21h14M7 8q-.5-5 5-5m0 0h2"/></svg>',
  'hymn': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17V5l12-2.5V15M9 9l12-2.5M9 17.5c0 2-2.1 3.5-4.3 3.5S1 19.8 1 18s2.1-3.5 4.3-3.5S9 15.5 9 17.5Zm12-2.7c0 2-2.1 3.5-4.3 3.5S13 17.1 13 15.3s2.1-3.5 4.3-3.5 3.7 1 3.7 3Z"/></svg>',
  'next': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5 7 7-7 7"/></svg>',
  'call': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m7 3 2.2 4.8q.4.8-.2 1.4L7.4 11q1.9 4 5.6 5.6l1.8-1.6q.6-.6 1.4-.2L21 17q1 .5.7 1.5Q21 22 18 22C10 22 2 14 2 6q0-3 3.5-3.7Q6.5 2 7 3Z"/></svg>',
  'location': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22Q4 14 4 9a8 8 0 0 1 16 0q0 5-8 13ZM15 9a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z"/></svg>',
  'prayer': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l2.5-3.1c.5-.7.9-1.5 1.2-2.3L9.4 3q.7-2.1 2.6-.4v12L9.5 19 7 21.5 2 18l.9-1.1ZM12 2.6Q13.9.9 14.6 3l2.7 8.6q.3 1.2 1.2 2.3L22 18l-5 3.5-2.5-2.5-2.5-4.4M3.8 16l5 3.8M20.2 16l-5 3.8M9.5 12.5l.7-3.5q.3-1.3 1.8-.7 1.5-.6 1.8.7l.7 3.5"/></svg>',
  'find': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM15.5 15.5 22 22"/></svg>',
  'sprig': '<svg class="illustration" viewBox="0 0 52 30" aria-hidden="true" fill="currentColor"><path fill="none" stroke="currentColor" stroke-width="1.25" d="M2 25Q22 21 41 8"/><path d="M10 23Q6 13 15 8q1 9-5 15Zm9-3Q17 9 26 5q-1 11-7 15Zm11-6Q29 4 37 1q0 8-7 13Zm7-3Q40 2 51 4q-6 7-14 7Zm-10 5q9-5 17 1-10 6-17-1Zm-12 5q9-3 16 4-9 3-16-4Z"/></svg>',
  'flourish': '<svg class="illustration" viewBox="0 0 36 36" aria-hidden="true" fill="currentColor"><path d="M18 0c1 14 2.5 16 15.5 18C20 19.5 19.5 22 18 36 16.5 22 16 20 2.5 18 15 16 17 14 18 0Z"/><path d="M8 7l6 5-1 1zm20 0-6 5 1 1zM8 29l6-5-1-1zm20 0-6-5 1-1Z"/></svg>',
  'users': '<svg class="illustration" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M15 20v-1.5q0-5-6.5-5T2 18.5V20M12 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM16 4a3.5 3.5 0 0 1 0 7m1 3q5 .4 5 5v1"/></svg>',
  'ward-mark': '<svg class="illustration" viewBox="0 0 52 52" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.1"> <path d="M26 25Q19 18 6 18V38Q17 37 26 44Q35 37 46 38V18Q33 18 26 25V44M2 22v20q12-1 22 5h4q10-6 22-5V22"/> <path d="M26 1Q27 11 35 12 27 13 26 22 25 13 17 12 25 11 26 1" fill="#b4893f" stroke="#b4893f" stroke-width="1"/><path d="m17 4 3 3m15-3-3 3" stroke="#b4893f" stroke-width="1.5"/> </svg>',
};
const icon = (k) =>
  illustrations[k] ||
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path ' +
  (k === 'star' ? 'fill="currentColor" stroke="none" ' : '') +
  'd="' +
  paths[k] +
  '"/></svg>';
document
  .querySelectorAll('[data-icon]')
  .forEach((e) => (e.innerHTML = icon(e.dataset.icon)));
const dialog = $('#pop');
$('#close').onclick = () => dialog.close();
function modal(title) {
  $('#pop h2').textContent = title;
  $('#content').replaceChildren();
  dialog.showModal();
}
const sizes = [100, 115, 130];
let selectedSize = 100;
function scale(n) {
  selectedSize = sizes.includes(n) ? n : 100;
  document.documentElement.style.fontSize = selectedSize + '%';
  document.documentElement.dataset.text =
    selectedSize > 100 ? 'large' : 'standard';
  if (dialog.open) dialog.close();
  try {
    localStorage.setItem('font', selectedSize);
  } catch {}
}
try {
  scale(Number(localStorage.getItem('font')));
} catch {}
$('#size').onclick = () => {
  modal('Text size');
  sizes.forEach((n, i) => {
    const button = document.createElement('button');
    button.style.fontSize = n / selectedSize + 'rem';
    button.textContent = ['Standard', 'Large', 'Extra large'][i];
    button.setAttribute('aria-pressed', String(n === selectedSize));
    if (n === selectedSize)
      button.insertAdjacentHTML('beforeend', icon('check'));
    button.onclick = () => scale(n);
    $('#content').appendChild(button);
  });
};
const desktop = matchMedia('(min-width: 800px)');
function syncParticipants() {
  const button = $('#team');
  $('#roles').hidden = button.hidden ||
    (!desktop.matches && button.getAttribute('aria-expanded') !== 'true');
}
$('#team').onclick = function () {
  this.setAttribute('aria-expanded', String(this.getAttribute('aria-expanded') !== 'true'));
  syncParticipants();
};
desktop.addEventListener('change', syncParticipants);

// The masthead can grow with the reader's font preference.
const mast = $('header.mast');
const measure = () =>
  document.documentElement.style.setProperty(
    '--mast',
    mast.offsetHeight + 'px',
  );
new ResizeObserver(measure).observe(mast);
measure();

const drawer = $('#drawer'),
  menu = $('#menu'),
  sheet = $('.sheet');
let closing = false,
  current = 'program';
function openDrawer() {
  if (drawer.open) return;
  drawer.showModal();
  sheet.scrollTop = 0;
  menu.setAttribute('aria-expanded', 'true');
  drawer.getBoundingClientRect();
  drawer.classList.add('opened');
}
function dismiss(after) {
  if (closing) return;
  closing = true;
  menu.setAttribute('aria-expanded', 'false');
  drawer.classList.remove('opened');
  function finish() {
    drawer.close();
    closing = false;
    if (after) after();
  }
  if (matchMedia('(prefers-reduced-motion:reduce)').matches) finish();
  else setTimeout(finish, 350);
}
menu.onclick = openDrawer;
$('#shut').onclick = () => dismiss();
drawer.addEventListener('click', (e) => {
  if (e.target === drawer) dismiss();
});
drawer.addEventListener('cancel', (e) => {
  e.preventDefault();
  dismiss();
});
let touch;
sheet.addEventListener('touchstart', (e) => (touch = e.touches[0]), {
  passive: true,
});
sheet.addEventListener(
  'touchend',
  (e) => {
    if (!touch) return;
    const end = e.changedTouches[0];
    if (
      touch.clientX - end.clientX > 65 &&
      Math.abs(touch.clientY - end.clientY) < 55
    )
      dismiss();
    touch = null;
  },
  { passive: true },
);
function highlight(key) {
  document.querySelectorAll('.drawerLinks [data-view]').forEach((b) => {
    if (b.dataset.view === key) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
}
function switchView(key, cover = false, focusTab = false) {
  const target = ['announcements', 'leadership'].includes(key)
    ? $('#' + key)
    : null;
  current = target ? 'ward' : key;
  document
    .querySelectorAll('main section')
    .forEach((s) => (s.hidden = s.id !== current));
  document
    .querySelectorAll('nav [data-view]')
    .forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === current));
  if (target)
    document
      .querySelectorAll('#ward details')
      .forEach((s) => (s.open = s === target));
  highlight(key === 'ward' ? $('#ward details[open]')?.id : key);
  if (cover || matchMedia('(min-width:800px)').matches) window.scrollTo(0, 0);
  else window.scrollTo(0, $('.hero').offsetHeight);
  if (focusTab) {
    const el = target
      ? target.querySelector('summary')
      : $('nav [aria-pressed="true"]');
    el.focus({ preventScroll: true });
    if (target) el.scrollIntoView({ block: 'center' });
  }
}
document.querySelectorAll('[data-view]').forEach(
  (b) =>
    (b.onclick = () => {
      const key = b.dataset.view;
      if (drawer.open) dismiss(() => switchView(key, false, true));
      else switchView(key);
    }),
);
document.querySelectorAll('#ward details').forEach(
  (d) =>
    (d.ontoggle = () => {
      if (current === 'ward')
        highlight(d.open ? d.id : $('#ward details[open]')?.id);
    }),
);
$('#cover').onclick = () => {
  switchView('program', true);
};
$('#shareDrawer').onclick = () => dismiss(showShare);

function node(tag, className = '', text = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function external(url, text, className = '') {
  const link = node('a', className, text);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function createRow(label, name, extra, kind, url, number) {
  const row = url ? external(url, '', 'row') : node('div', 'row');
  const art = {
    music: 'hymn',
    speaker: 'lectern',
    prayer: 'prayer',
    special: 'star',
    testimony: 'users',
  };
  const badge = node('span', 'icon');
  badge.innerHTML = icon(art[kind] || (/business/i.test(label) ? 'lectern' : 'page'));
  const body = node('div');
  if (label) body.append(node('small', '', label));
  body.append(name);
  if (extra) body.append(node('small', 'source', extra));
  row.append(badge, body);
  if (number) row.append(node('strong', 'hymnNumber', '#' + number));
  if (url) row.insertAdjacentHTML('beforeend', icon('next'));
  return row;
}

function createHymnCard(title, number, label, url, source) {
  return createRow(label, title, source, 'music', url, number);
}

function createSingleLineRow(text, kind) {
  return createRow('', text, '', kind);
}

function createDivider(label) {
  const panel = node('div', 'sacrament');
  const wheat = node('div', 'orn');
  wheat.innerHTML = icon('wheat');
  panel.append(wheat, node('h2', '', label));
  return panel;
}

function renderAnnouncements(notices) {
  const list = $('#announcements div');
  list.replaceChildren();
  for (const [index, { text, url }] of notices.entries()) {
    const href = normalizeHref(url);
    const next = notices[index + 1];
    if (next && isAudienceLabel(text) && !isAudienceLabel(next.text)) {
      const label = node('h3', 'audience');
      label.append(href ? external(href, text) : text);
      list.append(label);
      continue;
    }
    const article = node('article', 'notice');
    article.append(node('p', '', text));
    if (href) article.append(external(href, 'Learn more'));
    list.append(article);
  }
  if (!list.childElementCount)
    list.append(node('p', '', 'No announcements listed.'));
}

function calendarDate(raw) {
  return /^\d{4}-\d\d-\d\d$/.test(raw)
    ? new Date(raw + 'T00:00:00')
    : new Date(raw);
}

function createActivityCard(ev) {
  const range = formatEventDateRange(ev.start, ev.end, ev.allDay);
  const start = calendarDate(ev.start);
  const date = isNaN(start) ? calendarDate(ev.end) : start;
  const dated = !isNaN(date);
  const hasRange = !isNaN(start) && !isNaN(calendarDate(ev.end)) && ev.start !== ev.end;
  const expandable = !!(ev.location || ev.description || ev.url || hasRange);
  const card = node(expandable ? 'details' : 'article', 'event');
  card.dataset.kind = ev.calendarType;
  card.dataset.key = marker(JSON.stringify([ev.eventId || ev.title, ev.start, ev.calendarType]));
  card.classList.toggle('is-ward', /\bward\b/i.test(ev.calendarType ?? ''));
  const head = node(expandable ? 'summary' : 'div', 'eventHead');
  if (dated) {
    const stamp = node('span', 'stamp');
    if (!expandable) stamp.setAttribute('aria-hidden', 'true');
    stamp.append(
      node('b', '', date.toLocaleString(undefined, { month: 'short' })),
      String(date.getDate()),
    );
    head.append(stamp);
  }
  const title = node('span', 'eventCopy');
  const weekday = dated && date.toLocaleDateString(undefined, { weekday: 'short' });
  const time = ev.allDay ? 'All day' : dated && date.toLocaleTimeString(undefined, {
    hour: 'numeric', minute: '2-digit',
  });
  const meta = expandable && dated ? weekday + ' · ' + time : range;
  title.append(
    node('span', 'kind', ev.calendarType),
    node('span', 'eventName', ev.title || 'Event'),
    node('span', 'eventMeta', meta),
  );
  head.append(title);
  card.append(head);
  if (!expandable) return card;
  head.insertAdjacentHTML('beforeend', icon('down'));
  const body = node('div', 'eventBody');
  const when = node('div', 'line', range);
  when.insertAdjacentHTML('afterbegin', icon('clock'));
  body.append(when);
  if (ev.location) {
    const map = external(
      'https://www.google.com/maps/search/?api=1&query=' +
        encodeURIComponent(ev.location),
      ev.location,
      'line',
    );
    map.insertAdjacentHTML('afterbegin', icon('location'));
    body.append(map);
  }
  if (ev.description) {
    const full = node('p');
    full.innerHTML = createDescriptionWithInlineLinks(ev.description);
    body.append(full);
    if (ev.description.length > 140) {
      const preview = node('p', '', ev.description.slice(0, 140) + '…');
      full.hidden = true;
      const toggle = node('button', 'more');
      toggle.innerHTML = '<span>See more</span>' + icon('chev');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.onclick = () => {
        full.hidden = !full.hidden;
        preview.hidden = !full.hidden;
        toggle.setAttribute('aria-expanded', String(!full.hidden));
        toggle.firstChild.textContent = full.hidden ? 'See more' : 'See less';
      };
      body.append(preview, toggle);
    }
  }
  if (ev.url) body.append(external(ev.url, 'View event details'));
  card.append(body);
  return card;
}

function renderActivities(events) {
  const filters = $('.filters');
  const cards = $('#cards');
  const types = [...new Set(events.map((event) => event.calendarType))];
  const selected = new Set(Array.from(
    filters.querySelectorAll('button:not(:first-child)[aria-pressed=true]'),
    button => button.textContent,
  ).filter(type => types.includes(type)));
  // Restore both disclosure levels before measuring the reader's position.
  const previous = new Map(Array.from(cards.querySelectorAll('details'), card => [
    card.dataset.key,
    { open: card.open, expanded: !!card.querySelector('.more[aria-expanded=true]') },
  ]));
  filters.replaceChildren();
  function refresh() {
    for (const [i, button] of [...filters.children].entries()) {
      button.setAttribute(
        'aria-pressed',
        String(i ? selected.has(types[i - 1]) : !selected.size),
      );
    }
    cards.replaceChildren(
      ...events
        .filter((ev) => !selected.size || selected.has(ev.calendarType))
        .map(createActivityCard),
    );
    if (!events.length) {
      cards.append(node('p', 'empty', 'No events listed.'));
      const home = $('#side-ward-homepage');
      if (!home.hidden)
        cards.append(
          external(home.href, 'See ward homepage for calendar events'),
        );
    }
  }
  for (const type of [null, ...types]) {
    const button = node('button', '', type ?? 'All');
    button.onclick = () => {
      if (type === null) selected.clear();
      else if (selected.has(type)) selected.delete(type);
      else selected.add(type);
      if (selected.size === types.length) selected.clear();
      refresh();
    };
    filters.append(button);
  }
  refresh();
  for (const card of cards.querySelectorAll('details')) {
    const state = previous.get(card.dataset.key);
    if (!state) continue;
    card.open = state.open;
    if (state.expanded) card.querySelector('.more')?.click();
  }
}

function normalizeTel(value) {
  // Strip formatting only. Extensions and multiple destinations stay plain text.
  const compact = value.trim().replace(/[ .\u00a0\u202f–‑-]/g, '');
  // Parentheses may delimit an area code, but a trunk marker or trailing
  // extension cannot safely be joined to the destination.
  if (/[()]/.test(compact) &&
      !/^(?:1|\+[1-9]\d{0,2})?\([1-9]\d{0,4}\)\d+$/.test(compact)) return '';
  const tel = compact.replace(/[()]/g, '');
  if (!/^\+?\d{7,15}$/.test(tel) || /^\+?([0-9])\1+$/.test(tel)) return '';

  // Both NANP area and exchange codes begin with 2–9. Never drop the
  // leading digit of a ten-digit value to make it look like a country code.
  if (/^(?:\+?1)?\d{10}$/.test(tel)) {
    const national = tel.length === 10 ? tel : tel.slice(-10);
    if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(national) || /^(\d)\1+$/.test(national)) return '';
    return '+1' + national;
  }
  if (tel.startsWith('+')) return /^\+[2-9]/.test(tel) ? tel : '';
  // Retain other supported local dialing formats without inventing a prefix.
  return tel;
}

function contactElement(value) {
  const phone = normalizeTel(value);
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  const el = node(phone || email ? 'a' : 'span', '', value);
  if (phone) el.href = 'tel:' + phone;
  if (email)
    el.href = 'mailto:' + encodeURIComponent(value).replace('%40', '@');
  return el;
}

function updateAppointmentsInfoBox(exec) {
  const container = $('#appointment');
  container.replaceChildren();
  if (!exec?.contact) return;
  const contact = contactElement(exec.contact);
  if (!contact.href) return;
  const panel = node('details', 'appointment');
  const summary = node('summary', '', 'Appointments with the bishop');
  summary.insertAdjacentHTML('afterbegin', icon('tab-calendar'));
  summary.insertAdjacentHTML('beforeend', icon('down'));
  contact.className = 'number';
  const line = node('div', 'contactLine', exec.name);
  line.append(contact);
  panel.append(summary, line);
  container.append(panel);
}

let leadershipGroups = [];
function renderLeadership(rows) {
  const groups = [
    ['Bishopric', []],
    ['Ward administration', []],
    ['Ward organizations', []],
  ];
  rows.forEach((row, index) => {
    const [role, name, contact] = [0, 1, 2].map((i) => (row[i] || '').trim());
    if (
      !index &&
      (/^(role|calling|key|name|contact)$/i.test(role) ||
        (/name/i.test(name) && /contact/i.test(contact)))
    )
      return;
    if (!role && !name && !contact) return;
    const group = /secretary|clerk/i.test(role)
      ? 1
      : /bishop|^(first|second|1st|2nd) counselor$/i.test(role)
        ? 0
        : 2;
    groups[group][1].push([role, name, contact]);
  });
  leadershipGroups = groups;
  displayContacts();
  if (!groups.some(([, members]) => members.length))
    $('#noMatch').textContent = 'No leadership data available.';
}

function showShare() {
  modal('Share program');
  const url = location.href;
  const title = document.title;
  const status = node('p');
  status.setAttribute('role', 'status');
  const code = node('img');
  code.hidden = true;
  code.alt = 'Scan to open this program';
  const actions = $('#content');
  function action(label, handle) {
    const button = node('button', '', label);
    button.onclick = handle;
    actions.append(button);
  }
  if (navigator.share)
    action('Share link', async () => {
      try {
        await navigator.share({ title, url });
        dialog.close();
      } catch (e) {
        if (e.name !== 'AbortError')
          status.textContent = 'Use Copy link instead.';
      }
    });
  action(
    'Email',
    () =>
      (location.href =
        'mailto:?subject=' +
        encodeURIComponent(title) +
        '&body=' +
        encodeURIComponent(url)),
  );
  action('Copy link', async () => {
    try {
      await navigator.clipboard.writeText(url);
      status.textContent = 'Link copied.';
    } catch {
      const field = node('textarea', '', url);
      field.readOnly = true;
      field.setAttribute('aria-label', 'Program link');
      status.replaceChildren(field);
      field.focus();
      field.select();
    }
  });
  action('QR code', () => {
    code.onerror = () =>
      (status.textContent = 'QR unavailable. Use Copy link instead.');
    // This static app has no query or fragment routing. Keep these private
    // when requesting an image from the external QR service.
    const page = new URL(url);
    page.search = '';
    page.hash = '';
    code.referrerPolicy = 'no-referrer';
    code.src =
      'https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=' +
      encodeURIComponent(page.href);
    code.hidden = false;
  });
  actions.append(status, code);
}
$('#share').onclick = showShare;

function contactRow([role, name, number]) {
  const phone = normalizeTel(number);
  const item = document.createElement('li');
  item.className = 'person';
  const bio = document.createElement('div');
  bio.className = 'bio';
  const calling = document.createElement('span');
  calling.className = 'roleName';
  calling.textContent = role;
  const displayName = document.createElement('strong');
  displayName.textContent = name;
  const digits = contactElement(number);
  digits.className = 'digits';
  digits.textContent = number;
  if (phone)
    digits.setAttribute('aria-label', 'Call ' + name + ' at ' + number);
  bio.append(displayName, calling);
  const actions = document.createElement('div');
  actions.className = 'actions';
  if (phone)
    for (const [method, label, art] of [
      ['tel', 'Call', 'call'],
      ['sms', 'Text', 'message'],
    ]) {
      const link = document.createElement('a');
      link.href = method + ':' + phone;
      link.title = label + ' ' + name;
      link.setAttribute('aria-label', link.title);
      link.innerHTML = icon(art);
      actions.append(link);
    }
  item.append(bio);
  if (number) bio.append(digits);
  if (phone) item.append(actions);
  return item;
}
function displayContacts() {
  const target = $('#contacts');
  const query = $('#findLeader').value.toLowerCase().trim().split(/\s+/);
  target.replaceChildren();
  for (const [label, members] of leadershipGroups) {
    const matching = members.filter(([role, name, number]) => {
      const terms = [
        label,
        role,
        name,
        number,
        number.replaceAll('-', ''),
        role.replace('1st', 'First').replace('2nd', 'Second'),
      ]
        .join(' ')
        .toLowerCase();
      return query.every((word) => terms.includes(word));
    });
    if (!matching.length) continue;
    const title = document.createElement('h3');
    title.textContent = label;
    const list = document.createElement('ul');
    list.setAttribute('aria-label', label);
    list.append(...matching.map(contactRow));
    target.append(title, list);
  }
  $('#noMatch').hidden = target.childElementCount > 0;
}
$('#findLeader').addEventListener('input', displayContacts);
displayContacts();

initPwaInstall();
initLoadFailurePrompt();
initPosition();
run();
